import { imageStats, redactImageData } from '../../shared/ai/turnImages.js';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const bounded = (value, limit = 1024) => redactImageData(String(value ?? '')).slice(0, limit);
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((ok, no) => { resolve = ok; reject = no; });
  return { promise, resolve, reject };
};
const directory = input => {
  if (typeof input !== 'string' || !path.isAbsolute(input)) throw new Error('An absolute working directory is required');
  const cwd = realpathSync.native(input);
  if (!statSync(cwd).isDirectory()) throw new Error('Working directory is not a directory');
  return cwd;
};
function requireTrustedDirectory(dirs, cwd) {
  if (!dirs.includes(cwd)) throw new Error(`CODEX_CWD_NOT_TRUSTED: Codex 插件未信任工作目录 ${JSON.stringify(cwd)}。仅在用户明确同意后，用 codex.task 的 action="trust" 登记同一 cwd。shellReadRoots 不参与此判断。`);
}

function codexExecutable() {
  const os = { win32: 'pc-windows-msvc', linux: 'unknown-linux-musl', darwin: 'apple-darwin' }[process.platform];
  const arch = { x64: 'x86_64', arm64: 'aarch64' }[process.arch];
  if (!os || !arch) throw new Error(`Unsupported Codex platform: ${process.platform}/${process.arch}`);
  try {
    // pnpm installs the native platform package as a dependency of the CLI, not of this plugin.
    const cli = createRequire(import.meta.url).resolve('@openai/codex/package.json');
    const native = createRequire(cli).resolve(`@openai/codex-${process.platform}-${process.arch}/package.json`);
    const binary = path.join(path.dirname(native), 'vendor', `${arch}-${os}`, 'bin', process.platform === 'win32' ? 'codex.exe' : 'codex');
    if (!statSync(binary).isFile()) throw new Error('Not an executable file');
    return binary;
  } catch (cause) {
    throw new Error(`Codex plugin CLI missing for ${process.platform}/${process.arch}; run pnpm install with optional dependencies enabled.`, { cause });
  }
}

// One stdio transport per active task isolates approval requests and process failures.
export function openServer(cwd, onMessage, onClose) {
  const child = spawn(codexExecutable(), ['-c', 'tool_output_token_limit=1000000', 'app-server'], { cwd, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  const pending = new Map();
  let next = 0, closed = false;
  const lines = createInterface({ input: child.stdout });
  function close(reason = new Error('Codex app-server stopped')) {
    if (closed) return;
    closed = true;
    lines.close();
    child.kill();
    for (const call of pending.values()) call.reject(reason);
    pending.clear();
    onClose(reason);
  }
  child.once('error', close);
  child.once('exit', (code, signal) => close(new Error(`Codex disconnected (${signal ?? code})`)));
  child.stdin.on('error', close);
  lines.on('line', line => {
    try {
      const msg = JSON.parse(line);
      if (msg.method) return onMessage(msg);
      const call = pending.get(msg.id);
      if (!call) return;
      pending.delete(msg.id);
      if (msg.error) call.reject(Object.assign(new Error(bounded(msg.error.message)), { code: msg.error.code, rpcMethod: call.method }));
      else call.resolve(msg.result);
    } catch (error) { close(error); }
  });
  function send(msg) {
    if (closed) throw new Error('Codex disconnected');
    child.stdin.write(`${JSON.stringify(msg)}\n`);
  }
  return { send, close, request(method, params) {
    const id = ++next, call = deferred();
    send({ method, id, params });
    pending.set(id, { ...call, method });
    return call.promise;
  } };
}

const instructions = '输入是已经确定的派工，不是普通聊天，也不要改写成对用户的回复。询问进度或追问为何没有回复，只用 status。首次执行用 run，续做用 continue 和已有任务 ID。若线程占用导致未启动，只有派工明确要求重试时才用 continue，省略 task 即重试原指令。只有派工明确要求另开独立线程才用 new。接到 queued 或 running 就结束本轮，完成由原渠道主动回报。同轮不得重复提交。需要审批时等待明确决定，再传 taskId、approvalId 和 decision。只有明确同意才 trust。';
const parameters = { type: 'object', additionalProperties: false, properties: {
  images: { type: 'array', items: { type: 'string' }, maxItems: 4 },
  cwd: { type: 'string' }, task: { type: 'string' }, taskId: { type: 'string' },
  action: { type: 'string', enum: ['run', 'new', 'continue', 'status', 'trust', 'untrust', 'answer'] },
  approvalId: { type: 'string' }, decision: { type: 'string', enum: ['accept', 'decline'] },
} };

const EXECUTION_MS = 20 * 60_000;
const pending = status => ['queued', 'running', 'needs_approval'].includes(status);
const scopeKey = ctx => JSON.stringify([ctx.source, ctx.conversationId, ctx.senderId ?? '']);
const beforeTurn = phase => ['initialize', 'thread/start', 'thread/resume'].includes(phase);
const writerConflict = row => row.threadId && row.final === 'thread ' + row.threadId + ' already has an active writer';
const busyDetail = row => '原线程 ' + row.threadId + ' 正由其他写入方使用，本次任务未启动。占用释放后可以明确要求继续此任务。';
const summary = row => ({
  id: row.id, status: row.status, completed: row.status === 'completed', cwd: row.cwd,
  task: bounded(row.task, 300), phase: row.phase, threadId: row.threadId, progress: row.progress,
  ...(row.approvalId ? { approvalId: row.approvalId } : {}), final: row.final,
});

export function createService(connect = openServer, sleep = delay) {
  const live = new Map();
  const images = new Map();
  const traces = new Map();
  const reconciling = new Map();
  let host, rows = [], stopped = false;
  let reportRetry;
  function save() { host.storage.set('tasks', rows); }
  function publish(row, id, detail) {
    (row.reports ??= []).push({ id, detail, status: row.status });
    save();
    flushReport(row);
  }
  function flushReport(row) {
    if (!row.route || !host.publishResult) return;
    if (row.report) {
      (row.reports ??= []).push({ ...row.report, status: row.status });
      delete row.report;
    }
    while (row.reports?.length) {
      const { id, detail, status } = row.reports[0];
      try {
        host.publishResult(row.route, id, row.id, status, detail);
      } catch (error) {
        host.report?.('task.report.pending', { taskId: row.id, reason: bounded(error.message) }, true);
        if (!reportRetry && !stopped) {
          reportRetry = setTimeout(() => {
            reportRetry = undefined;
            rows.forEach(flushReport);
          }, 5000);
          reportRetry.unref?.();
        }
        return;
      }
      row.reports.shift();
      save();
    }
  }
  function activate(next) {
    if (host) return;
    host = next;
    rows = host.storage.get('tasks') ?? [];
    for (const row of rows) {
      // Older versions saved the exact resume rejection as unknown. Correct the record
      // without submitting a turn or issuing a second report for the original request.
      if (!row.phase && row.status === 'unknown' && !row.turnId && !row.progress && writerConflict(row)) {
        row.phase = 'thread/resume';
        row.status = 'failed';
        row.final = busyDetail(row);
        save();
      }
      if (row.status === 'running' && beforeTurn(row.phase)) {
        row.status = 'failed';
        publish(row, row.requestKey, '宿主在提交本轮执行前退出，任务未启动。');
      } else if (['running', 'needs_approval'].includes(row.status)) {
        row.status = 'unknown';
        delete row.approvalId;
        publish(row, row.requestKey + '-unknown', '宿主重启，原执行结果待核实。');
      } else if (row.status === 'queued' && row.hasImages) {
        row.status = 'failed';
        publish(row, row.requestKey, '重启后图片已失效，请重新提交附件。');
      } else flushReport(row);
      if (row.status === 'unknown' && row.threadId && row.turnId) void reconcile(row);
    }
    pump();
  }
  function pump() {
    if (stopped) return;
    for (const row of rows) {
      if (live.size >= 3) break;
      if (row.status !== 'queued' || [...live.values()].some(job => job.lane === row.lane)) continue;
      const job = { lane: row.lane, remaining: EXECUTION_MS };
      live.set(row.id, job);
      row.status = 'running';
      row.phase = 'initialize';
      save();
      const observability = traces.get(row.id);
      const execute = span => {
        const work = attemptSpan => { job.span = attemptSpan; return run(row, job); };
        return span ? span.withSpan('executor.attempt', { attributes: { taskId: row.id } }, work) : work();
      };
      const result = observability ? observability.withSpan('codex.task', { attributes: { taskId: row.id } }, execute) : execute();
      void result.finally(() => {
        traces.delete(row.id);
        images.delete(row.id);
        live.delete(row.id);
        pump();
      }).catch(error => host.report?.('task.persist.failed', { taskId: row.id, reason: bounded(error.message) }, true));
    }
  }
  function attempt(row, job) {
    const end = deferred();
    const phase = value => {
      row.phase = value;
      save();
      job.span?.event(value);
    };
    let finished = false, timer, started;
    const pause = () => {
      clearTimeout(timer);
      if (started !== undefined) job.remaining -= Date.now() - started;
      started = undefined;
    };
    const finish = (error) => {
      if (finished) return;
      finished = true;
      pause();
      if (error) end.reject(error); else end.resolve();
    };
    const resume = () => {
      started = Date.now();
      timer = setTimeout(() => finish(new Error('执行期限已到，结果待核实')), Math.max(0, job.remaining));
      timer.unref?.();
    };
    let server;
    server = connect(row.cwd, msg => {
      if (finished) return;
      const { id, method, params = {} } = msg;
      const belongsToTurn = !beforeTurn(row.phase) && (!params.threadId || params.threadId === row.threadId)
        && (!row.turnId || !(params.turnId || params.turn?.id) || (params.turnId || params.turn?.id) === row.turnId);
      if (!belongsToTurn) {
        if (id !== undefined) server.send({ id, error: { code: -32600, message: 'Request outside the submitted turn' } });
        return;
      }
      if (id !== undefined) {
        if (!['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(method)) {
          server.send({ id, error: { code: -32601, message: 'Unsupported server request' } }); return;
        }
        if (job.answer) return finish(new Error('Overlapping approval requests'));
        pause();
        row.status = 'needs_approval';
        row.progress = bounded(params.command || params.reason || method);
        row.approvalId = randomUUID();
        job.span?.event('approval.requested');
        publish(row, row.approvalId, JSON.stringify({ operation: row.progress, approvalId: row.approvalId }));
        job.answer = (decision, answerKey) => {
          job.lastAnswerKey = answerKey;
          job.answer = undefined;
          row.status = 'running';
          delete row.approvalId;
          save();
          resume();
          server.send({ id, result: { decision } });
        };
      } else if (method === 'turn/started' && params.turn?.id) {
        row.turnId = params.turn.id;
        phase('turn/started');
      } else if (method === 'item/started' || method === 'item/completed') {
        const item = params.item ?? {};
        if (item.type === 'commandExecution' || item.type === 'fileChange') {
          job.startedWork = true;
          row.progress = bounded(item.command || item.changes?.map(change => change.path).join(', ') || item.type);
          save();
        } else if (item.type === 'agentMessage' && method === 'item/completed') {
          row.final = bounded(redactImageData(String(item.text ?? ''), images.get(row.id)), 3000);
        }
      } else if (method === 'turn/completed') {
        if (params.turn?.status === 'completed') return finish();
        finish(Object.assign(new Error(bounded(params.turn?.error?.message || params.turn?.status || 'Turn failed')), { terminal: true }));
      }
    }, error => finish(error));
    job.close = () => finish(new Error('Plugin stopped'));
    resume();
    void (async () => {
      await server.request('initialize', { clientInfo: { name: 'live2d_codex', version: '1.0' } });
      if (finished) return;
      server.send({ method: 'initialized' });
      const settings = { cwd: row.cwd, approvalPolicy: 'on-request', sandbox: 'danger-full-access' };
      const method = row.threadId ? 'thread/resume' : 'thread/start';
      phase(method);
      const thread = await server.request(method,
        row.threadId ? { ...settings, threadId: row.threadId } : settings);
      if (finished) return;
      row.threadId = thread.thread.id;
      save();
      const input = [{ type: 'text', text: row.task }, ...(images.get(row.id) ?? []).map(url => ({ type: 'image', url }))];
      phase('turn/start');
      const turn = await server.request('turn/start', { threadId: row.threadId, input });
      if (!finished && turn?.turn?.id && row.turnId !== turn.turn.id) { row.turnId = turn.turn.id; phase('turn/started'); }
    })().catch(finish);
    return end.promise.finally(() => { job.close = job.answer = undefined; server.close(); });
  }
  async function run(row, job) {
    try {
      requireTrustedDirectory(host.storage.get('directories') ?? [], directory(row.cwd));
      for (let i = 0; ; i++) {
        try { await attempt(row, job); break; }
        catch (error) {
          if (stopped || i >= 2 || job.startedWork || !/\b429\b/.test(error.message)) throw error;
          row.turnId = undefined;
          row.phase = 'initialize';
          save();
          await sleep(500 * 2 ** i);
          if (stopped) throw new Error('Plugin stopped');
        }
      }
      row.status = 'completed';
    } catch (error) {
      const rejected = error.rpcMethod === 'turn/start' && !row.turnId && !job.startedWork;
      row.status = error.terminal || beforeTurn(row.phase) || rejected ? 'failed' : 'unknown';
      row.final = bounded(error.message);
      if (row.phase === 'thread/resume' && writerConflict(row)) row.final = busyDetail(row);
    }
    delete row.approvalId;
    publish(row, row.requestKey, row.final || row.progress || row.status);
  }
  // Only reconcile a terminal result that names the original turn. Reading a thread never starts it.
  function reconcile(row) {
    if (reconciling.has(row.id)) return reconciling.get(row.id);
    const work = (async () => {
      let server, timer;
      try {
        server = connect(row.cwd, () => {}, () => {});
        timer = setTimeout(() => server.close(), 10000);
        await server.request('initialize', { clientInfo: { name: 'live2d_codex', version: '1.0' } });
        server.send({ method: 'initialized' });
        const data = await server.request('thread/read', { threadId: row.threadId, includeTurns: true });
        const turn = data.thread?.turns?.find(item => item.id === row.turnId);
        if (!turn || !['completed', 'failed', 'interrupted'].includes(turn.status)) return;
        row.status = turn.status === 'completed' ? 'completed' : 'failed';
        row.final = bounded(turn.error?.message || turn.items?.findLast(item => item.type === 'agentMessage')?.text || turn.status, 3000);
        publish(row, row.requestKey + '-resolved', row.final);
      } catch { /* The outcome remains unknown until the original turn can be read. */ }
      finally { clearTimeout(timer); server?.close(); }
    })().finally(() => reconciling.delete(row.id));
    reconciling.set(row.id, work);
    return work;
  }
  function execute(args, context, invocationId, runtime) {
    if (stopped) throw new Error('Plugin stopped');
    activate(runtime);
    const owner = context.principalId ?? context.owner ?? scopeKey(context);
    const requestId = context.requestId ?? invocationId;
    const requestKey = createHash('sha256').update(JSON.stringify([scopeKey(context), requestId])).digest('hex');
    const action = args.action ?? 'run';
    const cwd = args.cwd === undefined ? undefined : directory(args.cwd);
    const dirs = host.storage.get('directories') ?? [];
    if (action === 'trust' || action === 'untrust') {
      if (!cwd) throw new Error('An absolute working directory is required');
      host.storage.set('directories', action === 'trust' ? [...new Set([...dirs, cwd])] : dirs.filter(d => d !== cwd));
      return { completed: true, actions: [action], paths: [cwd], final: `${action}: ${cwd}` };
    }
    const candidates = rows.filter(row => row.owner === owner && (!cwd || row.cwd === cwd)
      && (!args.taskId || row.id === args.taskId));
    if (action === 'status') {
      const unresolved = candidates.filter(row => row.status === 'unknown' && row.turnId && row.threadId);
      const view = () => candidates.length === 1 ? summary(candidates[0]) : { tasks: candidates.map(summary) };
      return unresolved.length ? Promise.all(unresolved.map(reconcile)).then(view) : view();
    }
    if (action === 'answer') {
      const row = candidates.find(item => item.approvalId && item.approvalId === args.approvalId);
      const job = row && live.get(row.id);
      if (!job?.answer || row.requestKey === requestKey || job.lastAnswerKey === requestKey || !['accept','decline'].includes(args.decision)) throw new Error('No matching approval from a previous turn');
      const answer = () => job.answer(args.decision, requestKey);
      if (context.observability && job.span) context.observability.withSpan('approval.continue', {
        links: [job.span.context()], attributes: { taskId: row.id },
      }, answer);
      else answer();
      return summary(row);
    }
    const already = rows.find(row => row.owner === owner && row.requests.includes(requestKey));
    if (already) return summary(already);
    if (!['continue', 'run', 'new'].includes(action)) throw new Error('Unknown action');
    if (args.taskId && action !== 'continue') throw new Error('An explicit taskId must use action="continue"');
    imageStats(args.images);
    if (args.taskId && !candidates.length) throw new Error('Unknown task');
    if (action !== 'new' && candidates.length > 1) return { status: 'choose_task', tasks: candidates.map(summary) };
    let row = action === 'new' ? undefined : candidates[0];
    if (action === 'continue' && !row) throw new Error('Unknown task');
    if (row && (action === 'run' || pending(row.status) || row.status === 'unknown')) return summary(row);
    const retryOriginal = action === 'continue' && row.status === 'failed' && beforeTurn(row.phase) && args.task === undefined;
    if (retryOriginal && row.hasImages && !args.images?.length) throw new Error('请重新附上原任务的图片');
    const task = retryOriginal ? row.task : args.task;
    if (typeof task !== 'string' || !task.trim() || task.length > 32000) throw new Error('A non-empty task of at most 32000 characters is required');
    const target = cwd ?? row?.cwd;
    if (!target) throw new Error('An absolute working directory is required');
    requireTrustedDirectory(dirs, target);
    if (!row) {
      row = { id: randomUUID(), cwd: target, owner, requests: [], lane: randomUUID() };
      if (action !== 'new') {
        const legacy = 'thread.' + createHash('sha256').update(scopeKey(context)).digest('hex');
        row.threadId = host.storage.get(legacy);
      }
      rows.push(row);
    }
    row.route ??= runtime.captureReturnRoute?.();
    traces.set(row.id, context.observability);
    row.requestKey = requestKey;
    row.requests.push(requestKey);
    row.task = task.trim();
    row.status = 'queued';
    row.progress = row.final = '';
    row.phase = undefined;
    row.turnId = undefined;
    row.hasImages = Boolean(args.images?.length);
    if (row.hasImages) images.set(row.id, args.images);
    save();
    pump();
    return summary(row);
  }
  return { activate, execute, list(context, taskId) {
    const owner = context.principalId ?? context.owner ?? scopeKey(context);
    return rows.filter(row => row.owner === owner && (!taskId || row.id === taskId)).map(row => ({
      ...summary(row),
      requestCount: row.requests?.length ?? 0,
      source: row.route?.source,
      conversationId: row.route?.conversationId,
    }));
  }, dispose() {
    stopped = true;
    clearTimeout(reportRetry);
    for (const job of live.values()) job.close?.();
  } };
}

let service;
export function activate(host) { service ??= createService(); service.activate(host); process.once('exit', dispose); }
export function dispose() { process.off('exit', dispose); service?.dispose(); service = undefined; }
export const commands = [
  { name: 'codex.tasks', audience: 'core', skill: 'codex', description: '读取当前主人的 Codex 任务状态，不启动任务。', parameters: { type: 'object', properties: { taskId: { type: 'string' } }, additionalProperties: false },
    execute: (args, context) => service?.list(context, args.taskId) ?? [] },
  { name: 'codex.task', skill: 'codex', description: 'Submit a background task, query its status, or continue an existing thread.', instructions, parameters,
  journalExcludedArgs: ['images'], turnImageArgument: 'images', taskIdArgument: 'taskId',
  execute: (...args) => { if (!service) throw new Error('Plugin not active'); return service.execute(...args); } }];
