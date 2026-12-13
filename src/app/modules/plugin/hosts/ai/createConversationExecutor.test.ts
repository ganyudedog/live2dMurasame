import type { Stage2LLMConfig, Stage2LLMRequest } from '@app/modules/ai/modules/llm/domain/types';
const { replyModel } = vi.hoisted(() => ({ replyModel: vi.fn<(config: Stage2LLMConfig, request: Stage2LLMRequest) => Promise<{ rawText: string; usedModel?: string; usage?: never }>>() }));
import { saveLlmSelection } from '@app/shared/state-bus/llmSelectionCache';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConfigService } from '@app/shared/config/ConfigService';
import type { LogService } from '@app/shared/logging/LogService';
import { requestStructuredLLM } from '@app/modules/ai/modules/llm/infrastructure/llmClient';
import { createDefaultConversationExecutor } from './createConversationExecutor';
import { runCoreAgent } from '@app/modules/ai/modules/llm/application/coreAgent';
vi.mock('@app/modules/ai/modules/llm/application/coreAgent', () => ({ runCoreAgent: vi.fn(async options => {
  const response = await replyModel(options.config, options.reply);
  return { ...response, usedModel: response.usedModel ?? options.config.model ?? '', handled: false, context: '' };
}) }));

vi.mock('@app/modules/ai/modules/llm/infrastructure/llmClient', () => ({
  requestStructuredLLM: vi.fn(),
}));

describe('plugin conversation persona injection', () => {
  replyModel.mockResolvedValue({ rawText: '{"sentences":[{"display_text":"你好"}]}' });
  it('keeps remote tool results in both the reply and conversation archive', async () => {
    const appendConversation = vi.fn(); const loadRecentTurns = vi.fn();
    const open = vi.fn(async () => 'session'); const close = vi.fn(async () => {});
    vi.stubGlobal('window', { MemoryAPI: { appendConversation, loadRecentTurns }, CliAPI: { open, close, reply: vi.fn(async () => {}) } });
    vi.mocked(runCoreAgent).mockImplementationOnce(async options => ({ ...await replyModel(options.config, { ...options.reply!, toolContext: 'accepted task-remote' }), usedModel: 'host-model', handled: true, context: 'accepted task-remote' }));
    const config = { activeModelPath: '/model', globalModelConfig: { llmModels: [{ id: 'host-model', efforts: ['low'], effortsSource: 'probe', probedAt: 1 }], apiKey: 'key' } } as unknown as ConfigService;
    const trace = { record: vi.fn(), end: vi.fn(), fail: vi.fn(), traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) };
    const beginTrace = vi.fn(() => trace);
    const log = { contextRegistry: { register: () => ({ beginTrace, dispose: vi.fn() }) } } as unknown as LogService;
    const execute = createDefaultConversationExecutor(config, log);
    await execute({ source: 'plugin:another-platform', conversationId: 'private', interaction: { mode: 'queue' } },
      { text: '开发任务', sender: { id: 'user' }, memoryArchive: { platform: 'other', scope: 'private', id: 'user' } },
      { requestId: 'request-remote', channelId: 'channel', conversationId: 'private', signal: new AbortController().signal, emit: vi.fn() });
    expect(open).toHaveBeenCalledWith({ channelKey: 'private', source: 'plugin:another-platform', conversationId: 'private', senderId: 'user',
      memoryArchive: { platform: 'other', scope: 'private', id: 'user' } });
    expect(beginTrace).toHaveBeenCalledWith('plugin.conversation', expect.anything(), 'plugin.conversation');
    expect(runCoreAgent).toHaveBeenCalledWith(expect.objectContaining({
      requestId: 'request-remote',
      parent: { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) },
    }));
    expect(vi.mocked(runCoreAgent).mock.lastCall?.[0].reply?.systemPrompt).toBeTruthy();
    expect(loadRecentTurns).not.toHaveBeenCalled();
    expect(appendConversation).toHaveBeenCalledWith(expect.objectContaining({ userText: '开发任务', assistantText: '你好', toolContext: 'accepted task-remote' }));
    expect(replyModel).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ toolContext: 'accepted task-remote' }));
    expect(close).toHaveBeenCalledWith('session');
  });
  it('uses core history for an owner private conversation without preloading a narrower history', async () => {
    const appendConversation = vi.fn();
    const loadRecentTurns = vi.fn(async () => ({ turns: [{ userText: '窄范围', assistantText: '旧回复' }] }));
    const recallEpisodes = vi.fn(async () => ({ text: '窄范围召回' }));
    const open = vi.fn(async () => 'session'); const close = vi.fn(async () => {});
    vi.stubGlobal('window', { MemoryAPI: {
      get: vi.fn(async () => ({ coreText: '长期记忆' })), appendConversation, loadRecentTurns, recallEpisodes,
    }, CliAPI: { open, close, reply: vi.fn(async () => {}) } });
    vi.mocked(runCoreAgent).mockImplementationOnce(async options => ({ ...await replyModel(options.config, { ...options.reply!, toolContext: '合并的核心历史查询结果' }), usedModel: 'host-model', handled: true, context: '合并的核心历史查询结果' }));
    const config = { activeModelPath: '/character', globalModelConfig: { llmModels: [{ id: 'host-model', efforts: ['low'], effortsSource: 'probe', probedAt: 1 }], apiKey: 'key' } } as unknown as ConfigService;
    const log = { contextRegistry: { register: () => ({ beginTrace: () => ({ end: vi.fn(), fail: vi.fn(), record: vi.fn(), traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) }), dispose: vi.fn() }) } } as unknown as LogService;
    const execute = createDefaultConversationExecutor(config, log);
    await execute({ source: 'plugin:feishu', conversationId: 'feishu', interaction: { mode: 'concurrent', maxConcurrent: 2 } }, {
      text: '还记得吗', isOwner: true, sender: { id: 'owner-id' }, memoryArchive: { platform: 'feishu', scope: 'private', id: 'owner-room' },
    }, { channelId: 'channel', requestId: 'owner-request', conversationId: 'owner-room', signal: new AbortController().signal, emit: vi.fn() });
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ verifiedPrivateOwner: true, senderId: 'owner-id' }));
    expect(appendConversation).toHaveBeenCalledWith(expect.objectContaining({ isOwner: true, archive: { platform: 'feishu', scope: 'private', id: 'owner-room' } }));
    expect(loadRecentTurns).not.toHaveBeenCalled();
    expect(recallEpisodes).not.toHaveBeenCalled();
    expect(runCoreAgent).toHaveBeenCalledWith(expect.objectContaining({ conversation: expect.anything(), openSession: expect.any(Function) }));
    expect(replyModel).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
      toolContext: '合并的核心历史查询结果',
    }));
    expect(close).toHaveBeenCalledWith('session');
  });
  it('keeps the plugin owner role in a group and passes a plain group archive', async () => {
    const get = vi.fn(async () => ({ coreText: '长期记忆' }));
    const open = vi.fn(async () => 'session');
    vi.stubGlobal('window', { MemoryAPI: { get, appendConversation: vi.fn(async () => ({ state: {} })) }, CliAPI: { open, close: vi.fn(async () => {}), reply: vi.fn(async () => {}) } });
    vi.mocked(runCoreAgent).mockImplementationOnce(async options => ({ ...await replyModel(options.config, { ...options.reply!, toolContext: '' }), usedModel: 'host-model', handled: false, context: '' }));
    const config = { activeModelPath: '/character', globalModelConfig: { llmModels: [{ id: 'host-model', efforts: ['low'], effortsSource: 'probe', probedAt: 1 }], apiKey: 'key' } } as unknown as ConfigService;
    const log = { contextRegistry: { register: () => ({ beginTrace: () => ({ end: vi.fn(), fail: vi.fn(), record: vi.fn(), traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) }), dispose: vi.fn() }) } } as unknown as LogService;
    const execute = createDefaultConversationExecutor(config, log);
    await execute({ source: 'plugin:live2d.napcat-bridge', conversationId: 'qq', interaction: { mode: 'queue' } }, {
      text: '今年的奖给了谁', isOwner: true, sender: { id: '2655314552' },
      memoryArchive: { platform: 'qq', scope: 'group', id: '1077396110' },
    }, { channelId: 'channel', requestId: 'group-owner', conversationId: 'qq:group:1077396110', signal: new AbortController().signal, emit: vi.fn() });
    expect(get).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalledWith(expect.objectContaining({
      verifiedPrivateOwner: true, senderId: '2655314552',
      memoryArchive: { platform: 'qq', scope: 'group', id: '1077396110' },
    }));
    expect(runCoreAgent).toHaveBeenCalledWith(expect.objectContaining({ sessionScope: expect.objectContaining({ verifiedPrivateOwner: true }) }));
  });
  afterEach(() => vi.unstubAllGlobals());
  it('recalls the selected archive and saves only successful, non-cancelled replies', async () => {
    const appendConversation = vi.fn(async () => ({ state: {} }));
    const recallEpisodes = vi.fn(async () => ({ text: '上次讨论了杭州旅游' }));
    const loadRecentTurns = vi.fn(async () => ({ turns: [{ date: '2026-10-23', time: '12:00', conversationCount: 1, userText: '能说喜欢我吗', assistantText: '有些不好意思', sender: { id: '123' } }] }));
    vi.stubGlobal('window', { MemoryAPI: { appendConversation, recallEpisodes, loadRecentTurns } });
    const config = { activeModelPath: '/character', globalModelConfig: { llmModels: [{ id: 'host-model', efforts: ['low'], effortsSource: 'probe', probedAt: 1 }], apiKey: 'test' } };
    const log = { contextRegistry: { register: () => ({
      beginTrace: () => ({ end: vi.fn(), fail: vi.fn(), record: vi.fn() }), dispose: vi.fn(),
    }) } };
    const execute = createDefaultConversationExecutor(config as unknown as ConfigService, log as unknown as LogService);
    const archive = { platform: 'qq', scope: 'group' as const, id: '12345' };
    const controller = new AbortController();
    const context = { channelId: 'c', requestId: 'r', conversationId: 'g', signal: controller.signal, emit: vi.fn() };
    const options = { source: 'example', conversationId: 'g', interaction: { mode: 'queue' as const } };
    await execute(options, { text: '杭州旅游', memoryArchive: archive, sender: { id: '456' } }, context);
    expect(loadRecentTurns).not.toHaveBeenCalled();
    expect(vi.mocked(replyModel).mock.lastCall![1].historyMessages).toBeUndefined();
    expect(appendConversation).toHaveBeenCalledWith(expect.objectContaining({ sender: { id: '456' }, conversationId: 'g' }));
    expect(recallEpisodes).not.toHaveBeenCalled();
    expect(vi.mocked(replyModel).mock.lastCall![1].systemPrompt).not.toContain('上次讨论了杭州旅游');
    expect(appendConversation).toHaveBeenCalledWith(expect.objectContaining({ archive, userText: '杭州旅游', assistantText: '你好' }));
    controller.abort();
    await execute(options, { text: '取消的请求', images: ['data:image/png;base64,AQID'], memoryArchive: archive }, context);
    expect(appendConversation).toHaveBeenCalledTimes(1);
    vi.mocked(replyModel).mockRejectedValueOnce(new Error('offline'));
    await execute(options, { text: '失败的请求', images: ['data:image/png;base64,AQID'], memoryArchive: archive }, { ...context, signal: new AbortController().signal });
    expect(appendConversation).toHaveBeenCalledTimes(1);
  });
  it.each([true, false])('uses the ordinary personal-memory flow only when requested (archive=%s)', async (withArchive) => {
    vi.mocked(requestStructuredLLM).mockClear();
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(requestStructuredLLM).mockImplementationOnce(async () => {
      await blocked;
      return { rawText: JSON.stringify({ coreText: '# 核心记忆\n共同经历', processedThroughCount: 2 }), usedModel: 'memory' };
    });
    const personalState = { coreText: '# 核心记忆', state: { conversationCount: 2, lastConsolidatedCount: 0 }, pendingThroughCount: 2, pendingEpisodeText: '自己的经历'.repeat(500) };
    const appendConversation = vi.fn(async (payload: { archive?: unknown }) => payload.archive ? { state: {} } : personalState);
    const get = vi.fn();
    const consolidate = vi.fn(async () => ({}));
    vi.stubGlobal('window', { MemoryAPI: { appendConversation, get, consolidate } });
    const config = { activeModelPath: '/character', globalModelConfig: { llmModels: [{ id: 'host-model', efforts: ['low'], effortsSource: 'probe', probedAt: 1 }], apiKey: 'test', memoryModel: 'memory' } };
    const log = { contextRegistry: { register: () => ({ beginTrace: () => ({ end: vi.fn(), fail: vi.fn(), record: vi.fn() }), dispose: vi.fn() }) } };
    const execute = createDefaultConversationExecutor(config as unknown as ConfigService, log as unknown as LogService);
    const options = { source: 'example', conversationId: 'room', interaction: { mode: 'queue' as const } };
    const context = { channelId: 'c', requestId: 'r', conversationId: 'room', signal: new AbortController().signal, emit: vi.fn() };
    const request = { text: '本人原文\n引用内容', ...(withArchive ? { memoryArchive: { platform: 'example', scope: 'group' as const, id: '30003' } } : {}) };
    await execute(options, request, context);
    expect(appendConversation).toHaveBeenCalledTimes(withArchive ? 1 : 0);
    expect(consolidate).not.toHaveBeenCalled();
    appendConversation.mockClear();
    await execute(options, { ...request, personalMemory: { userText: '本人原文' } }, context);
    expect(appendConversation).toHaveBeenCalledTimes(withArchive ? 2 : 1);
    expect(appendConversation).toHaveBeenLastCalledWith({ modelPath: '/character', userText: '本人原文', assistantText: '你好', at: expect.any(Number), receivedAt: expect.any(Number), completedAt: expect.any(Number), origin: request.memoryArchive, requestId: 'r', toolContext: '', sender: undefined, conversationId: JSON.stringify(['example', 'room']) });
    expect(get).not.toHaveBeenCalled();
    expect(requestStructuredLLM).toHaveBeenCalledWith(expect.objectContaining({ model: 'memory' }), expect.objectContaining({ cachePurpose: 'memory' }));
    expect(context.emit).toHaveBeenCalledWith(expect.objectContaining({ status: 'done' }));
    expect(consolidate).not.toHaveBeenCalled();
    const next = { ...context, requestId: 'next', emit: vi.fn() };
    await execute(options, { text: '下一轮' }, next);
    expect(next.emit).toHaveBeenCalledWith(expect.objectContaining({ status: 'done' }));
    release();
    await vi.waitFor(() => expect(consolidate).toHaveBeenCalledOnce());
    expect(consolidate).toHaveBeenCalledWith(expect.objectContaining({ modelPath: '/character', processedThroughCount: 2 }));
    appendConversation.mockClear();
    vi.mocked(replyModel).mockRejectedValueOnce(new Error('offline'));
    await execute(options, { ...request, personalMemory: { userText: '本人原文' } }, context);
    expect(appendConversation).not.toHaveBeenCalled();
    await execute(options, { ...request, personalMemory: { userText: '本人原文' } }, { ...context, signal: AbortSignal.abort() });
    expect(appendConversation).not.toHaveBeenCalled();
  });

  it('injects the character persona and the plugin prompt without a desktop address or relationship', async () => {
    const config = {
      globalModelConfig: { llmModels: [{ id: 'host-model', efforts: ['low'], effortsSource: 'probe', probedAt: 1 }], apiKey: 'test' },
      modelConfig: { persona: { name: '丛雨', userAddress: '主人', voice: '温柔\n简洁', examples: '示例一句', boundaries: '不编造经历', notes: '现代' } },
    };
    const log = { contextRegistry: { register: () => ({
      beginTrace: () => ({ end: vi.fn(), fail: vi.fn() }), dispose: vi.fn(),
    }) } };
    const execute = createDefaultConversationExecutor(config as unknown as ConfigService, log as unknown as LogService);
    const options = { source: 'example', conversationId: 'group', interaction: { mode: 'queue' as const }, systemPrompt: '群聊场景' };
    const context = { channelId: 'channel', requestId: 'request', conversationId: 'group', signal: new AbortController().signal, emit: vi.fn() };
    await execute(options, { text: '你好' }, context);
    const first = vi.mocked(replyModel).mock.lastCall![1];
    expect(first.systemPrompt).toContain('[名字]\n丛雨');
    expect(first.systemPrompt).toContain('[性格与口吻]\n温柔\n简洁');
    expect(first.systemPrompt).toContain('[示例对话]\n示例一句');
    expect(first.systemPrompt).toContain('[边界]\n不编造经历');
    expect(first.systemPrompt).toContain('[补充设定]\n现代');
    expect(first.systemPrompt).toContain('群聊场景');
    expect(first.systemPrompt).not.toContain('对用户的称呼');
    expect(first.systemPrompt).not.toContain('主人');
    expect(first.systemPrompt).not.toContain('[当前关系]');
    expect(first.systemPrompt).not.toContain('阶段：亲近');
    expect(first.memoryContext).toBeUndefined();
    expect(first.actionCapability).toBeUndefined();

    config.modelConfig.persona.voice = '活泼';
    await execute(options, { text: '你好', systemPrompt: '[当前关系]\n阶段：信赖。\n[对当前发言人的称呼]\n小王' }, context);
    const next = vi.mocked(replyModel).mock.lastCall![1];
    expect(next.systemPrompt).toContain('[性格与口吻]\n活泼');
    expect(next.systemPrompt).not.toContain('温柔');
    expect(next.systemPrompt).toContain('阶段：信赖');
    expect(next.systemPrompt).toContain('小王');
    expect(next.systemPrompt).not.toContain('阶段：亲近');
    expect(next.systemPrompt).not.toContain('群聊场景');
  });

  it('keeps archives apart and does not read a desktop relationship for any sender', async () => {
    const appendConversation = vi.fn(async () => ({ state: {} }));
    const loadRecentTurns = vi.fn(async () => ({ turns: [] }));
    const recallEpisodes = vi.fn(async () => ({ text: '', matches: [] }));
    const get = vi.fn(async () => ({ coreText: '## 当前关系\n- 阶段：信赖。直接叫名字。' }));
    vi.stubGlobal('window', { MemoryAPI: { appendConversation, loadRecentTurns, recallEpisodes, get } });
    const config = { activeModelPath: '/character', globalModelConfig: { llmModels: [{ id: 'host-model', efforts: ['low'], effortsSource: 'probe', probedAt: 1 }], apiKey: 'test' }, modelConfig: { persona: { userAddress: '主人' } } };
    const log = { contextRegistry: { register: () => ({ beginTrace: () => ({ end: vi.fn(), fail: vi.fn(), record: vi.fn() }), dispose: vi.fn() }) } };
    const execute = createDefaultConversationExecutor(config as unknown as ConfigService, log as unknown as LogService);
    const archive = { platform: 'qq', scope: 'group' as const, id: '30003' };
    const privateArchive = { platform: 'qq', scope: 'private' as const, id: '10001' };
    const context = { channelId: 'c', requestId: 'r', conversationId: 'qq:group:30003', signal: new AbortController().signal, emit: vi.fn() };
    const options = { source: 'astrbot', conversationId: 'qq:group:30003', interaction: { mode: 'queue' as const } };
    await execute(options, {
      text: '群里说一句', sender: { id: '10001', displayName: '主人号' }, memoryArchive: archive,
      systemPrompt: '[当前关系]\n阶段：信赖。',
    }, context);
    expect(get).not.toHaveBeenCalled();
    expect(loadRecentTurns).not.toHaveBeenCalled();
    const prompt = vi.mocked(replyModel).mock.lastCall![1].systemPrompt as string;
    expect(prompt).toContain('阶段：信赖');
    expect(prompt).not.toContain('阶段：亲近');
    expect(prompt).not.toContain('对用户的称呼');
    expect(appendConversation).toHaveBeenCalledWith(expect.objectContaining({ archive, userText: '群里说一句', sender: { id: '10001', displayName: '主人号' } }));

    await execute(options, {
      text: '私聊', sender: { id: '10001' }, memoryArchive: privateArchive, systemPrompt: '[当前关系]\n阶段：认识。',
    }, context);
    expect(loadRecentTurns).not.toHaveBeenCalled();
    expect(appendConversation).toHaveBeenLastCalledWith(expect.objectContaining({ archive: privateArchive, userText: '私聊' }));
    expect(get).not.toHaveBeenCalled();
  });

  it('drops a stale reply when the character changes and hides provider errors', async () => {
    const appendConversation = vi.fn(async () => ({ state: {} }));
    vi.stubGlobal('window', { MemoryAPI: { appendConversation } });
    const config = { activeModelPath: '/character-a' as string | null, globalModelConfig: { llmModels: [{ id: 'host-model', efforts: ['low'], effortsSource: 'probe', probedAt: 1 }], apiKey: 'test' } };
    const fail = vi.fn();
    const log = { contextRegistry: { register: () => ({ beginTrace: () => ({ end: vi.fn(), fail, record: vi.fn() }), dispose: vi.fn() }) } };
    const execute = createDefaultConversationExecutor(config as unknown as ConfigService, log as unknown as LogService);
    let finish: () => void = () => {};
    vi.mocked(replyModel).mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({ rawText: '{"sentences":[{"display_text":"迟到"}]}', usedModel: 'test' });
    }));
    const emit = vi.fn();
    const pending = execute(
      { source: 'astrbot', conversationId: 'g', interaction: { mode: 'queue' as const } },
      { text: '迟到的回复', memoryArchive: { platform: 'qq', scope: 'group', id: '30003' } },
      { channelId: 'c', requestId: 'r', conversationId: 'g', signal: new AbortController().signal, emit },
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    config.activeModelPath = '/character-b';
    finish();
    await pending;
    expect(appendConversation).not.toHaveBeenCalled();
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ status: 'error', text: '', error: 'model_switched' }));

    const secret = 'sk-supersecretkey';
    vi.mocked(replyModel).mockRejectedValueOnce(new Error(`provider ${secret} https://api.example.com/v1`));
    const leaked = vi.fn();
    await execute(
      { source: 'astrbot', conversationId: 'g', interaction: { mode: 'queue' as const } },
      { text: '失败' },
      { channelId: 'c', requestId: 'r3', conversationId: 'g', signal: new AbortController().signal, emit: leaked },
    );
    const payload = leaked.mock.calls.at(-1)?.[0];
    expect(payload).toEqual(expect.objectContaining({ status: 'error', text: '', error: 'generation_failed' }));
    expect(JSON.stringify(payload)).not.toContain(secret);
    expect(JSON.stringify(payload)).not.toContain('https://');
    expect(JSON.stringify(fail.mock.calls)).not.toContain(secret);
  });

  it('archives on the model path captured when execution starts', async () => {
    const appendConversation = vi.fn(async () => ({ state: {} }));
    const loadRecentTurns = vi.fn(async () => ({ turns: [] }));
    const recallEpisodes = vi.fn(async () => ({ text: '', matches: [] }));
    vi.stubGlobal('window', { MemoryAPI: { appendConversation, loadRecentTurns, recallEpisodes } });
    const config = { activeModelPath: '/character-a' as string | null, globalModelConfig: { llmModels: [{ id: 'host-model', efforts: ['low'], effortsSource: 'probe', probedAt: 1 }], apiKey: 'test' } };
    const log = { contextRegistry: { register: () => ({ beginTrace: () => ({ end: vi.fn(), fail: vi.fn(), record: vi.fn() }), dispose: vi.fn() }) } };
    const execute = createDefaultConversationExecutor(config as unknown as ConfigService, log as unknown as LogService);
    const archive = { platform: 'qq', scope: 'group' as const, id: '30003' };
    const options = { source: 'astrbot', conversationId: 'g', interaction: { mode: 'queue' as const } };
    const emit = vi.fn();
    let finish: () => void = () => {};
    vi.mocked(replyModel).mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({ rawText: '{"sentences":[{"display_text":"迟到"}]}', usedModel: 'test' });
    }));
    const pending = execute(options, { text: '迟到', memoryArchive: archive }, {
      channelId: 'c', requestId: 'r', conversationId: 'g', signal: new AbortController().signal, emit,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(loadRecentTurns).not.toHaveBeenCalled();
    expect(recallEpisodes).not.toHaveBeenCalled();
    config.activeModelPath = '/character-b';
    finish();
    await pending;
    expect(appendConversation).not.toHaveBeenCalled();
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ status: 'error', text: '', error: 'model_switched' }));

    vi.mocked(replyModel).mockResolvedValueOnce({ rawText: '{"sentences":[{"display_text":"新的"}]}', usedModel: 'test' });
    await execute(options, { text: '现在', memoryArchive: archive }, {
      channelId: 'c', requestId: 'r2', conversationId: 'g', signal: new AbortController().signal, emit: vi.fn(),
    });
    expect(loadRecentTurns).not.toHaveBeenCalled();
    expect(appendConversation).toHaveBeenCalledTimes(1);
    expect(appendConversation).toHaveBeenCalledWith(expect.objectContaining({
      modelPath: '/character-b', archive, userText: '现在', assistantText: '新的',
    }));
  });

  it('does not invent the desktop relationship when the plugin prompt is empty', async () => {
    vi.stubGlobal('window', { MemoryAPI: {} });
    const config = { activeModelPath: '/character', globalModelConfig: { llmModels: [{ id: 'host-model', efforts: ['low'], effortsSource: 'probe', probedAt: 1 }], apiKey: 'test' }, modelConfig: { persona: { userAddress: '主人' } } };
    const log = { contextRegistry: { register: () => ({ beginTrace: () => ({ end: vi.fn(), fail: vi.fn(), record: vi.fn() }), dispose: vi.fn() }) } };
    const execute = createDefaultConversationExecutor(config as unknown as ConfigService, log as unknown as LogService);
    await execute(
      { source: 'astrbot', conversationId: 'g', interaction: { mode: 'queue' as const } },
      { text: '你好' },
      { channelId: 'c', requestId: 'r', conversationId: 'g', signal: new AbortController().signal, emit: vi.fn() },
    );
    const prompt = vi.mocked(replyModel).mock.lastCall?.[1].systemPrompt as string;
    expect(prompt).not.toContain('阶段：亲近');
    expect(prompt).not.toContain('对用户的称呼');
    expect(prompt).not.toContain('主人');
    expect(prompt).not.toContain('你是 Live2D 桌宠');
  });

  it('logs a parse failure without the response body', async () => {
    const secret = 'sk-supersecretkey';
    vi.stubGlobal('window', { MemoryAPI: {} });
    const config = { activeModelPath: '/character', globalModelConfig: { llmModels: [{ id: 'host-model', efforts: ['low'], effortsSource: 'probe', probedAt: 1 }], apiKey: 'test' } };
    const record = vi.fn();
    const fail = vi.fn();
    const log = { contextRegistry: { register: () => ({ beginTrace: () => ({ end: vi.fn(), fail, record }), dispose: vi.fn() }) } };
    const execute = createDefaultConversationExecutor(config as unknown as ConfigService, log as unknown as LogService);
    const emit = vi.fn();
    vi.mocked(replyModel).mockResolvedValueOnce({ rawText: `{${secret} "token":"${secret}"}`, usedModel: 'test' });
    await execute(
      { source: 'astrbot', conversationId: 'g', interaction: { mode: 'queue' as const } },
      { text: '坏回复' },
      { channelId: 'c', requestId: 'r', conversationId: 'g', signal: new AbortController().signal, emit },
    );
    const logged = JSON.stringify(record.mock.calls) + JSON.stringify(fail.mock.calls) + JSON.stringify(emit.mock.calls);
    expect(logged).not.toContain(secret);
    expect(logged).not.toContain('rawPreview');
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ status: 'error', text: '', error: 'generation_failed' }));
  });

  it('authorizes the original sender while the tool loop sees the composed text', async () => {
    const appendConversation = vi.fn(async () => ({ state: {} }));
    const open = vi.fn(async () => 'session');
    const close = vi.fn(async () => {});
    vi.stubGlobal('window', {
      MemoryAPI: { appendConversation, loadRecentTurns: vi.fn(async () => ({ turns: [] })), recallEpisodes: vi.fn(async () => ({ text: '' })) },
      CliAPI: { open, close, invoke: vi.fn(), claim: vi.fn(), finish: vi.fn(), reply: vi.fn(async () => {}), compact: vi.fn() },
    });
    const config = {
      activeModelPath: '/character',
      globalModelConfig: { llmModels: [{ id: 'host-model', efforts: ['low'], effortsSource: 'probe', probedAt: 1 }], apiKey: 'test' },
      modelConfig: { persona: { name: '丛雨', userAddress: '主人' } },
    };
    const log = { contextRegistry: { register: () => ({ beginTrace: () => ({ end: vi.fn(), fail: vi.fn(), record: vi.fn() }), dispose: vi.fn() }) } };
    const execute = createDefaultConversationExecutor(config as unknown as ConfigService, log as unknown as LogService);
    const composed = [
      '他是谁',
      '[当前消息点名的其他人]\nid=2904725137 名字=冰霓 称呼=阿霓',
      '[引用的先前发言]\n发送者：{"id":"10086"}\n内容：原话',
    ].join('\n\n');
    vi.mocked(replyModel).mockClear();
    await execute(
      { source: 'astrbot', conversationId: 'qq:group:30003', interaction: { mode: 'queue' as const } },
      {
        text: composed,
        sender: { id: '2655314552', displayName: '南柯一梦' },
        memoryArchive: { platform: 'qq', scope: 'group', id: '30003' },
        systemPrompt: '[当前关系]\n阶段：认识。\n[对当前发言人的称呼]\n南柯一梦',
      },
      { channelId: 'c', requestId: 'who', conversationId: 'qq:group:30003', signal: new AbortController().signal, emit: vi.fn() },
    );
    const prompt = vi.mocked(replyModel).mock.lastCall![1].systemPrompt as string;
    const userText = vi.mocked(replyModel).mock.lastCall![1].userText as string;
    expect(prompt).toContain('[名字]\n丛雨');
    expect(prompt).toContain('阶段：认识');
    expect(prompt).toContain('南柯一梦');
    expect(prompt).not.toContain('2904725137');
    expect(prompt).not.toContain('原话');
    expect(prompt).not.toContain('阶段：亲近');
    expect(prompt).not.toContain('对用户的称呼');
    expect(userText).toContain('2655314552');
    expect(userText).toContain('id=2904725137');
    expect(userText).toContain('称呼=阿霓');
    expect(userText).toContain('原话');
    expect(open).toHaveBeenCalledWith({ channelKey: 'qq:group:30003', source: 'astrbot', conversationId: 'qq:group:30003', senderId: '2655314552',
      memoryArchive: { platform: 'qq', scope: 'group', id: '30003' } });
    expect(open).not.toHaveBeenCalledWith(expect.objectContaining({ senderId: '2904725137' }));
    expect(open).not.toHaveBeenCalledWith(expect.objectContaining({ senderId: '10086' }));
    const toolText = vi.mocked(runCoreAgent).mock.lastCall![0].text;
    expect(toolText).toBe(composed);
    expect(toolText).toContain('2904725137');
    expect(toolText).not.toContain('3983762587');
    expect(appendConversation).toHaveBeenCalledWith(expect.objectContaining({
      userText: composed,
      sender: { id: '2655314552', displayName: '南柯一梦' },
      archive: { platform: 'qq', scope: 'group', id: '30003' },
    }));
  });

  it('passes the scene already given to the reply model into the tool coordinator', async () => {
    const scene = '[可选 QQ 收藏表情]\n[{"description":"得意"}]';
    vi.stubGlobal('window', { MemoryAPI: { appendConversation: vi.fn(), loadRecentTurns: vi.fn() }, CliAPI: { open: vi.fn(async () => 'session'), close: vi.fn(async () => {}), reply: vi.fn(async () => {}) } });
    const config = { activeModelPath: '/model', globalModelConfig: { llmModels: [{ id: 'host-model', efforts: ['low'], effortsSource: 'probe', probedAt: 1 }], apiKey: 'key' } } as unknown as ConfigService;
    const log = { contextRegistry: { register: () => ({ beginTrace: () => ({ record: vi.fn(), end: vi.fn(), fail: vi.fn(), traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) }), dispose: vi.fn() }) } } as unknown as LogService;
    await createDefaultConversationExecutor(config, log)(
      { source: 'plugin:live2d.napcat-bridge', conversationId: 'qq:user:2655314552', interaction: { mode: 'queue' } },
      { text: '每天早上九点半喊我起床', sender: { id: '2655314552' }, systemPrompt: scene },
      { requestId: 'scene-request', channelId: 'channel', conversationId: 'qq:user:2655314552', signal: new AbortController().signal, emit: vi.fn() },
    );
    expect(runCoreAgent).toHaveBeenCalledWith(expect.objectContaining({ reply: expect.objectContaining({ systemPrompt: expect.stringContaining(scene) }) }));
  });
});

it('an existing channel follows host selection and supports an unauthenticated endpoint on its next request', async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal('window', { localStorage: { getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value) } });
  const models: PetLlmModel[] = ['first', 'second'].map((id) => ({ id, efforts: ['low', 'high'], effortsSource: 'probe', probedAt: 1 }));
  const config = { activeModelPath: '/character', globalModelConfig: { apiKey: 'key', baseURL: 'old-url', llmModels: models } };
  const log = { contextRegistry: { register: () => ({ beginTrace: () => ({ record: vi.fn(), end: vi.fn(), fail: vi.fn() }), dispose: vi.fn() }) } } as unknown as LogService;
  const execute = createDefaultConversationExecutor(config as unknown as ConfigService, log);
  const options = { source: 'test', conversationId: 'room', interaction: { mode: 'queue' as const } };
  const context = { channelId: 'channel', requestId: 'first-request', conversationId: 'room', signal: new AbortController().signal, emit: vi.fn() };
  saveLlmSelection(models, 'chat', { model: 'second', effort: 'high' });
  await execute(options, { text: '单次覆盖', reasoningEffort: 'low' }, { ...context, requestId: 'override' });
  expect(replyModel).toHaveBeenLastCalledWith(expect.objectContaining({ model: 'second' }), expect.objectContaining({ reasoningEffort: 'low' }));
  await execute(options, { text: '你好' }, context);
  expect(replyModel).toHaveBeenLastCalledWith(expect.objectContaining({ model: 'second' }), expect.objectContaining({ reasoningEffort: 'high' }));
  config.globalModelConfig = { apiKey: '', baseURL: 'new-url', llmModels: [{ id: 'new-first', efforts: ['none'], effortsSource: 'probe', probedAt: 2 }] };
  await execute(options, { text: '换接口后的下一轮', reasoningEffort: 'low' }, { ...context, requestId: 'second-request' });
  expect(replyModel).toHaveBeenLastCalledWith({ apiKey: '', baseURL: 'new-url', model: 'new-first', reasoningEffort: 'none',
    supportedEfforts: ['none'] }, expect.objectContaining({ reasoningEffort: 'none' }));
});
