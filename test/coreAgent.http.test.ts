import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCoreAgent } from '../src/app/modules/ai/modules/llm/application/coreAgent';
import { PiConversation } from '../src/app/modules/ai/modules/llm/infrastructure/PiConversation';
import { parseStage2Reply } from '../src/app/modules/ai/modules/llm/domain/replyParser';
import type { CommandSession } from '../shared/cli/contracts';

const releases: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(releases.splice(0).map(release => release())); vi.unstubAllGlobals(); });
type Body = { stream: boolean; response_format?: unknown; tools?: Array<{ function: { name: string; description?: string } }>;
  messages: Array<{ role: string; content: unknown; tool_call_id?: string; tool_calls?: Array<{ id: string }> }>; model: string };
const send = (res: ServerResponse, content: string) => res.write(`data: ${JSON.stringify({ id: 'fixture', choices: [{ index: 0, delta: { content } }] })}\n\n`);
const toolReplies = new WeakSet<ServerResponse>();
const call = (res: ServerResponse, name: string, args: unknown, id = name) => { toolReplies.add(res); return res.write(`data: ${JSON.stringify({ id: 'fixture', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }] })}\n\n`); };
const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; };
async function endpoint(handler: (body: Body, res: ServerResponse, index: number) => Promise<void> | void) {
  const bodies: Body[] = [];
  const errors: unknown[] = [];
  const server = createServer(async (req, res) => {
    try {
      let source = '';
      for await (const chunk of req) source += String(chunk);
      const body = JSON.parse(source) as Body;
      const index = bodies.push(body) - 1;
      res.writeHead(200, { 'content-type': body.stream ? 'text/event-stream' : 'application/json' });
      await handler(body, res, index);
      if (res.writableEnded) return;
      if (!toolReplies.has(res)) res.write(`data: ${JSON.stringify({ id: 'fixture', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
      res.end('data: [DONE]\n\n');
    } catch (error) { errors.push(error); res.destroy(error as Error); }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  releases.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return { config: { apiKey: 'fixture', model: 'deepseek-flash', baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` }, bodies, errors };
}
const definitions = [
  { name: 'web.search', audience: 'skill', skill: 'web', description: '实时网络搜索', parameters: { type: 'object', properties: { query: { type: 'string' } } } },
  { name: 'memory.history', audience: 'core', skill: 'memory', description: 'history', parameters: { type: 'object', properties: {} } },
  { name: 'codex.tasks', audience: 'core', skill: 'codex', description: 'task list', parameters: { type: 'object', properties: { taskId: { type: 'string' } } } },
];
const session = (catalog = definitions): CommandSession => ({
  invoke: vi.fn(async request => request.command === 'commands.list' ? catalog : { result: '已查询事实', taskId: 'existing-task' }),
  close: vi.fn(async () => {}), claim: vi.fn(async () => ({})), finish: vi.fn(async () => {}), reply: vi.fn(async () => {}), compact: vi.fn(async () => true),
});

describe('Pi core HTTP tool calls and parent replies', () => {
  it('keeps bracketed text intact across streaming chunks and sentence boundaries', async () => {
    const http = await endpoint((_body, res) => {
      send(res, '第一句。往后有正经的再唤本座。[');
      send(res, '得意]');
    });
    const conversation = new PiConversation(crypto.randomUUID());
    try {
      const result = await runCoreAgent({ conversation, config: http.config, text: '你好', requestId: 'brackets',
        openSession: async () => session(), deliver: vi.fn() });
      expect(parseStage2Reply(result.rawText).display_text).toBe('第一句。\n往后有正经的再唤本座。[得意]');
    } finally { conversation.dispose(); }
  });

  it('segments plain text locally without another request', async () => {
    const delta = vi.fn();
    const http = await endpoint((body, res) => {
      expect(body.response_format).toBeUndefined();
      expect(body.tools?.map(tool => tool.function.name)).toEqual(['memory_history', 'codex_tasks', 'delegate_skill']);
      expect(JSON.stringify(body.messages)).not.toContain('首次回复也必须');
      const prompt = String(body.messages[0].content);
      expect(prompt.match(/\[本轮输出协议\]/g)).toHaveLength(1);
      expect(prompt.match(/当前群聊场景/g)).toHaveLength(1);
      expect(prompt).not.toContain('[当前关系]');
      expect(prompt).toContain('原生工具调用');
      send(res, '第一段');
      expect(delta).not.toHaveBeenCalled();
      send(res, '，第二段。');
    });
    const conversation = new PiConversation(crypto.randomUUID());
    const recordSpan = vi.fn<NonNullable<CommandSession['recordSpan']>>(async () => {});
    const parent = { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) };
    const result = await runCoreAgent({ conversation, config: http.config, text: '你好', requestId: 'plain',
      parent, openSession: async () => ({ ...session(), recordSpan }), deliver: vi.fn(), reply: { userText: '你好', systemPrompt: '当前群聊场景', speechEnabled: false, onStreamDelta: delta } });
    const generations = recordSpan.mock.calls.map(([span]) => span).filter(span => span.name === 'llm.generation');
    expect(generations).toHaveLength(1);
    expect(generations[0].parentSpanId).toBe(parent.spanId);
    expect(generations[0].events?.[0].attributes?.output).toBe('第一段，第二段。');
    expect(JSON.parse(String(generations[0].events?.[0].attributes?.input))).toEqual(http.bodies[0].messages);
    expect(parseStage2Reply(result.rawText).display_text).toBe('第一段，第二段。');
    expect(delta).toHaveBeenCalledOnce();
    expect(http.errors).toEqual([]);
    conversation.dispose();
  });
  it('uses the parent reply after a query for speech and actions, ignoring tool-turn text', async () => {
    const http = await endpoint((body, res, index) => {
      expect(body.response_format).toBeUndefined();
      expect(body.stream).toBe(true);
      if (index === 0) {
        send(res, '工具执行前的内部说明');
        call(res, 'memory_history', {});
        return;
      }
      expect(JSON.stringify(body.messages)).toContain('已查询事实');
      expect(JSON.stringify(body.messages)).toContain('日语');
      expect(JSON.stringify(body.messages)).toContain('shy');
      send(res, '{"sentences":[{"speak_text":"こんにちは。","display_text":"你好。","action_intent":{"action_id":["shy"]}},');
      send(res, '{"speak_text":"水を飲んでね。","display_text":"喝水吧。"}]}');
    });
    const conversation = new PiConversation(crypto.randomUUID());
    const result = await runCoreAgent({ conversation, config: http.config, requestId: 'speech-actions', text: '你好',
      openSession: async () => session(), deliver: vi.fn(), reply: { userText: '你好', speechEnabled: true, speakLang: 'all_ja', displayLang: 'zh',
        actionCapability: { actions: [{ id: 'shy', label: '害羞', category: 'emotion' }] } } });
    expect(JSON.parse(result.rawText).sentences).toEqual([
      { display_text: '你好。', speak_text: 'こんにちは。', action_intent: { action_id: ['shy'] } },
      { display_text: '喝水吧。', speak_text: '水を飲んでね。' },
    ]);
    expect(http.bodies).toHaveLength(2);
    expect(http.errors).toEqual([]);
    conversation.dispose();
  });

  it.each([true, false])('keeps valid sentences and drops unknown actions in one request with speech=%s', async speechEnabled => {
    const http = await endpoint((body, res) => {
      expect(body.stream).toBe(true);
      send(res, JSON.stringify({ sentences: [
        { display_text: '已核对。', speak_text: '確認したよ。', action_intent: { action_id: ['unknown'] } },
        { display_text: '好啦。', action_intent: { action_id: ['wave'] } },
      ] }));
    });
    const conversation = new PiConversation(crypto.randomUUID());
    const options = { conversation, config: http.config, text: '核对', requestId: 'direct', openSession: async () => session(), deliver: vi.fn(),
      reply: { userText: '核对', speechEnabled, speakLang: 'all_ja' as const, actionCapability: { actions: [{ id: 'wave', label: '挥手', category: 'emotion' as const }] } } };
    const result = await runCoreAgent(options);
    expect(JSON.parse(result.rawText).sentences).toEqual([
      { display_text: '已核对。', ...(speechEnabled ? { speak_text: '確認したよ。' } : {}) },
      { display_text: '好啦。', action_intent: { action_id: ['wave'] } },
    ]);
    expect((await runCoreAgent(options)).rawText).toEqual(result.rawText);
    expect(http.bodies).toHaveLength(1);
    expect(http.errors).toEqual([]);
    conversation.dispose();
  });

  it('keeps reminder details in the child while the parent delegates the requested result', async () => {
    const task = '十分钟后提醒我喝水';
    const onReminder = vi.fn(async () => ({ id: 'reminder-one', saved: true }));
    let delegated = false; let scheduled = false;
    const http = await endpoint((body, res) => {
      if (body.tools?.some(tool => tool.function.name === 'set_reminder')) {
        expect(JSON.stringify(body.messages)).toContain(task);
        if (!scheduled) { scheduled = true; call(res, 'set_reminder', { dueAt: Date.now() + 600000, sentence: '喝水' }); }
        else send(res, '提醒已经保存');
        return;
      }
      expect(body.tools?.map(tool => tool.function.name)).toEqual(['delegate_skill']);
      expect(JSON.stringify(body.tools)).not.toContain('set_reminder');
      expect(JSON.stringify(body.tools)).not.toContain('dueAt');
      expect(JSON.stringify(body.tools)).not.toContain('schedule');
      expect(JSON.stringify(body.tools)).toContain('互不依赖');
      if (!delegated) { delegated = true; call(res, 'delegate_skill', { task }); }
      else send(res, JSON.stringify(body.messages).includes('提醒已经保存') ? '提醒已设好。' : '正在处理。');
    });
    const conversation = new PiConversation(crypto.randomUUID());
    try {
      await runCoreAgent({ conversation, config: http.config, text: task, requestId: 'reminder-visibility',
        openSession: async () => session([]), deliver: vi.fn(async () => {}), onReminder, reply: { userText: task, speechEnabled: false } });
      await vi.waitFor(() => expect(onReminder).toHaveBeenCalledOnce());
      expect(http.errors).toEqual([]);
    } finally { conversation.dispose(); }
  });

  it('keeps the GitHub architecture request opaque and leaves search selection to the child', async () => {
    const task = '查 GitHub 上 pi 的架构';
    const sessionScope = { source: 'plugin:example', channelKey: 'bridge', conversationId: 'qq:group:123', verifiedPrivateOwner: true };
    const release = deferred();
    const commands = session([{ ...definitions[0], description: '仅子 agent 可见的搜索能力' }, ...definitions.slice(1)]);
    let delegated = false; let searched = false;
    const http = await endpoint(async (body, res) => {
      if (body.tools?.some(tool => tool.function.name === 'web_search')) {
        expect(JSON.stringify(body.tools)).toContain('仅子 agent 可见的搜索能力');
        expect(JSON.stringify(body.messages)).toContain(task);
        await release.promise;
        if (!searched) { searched = true; call(res, 'web_search', { query: task }); }
        else send(res, '没有获得所要的架构资料');
        return;
      }
      const parentContract = JSON.stringify({ tools: body.tools, system: body.messages.filter(message => message.role === 'system') });
      expect(parentContract).not.toContain('web.search');
      expect(parentContract).not.toContain('web_search');
      expect(parentContract).not.toContain('仅子 agent 可见的搜索能力');
      expect(parentContract).toContain('不写做法，不写命令名，不写插件名');
      expect(parentContract).toContain('办不到');
      if (!delegated) { delegated = true; call(res, 'delegate_skill', { task }); }
      else send(res, JSON.stringify(body.messages).includes('没有获得所要的架构资料') ? '这次没有查到，办不到。' : '正在处理。');
    });
    const conversation = new PiConversation(crypto.randomUUID());
    const deliver = vi.fn(async () => {});
    try {
      const result = await runCoreAgent({ conversation, config: http.config, text: task, requestId: 'opaque-task', sessionScope, openSession: async () => commands, deliver,
        reply: { userText: task, speechEnabled: false } });
      expect(result.rawText).toContain('正在处理');
      expect(deliver).not.toHaveBeenCalled();
      release.resolve();
      await vi.waitFor(() => expect(deliver).toHaveBeenCalledWith(expect.any(String), '这次没有查到，办不到。', expect.anything(), expect.anything()));
      expect(commands.invoke).toHaveBeenCalledWith(expect.objectContaining({ command: 'web.search', args: { query: task } }));
      const child = http.bodies.find(body => body.tools?.some(tool => tool.function.name === 'web_search'))!;
      for (const body of [http.bodies[0], child]) {
        const user = body.messages.find(message => message.role === 'user' && JSON.stringify(message.content).includes(task));
        const content = Array.isArray(user?.content) ? user.content[0].text : user?.content;
        const metadata = JSON.parse(String(content).split('\n')[0].replace('[消息元数据] ', ''));
        expect(metadata).toMatchObject({ conversationId: 'qq:group:123', source: 'plugin:example', channelKey: 'bridge' });
        expect(metadata).not.toHaveProperty('verifiedPrivateOwner');
      }
      expect(http.errors).toEqual([]);
    } finally { release.resolve(); conversation.dispose(); }
  });

  it('rejects a child tool name hallucinated by the parent without executing it', async () => {
    const commands = session();
    const http = await endpoint((_body, res, index) => {
      if (!index) call(res, 'web_search', { query: 'pi' });
      else send(res, '需要交给子 agent 处理。');
    });
    const conversation = new PiConversation(crypto.randomUUID());
    try {
      await runCoreAgent({ conversation, config: http.config, text: '查 pi', requestId: 'wrong-tool', openSession: async () => commands, deliver: vi.fn(),
        reply: { userText: '查 pi', speechEnabled: false } });
      expect(vi.mocked(commands.invoke).mock.calls.map(([request]) => request.command)).toEqual(['commands.list', 'memory.history']);
      expect(conversation.agent.state.messages).toContainEqual(expect.objectContaining({ role: 'toolResult', toolName: 'web_search', isError: true }));
      expect(http.errors).toEqual([]);
    } finally { conversation.dispose(); }
  });

  it('does not expose delegation when the authorized catalog is empty', async () => {
    const http = await endpoint((body, res) => { expect(body.tools ?? []).toHaveLength(0); send(res, '你好'); });
    const conversation = new PiConversation(crypto.randomUUID());
    await runCoreAgent({ conversation, config: http.config, text: '你好', requestId: 'empty', openSession: async () => session([]), deliver: vi.fn() });
    expect(http.errors).toEqual([]);
    conversation.dispose();
  });

  it('executes core queries in the parent and gives the result to its next request', async () => {
    const http = await endpoint((body, res, index) => {
      if (!index) call(res, 'memory_history', {});
      else { expect(JSON.stringify(body.messages)).toContain('已查询事实'); send(res, '已结合历史回答'); }
    });
    const commands = session();
    const conversation = new PiConversation(crypto.randomUUID());
    const result = await runCoreAgent({ conversation, config: http.config, text: '刚才说了什么', requestId: 'query', openSession: async () => commands, deliver: vi.fn() });
    expect(commands.invoke).toHaveBeenCalledWith(expect.objectContaining({ command: 'memory.history', requestId: 'query' }));
    expect(http.bodies).toHaveLength(2);
    expect(parseStage2Reply(result.rawText).display_text).toBe('已结合历史回答');
    expect(http.errors).toEqual([]);
    conversation.dispose();
  });

  it.each(['completed', 'failed'] as const)('dispatches with real HTTP tool calls and sends parent-authored %s settlement', async status => {
    const release = deferred();
    let delegated = false;
    let searched = false;
    const http = await endpoint(async (body, res) => {
      const child = body.tools?.some(tool => tool.function.name === 'web_search');
      if (child) {
        expect(body.tools?.some(tool => tool.function.name === 'memory_history')).toBe(false);
        await release.promise;
        if (status === 'failed') { res.destroy(new Error('child fixture failure')); return; }
        if (!searched) { searched = true; call(res, 'web_search', { query: '今年 TGA 获奖游戏' }); }
        else send(res, '子结算事实');
        return;
      }
      if (!delegated) { delegated = true; call(res, 'delegate_skill', { task: '搜索今年 TGA 获奖游戏' }); return; }
      const settlement = JSON.stringify(body.messages).includes('settlements');
      if (settlement) {
        const rootPrompt = JSON.stringify(body.messages.filter(message => message.role === 'system' || message.role === 'developer'));
        expect(rootPrompt).not.toContain('子结算事实');
        expect(rootPrompt).not.toContain('child fixture failure');
        const result = body.messages.find(message => message.role === 'tool' && message.tool_call_id === 'delegate_skill');
        expect(result).toBeDefined();
        const data = JSON.parse(String(result!.content));
        expect(data).toMatchObject({ status, initialReceipt: { status: 'running' }, settlements: [{ status }] });
        expect(body.messages.filter(message => message.role === 'tool' && message.tool_call_id === 'delegate_skill')).toHaveLength(1);
        const dispatch = body.messages.findIndex(message => message.role === 'assistant' && message.tool_calls?.some(call => call.id === 'delegate_skill'));
        expect(body.messages.indexOf(result!)).toBe(dispatch + 1);
        send(res, status === 'completed' ? '父确认结果' : '父说明执行失败');
      }
      else { expect(JSON.stringify(body.messages)).toContain('childId'); send(res, '我开始查询了'); }
    });
    const commands = session();
    const deliver = vi.fn(async () => {});
    const conversation = new PiConversation(crypto.randomUUID());
    const result = await runCoreAgent({ conversation, config: http.config, text: '今年 TGA 奖项给了哪些游戏', requestId: 'dispatch',
      openSession: async () => commands, deliver, reply: { userText: '', speechEnabled: false } });
    expect(parseStage2Reply(result.rawText).display_text).toBe('我开始查询了');
    expect(deliver).not.toHaveBeenCalled();
    release.resolve();
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledWith(expect.any(String), status === 'completed' ? '父确认结果' : '父说明执行失败', expect.objectContaining({ requestId: 'dispatch' }), expect.objectContaining({ sentences: expect.any(Array) })), { timeout: 8000 });
    expect(JSON.stringify(deliver.mock.calls)).not.toContain('子结算事实');
    if (status === 'completed') {
      expect(deliver).toHaveBeenCalledWith(expect.any(String), '父确认结果',
        expect.objectContaining({ toolContext: expect.stringContaining('今年 TGA 获奖游戏') }), expect.anything());
      expect(result.context).not.toContain('今年 TGA 获奖游戏');
    }
    expect(http.errors).toEqual([]);
    conversation.dispose();
  });

  it('keeps two out-of-order HTTP settlements in their original dispatch results', async () => {
    const first = deferred(); const second = deferred();
    let delegated = false;
    const terminalRequests: Body[] = [];
    const http = await endpoint(async (body, res) => {
      if (body.tools?.some(tool => tool.function.name === 'web_search')) {
        const isFirst = JSON.stringify(body.messages).includes('第一件事');
        await (isFirst ? first.promise : second.promise);
        send(res, isFirst ? '第一项结算正文' : '第二项结算正文');
        return;
      }
      if (!delegated) {
        delegated = true; toolReplies.add(res);
        res.write(`data: ${JSON.stringify({ id: 'parallel-fixture', choices: [{ index: 0, delta: { tool_calls: [
          { index: 0, id: 'first-dispatch', type: 'function', function: { name: 'delegate_skill', arguments: JSON.stringify({ task: '第一件事' }) } },
          { index: 1, id: 'second-dispatch', type: 'function', function: { name: 'delegate_skill', arguments: JSON.stringify({ task: '第二件事' }) } },
        ] }, finish_reason: 'tool_calls' }] })}\n\n`);
        return;
      }
      const results = body.messages.filter(message => message.role === 'tool');
      expect(results.map(result => result.tool_call_id)).toEqual(['first-dispatch', 'second-dispatch']);
      const values = results.map(result => JSON.parse(String(result.content)));
      const system = JSON.stringify(body.messages.filter(message => message.role === 'system' || message.role === 'developer'));
      expect(system).not.toContain('第一项结算正文');
      expect(system).not.toContain('第二项结算正文');
      if (values.some(result => result.settlements)) terminalRequests.push(body);
      send(res, values[0].status === 'completed' ? '两项结果都到了。' : values[1].status === 'completed' ? '第二项结果到了。' : '两项正在处理。');
    });
    const conversation = new PiConversation(crypto.randomUUID());
    const deliver = vi.fn(async () => {});
    try {
      await runCoreAgent({ conversation, config: http.config, text: '第一件事和第二件事互不依赖', requestId: 'parallel-updates', openSession: async () => session(),
        deliver, reply: { userText: '', speechEnabled: false } });
      second.resolve();
      await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
      const firstUpdate = terminalRequests[0].messages.filter(message => message.role === 'tool').map(result => JSON.parse(String(result.content)));
      expect(firstUpdate[0].status).toBe('running');
      expect(firstUpdate[1]).toMatchObject({ status: 'completed', settlements: [{ detail: '第二项结算正文' }] });
      first.resolve();
      await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(2));
      const finalUpdate = terminalRequests.at(-1)!.messages.filter(message => message.role === 'tool').map(result => JSON.parse(String(result.content)));
      expect(finalUpdate[0]).toMatchObject({ status: 'completed', settlements: [{ detail: '第一项结算正文' }] });
      expect(finalUpdate[1]).toMatchObject({ status: 'completed', settlements: [{ detail: '第二项结算正文' }] });
      expect(http.errors).toEqual([]);
    } finally { first.resolve(); second.resolve(); conversation.dispose(); }
  });

  it('delivers speech and actions directly from the asynchronous parent reply', async () => {
    const release = deferred();
    let delegated = false;
    const http = await endpoint(async (body, res) => {
      expect(body.stream).toBe(true);
      if (body.tools?.some(tool => tool.function.name === 'web_search')) {
        await release.promise; send(res, '子内部结果');
      } else if (!delegated) { delegated = true; call(res, 'delegate_skill', { task: '查询' }); }
      else {
        const done = JSON.stringify(body.messages).includes('settlements');
        send(res, JSON.stringify({ sentences: [{ display_text: done ? '处理完成。' : '正在处理。',
          speak_text: done ? '完了したよ。' : '作業中だよ。', action_intent: { action_id: ['wave'] } }] }));
      }
    });
    const conversation = new PiConversation(crypto.randomUUID());
    const deliver = vi.fn(async () => {});
    await runCoreAgent({ conversation, config: http.config, text: '查询', requestId: 'follow-up', openSession: async () => session(), deliver,
      reply: { userText: '查询', speechEnabled: true, speakLang: 'all_ja', actionCapability: { actions: [{ id: 'wave', label: '挥手', category: 'emotion' }] } } });
    release.resolve();
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledWith(expect.any(String), '处理完成。', expect.anything(),
      expect.objectContaining({ sentences: [expect.objectContaining({ speakText: '完了したよ。', actionIntent: { actionId: ['wave'] } })] })));
    expect(http.bodies).toHaveLength(4);
    expect(http.errors).toEqual([]);
    conversation.dispose();
  });

  it('replays a terminal external report once and keeps queued reports out of the parent', async () => {
    const http = await endpoint((body, res) => {
      expect(JSON.stringify(body.messages)).toContain('existing-task'); send(res, '外部任务完成了');
    });
    const conversation = new PiConversation(crypto.randomUUID());
    const options = { conversation, config: http.config, text: '已执行', requestId: 'external-report', openSession: async () => session(), deliver: vi.fn(),
      inboxItem: { kind: 'task' as const, requestId: 'external-report', taskId: 'existing-task', reportId: 'external-report',
        source: 'plugin:qq', conversationId: 'room', isOwner: true, body: '已执行', status: 'completed' } };
    expect((await runCoreAgent(options)).rawText).toContain('外部任务完成了');
    expect((await runCoreAgent(options)).rawText).toContain('外部任务完成了');
    expect(http.bodies).toHaveLength(1);
    await expect(runCoreAgent({ ...options, requestId: 'queued', inboxItem: { ...options.inboxItem, status: 'queued' } })).rejects.toThrow();
    expect(http.bodies).toHaveLength(1);
    conversation.dispose();
  });
});
