import { afterEach, describe, expect, it, vi } from 'vitest';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import { getCurrentTools, type AssistantMessage } from '@earendil-works/pi-ai';
import type { AgentMessage, StreamFn } from '@earendil-works/pi-agent-core';
import { PiConversation, convertPiMessages, type Settlement } from '../src/app/modules/ai/modules/llm/infrastructure/PiConversation';
import { runCoreAgent } from '../src/app/modules/ai/modules/llm/application/coreAgent';

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const message = (content: AssistantMessage['content']): AssistantMessage => ({ role: 'assistant', content, api: 'openai-completions',
  provider: 'configured', model: 'fixture', stopReason: content.some(part => part.type === 'toolCall') ? 'toolUse' : 'stop', usage, timestamp: Date.now() });
const text = (value: string) => message([{ type: 'text', text: value }]);
const complete = (value: AssistantMessage) => { const stream = new AssistantMessageEventStream(); stream.push({ type: 'done', reason: value.stopReason as 'stop', message: value }); return stream; };
const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; };
const catalog = [
  { name: 'memory.history', audience: 'core', skill: 'memory', description: 'history', parameters: { type: 'object', properties: {} } },
  { name: 'pi.read', audience: 'skill', skill: 'files', description: 'read', parameters: { type: 'object', properties: {} } },
];
function setup(stream: StreamFn) {
  const invoke = vi.fn(async request => request.command === 'commands.list' ? catalog : { result: 'read' });
  const spans = vi.fn(async () => {});
  const session = { invoke, close: vi.fn(async () => {}), recordSpan: spans };
  const runtime = new PiConversation(crypto.randomUUID(), stream);
  const deliver = vi.fn(async () => {});
  const turn = { requestId: 'one', text: '开始任务', persona: '角色人设', config: { model: 'fixture', apiKey: 'test' },
    openSession: async () => session as never, deliver, trace: { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) } };
  return { runtime, turn, deliver, invoke, spans };
}
afterEach(() => vi.unstubAllGlobals());

describe('Pi conversation dispatch and settlement', () => {
  it('cancels a queued turn before the busy owner releases the parent', async () => {
    const gate = deferred();
    const stream = vi.fn<StreamFn>(async () => { await gate.promise; return complete(text('完成')); });
    const { runtime, turn } = setup(stream);
    const first = runtime.run(turn);
    const controller = new AbortController();
    const waiting = runtime.run({ ...turn, requestId: 'waiting', signal: controller.signal });
    controller.abort(Error('已取消'));
    try {
      await expect(waiting).rejects.toThrow('已取消');
    } finally { gate.resolve(); await first; runtime.dispose(); }
    expect(stream).toHaveBeenCalledOnce();
  });

  it('does not retry a failed delivery early when another channel finishes', async () => {
    const { runtime, turn } = setup(() => complete(text('完成')));
    const deliver = vi.fn().mockRejectedValueOnce(Error('offline')).mockResolvedValue(undefined);
    const pending: Settlement = { role: 'settlement', id: 'report', taskId: 'external',
      status: 'completed', text: '已完成', timestamp: 1 };
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      await runtime['settle']('report', pending, { ...turn, deliver });
      await vi.advanceTimersByTimeAsync(2000);
      await runtime.run({ ...turn, sessionScope: { source: 'local', conversationId: 'desktop' } });
      await vi.advanceTimersByTimeAsync(2999);
      expect(deliver).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(2));
      expect(runtime['pending'].size).toBe(0);
    } finally { runtime.dispose(); vi.useRealTimers(); }
  });

  it('settles another channel while the first channel is still awaiting delivery', async () => {
    const gate = deferred();
    const entered = deferred();
    const { runtime, turn, deliver } = setup(async (_, context) => {
      const messages = JSON.stringify(context.messages);
      if (messages.includes('最终文本作为结算数据')) return complete(text('子任务完成'));
      if (messages.includes('子任务完成')) return complete(text('已完成'));
      if (context.messages.some(item => item.role === 'toolResult')) return complete(text('已提交'));
      const task = messages.includes('plugin:qq') ? '任务甲' : '任务乙';
      return complete(message([{ type: 'toolCall', name: 'delegate_skill', id: task, arguments: { task } }]));
    });
    try {
      await runtime.run({ ...turn, sessionScope: { source: 'plugin:qq', conversationId: 'a', senderId: '1', verifiedPrivateOwner: true },
        deliver: async () => { entered.resolve(); await gate.promise; } });
      await entered.promise;
      await runtime.run({ ...turn, sessionScope: { source: 'plugin:feishu', conversationId: 'b', senderId: '2', verifiedPrivateOwner: true } });
      await vi.waitFor(() => expect(deliver).toHaveBeenCalledWith(expect.any(String), '已完成',
        expect.objectContaining({ sessionScope: expect.objectContaining({ source: 'plugin:feishu' }) })));
    } finally { gate.resolve(); runtime.dispose(); }
  });

  it('shares member workflow startup, releases failed reservations and keeps different tasks independent', async () => {
    const directory = deferred();
    const children = deferred();
    const { runtime, turn } = setup(async (_, context) => {
      if (JSON.stringify(context.messages).includes('最终文本作为结算数据')) await children.promise;
      return complete(text('收到'));
    });
    const load = vi.fn(async () => ({ commands: catalog.slice(1), body: '执行流程', constraints: {} }));
    load.mockImplementationOnce(async () => { await directory.promise; throw Error('目录离线'); });
    const session = { close: async () => {}, invoke: async ({ command, workflow }: { command: string; workflow?: string }) => {
      if (command === 'workflow.list') return [{ name: 'feedback', description: '反馈' }];
      return workflow ? load() : [{ ...catalog[0], name: 'workflow.list' }];
    } };
    try {
      await runtime.run({ ...turn, sessionScope: { source: 'plugin:qq', senderId: 'member', conversationId: 'group' },
        openSession: async () => session as never });
      const delegate = runtime.agent.state.tools.find(tool => tool.name === 'delegate_skill')!;
      const submit = (task = '记录反馈') => delegate.execute(crypto.randomUUID(), { task, workflow: 'feedback' });
      const pending = Promise.allSettled([submit(), submit()]);
      await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
      directory.resolve();
      expect(await pending).toMatchObject([{ status: 'rejected', reason: Error('目录离线') }, { status: 'rejected', reason: Error('目录离线') }]);
      const [first, duplicate, other] = await Promise.all([submit(), submit(), submit('查询反馈')]);
      const id = (first.details as { childId: string }).childId;
      expect(duplicate.details).toMatchObject({ existingChildId: id, reused: true });
      expect(other.details).not.toMatchObject({ childId: id });
      expect(load).toHaveBeenCalledTimes(3);
    } finally {
      runtime.dispose();
      directory.resolve();
      children.resolve();
    }
  });
  it('rebuilds the latest ten turns from the scoped history and deduplicates requests', async () => {
    const stream = vi.fn<StreamFn>((_model, context) => {
      expect(JSON.stringify(context.messages)).toContain('角色人设');
      return complete(text('父正文'));
    });
    const { runtime, turn, invoke } = setup(stream);
    invoke.mockImplementation(async request => request.command === 'commands.list' ? catalog : {
      turns: Array.from({ length: 11 }, (_, i) => ({ date: '2026-12-12', time: '12:00', userText: `历史-${i}.`, assistantText: '归档回复' })),
    } as never);
    expect(await runtime.run(turn)).toMatchObject({ text: '父正文' });
    expect(await runtime.run(turn)).toMatchObject({ text: '父正文' });
    expect(stream).toHaveBeenCalledOnce();
    await runtime.run({ ...turn, requestId: 'two', text: '接着说' });
    expect(runtime.agent.state.messages.filter(item => item.role === 'user')).toHaveLength(11);
    expect(JSON.stringify(runtime.agent.state.messages)).not.toContain('历史-0.');
    expect(JSON.stringify(runtime.agent.state.messages)).not.toContain('开始任务');
    runtime.dispose();
  });
  it('returns child identity immediately, keeps child prose private and follows up with parent prose', async () => {
    const release = deferred();
    let delegated = false;
    const snapshots: string[] = [];
    const stream: StreamFn = async (_model, context) => {
      snapshots.push(JSON.stringify(context.messages));
      const child = JSON.stringify(context.messages).includes('最终文本作为结算数据');
      if (child) { await release.promise; return complete(text('子内部结果')); }
      const settlement = JSON.stringify(context.messages).includes('子内部结果');
      if (settlement) return complete(text('父确认任务完成'));
      if (!delegated) { delegated = true; return complete(message([{ type: 'toolCall', id: 'dispatch-one', name: 'delegate_skill', arguments: { task: '执行任务' } }])); }
      return complete(text('父已开始处理'));
    };
    const { runtime, turn, deliver, spans } = setup(stream);
    const result = await runtime.run(turn);
    expect(result.text).toBe('父已开始处理');
    const child = runtime.agent.state.messages.find(item => item.role === 'toolResult');
    expect(JSON.stringify(child)).toContain('childId');
    expect(deliver).not.toHaveBeenCalled();
    await runtime.run({ ...turn, requestId: 'followup', text: '查到了吗',
      openSession: async () => ({ ...await turn.openSession() as object, claim: async () => ({ context: '上次执行记录' }) }) as never });
    expect(snapshots.at(-1)).toContain('上次执行记录');
    expect(snapshots.at(-1)).toContain('运行中派工');
    expect(snapshots.at(-1)).toContain('执行任务');
    const delegate = runtime.agent.state.tools.find(tool => tool.name === 'delegate_skill')!;
    const duplicate = await delegate.execute('second-call', { task: '执行任务' });
    expect(duplicate.details).toMatchObject({ reused: true, status: 'running' });
    expect(JSON.stringify(child)).toContain((duplicate.details as { existingChildId: string }).existingChildId);
    release.resolve();
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledWith(expect.any(String), '父确认任务完成', expect.objectContaining({ requestId: 'one' })));
    expect(snapshots.some(snapshot => snapshot.includes('settlements') && snapshot.includes('completed'))).toBe(true);
    expect(spans).toHaveBeenCalledWith(expect.objectContaining({ name: 'agent.child', traceId: turn.trace.traceId, parentSpanId: turn.trace.spanId }));
    expect(deliver.mock.calls.flat()).not.toContain('子内部结果');
    runtime.dispose();
  });
  it('uses steer for a child completing while its parent is busy', async () => {
    const parentReply = deferred();
    const childReply = deferred();
    let delegated = false;
    let replied = false;
    const stream: StreamFn = async (_model, context) => {
      if (JSON.stringify(context.messages).includes('最终文本作为结算数据')) { await childReply.promise; return complete(text('子完成')); }
      if (!delegated) { delegated = true; return complete(message([{ type: 'toolCall', id: 'dispatch', name: 'delegate_skill', arguments: { task: '任务' } }])); }
      if (!replied) { replied = true; await parentReply.promise; return complete(text('父处理中')); }
      expect(JSON.stringify(context.messages)).toContain('子完成');
      return complete(text('父总结完成'));
    };
    const { runtime, turn, deliver } = setup(stream);
    const steer = vi.spyOn(runtime.agent, 'steer');
    const run = runtime.run(turn);
    await vi.waitFor(() => expect(replied).toBe(true));
    childReply.resolve();
    await vi.waitFor(() => expect(steer).toHaveBeenCalledOnce());
    parentReply.resolve();
    expect((await run).text).toBe('父处理中\n父总结完成');
    expect(deliver).not.toHaveBeenCalled();
    runtime.dispose();
  });
  it('waits for readiness before submitting and runs a pending request once', async () => {
    const stream = vi.fn<StreamFn>(() => complete(text('已回复')));
    const { runtime, turn } = setup(stream);
    const session = await turn.openSession();
    const openSession = vi.fn().mockResolvedValueOnce(null).mockResolvedValue(session);
    const result = runtime.run({ ...turn, openSession });
    await Promise.resolve();
    expect(stream).not.toHaveBeenCalled();
    expect((await result).text).toBe('已回复');
    expect(stream).toHaveBeenCalledOnce();
    runtime.dispose();
  });
  it('retains completed reply and deduplication after reloading the parent record', async () => {
    const values = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (key: string) => values.get(key), setItem: (key: string, value: string) => values.set(key, value) });
    const stream = vi.fn<StreamFn>(() => complete(text('缓存正文')));
    const { turn } = setup(stream);
    let cached: unknown;
    const session = await turn.openSession();
    turn.openSession = async () => Object.assign(session as object, {
      claim: async () => ({ cached }), finish: async (_id: string, result: unknown) => { cached = result; },
    }) as never;
    const first = new PiConversation('restore', stream);
    await first.run(turn); first.dispose();
    expect(values.size).toBe(0);
    const restored = new PiConversation('restore', stream);
    expect((await restored.run(turn)).text).toBe('缓存正文');
    expect(stream).toHaveBeenCalledOnce();
    await expect(restored.run({ ...turn, text: '变化的正文' })).rejects.toThrow('requestId');
    restored.dispose();
  });
  it.each([false, true])('uses Pi default scheduling for a child batch (mutations=%s)', async mutations => {
    const readGate = deferred();
    const calls: string[] = [];
    let parentStep = 0;
    let childStep = 0;
    const stream: StreamFn = (_model, context) => {
      if (JSON.stringify(context.messages).includes('最终文本作为结算数据')) {
        if (childStep++) return complete(text('子已执行'));
        return complete(message([
          { type: 'toolCall', id: 'read-a', name: 'read', arguments: { path: 'a' } },
          { type: 'toolCall', id: 'read-b', name: 'read', arguments: { path: 'b' } },
          ...(mutations ? [
            { type: 'toolCall' as const, id: 'edit', name: 'edit', arguments: {} },
            { type: 'toolCall' as const, id: 'write', name: 'write', arguments: {} },
          ] : []),
        ]));
      }
      if (!parentStep++) return complete(message([{ type: 'toolCall', id: 'dispatch', name: 'delegate_skill', arguments: { task: '处理文件' } }]));
      return complete(text('父回复'));
    };
    const { runtime, turn } = setup(stream);
    const tools = ['read', 'edit', 'write'].map(name => ({ name: `pi.${name}`, skill: 'files', description: name,
      parameters: { type: 'object', properties: { path: { type: 'string' } } }, executionMode: name === 'read' ? 'parallel' : 'sequential' }));
    const session = { close: async () => {}, invoke: async (request: { command: string; args: { path?: string } }) => {
      if (request.command === 'commands.list') return tools;
      const name = request.command + (request.args.path ?? ''); calls.push(name);
      if (request.command === 'pi.read') await readGate.promise;
      calls.push(name + ':done'); return 'ok';
    } };
    await runtime.run({ ...turn, openSession: async () => session as never });
    await vi.waitFor(() => expect(calls).toEqual(mutations ? ['pi.reada'] : ['pi.reada', 'pi.readb']));
    readGate.resolve();
    await vi.waitFor(() => expect(calls).toContain(mutations ? 'pi.write:done' : 'pi.readb:done'));
    if (mutations) {
      expect(calls.indexOf('pi.readb')).toBeGreaterThan(calls.indexOf('pi.reada:done'));
      expect(calls.indexOf('pi.write')).toBeGreaterThan(calls.indexOf('pi.edit:done'));
    }
    runtime.dispose();
  });
  it('recovers an unaccepted external settlement without appending it again', async () => {
    const values = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (key: string) => values.get(key), setItem: (key: string, value: string) => values.set(key, value) });
    let attempts = 0;
    const stream: StreamFn = () => {
      if (!attempts++) throw new Error('model temporarily unavailable');
      return complete(text('父确认外部任务失败'));
    };
    const { turn } = setup(stream);
    const report = { ...turn, requestId: 'report', text: '', settlement: { role: 'settlement' as const,
      id: 'report', taskId: 'task-1', status: 'failed' as const, text: '执行失败', timestamp: 0 } };
    const first = new PiConversation('external-recovery', stream);
    await expect(first.run(report)).rejects.toThrow('temporarily unavailable');
    first.dispose();
    const restored = new PiConversation('external-recovery', stream);
    expect((await restored.run(report)).text).toBe('父确认外部任务失败');
    expect(restored.agent.state.messages.filter(message => message.role === 'settlement')).toHaveLength(1);
    restored.dispose();
  });
  it('starts two independent outcome tickets concurrently and returns distinct child identities', async () => {
    const release = deferred();
    const started: string[] = [];
    const childEfforts: unknown[] = [];
    const parentEfforts: unknown[] = [];
    let delegated = false;
    const stream: StreamFn = async (_model, context, options) => {
      const effort = (options as { reasoningEffort?: string })?.reasoningEffort;
      if (JSON.stringify(context.messages).includes('最终文本作为结算数据')) {
        childEfforts.push(effort);
        started.push(JSON.stringify(context.messages));
        await release.promise;
        return complete(text('已得到结果'));
      }
      parentEfforts.push(effort);
      if (!delegated) {
        delegated = true;
        return complete(message(['查询甲的状态', '查询乙的状态'].map((task, index) => ({
          type: 'toolCall', id: `dispatch-${index}`, name: 'delegate_skill', arguments: { task, reasoningEffort: index ? 'medium' : 'high' },
        }))));
      }
      return complete(text('父回复'));
    };
    const { runtime, turn } = setup(stream);
    try {
      await runtime.run({ ...turn, config: { ...turn.config, reasoningEffort: 'low', supportedEfforts: ['low', 'medium', 'high'] } });
      expect(runtime.agent.state.tools.find(tool => tool.name === 'delegate_skill')?.parameters).toMatchObject({
        required: ['task', 'reasoningEffort'], properties: { reasoningEffort: { enum: ['low', 'medium', 'high'] } },
      });
      await vi.waitFor(() => expect(started).toHaveLength(2));
      expect(childEfforts.sort()).toEqual(['high', 'medium']);
      expect(parentEfforts).toEqual(['low', 'low']);
      const receipts = runtime.agent.state.messages.flatMap(item => item.role === 'toolResult'
        ? item.content.flatMap(part => part.type === 'text' ? [JSON.parse(part.text)] : []) : []);
      expect(receipts).toEqual([expect.objectContaining({ status: 'running' }), expect.objectContaining({ status: 'running' })]);
      expect(new Set(receipts.map(item => item.childId)).size).toBe(2);
    } finally { runtime.dispose(); release.resolve(); }
  });
  it('refreshes old persisted dispatch descriptions without leaking a former child catalog', async () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (key: string) => store.get(key), setItem: (key: string, value: string) => store.set(key, value) });
    store.set('live2d.pi.conversation.old-dispatch', JSON.stringify({ submitted: {}, children: [], messages: [
      { role: 'system', content: '旧人设', timestamp: 0 },
      { role: 'system', content: '', timestamp: 1, toolsAdded: [{ name: 'delegate_skill', description: 'web.search set_reminder 旧插件说明', parameters: { type: 'object' } }] },
    ] }));
    const stream: StreamFn = (_model, context) => {
      expect(JSON.stringify(context.messages)).not.toContain('web.search');
      expect(JSON.stringify(context.messages)).not.toContain('set_reminder');
      expect(JSON.stringify(context.messages)).not.toContain('旧插件说明');
      expect(JSON.stringify(context.messages)).toContain('互不依赖');
      return complete(text('回复'));
    };
    const { turn, runtime: unused } = setup(stream); unused.dispose();
    const runtime = new PiConversation('old-dispatch', stream);
    try { expect((await runtime.run(turn)).text).toBe('回复'); } finally { runtime.dispose(); }
  });
  it('associates out-of-order settlements with each original tool result without modifying the persona or raw history', () => {
    const calls = message([
      { type: 'toolCall', id: 'call-old', name: 'delegate_skill', arguments: { task: '旧任务' } },
      { type: 'toolCall', id: 'call-new', name: 'delegate_skill', arguments: { task: '新任务' } },
    ]);
    const receipt = (id: string, childId: string): AgentMessage => ({ role: 'toolResult', toolCallId: id, toolName: 'delegate_skill',
      content: [{ type: 'text', text: JSON.stringify({ childId, status: 'running' }) }], isError: false, timestamp: 1 });
    const newer: Settlement = { role: 'settlement', id: 'new-result', childId: '5bcd7fd3', toolCallId: 'call-new', status: 'completed', text: '新任务的实际结果', timestamp: 4 };
    const older: Settlement = { role: 'settlement', id: 'old-result', childId: 'fc89e1bc', status: 'failed', text: '旧任务执行失败', timestamp: 5 };
    const transcript: AgentMessage[] = [{ role: 'system', content: '角色卡保持原样', timestamp: 0 }, calls,
      receipt('call-old', 'fc89e1bc'), receipt('call-new', '5bcd7fd3'), text('还在处理'), newer, older, newer];
    const before = JSON.stringify(transcript);
    const output = convertPiMessages(transcript);
    expect(JSON.stringify(transcript)).toBe(before);
    expect(output.filter(item => item.role === 'system')).toEqual([transcript[0]]);
    expect(output.filter(item => item.role === 'user')).toEqual([]);
    const results = output.filter(item => item.role === 'toolResult');
    expect(results).toHaveLength(2);
    const values = results.map(item => JSON.parse(item.content.filter(part => part.type === 'text').map(part => part.text).join('')));
    expect(values[0]).toMatchObject({ childId: 'fc89e1bc', status: 'failed', settlements: [{ detail: '旧任务执行失败' }] });
    expect(values[1]).toMatchObject({ childId: '5bcd7fd3', status: 'completed', initialReceipt: { status: 'running' }, settlements: [{ detail: '新任务的实际结果' }] });
    expect(values[1].settlements).toHaveLength(1);
    expect(results[0].isError).toBe(true);
    expect(results[1].isError).toBe(false);
  });

  it('keeps a child settlement pending if its original dispatch cannot be identified', async () => {
    const stream = vi.fn<StreamFn>(() => complete(text('不应该生成')));
    const { runtime, turn } = setup(stream);
    await expect(runtime.run({ ...turn, settlement: { role: 'settlement', id: 'orphan', childId: 'missing',
      toolCallId: 'missing-call', status: 'completed', text: '没有对应派工单', timestamp: 1 } })).rejects.toThrow('缺少对应');
    expect(stream).not.toHaveBeenCalled();
    runtime.dispose();
  });

  it('joins a child settlement to a restored legacy receipt that has no stored toolCallId', async () => {
    const pending = { role: 'toolResult' as const, toolCallId: 'legacy-call', toolName: 'delegate_skill',
      content: [{ type: 'text' as const, text: JSON.stringify({ childId: 'legacy-child', status: 'running' }) }], isError: false, timestamp: 1 };
    const saved = { submitted: {}, children: [{ id: 'legacy-child', status: 'completed' }], messages: [
      { role: 'system', content: '旧角色卡', timestamp: 0 },
      message([{ type: 'toolCall', id: 'legacy-call', name: 'delegate_skill', arguments: { task: '查结果' } }]), pending, text('正在处理'),
    ] };
    const stream: StreamFn = (_model, context) => {
      const result = context.messages.find(item => item.role === 'toolResult');
      expect(JSON.stringify(result)).toContain('真实完成结果');
      expect(JSON.stringify(context.messages.filter(item => item.role === 'system'))).not.toContain('真实完成结果');
      return complete(text('根据结果回复'));
    };
    const { turn, runtime: unused } = setup(stream); unused.dispose();
    const runtime = new PiConversation('legacy', stream);
    Object.assign(runtime['saved'], saved);
    try {
      expect((await runtime.run({ ...turn, requestId: 'child:legacy-child', text: '', settlement: { role: 'settlement', id: 'legacy-child',
        childId: 'legacy-child', status: 'completed', text: '真实完成结果', timestamp: 2 } })).text).toBe('根据结果回复');
    } finally { runtime.dispose(); }
  });
  it('attaches an external terminal report to its dispatch even after the child summary was consumed', async () => {
    const saved = { submitted: {}, children: [
      { id: 'old-child', toolCallId: 'old-call', taskIds: ['same-task'], status: 'completed', consumedBy: 'old-origin' },
      { id: 'new-child', toolCallId: 'new-call', taskIds: ['same-task'], status: 'completed', consumedBy: 'new-origin' },
    ], messages: [
      { role: 'system', content: '原角色卡', timestamp: 0 },
      message([{ type: 'toolCall', id: 'old-call', name: 'delegate_skill', arguments: { task: '先前任务' } },
        { type: 'toolCall', id: 'new-call', name: 'delegate_skill', arguments: { task: '继续任务' } }]),
      ...[['old-call', 'old-child'], ['new-call', 'new-child']].map(([toolCallId, childId]) => ({ role: 'toolResult', toolCallId, toolName: 'delegate_skill',
        content: [{ type: 'text', text: JSON.stringify({ childId, status: 'running' }) }], isError: false, timestamp: 1 })),
      text('任务仍在执行'),
    ] };
    const stream: StreamFn = (_model, context) => {
      const results = context.messages.filter(item => item.role === 'toolResult');
      expect(JSON.stringify(results[0])).not.toContain('后台失败详情');
      expect(JSON.stringify(results[1])).toContain('后台失败详情');
      expect(JSON.stringify(context.messages.filter(item => item.role === 'system'))).not.toContain('后台失败详情');
      return complete(text('外部任务失败'));
    };
    const { turn, runtime: unused } = setup(stream); unused.dispose();
    const runtime = new PiConversation('external-linked', stream);
    Object.assign(runtime['saved'], saved);
    try {
      const result = await runtime.run({ ...turn, requestId: 'report-final', text: '', settlement: { role: 'settlement', id: 'report-final',
        taskId: 'same-task', childId: 'new-child', status: 'failed', text: '后台失败详情', timestamp: 2 } });
      expect(result.text).toBe('外部任务失败');
      expect(runtime.agent.state.messages.filter(item => item.role === 'settlement')).toHaveLength(1);
    } finally { runtime.dispose(); }
  });

  it('exposes list_reminders directly to the core agent for owners and hides it for non-owner members', async () => {
    let seenParentTools: string[] = [];
    const stream: StreamFn = (_model, context) => {
      seenParentTools = getCurrentTools(context.messages).map(tool => tool.name);
      if (context.messages.some(item => item.role === 'toolResult')) {
        return complete(text('当前有一条 08:00 每日资讯提醒'));
      }
      if (seenParentTools.includes('list_reminders')) {
        return complete(message([{ type: 'toolCall', id: 'call-list', name: 'list_reminders', arguments: {} }]));
      }
      return complete(text('没有提醒查询权限'));
    };
    const { runtime, turn, invoke } = setup(stream);
    const onReminder = vi.fn(async () => ({ count: 1, reminders: [{ id: 'rem-daily', task: '每日资讯', dueAtLocal: '2026-12-20 08:00:00' }] }));
    try {
      const ownerResult = await runCoreAgent({
        conversation: runtime,
        config: turn.config,
        text: '我现在有哪些定时提醒？',
        requestId: 'owner-list',
        sessionScope: { source: 'local', conversationId: 'desktop' },
        openSession: turn.openSession,
        onReminder,
        deliver: async () => {},
      });
      expect(seenParentTools).toContain('list_reminders');
      expect(onReminder).toHaveBeenCalledWith({ action: 'list' });
      expect(ownerResult.rawText).toContain('08:00');
      expect(invoke).not.toHaveBeenCalledWith(expect.objectContaining({ command: 'tools.history' }));

      const memberResult = await runtime.run({
        ...turn,
        requestId: 'member-list',
        text: '查一下提醒',
        sessionScope: { source: 'plugin:feishu', conversationId: 'oc_group', senderId: 'u_other' },
        extraParentTools: [{
          name: 'list_reminders',
          label: 'list_reminders',
          description: 'list',
          parameters: { type: 'object', properties: {} } as never,
          execute: async () => ({ content: [{ type: 'text', text: '{}' }], details: {} }),
        }],
      });
      expect(seenParentTools).not.toContain('list_reminders');
      expect(memberResult.text).toBe('没有提醒查询权限');
    } finally { runtime.dispose(); }
  });
});
