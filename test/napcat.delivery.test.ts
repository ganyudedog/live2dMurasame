import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CliService } from '../electron/modules/cli/service/CliService';
import { CallStore } from '../electron/modules/cli/infrastructure/CallStore';
import { registerFileRead } from '../electron/modules/cli/infrastructure/commands/registerFileRead';
import { afterEach, expect, it, vi } from 'vitest';
import { receiveTaskReports } from '../src/app/modules/plugin/hosts/ai/taskReports';
import { NapCatClient } from '../plugins/napcat/NapCatClient';
import { DEFAULT_NAPCAT_SETTINGS } from '../plugins/napcat/settings';
import { EMPTY_DIRECTORY } from '../plugins/napcat/directory';
import { MemoryPluginStorage } from '../src/app/modules/plugin/core/storage';
import { ConversationScheduler, type PluginConversationExecutor } from '../src/app/modules/plugin/hosts/ai/ConversationScheduler';
import { createDefaultConversationExecutor } from '../src/app/modules/plugin/hosts/ai/createConversationExecutor';
import { LogService } from '../src/app/shared/logging/LogService';
import { BackendLogService } from '../electron/modules/logging/BackendLogService';
import type { SpanRecord } from '../shared/logging/spanContext.js';
import type { ConfigService } from '../src/app/shared/config/ConfigService';
import type { ConversationChannel, ConversationRequest } from '../plugins/napcat/types';
import { requestStage2LLM } from '../src/app/modules/ai/modules/llm/infrastructure/llmClient';

vi.mock('../src/app/modules/ai/modules/llm/infrastructure/llmClient', () => ({
  requestStage2LLM: vi.fn(async () => ({ rawText: '{"sentences":[{"display_text":"收到"}]}' })),
  requestStructuredLLM: vi.fn(),
}));
const { complete } = vi.hoisted(() => ({ complete: vi.fn() }));
vi.mock('@earendil-works/pi-ai/api/openai-completions', async () => { const { fixtureStream } = await import('./piModelFixture'); return { stream: fixtureStream(complete) }; });
import { fixtureCall, fixtureText } from './piModelFixture';
class Socket {
  static OPEN = 1;
  static current: Socket;
  readyState = 0;
  sent: { action: string; params: Record<string, unknown>; echo: string }[] = [];
  onmessage?: (event: { data: string }) => void;
  onopen?: () => void;
  onclose?: (event: { code: number }) => void;
  readonly url: string;
  constructor(url: string) {
    this.url = url;
    Socket.current = this;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  close() {
    this.readyState = 3;
    this.onclose?.({ code: 1006 });
  }
  receive(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  send(raw: string) {
    this.sent.push(JSON.parse(raw));
  }
  ack(index: number, status: string) {
    this.receive({ echo: this.sent[index].echo, status, retcode: status === 'ok' ? 0 : 100 });
  }
}
const group = (text: string, id = 20) => ({
  post_type: 'message',
  message_type: 'group',
  self_id: 10001,
  user_id: 20002,
  group_id: 30003,
  message_id: id,
  message: [{ type: 'text', data: { text } }],
});
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});
async function setup(storage = new MemoryPluginStorage(), execute?: PluginConversationExecutor) {
  vi.stubGlobal('WebSocket', Socket);
  vi.stubGlobal('window', {
    CliAPI: {
      open: () => 's',
      recordSpan: async (_session: string, span: SpanRecord) => backend.recordSpan(span),
      close: async () => {},
      claim: async () => ({}),
      finish: async () => {},
      reply: async () => {},
      invoke: async (_session: string, r: { command: string }) =>
        r.command === 'commands.list'
          ? [{ name: 'memory.history', audience: 'core', skill: 'memory', description: 'read', parameters: { type: 'object' } }]
          : 'result',
    },
  });
  const log = new LogService({ windowKind: 'pet', startedAt: 0, configSnapshot: null });
  const backend = new BackendLogService();
  const spans: SpanRecord[] = [];
  backend.onSpan = (s) => spans.push(s);
  log.forwardBoundary = (payload) => backend.mirrorRenderer(null, payload);
  const config = {
    activeModelPath: '/fixture',
    globalModelConfig: { apiKey: 'fixture', llmModels: [{ id: 'test-model', efforts: [], probedAt: 1 }] },
  } as unknown as ConfigService;
  const scheduler = new ConversationScheduler(execute ?? createDefaultConversationExecutor(config, log));
  let channel!: ConversationChannel;
  const submissions: ConversationRequest[] = [];
  const confirm = vi.fn();
  const client = new NapCatClient({
    source: 'plugin:live2d.napcat-bridge',
    settings: { ...DEFAULT_NAPCAT_SETTINGS, wakeWords: ['ai'], token: 'test-token' },
    storage,
    directory: EMPTY_DIRECTORY,
    ai: {
      openChannel: (options) => {
        channel = scheduler.openChannel(options);
        const send = channel.sendText.bind(channel);
        vi.spyOn(channel, 'sendText').mockImplementation((r) => {
          submissions.push(r);
          return send(r);
        });
        return channel;
      },
      getModels: () => [],
      subscribe: () => () => {},
    },
    logger: {
      info: vi.fn(),
      warn: (event, data) => log.recordPluginRuntime('qq', 'warn', event, data as Record<string, unknown>),
      error: vi.fn(),
      beginDelivery: (a, p) => log.beginPluginDelivery('qq', a, p),
    },
    onChannel: vi.fn(),
    onStatus: vi.fn(),
    onReminderReceipt: confirm,
  });
  await client.start();
  Socket.current.open();
  return { client, channel, storage, spans, submissions, confirm, scheduler, config, log, socket: Socket.current };
}
function modelTools() {
  complete.mockResolvedValueOnce(fixtureCall('memory_history', {}));
  complete.mockImplementation(async () => {
    const result = await requestStage2LLM({ model: 'fixture' }, { userText: '' });
    return fixtureText(JSON.parse(result.rawText).sentences.map((sentence: { display_text: string }) => sentence.display_text).join('\n'));
  });
}
it('sends a sticker following sentence punctuation as an image, without leaking the label', async () => {
  const { client, socket, storage } = await setup();
  try {
    const url = 'https://example.test/proud.png';
    await storage.set('stickerLabel', { '10001': { '0123456789abcdef': { description: '得意', url } } });
    complete.mockResolvedValueOnce(fixtureText('往后有正经的再唤本座。[得意]'));
    socket.receive(group('AI, 你好'));
    await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
    expect(socket.sent[0].params.message).toEqual([
      { type: 'text', data: { text: '往后有正经的再唤本座。' } },
      { type: 'image', data: { file: url } },
    ]);
    socket.ack(0, 'ok');
  } finally { client.dispose(); }
});

it('identifies the current group member even after a reply addressed to the owner', async () => {
  const { client, socket } = await setup();
  client.updateDirectory({ ...EMPTY_DIRECTORY, ownerUserId: '40004', users: {
    '20002': { userId: '20002', nickname: '社老师', defaultAddress: '社老师', sceneAddresses: {}, relationship: '', description: '' },
  } });
  try {
    complete.mockResolvedValueOnce(fixtureText('主人，查回来了。'));
    socket.receive({ ...group('ai 查一下', 21), user_id: 40004 });
    await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
    expect(JSON.stringify(complete.mock.lastCall?.[0].messages[0].content)).toContain('绑定用户本人');
    socket.ack(0, 'ok');
    complete.mockResolvedValueOnce(fixtureText('社老师，稍等。'));
    socket.receive(group('ai 4.1 pro 似了吗？', 22));
    await vi.waitFor(() => expect(socket.sent).toHaveLength(2));
    const prompt = complete.mock.lastCall?.[0].messages[0].content;
    expect(prompt).toContain('"id":"20002","address":"社老师","isOwner":false');
    expect(prompt).toContain('当前发言人不是绑定主人');
    socket.ack(1, 'ok');
  } finally { await client.dispose(); }
});

it('exports a single admitted QQ turn and sibling command and receipt spans', async () => {
  modelTools();
  const { client, socket, spans, submissions } = await setup();
  try {
    expect(new URL(socket.url).searchParams.get('access_token')).toBe('test-token');
    socket.receive(group('airplane'));
    await tick();
    expect(submissions).toHaveLength(0);
    expect(spans).toHaveLength(0);
    socket.receive(group('AI, 查询配置'));
    socket.receive(group('AI, 查询配置'));
    await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
    expect(submissions).toHaveLength(1);
    expect(socket.sent[0]).toMatchObject({
      action: 'send_group_msg',
      params: { group_id: '30003', message: [{ type: 'text', data: { text: '收到' } }] },
    });
    expect(spans.filter(s => s.name === 'plugin.conversation')).toHaveLength(1);
    expect(spans.filter(s => s.name === 'agent.tool')).toHaveLength(1);
    expect(spans.filter(s => s.name === 'agent.parent')).toHaveLength(2);
    const root = spans.find((s) => s.name === 'plugin.conversation')!;
    expect(root.parentSpanId).toBeUndefined();
    const parent = { traceId: root.traceId, parentSpanId: root.spanId };
    expect(spans.find((s) => s.name === 'agent.tool')).toMatchObject(parent);
    socket.receive({ status: 'ok', echo: 'different' });
    await tick();
    const generations = spans.filter(s => s.name === 'llm.generation');
    expect(generations).toHaveLength(2);
    expect(generations[1].events?.[0].attributes?.output).toBe('收到');
    expect(spans.filter(s => s.name === 'conversation.turn')).toMatchObject([{
      ...parent, events: [{ name: 'call.body', attributes: { input: submissions[0].text, output: '收到' } }],
    }]);
    expect(spans.filter(s => s.events?.some(e => e.name === 'call.body'))).toHaveLength(3);
    expect(spans).toHaveLength(7);
    socket.ack(0, 'ok');
    await tick();
    expect(spans.at(-1)).toMatchObject({
      ...parent,
      name: 'plugin.runtime',
      status: 'ok',
      attributes: { action: 'send_group_msg' },
    });
    socket.receive(group('AI, 查询配置'));
    await tick();
    expect(submissions).toHaveLength(1);
    expect(spans).toHaveLength(8);
  } finally {
    client.dispose();
  }
});
it('does not change or repeat the QQ reply when the telemetry handoff fails', async () => {
  modelTools();
  const { client, log, socket, submissions } = await setup();
  try {
    log.forwardBoundary = () => { throw Error('collector offline'); };
    socket.receive(group('AI, 查询配置'));
    await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
    expect(socket.sent[0]).toMatchObject({ params: { message: [{ type: 'text', data: { text: '收到' } }] } });
    socket.ack(0, 'ok');
    await tick();
    expect(submissions).toHaveLength(1);
    expect(socket.sent).toHaveLength(1);
  } finally { await client.dispose(); }
});
it('maps a quoted QQ receipt to its archived request even when get_msg fails', async () => {
  const { client, socket, submissions } = await setup(undefined, async (_options, _request, turn) => {
    turn.emit({ status: 'done', text: '请确认' });
  });
  try {
    socket.receive(group('ai 请开始'));
    await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
    socket.receive({ echo: socket.sent[0].echo, status: 'ok', retcode: 0, data: { message_id: -73 } });
    await tick();
    const event = group('ai 同意', 22);
    socket.receive({ ...event, message: [{ type: 'reply', data: { id: -73 } }, ...event.message] });
    await vi.waitFor(() => expect(socket.sent[1]?.action).toBe('get_msg'));
    socket.ack(1, 'failed');
    await vi.waitFor(() => expect(submissions[1]?.replyToRequestId).toBe(submissions[0].requestId));
  } finally { await client.dispose(); }
});

it.each([
  ['completed', '是。\n核对完成。'], ['failed', '原线程已被占用，本次任务未启动。'],
])('returns the %s result through the original QQ route and remembers its receipt after reload', async (status, detail) => {
  const { client, scheduler, log, socket, submissions, storage } = await setup(undefined, async (_options, _request, turn) => {
    if (_request.requestId?.startsWith('task:')) turn.emit({ status: 'done', text: `已核对任务状态：${status}。${status === 'completed' ? '[得意]' : ''}` });
    else turn.emit({ status: 'done', text: '任务已受理' });
  });
  const results = new Map<string, unknown>();
  let changed: ((key: string) => void) | undefined;
  const api = {
    get: async (_scope: string, key: string) => results.get(key),
    set: async (_scope: string, key: string, value: unknown) => { results.set(key, value); },
    onChanged: (_scope: string, listener: (key: string) => void) => { changed = listener; return () => { changed = undefined; }; },
  };
  vi.stubGlobal('window', { ...window, PluginStorageAPI: api });
  const desktop = { submitInboxItem: vi.fn(), onTextResponse: vi.fn(() => () => {}) };
  let stop = () => {};
  try {
    const url = 'https://example.test/proud.png';
    await storage.set('stickerLabel', { '10001': { '0123456789abcdef': { description: '得意', url } } });
    socket.receive(group('ai 请开始'));
    await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
    socket.ack(0, 'ok');
    const report = { id: 'report1', taskId: 'task1', status, detail,
      source: 'plugin:live2d.napcat-bridge', channelKey: 'qq', requestId: submissions[0].requestId, conversationId: 'qq:group:30003' };
    results.set('reports', [report, report]);
    const generations = vi.mocked(requestStage2LLM);
    generations.mockClear();
    results.set('text.report1', '旧生成文本：请补充审批人');
    stop = receiveTaskReports(scheduler, desktop, log);
    await vi.waitFor(() => expect(socket.sent).toHaveLength(2));
    const answer = `已核对任务状态：${status}。`;
    expect(socket.sent[1]).toMatchObject({ action: 'send_group_msg', params: { group_id: '30003',
      message: [{ type: 'text', data: { text: answer } },
        ...(status === 'completed' ? [{ type: 'image', data: { file: url } }] : [])] } });
    socket.receive({ echo: socket.sent[1].echo, status: 'ok', retcode: 0, data: { message_id: 987 } });
    await tick();
    changed?.('reports');
    await vi.waitFor(() => expect(results.get('accepted.report1')).toEqual({ accepted: true, receiptId: '987' }));
    stop();
    stop = receiveTaskReports(scheduler, desktop, log);
    await tick();
    expect(socket.sent).toHaveLength(2);
    expect(desktop.submitInboxItem).not.toHaveBeenCalled();
    expect(generations).not.toHaveBeenCalled();
  } finally { stop(); await client.dispose(); }
});

it('preserves a completed core query when the following parent generation fails', async () => {
  complete.mockResolvedValueOnce(fixtureCall('memory_history', {})).mockRejectedValueOnce(new Error('model fixture failure'));
  const { client, socket, spans } = await setup();
  try {
    socket.receive(group('AI, 查询配置'));
    await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
    expect(JSON.stringify(socket.sent[0].params)).toContain('处理失败');
    expect(spans.filter(s => s.name === 'agent.tool')).toHaveLength(1);
    expect(complete).toHaveBeenCalledTimes(2);
    socket.ack(0, 'ok');
  } finally { await client.dispose(); }
});

it.each(['rejected', 'error', 'cancelled', 'empty', 'outbox write failure'] as const)(
  'admits a redelivered message after %s and deduplicates its queued reply',
  async (failure) => {
    let first = true;
    const { client, channel, socket, storage } = await setup(undefined, async (_options, _request, turn) => {
      if (first && (failure === 'error' || failure === 'cancelled')) {
        turn.emit({ status: failure, text: '' });
      } else {
        turn.emit({ status: 'done', text: first && failure === 'empty' ? ' ' : '收到' });
      }
    });
    const event = group('ai hi');
    const seen = 'onebot.seen.10001.qq.group.30003.20';
    try {
      if (failure === 'rejected') {
        vi.mocked(channel.sendText).mockReturnValueOnce({
          requestId: '10001:qq:group:30003:20', accepted: false, reason: 'queue-full',
        });
      }
      if (failure === 'outbox write failure') {
        const set = storage.set.bind(storage);
        vi.spyOn(storage, 'set').mockImplementation(async (key, value) => {
          if (first && key === 'onebot.outbox') throw new Error('disk full');
          await set(key, value);
        });
      }
      socket.receive(event);
      await tick();
      expect(channel.sendText).toHaveBeenCalledTimes(1);
      expect(await storage.get(seen)).toBeUndefined();
      expect(await storage.get('onebot.outbox', [])).toEqual([]);
      expect(socket.sent).toHaveLength(0);

      first = false;
      socket.receive(event);
      await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
      expect(socket.sent[0].action).toBe('send_group_msg');
      socket.receive(event);
      await tick();
      expect(channel.sendText).toHaveBeenCalledTimes(2);
      socket.ack(0, 'ok');
      await vi.waitFor(async () => expect(await storage.get(seen)).toBe(true));
      expect(await storage.get('onebot.outbox')).toEqual([]);
    } finally {
      await client.dispose();
    }
  },
);
it('persists failed and disconnected sends, resumes once, and confirms reminders on an independent trace', async () => {
  modelTools();
  const first = await setup();
  first.socket.receive(group('ai hi'));
  await vi.waitFor(() => expect(first.socket.sent).toHaveLength(1));
  first.socket.ack(0, 'failed');
  await tick();
  expect(first.spans.at(-1)).toMatchObject({ status: 'error' });
  await first.client.sendReminder('到点', 'reminder-1', 'qq:user:20002');
  await vi.waitFor(() => expect(first.socket.sent).toHaveLength(2));
  first.socket.close();
  await tick();
  expect(first.confirm).not.toHaveBeenCalled();
  expect(first.spans.filter((s) => s.attributes?.event === 'websocket.closed')).toHaveLength(1);
  expect(first.spans.find((s) => s.attributes?.event === 'websocket.closed')?.parentSpanId).toBeUndefined();
  await vi.waitFor(() => expect(Socket.current).not.toBe(first.socket), { timeout: 2500 });
  const reconnected = Socket.current;
  reconnected.open();
  expect(reconnected.sent.map((s) => s.action)).toEqual(['send_group_msg', 'send_private_msg']);
  reconnected.ack(0, 'ok');
  reconnected.ack(1, 'failed');
  await tick();
  expect(first.confirm).not.toHaveBeenCalled();
  first.client.dispose();
  const next = await setup(first.storage);
  try {
    expect(next.socket.sent.map((s) => s.action)).toEqual(['send_private_msg']);
    next.socket.ack(0, 'ok');
    await tick();
    expect(next.confirm).toHaveBeenCalledExactlyOnceWith('reminder-1');
    expect(next.spans).toHaveLength(1);
    expect(next.spans[0].parentSpanId).toBeUndefined();
    expect(next.spans[0].traceId).not.toBe(
      first.spans.find((s) => s.name === 'plugin.conversation')?.traceId,
    );
    next.socket.receive(group('ai hi'));
    await tick();
    expect(next.submissions).toHaveLength(0);
    expect(await next.storage.get('onebot.outbox')).toEqual([]);
  } finally {
    next.client.dispose();
  }
});
it.each(['base64', 'url', 'stream'])('delivers a QQ document from %s through the host and core to the originating group', async mode => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-document-'));
  const { client, socket, submissions } = await setup();
  try {
    const cli = new CliService(new CallStore(path.join(root, 'calls.json')));
    registerFileRead(cli, () => ({ roots: [], denied: [] }), path.join(root, 'uploads'));
    const invoke = vi.fn(async (_id: string, request: unknown) => cli.invoke(request, {
      source: 'plugin:live2d.napcat-bridge', local: false, owner: 'member', conversationId: 'qq:group:30003',
    }));
    vi.stubGlobal('window', { ...window, CliAPI: { ...window.CliAPI, invoke } });
    const body = '蓝桥编号8934';
    const url = 'https://files.qq.com/fixture';
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body)));
    complete.mockImplementationOnce(({ messages }) => {
      const prompt = JSON.stringify(messages);
      expect(prompt).toContain('【文件内容】');
      expect(prompt).not.toContain('secret.txt');
      const id = prompt.match(/蓝桥编号(\d+)/)?.[1];
      return fixtureText(JSON.stringify({ sentences: [{ display_text: '编号为' + id }] }));
    });
    const event = group('ai 编号是多少', 987);
    socket.receive({ ...event, message: [...event.message, { type: 'file', data: { file_id: 'doc', file: 'secret.txt' } }] });
    await vi.waitFor(() => expect(socket.sent[0]?.action).toBe('get_file'));
    socket.receive({ echo: socket.sent[0].echo, status: 'ok', retcode: 0,
      data: mode === 'stream' ? { url: '/container/secret.txt' } : mode === 'url' ? { url } : { base64: Buffer.from(body).toString('base64') } });
    if (mode === 'stream') {
      await vi.waitFor(() => expect(socket.sent[1]?.action).toBe('download_file_stream'));
      const reply = (data: object) => socket.receive({ echo: socket.sent[1].echo, status: 'ok', retcode: 0, data });
      const bytes = Buffer.from(body);
      reply({ data_type: 'file_info', file_size: bytes.length });
      [bytes.subarray(0, 2), bytes.subarray(2)].forEach((chunk, index) => {
        reply({ data_type: 'file_chunk', index, size: chunk.length, data: chunk.toString('base64') });
      });
      reply({ data_type: 'file_complete', total_chunks: 2, total_bytes: bytes.length });
    }
    const sendIndex = mode === 'stream' ? 2 : 1;
    await vi.waitFor(() => expect(socket.sent[sendIndex]?.action).toBe('send_group_msg'));
    expect(submissions).toHaveLength(1);
    expect(invoke).toHaveBeenCalledWith('s', expect.objectContaining({ command: 'files.read' }));
    expect(String(socket.sent[sendIndex].params.group_id)).toBe('30003');
    expect(JSON.stringify(socket.sent[sendIndex].params.message)).toContain('编号为8934');
    socket.ack(sendIndex, 'ok');
  } finally {
    await client.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('reports a failed DOCX conversion through the parent to the original QQ group', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-invalid-doc-'));
  const { client, socket } = await setup();
  try {
    const cli = new CliService(new CallStore(path.join(root, 'calls.json')));
    const uploads = path.join(root, 'uploads');
    registerFileRead(cli, () => ({ roots: [], denied: [] }), uploads);
    const invoke = async (_id: string, input: unknown) => cli.invoke(input, {
      source: 'plugin:live2d.napcat-bridge', local: false, owner: 'member', conversationId: 'qq:group:30003',
    });
    vi.stubGlobal('window', { ...window, CliAPI: { ...window.CliAPI, invoke } });
    complete.mockImplementationOnce(({ messages }) => {
      const prompt = JSON.stringify(messages);
      expect(prompt).toContain('读取失败（conversion）');
      expect(prompt.toLowerCase()).not.toContain('failed.docx');
      expect(fs.readdirSync(uploads)).toEqual([]);
      return fixtureText('这份文档没能读取，请重新上传。');
    });
    const event = group('ai 请读一下 FAILED.DOCX', 988);
    socket.receive({ ...event, message: [...event.message, { type: 'file', data: { file: 'failed.docx', base64: 'AQID' } }] });
    await vi.waitFor(() => expect(socket.sent[0]?.action).toBe('send_group_msg'));
    expect(String(socket.sent[0].params.group_id)).toBe('30003');
    expect(JSON.stringify(socket.sent[0].params.message)).toContain('这份文档没能读取');
    socket.ack(0, 'ok');
  } finally {
    await client.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it.each(['private', 'quote', 'unavailable'])('forwards QQ file content or download failure through the inbox: %s', async mode => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-transfer-'));
  const { client, socket } = await setup();
  try {
    const cli = new CliService(new CallStore(path.join(root, 'calls.json')));
    registerFileRead(cli, () => ({ roots: [], denied: [] }), path.join(root, 'uploads'));
    const invoke = async (_session: string, request: unknown) => cli.invoke(request, {
      local: false, owner: 'member', source: 'plugin:live2d.napcat-bridge', conversationId: 'fixture',
    });
    vi.stubGlobal('window', { ...window, CliAPI: { ...window.CliAPI, invoke } });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('发票编号4738')));
    const expected = mode === 'unavailable' ? '无法下载文件' : '发票号码为4738';
    complete.mockImplementationOnce(({ messages }) => {
      const prompt = JSON.stringify(messages);
      expect(prompt).toContain('【文件内容】');
      expect(prompt).not.toContain('invoice.txt');
      expect(prompt).not.toContain('读取失败（empty）');
      expect(prompt).toContain(mode === 'unavailable' ? '读取失败（io）' : '发票编号4738');
      if (mode === 'quote') expect(prompt).toContain('已取得');
      return fixtureText(expected);
    });
    client.updateDirectory({ ...EMPTY_DIRECTORY, allowedPrivateUsers: ['20002'] });
    const file = { type: 'file', data: { file_id: 'ref-id', file: 'invoice.txt', busid: 102 } };
    const event = group('ai 现在能看了吗', 996);
    socket.receive(mode === 'quote' ? { ...event, message: [{ type: 'reply', data: { id: '22' } }, ...event.message] }
      : { ...event, message_type: 'private', message: [file] });
    let index = 0;
    const answer = async (action: string, data: unknown) => {
      await vi.waitFor(() => expect(socket.sent[index]?.action).toBe(action));
      socket.receive({ echo: socket.sent[index++].echo, status: 'ok', retcode: 0, data });
    };
    if (mode === 'quote') await answer('get_msg', { sender: { user_id: 40004 }, message: [file] });
    await answer('get_file', { file: '/remote/invoice.txt', file_name: 'invoice.txt' });
    await answer(mode === 'quote' ? 'get_group_file_url' : 'get_private_file_url',
      mode === 'unavailable' ? {} : { url: 'https://files.qq.com/file' });
    await vi.waitFor(() => expect(socket.sent[index]?.action).toBe(mode === 'quote' ? 'send_group_msg' : 'send_private_msg'));
    expect(JSON.stringify(socket.sent[index].params.message)).toContain(expected);
    socket.ack(index, 'ok');
  } finally {
    await client.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('downloads QQ CDN images without the renderer referrer', async () => {
  const { client, socket, submissions } = await setup(undefined, async (_options, _request, turn) => {
    turn.emit({ status: 'done', text: '收到' });
  });
  const url = 'https://multimedia.nt.qq.com.cn/download?fileid=test&rkey=fixture';
  const download = vi.fn(async (_url: URL, init: RequestInit) => init.referrerPolicy === 'no-referrer'
    ? new Response(Uint8Array.of(137, 80, 78, 71), { headers: { 'Content-Type': 'image/png' } })
    : Response.json({ retmsg: 'invalid url' }, { status: 400 }));
  vi.stubGlobal('fetch', download);
  try {
    const event = group('ai 看图');
    socket.receive({ ...event, message: [...event.message, { type: 'image', data: { url } }] });
    await vi.waitFor(() => expect(submissions[0]?.images).toEqual(['data:image/png;base64,iVBORw==']));
    expect(download).toHaveBeenCalledWith(new URL(url), expect.objectContaining({ credentials: 'omit' }));
    await vi.waitFor(() => expect(socket.sent[0]?.action).toBe('send_group_msg'));
    socket.ack(0, 'ok');
  } finally { await client.dispose(); }
});
it('resolves only image segments of the admitted QQ message and rejects an oversized album as a whole', async () => {
  const { client, socket, submissions } = await setup(undefined, async (_options, _request, turn) => {
    turn.emit({ status: 'done', text: '收到' });
  });
  const image = { type: 'image', data: { file: 'image-id' } };
  const event = group('ai 看图');
  try {
    socket.receive({ ...event, message: [...event.message, image] });
    await vi.waitFor(() => expect(socket.sent[0]?.action).toBe('get_image'));
    const bytes = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
    socket.receive({ echo: socket.sent[0].echo, status: 'ok', data: { base64: bytes } });
    await vi.waitFor(() => expect(socket.sent[1]?.action).toBe('send_group_msg'));
    expect(submissions[0].images).toEqual([`data:image/png;base64,${bytes}`]);
    expect(submissions[0].text).not.toContain('base64');
    socket.ack(1, 'ok');
    socket.receive({ ...event, message_id: 21, message: [...event.message, ...Array(5).fill(image)] });
    await vi.waitFor(() => expect(socket.sent[2]?.action).toBe('send_group_msg'));
    expect(submissions).toHaveLength(1);
    socket.ack(2, 'ok');
  } finally { await client.dispose(); }
});
it('retains a reply generated while the socket is disconnected', async () => {
  modelTools();
  const { client, socket, storage } = await setup();
  let finish!: () => void;
  vi.mocked(requestStage2LLM).mockImplementationOnce(async () => {
    await new Promise<void>((r) => {
      finish = r;
    });
    return { rawText: '{"sentences":[{"display_text":"later"}]}', usedModel: 'test' };
  });
  try {
    socket.receive(group('ai hi'));
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    socket.close();
    finish();
    await vi.waitFor(async () => expect(await storage.get('onebot.outbox')).toHaveLength(1));
    expect(socket.sent).toHaveLength(0);
  } finally {
    client.dispose();
  }
});

it('restores a previously submitted reminder through the actual host and leaves other plugin records alone', async () => {
  const { ReminderRuntime, reminderStorageKey } = await import(
    '../src/app/modules/ai/modules/reminders/ReminderRuntime'
  );
  const { PluginRuntime } = await import('../src/app/modules/plugin/core/PluginRuntime');
  const { napCatPlugin } = await import('../plugins/napcat/NapCatPlugin');
  const values = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  });
  vi.stubGlobal('WebSocket', Socket);
  const legacy = {
    id: 'old-reminder',
    dueAt: 1,
    sentence: '原来的提醒',
    submittedAt: 2,
    channel: {
      kind: 'channel',
      channelId: 'old-channel',
      source: `plugin:${napCatPlugin.manifest.id}`,
      conversationId: 'qq:user:20002',
    },
  };
  values.set(
    reminderStorageKey,
    JSON.stringify([
      legacy,
      { ...legacy, id: 'other-reminder', channel: { ...legacy.channel, source: 'plugin:live2d.astrbot-bridge' } },
    ]),
  );
  const reminders = new ReminderRuntime({ desktopDeliver: async () => {} });
  const scheduler = new ConversationScheduler(async () => {});
  const runtime = new PluginRuntime({
    windowKind: 'pet',
    hosts: {
      ai: { openChannel: (o) => scheduler.openChannel(o), getModels: () => [], subscribe: () => () => {} },
      reminders: {
        registerChannel: (id, f) => reminders.registerChannel(id, f),
        retryDue: () => reminders.retryDue(),
        add: vi.fn(),
        pendingChannels: (source = '') => reminders.pendingChannels(source),
        confirmDelivery: (id, delivered, source = '') => reminders.confirmDelivery(id, delivered, source),
      },
    },
  });
  runtime.registerPlugin(napCatPlugin);
  try {
    await runtime.activatePlugin(napCatPlugin.manifest.id);
    Socket.current.open();
    expect(Socket.current.sent.map((s) => s.action)).toEqual(['send_private_msg']);
    Socket.current.ack(0, 'failed');
    await tick();
    expect(JSON.parse(values.get(reminderStorageKey)!)).toHaveLength(2);
    await runtime.stopPlugin(napCatPlugin.manifest.id);
    expect(Socket.current.readyState).toBe(3);
    await runtime.activatePlugin(napCatPlugin.manifest.id);
    Socket.current.open();
    expect(Socket.current.sent).toHaveLength(1);
    Socket.current.ack(0, 'ok');
    await vi.waitFor(() =>
      expect(JSON.parse(values.get(reminderStorageKey)!).map((r: { id: string }) => r.id)).toEqual([
        'other-reminder',
      ]),
    );
    await runtime.stopPlugin(napCatPlugin.manifest.id);
    await runtime.activatePlugin(napCatPlugin.manifest.id);
    Socket.current.open();
    expect(Socket.current.sent).toHaveLength(0);
  } finally {
    await runtime.dispose();
    reminders.dispose();
    scheduler.dispose();
  }
});
it('admits an allowlisted private sender, resolves a quote and sends labelled media in the same QQ message', async () => {
  modelTools();
  const { client, channel, socket, storage, submissions, spans } = await setup();
  const responses = vi.fn();
  channel.onResponse(responses);
  try {
    const event = {
      ...group(''),
      message_type: 'private',
      message: [
        { type: 'reply', data: { id: -11 } },
        { type: 'text', data: { text: '请看' } },
        { type: 'face', data: { id: 123 } },
      ],
    };
    socket.receive(event);
    await tick();
    expect(socket.sent).toHaveLength(0);
    expect(spans).toHaveLength(0);
    client.updateDirectory({ ...EMPTY_DIRECTORY, allowedPrivateUsers: ['20002'] });
    await storage.set('stickerLabel', {
      '10001': { '0123456789abcdef': { description: '挥手', url: 'https://example.test/wave.png' } },
    });
    vi.mocked(requestStage2LLM).mockImplementationOnce(async () => {
      expect(socket.sent.map(frame => frame.action)).toEqual(['get_msg', 'get_image']);
      return { rawText: JSON.stringify({ sentences: [{ display_text: '你好' }, { display_text: '再见[挥手]' }] }), usedModel: 'fixture' };
    });
    socket.receive(event);
    await vi.waitFor(() => expect(socket.sent[0]?.action).toBe('get_msg'));
    socket.receive({
      echo: socket.sent[0].echo,
      status: 'ok',
      data: { sender: { user_id: 40004 }, message: [{ type: 'text', data: { text: '原文' } }, { type: 'image', data: { file: 'quoted-image' } }] },
    });
    await vi.waitFor(() => expect(socket.sent[1]).toMatchObject({ action: 'get_image', params: { file: 'quoted-image' } }));
    const bytes = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
    socket.receive({ echo: socket.sent[1].echo, status: 'ok', data: { base64: bytes } });
    await vi.waitFor(() => expect(socket.sent).toHaveLength(3));
    expect(complete.mock.lastCall?.[0].messages.find((message: { role: string; content: unknown }) => message.role === 'user' && Array.isArray(message.content)).content).toContainEqual({
      type: 'image', mimeType: 'image/png', data: bytes,
    });
    expect(responses.mock.calls.map(([r]) => [r.status, r.text])).toEqual([
      ['streaming', '你好'], ['streaming', '你好\n再见[挥手]'], ['done', '你好\n再见[挥手]'],
    ]);
    expect(submissions[0]).toMatchObject({
      sender: { id: '20002' },
      isOwner: false,
      memoryArchive: { scope: 'private', id: '20002' },
    });
    expect(submissions[0].text).toContain('请看[表情 123]');
    expect(submissions[0].text).toContain('原文');
    expect(submissions[0].systemPrompt).toContain('挥手');
    expect(socket.sent[2]).toMatchObject({
      action: 'send_private_msg',
      params: {
        user_id: '20002',
        message: [
          { type: 'text', data: { text: '你好\n再见' } },
          { type: 'image', data: { file: 'https://example.test/wave.png' } },
        ],
      },
    });
    socket.ack(2, 'ok');
    await vi.waitFor(() => expect(spans).toContainEqual(expect.objectContaining({ name: 'plugin.runtime', status: 'ok' })));
  } finally {
    await client.dispose();
  }
});

const dueTask = {
  id: 'reminder-task',
  dueAt: 1,
  sentence: '',
  task: '写一份早报',
  channel: {
    kind: 'channel' as const,
    channelId: 'qq',
    source: 'plugin:live2d.napcat-bridge',
    conversationId: 'qq:group:30003',
  },
};

it('does not start a due task while a QQ turn is already admitted', async () => {
  let release!: () => void;
  const { client, socket, submissions } = await setup(undefined, async (_options, _request, turn) => {
    await new Promise<void>((resolve) => { release = resolve; });
    turn.emit({ status: 'done', text: '收到' });
  });
  try {
    socket.receive(group('ai hi'));
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    const started = submissions.length;
    await expect(client.deliverReminder(dueTask)).resolves.toBe(false);
    expect(submissions).toHaveLength(started);
    expect(submissions.some((item) => item.text === dueTask.task)).toBe(false);
    release();
    await vi.waitFor(() => expect(socket.sent.length).toBeGreaterThan(0));
  } finally {
    await client.dispose();
  }
});

it('generates a due task on the open channel and then delivers that reply', async () => {
  let release!: () => void;
  const { client, socket, submissions } = await setup(undefined, async (_options, request, turn) => {
    if (request.text !== dueTask.task) {
      turn.emit({ status: 'done', text: '收到' });
      return;
    }
    expect(request.systemPrompt).toContain('QQ');
    await new Promise<void>((resolve) => {
      release = () => {
        turn.emit({ status: 'done', text: '今天先出门', speakText: '出门' });
        resolve();
      };
    });
  });
  try {
    const pending = client.deliverReminder(dueTask);
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    expect(submissions.some((item) => item.text === dueTask.task)).toBe(true);
    await expect(client.sendReminder('另一条', 'reminder-other', dueTask.channel.conversationId)).resolves.toBe(false);
    release();
    await expect(pending).resolves.toEqual({ sentence: '今天先出门', speakText: '出门' });
    await vi.waitFor(() => expect(socket.sent).toContainEqual(expect.objectContaining({
      action: 'send_group_msg',
      params: { group_id: '30003', message: [{ type: 'text', data: { text: '今天先出门' } }] },
    })));
    expect(socket.sent.some((item) => JSON.stringify(item.params).includes(dueTask.task))).toBe(false);
  } finally {
    await client.dispose();
  }
});
