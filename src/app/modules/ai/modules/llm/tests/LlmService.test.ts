import type { Stage2LLMConfig, Stage2LLMRequest } from '@app/modules/ai/modules/llm/domain/types';
const { replyModel } = vi.hoisted(() => ({ replyModel: vi.fn<(config: Stage2LLMConfig, request: Stage2LLMRequest) => Promise<{ rawText: string; usedModel?: string; usage?: import('../infrastructure/promptCache').PromptUsage }>>() }));
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LlmService } from '../service/LlmService';
import { requestStructuredLLM } from '../infrastructure/llmClient';
import type { TraceScope } from '@app/shared/logging/LogService';
import { shyAction } from '../../../../../../test/fixtures/actionCatalog';
import { LogService } from '@app/shared/logging/LogService';
import { runCoreAgent } from '../application/coreAgent';
vi.mock('../application/coreAgent', () => ({ runCoreAgent: vi.fn(async options => {
  const response = await replyModel(options.config, options.reply);
  return { ...response, usedModel: response.usedModel ?? options.config.model ?? '', handled: false, context: '' };
}) }));

vi.mock('../infrastructure/llmClient', () => ({ requestStructuredLLM: vi.fn() }));

const testModels = (): PetLlmModel[] => ['chat-model', 'first-model', 'memory-model', 'model', 'next-model', 'stale-model', 'user-alias']
  .map((id) => ({ id, efforts: [], effortsSource: 'none', probedAt: 0 }));

describe('LLM and RAG orchestration', () => {
  it('keeps task reports pending when the core query session cannot open', async () => {
    const snapshot = { globalModelConfig: { llmModels: testModels(), apiKey: 'key' } } as unknown as PetConfigSnapshot;
    const service = new LlmService({ getConfigSnapshot: () => snapshot, openCommands: async () => null });
    service.setConfig({ model: 'chat-model', apiKey: 'key' });
    const result = await service.ask('任务结果', {
      requestId: 'report-1', trace: { record: vi.fn() } as unknown as TraceScope,
      inboxItem: { kind: 'task', requestId: 'report-1', reportId: 'report-1', taskId: 'task-1', status: 'completed',
        source: 'local', conversationId: 'desktop', body: '任务结果', detail: '完成', isOwner: true },
    });
    expect(result).toMatchObject({ ok: false, error: '任务回报的查询会话不可用' });
    expect(runCoreAgent).not.toHaveBeenCalled();
    expect(replyModel).not.toHaveBeenCalled();
    service.dispose();
  });
  it('combines memory with tool results and archives the actual displayed reply', async () => {
    const get = vi.fn(async () => ({ coreText: '主人喜欢这个项目' })); const appendConversation = vi.fn();
    vi.stubGlobal('window', { MemoryAPI: { get, appendConversation } });
    const commands = { invoke: vi.fn(), claim: vi.fn(), finish: vi.fn(), close: vi.fn(async () => {}), reply: vi.fn(async () => {}), compact: vi.fn() };
    vi.mocked(runCoreAgent).mockImplementationOnce(async options => ({ ...await replyModel(options.config, { ...options.reply!, toolContext: 'task-123 queued' }), usedModel: 'model', handled: true, context: 'task-123 queued' }));
    const snapshot = { activeModelPath: '/character', globalModelConfig: { llmModels: testModels(), apiKey: 'key' }, modelConfig: { tts: { textLang: 'all_ja' }, actions: [] } } as unknown as PetConfigSnapshot;
    const service = new LlmService({ getConfigSnapshot: () => snapshot, openCommands: async () => commands });
    vi.mocked(replyModel).mockResolvedValueOnce({ rawText: '{"sentences":[{"display_text":"任务已接收","speak_text":"受け付けました"}]}', usedModel: 'model' });
    const images = ['data:image/png;base64,AQID'];
    const response = await service.ask('修复项目', { images, model: 'model', requestId: 'user-request', trace: { record: vi.fn() } as unknown as TraceScope,
      inboxItem: { kind: 'user', requestId: 'user-request', source: 'local', channelKey: 'desktop', conversationId: 'desktop', isOwner: true, body: '修复项目' } });
    expect(response.ok).toBe(true);
    expect(runCoreAgent).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'user-request', text: '修复项目', reply: expect.objectContaining({ images }) }));
    expect(runCoreAgent).toHaveBeenCalledWith(expect.objectContaining({ conversation: expect.anything(), openSession: expect.any(Function) }));
    expect(replyModel).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ images, toolContext: 'task-123 queued', memoryContext: expect.stringContaining('主人喜欢这个项目'), historyMessages: undefined }));
    expect(get).toHaveBeenCalled();
    expect(appendConversation).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'user-request', userText: '修复项目', assistantText: '任务已接收', toolContext: 'task-123 queued' }));
    expect(JSON.stringify(appendConversation.mock.calls)).not.toContain('base64');
    expect(commands.reply).toHaveBeenCalledWith('user-request', '任务已接收');
    expect(commands.close).toHaveBeenCalledTimes(1);
  });
  afterEach(() => { vi.clearAllMocks(); vi.unstubAllGlobals(); });

  it('uses the persisted memory model and depth for background consolidation', async () => {
    let memoryModel = 'memory-model';
    let depth: PetReasoningEffort | '' = 'high';
    const trace = { record: vi.fn() };
    const memory = { coreText: '# 核心记忆', pendingEpisodeText: '新的对话'.repeat(600), pendingThroughCount: 1,
      state: { conversationCount: 1, lastConsolidatedCount: 0, lastConversationAt: Date.now() } };
    vi.stubGlobal('window', { MemoryAPI: { get: vi.fn().mockResolvedValue(memory),
      appendConversation: vi.fn().mockResolvedValue(memory), consolidate: vi.fn().mockResolvedValue(memory) } });
    const service = new LlmService({ getConfigSnapshot: () => ({ activeModelPath: 'model-a', globalModelConfig: { llmModels: testModels(),
      apiKey: 'key', model: 'chat-model', memoryModel, memoryReasoningEffort: depth,
    }, modelConfig: { actions: [] } }) as unknown as PetConfigSnapshot });
    vi.mocked(replyModel).mockResolvedValue({ rawText: '{"sentences":[{"display_text":"你好"}]}', usedModel: 'chat-model' });
    // 对话模型由控制面板按前端选择下发；后端不再有单值 model 兜底。
    service.setConfig({ model: 'chat-model' });
    vi.mocked(requestStructuredLLM).mockResolvedValue({ rawText: '{"coreText":"# 核心记忆","processedThroughCount":1}', usedModel: 'memory-model' });
    await service.ask('你好', { trace: trace as unknown as TraceScope });
    // 记忆整理用独立模型，不借用对话模型。
    await vi.waitFor(() => expect(requestStructuredLLM).toHaveBeenLastCalledWith(
      expect.objectContaining({ model: 'memory-model' }),
      expect.objectContaining({ cachePurpose: 'memory', reasoningEffort: 'high' })));
    await new Promise((resolve) => setTimeout(resolve, 0));
    // 空深度不再有 “default” 语义：该模型不接受就不带这个参数。
    depth = '';
    await service.ask('你好', { trace: trace as unknown as TraceScope });
    await vi.waitFor(() => expect(vi.mocked(requestStructuredLLM).mock.lastCall![1]).not.toHaveProperty('reasoningEffort'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    // 没配记忆整理模型就不调用，也不回落到对话模型。
    memoryModel = '';
    const calls = vi.mocked(requestStructuredLLM).mock.calls.length;
    await service.ask('你好', { trace: trace as unknown as TraceScope });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(vi.mocked(requestStructuredLLM).mock.calls.length).toBe(calls);
    expect(trace.record).toHaveBeenCalledWith('memory.consolidation.skipped',
      expect.objectContaining({ reason: 'no-memory-model' }));
    service.dispose();
  });

  it('uses the injected live snapshot for both structured generation and dialogue', async () => {
    const remote = vi.fn(() => { throw new Error('global config must not be read'); });
    vi.stubGlobal('window', { SnapshotAPI: { getSnapshot: remote }, AIAPI: { getConfig: remote } });
    let snapshot = { globalModelConfig: { llmModels: testModels(), apiKey: ' first-key ', baseURL: ' http://first ' },
      modelConfig: { actions: [] } } as unknown as PetConfigSnapshot;
    const service = new LlmService({ getConfigSnapshot: () => snapshot });
    // 模型由控制面板按前端选择下发；凭据仍然逐次读快照。
    service.setConfig({ model: 'first-model' });
    vi.mocked(requestStructuredLLM).mockResolvedValue({ rawText: '{"actions":[]}', usedModel: 'first-model' });
    await service.requestStructured('generate actions', 'model parameters');
    expect(requestStructuredLLM).toHaveBeenCalledWith({ apiKey: 'first-key', model: 'first-model',
      baseURL: 'http://first', temperature: 0.4 }, expect.anything());

    // Electron 后续下发新快照时，下一次请求读取新配置，不保留构造时的副本。
    snapshot = { globalModelConfig: { llmModels: testModels(), apiKey: 'next-key', baseURL: 'http://next', displayLang: 'en' },
      modelConfig: { actions: [shyAction], tts: { textLang: 'all_en' } } } as unknown as PetConfigSnapshot;
    service.setConfig({ model: 'next-model' });
    vi.mocked(replyModel).mockResolvedValue({ rawText: '{"sentences":[{"display_text":"hello","speak_text":"hello"}]}', usedModel: 'next-model' });
    expect(await service.ask('hello', { trace: { record: vi.fn() } as unknown as TraceScope })).toMatchObject({ ok: true });
    expect(replyModel).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'next-key', model: 'next-model', baseURL: 'http://next' }),
      expect.objectContaining({ displayLang: 'en', speakLang: 'all_en', actionCapability: {
        actions: [{ id: 'shy', label: '害羞', category: 'emotion' }],
      } }));
    expect(remote).not.toHaveBeenCalled();
    service.dispose();
  });

  it('sends the action-table model and its own depth, and nothing when the model has no depth', async () => {
    const models = testModels();
    models.find(({ id }) => id === 'user-alias')!.efforts = ['low', 'medium'];
    const service = new LlmService({ getConfigSnapshot: () => ({ globalModelConfig: { llmModels: models,
      apiKey: 'key',
    }, modelConfig: { actions: [] } }) as unknown as PetConfigSnapshot });
    // 动作表的模型与深度同样来自前端缓存，由控制面板下发。
    service.setConfig({ model: 'user-alias', reasoningEffort: 'medium' });
    vi.mocked(requestStructuredLLM).mockResolvedValue({ rawText: '{"actions":[]}', usedModel: 'user-alias' });
    await service.requestStructured('generate', 'curves');
    expect(requestStructuredLLM).toHaveBeenLastCalledWith(expect.anything(),
      expect.objectContaining({ stream: true, reasoningEffort: 'medium' }));
    // 模型不接受深度时（空串）请求体里没有这个字段。
    models.find(({ id }) => id === 'user-alias')!.efforts = [];
    service.setConfig({ reasoningEffort: '' });
    await service.requestStructured('refine', 'curves');
    expect(vi.mocked(requestStructuredLLM).mock.lastCall![1]).not.toHaveProperty('reasoningEffort');
    // 对话请求带自己的深度，不会借用动作表的。
    vi.mocked(replyModel).mockResolvedValue({ rawText: '{"sentences":[{"display_text":"hello"}]}', usedModel: 'user-alias' });
    await service.ask('hello', { trace: { record: vi.fn() } as unknown as TraceScope });
    expect(vi.mocked(replyModel).mock.lastCall![1]).not.toHaveProperty('reasoningEffort');
    service.dispose();
  });

  it('refuses to generate actions without an explicit action model', async () => {
    const service = new LlmService({ getConfigSnapshot: () => ({ globalModelConfig: { llmModels: testModels(),
      apiKey: 'key',
    }, modelConfig: { actions: [] } }) as unknown as PetConfigSnapshot });
    // 删光模型后必须报错，而不是静默沿用上一次的模型或接口默认值。
    service.setConfig({ model: '' });
    await expect(service.requestStructured('generate', 'curves')).rejects.toThrow('未选择动作表模型');
    service.setConfig({ model: 'user-alias' });
    vi.mocked(requestStructuredLLM).mockResolvedValue({ rawText: '{"actions":[]}', usedModel: 'user-alias' });
    await expect(service.requestStructured('generate', 'curves')).resolves.toContain('actions');
    service.dispose();
  });

  it('reports missing injected configuration instead of reading stale global bridges', async () => {
    const remote = vi.fn(() => ({ apiKey: 'stale-key', model: 'stale-model' }));
    vi.stubGlobal('window', { SnapshotAPI: { getSnapshot: remote }, AIAPI: { getConfig: remote } });
    const service = new LlmService({ getConfigSnapshot: () => null });
    expect(service.getConfig()).toEqual({ apiKey: '', model: '', baseURL: '', temperature: 0.4 });
    expect(await service.ask('hello', { trace: { record: vi.fn() } as unknown as TraceScope }))
      .toMatchObject({ ok: false, error: expect.stringContaining('未配置 AI 模型') });
    await expect(service.requestStructured('generate', 'parameters')).rejects.toThrow('未选择动作表模型');
    expect(replyModel).not.toHaveBeenCalled();
    expect(requestStructuredLLM).not.toHaveBeenCalled();
    expect(remote).not.toHaveBeenCalled();
    service.dispose();
  });

  const setup = (ttsEnabled = true) => {
    const memory = { get: vi.fn().mockResolvedValue(null), appendConversation: vi.fn().mockResolvedValue(undefined) };
    vi.stubGlobal('window', { MemoryAPI: memory });
    const trace = { record: vi.fn(), traceId: 'trace' };
    let snapshot = { activeModelPath: 'pet', modelKey: 'pet-key', modelConfig: { actions: [], tts: { enabled: ttsEnabled, textLang: 'all_ja' } },
      globalModelConfig: { llmModels: testModels(), displayLang: 'zh' } } as unknown as PetConfigSnapshot;
    const service = new LlmService({
      defaultConfig: { apiKey: 'key', model: 'model', baseURL: 'http://localhost' },
      getConfigSnapshot: () => snapshot,
    });
    return { service, trace, memory, snapshot, setSnapshot: (next: PetConfigSnapshot) => { snapshot = next; } };
  };

  it('does not dispatch unexpected speech on a text-only desktop turn', async () => {
    const { service, trace } = setup(false);
    const speech = vi.fn();
    const sentence = vi.fn();
    vi.mocked(replyModel).mockResolvedValueOnce({ rawText: '{"sentences":[{"speak_text":"voice","display_text":"字幕"}]}', usedModel: 'model' });
    const result = await service.ask('你好', { trace: trace as unknown as TraceScope, onSentenceSpeechReady: speech, onSentenceStreaming: sentence });
    expect(replyModel).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ speechEnabled: false }));
    expect(speech).not.toHaveBeenCalled();
    expect(sentence).toHaveBeenCalledWith(expect.objectContaining({ speakText: '', displayText: '字幕' }));
    expect(result.reply).toMatchObject({ speak_text: '', display_text: '字幕' });
    service.dispose();
  });

  it('records actual usage on dialogue and structured-request traces', async () => {
    const { service, trace } = setup();
    const usage = { promptTokens: 2000, cachedTokens: 1500, uncachedTokens: 500, cacheStatus: 'hit' as const };
    vi.mocked(replyModel).mockResolvedValue({ rawText: '{"sentences":[{"display_text":"hello"}]}', usedModel: 'model', usage });
    await service.ask('hello', { trace: trace as unknown as TraceScope });
    expect(trace.record).toHaveBeenCalledWith('ask.usage', usage);
    service.dispose();

    const output = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const structured = new LlmService({ getConfigSnapshot: () => ({ globalModelConfig: { llmModels: testModels() } }) as PetConfigSnapshot,
        defaultConfig: { apiKey: 'key', model: 'model' },
        log: new LogService({ windowKind: 'control-panel', startedAt: 0, configSnapshot: null }) });
      vi.mocked(requestStructuredLLM).mockResolvedValue({ rawText: '{"actions":[]}', usedModel: 'model', usage });
      await structured.requestStructured('rules', 'parameters');
      expect(output).toHaveBeenCalledWith(expect.stringContaining('LlmService.actionCatalog.request'),
        expect.objectContaining({ data: { model: 'model', ...usage }, timeline: expect.arrayContaining([
          expect.objectContaining({ event: 'prompt-cache.usage', data: usage }),
        ]) }));
      structured.dispose();
    } finally { output.mockRestore(); }
  });

  it('preserves sentence streaming, optional action IDs and conversation persistence', async () => {
    const { service, trace, memory } = setup();
    const rawText = '{"sentences":[{"display_text":"hello","speak_text":"speech","action_intent":{"action_id":"turn-head"}}]}\n';
    vi.mocked(replyModel).mockImplementation(async (_config, request) => {
      request.onStreamDelta?.({ deltaText: rawText, aggregateText: rawText });
      return { rawText, usedModel: 'model' };
    });
    const onSentenceStreaming = vi.fn();
    expect(await service.ask('question', { trace: trace as unknown as TraceScope, onSentenceStreaming })).toMatchObject({
      ok: true, reply: { display_text: 'hello', speak_text: 'speech' },
    });
    expect(onSentenceStreaming).toHaveBeenCalledWith(expect.objectContaining({ displayText: 'hello', speakText: 'speech' }));
    expect(onSentenceStreaming).toHaveBeenCalledWith(expect.objectContaining({ actionIntent: { actionId: 'turn-head' } }));
    expect(memory.appendConversation).toHaveBeenCalledWith(expect.objectContaining({ modelPath: 'pet', userText: 'question', assistantText: 'hello' }));
    expect(replyModel).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ displayLang: 'zh', speakLang: 'all_ja' }));
    service.dispose();
  });

  it('keeps persistence failure nonfatal and reports it on the request trace', async () => {
    const { service, trace, memory } = setup();
    memory.appendConversation.mockRejectedValue(new Error('storage unavailable'));
    vi.mocked(replyModel).mockResolvedValue({
      rawText: '{"sentences":[{"display_text":"hello","speak_text":"speech","action_intent":{"action_id":"turn-head"}}]}', usedModel: 'model',
    });
    expect(await service.ask('question', { trace: trace as unknown as TraceScope })).toMatchObject({ ok: true });
    expect(trace.record).toHaveBeenCalledWith('memory.persist.failed', expect.objectContaining({ modelPath: 'pet' }));
    service.dispose();
  });

  it('finalizes a multi-sentence json stream and persists the full reply', async () => {
    const { service, trace, memory } = setup();
    const speech = vi.fn();
    const sentence = vi.fn();
    const lines = [
      JSON.stringify({ speak_text: 'first voice', display_text: '第一句', action_intent: { action_id: ['wink_left'] } }),
      JSON.stringify({ speak_text: 'second voice', display_text: '第二句' }),
    ];
    const firstChunk = '{"sentences":[' + lines[0];
    const rawText = `${firstChunk},${lines[1]}]}`;
    vi.mocked(replyModel).mockImplementation(async (_config, request) => {
      request.onStreamDelta?.({ deltaText: firstChunk, aggregateText: firstChunk });
      request.onStreamDelta?.({ deltaText: `,${lines[1]}]}`, aggregateText: rawText });
      return { rawText, usedModel: 'model' };
    });
    const result = await service.ask('question', { trace: trace as unknown as TraceScope,
      onSentenceSpeechReady: speech, onSentenceStreaming: sentence });
    expect(result).toMatchObject({ ok: true, reply: { speak_text: 'first voicesecond voice', display_text: '第一句\n第二句' } });
    expect(speech.mock.calls.map(([value]) => value.sentenceIndex)).toEqual([0, 1]);
    expect(sentence.mock.calls.map(([value]) => value.sentenceIndex)).toEqual([0, 1]);
    expect(memory.appendConversation).toHaveBeenCalledWith(expect.objectContaining({ userText: 'question', assistantText: '第一句\n第二句' }));
    expect(trace.record.mock.calls.map(([event]) => event)).not.toContain('ask.failed');
    service.dispose();
  });

  it('fixes saved action metadata to the request snapshot and accepts updates for the same model', async () => {
    const { service, trace, snapshot, setSnapshot } = setup();
    const saved = { ...shyAction, id: 'cheek', label: '脸红' };
    snapshot.modelConfig!.actions = [saved];
    const sentence = vi.fn();
    vi.mocked(replyModel).mockImplementation(async (_config, request) => {
      expect(request.actionCapability).not.toHaveProperty('modelVersion');
      expect(request.actionCapability?.actions[0].id).toBe('cheek');
      expect(request.actionCapability?.actions[0]).not.toHaveProperty('tracks');
      saved.label = '已修改';
      setSnapshot({ ...snapshot, modelConfig: { ...snapshot.modelConfig, actions: [] } });
      expect(request.actionCapability?.actions[0].label).toBe('脸红');
      const rawText = '{"sentences":[{"speak_text":"voice","display_text":"字幕","action_intent":{"action_id":"cheek"}}]}';
      request.onStreamDelta?.({ deltaText: rawText, aggregateText: rawText });
      return { rawText, usedModel: 'model' };
    });
    expect(await service.ask('question', { trace: trace as unknown as TraceScope, onSentenceStreaming: sentence }))
      .toMatchObject({ ok: true });
    expect(sentence).toHaveBeenCalledWith(expect.objectContaining({ actionIntent: { actionId: 'cheek' } }));
    expect(trace.record).toHaveBeenCalledWith('action.capabilitySnapshot', expect.objectContaining({ modelKey: 'pet-key', modelPath: 'pet' }));
    expect(trace.record).toHaveBeenCalledWith('action.stream', {
      state: 'parsed', sentenceIndex: 0, actionId: 'cheek', modelKey: 'pet-key', modelPath: 'pet',
    });
    service.dispose();
  });

  it.each(['modelKey', 'activeModelPath'] as const)('discards old stream output when the Electron snapshot changes %s', async (field) => {
    const { service, trace, memory, snapshot } = setup();
    const speech = vi.fn();
    const display = vi.fn();
    const sentence = vi.fn();
    vi.mocked(replyModel).mockImplementation(async (_config, request) => {
      snapshot[field] = 'next-model';
      const rawText = '{"sentences":[{"speak_text":"old voice","display_text":"old text","action_intent":{"action_id":"shy"}}]}';
      request.onStreamDelta?.({ deltaText: rawText, aggregateText: rawText });
      return { rawText, usedModel: 'model' };
    });
    expect(await service.ask('question', { trace: trace as unknown as TraceScope,
      onSentenceSpeechReady: speech, onSentenceDisplayReady: display,
      onSentenceStreaming: sentence }))
      .toMatchObject({ ok: false, error: '模型已切换，已丢弃旧回复' });
    for (const listener of [speech, display, sentence]) expect(listener).not.toHaveBeenCalled();
    expect(memory.appendConversation).not.toHaveBeenCalled();
    service.dispose();
  });

  it.each(['memory', 'response', 'persistence'] as const)('checks model identity again after awaiting %s', async (stage) => {
    const { service, trace, memory, snapshot } = setup();
    const switchModel = () => { snapshot.modelKey = 'next-key'; };
    if (stage === 'memory') memory.get.mockImplementationOnce(async () => { switchModel(); return null; });
    if (stage === 'persistence') memory.appendConversation.mockImplementationOnce(async () => { switchModel(); });
    vi.mocked(replyModel).mockImplementation(async () => {
      if (stage === 'response') switchModel();
      return { rawText: '{"sentences":[{"display_text":"old text"}]}', usedModel: 'model' };
    });
    expect(await service.ask('question', { trace: trace as unknown as TraceScope }))
      .toMatchObject({ ok: false, error: '模型已切换，已丢弃旧回复' });
    expect(replyModel).toHaveBeenCalledTimes(stage === 'memory' ? 0 : 1);
    expect(memory.appendConversation).toHaveBeenCalledTimes(stage === 'persistence' ? 1 : 0);
    service.dispose();
  });

  it('submits speech before translation and commits each sentence once with continuous ids', async () => {
    const { service, trace } = setup();
    const speech = vi.fn();
    const display = vi.fn();
    const sentence = vi.fn();
    const first = '{"speak_text":"Japanese","display_text":"Chinese"}';
    const second = '{"speak_text":"more Japanese","display_text":"more Chinese"}';
    const prefix = '{"sentences":[';
    const rawText = `${prefix}${first},${second}]}`;
    vi.mocked(replyModel).mockImplementation(async (_config, request) => {
      request.onStreamDelta?.({ deltaText: '', aggregateText: `${prefix}{"speak_text":"Japanese",` });
      expect(speech).toHaveBeenCalledWith({ sentenceIndex: 0, speakText: 'Japanese' });
      expect(display).not.toHaveBeenCalled();
      expect(sentence).not.toHaveBeenCalled();
      request.onStreamDelta?.({ deltaText: '', aggregateText: `${prefix}{"speak_text":"Japanese","display_text":"Chinese"` });
      expect(display).toHaveBeenCalledWith({ sentenceIndex: 0, displayText: 'Chinese' });
      expect(sentence).not.toHaveBeenCalled();
      request.onStreamDelta?.({ deltaText: '', aggregateText: rawText });
      request.onStreamDelta?.({ deltaText: '', aggregateText: rawText });
      return { rawText, usedModel: 'model' };
    });
    const result = await service.ask('question', { trace: trace as unknown as TraceScope,
      onSentenceSpeechReady: speech, onSentenceDisplayReady: display, onSentenceStreaming: sentence });
    expect(result.error).toBeUndefined();
    expect(result).toMatchObject({ ok: true });
    expect(speech).toHaveBeenCalledTimes(2);
    expect(display).toHaveBeenCalledTimes(2);
    expect(sentence.mock.calls.map(([value]) => value.sentenceIndex)).toEqual([0, 1]);
    service.dispose();
  });

  it('does not replay fields when the final response trims stream whitespace', async () => {
    const { service, trace } = setup();
    const speech = vi.fn();
    const display = vi.fn();
    const sentence = vi.fn();
    const rawText = ' \n{"sentences":[{"speak_text":"speech","display_text":"display"}]}\n ';
    vi.mocked(replyModel).mockImplementation(async (_config, request) => {
      let aggregateText = '';
      for (const deltaText of rawText) {
        aggregateText += deltaText;
        request.onStreamDelta?.({ deltaText, aggregateText });
      }
      return { rawText: rawText.trim(), usedModel: 'model' };
    });
    expect(await service.ask('question', { trace: trace as unknown as TraceScope,
      onSentenceSpeechReady: speech, onSentenceDisplayReady: display, onSentenceStreaming: sentence })).toMatchObject({ ok: true });
    expect(speech).toHaveBeenCalledOnce();
    expect(display).toHaveBeenCalledOnce();
    expect(sentence).toHaveBeenCalledOnce();
    service.dispose();
  });

  it('passes cancellation to the network and prevents cancelled output from dispatching actions or memory', async () => {
    const { service, trace, memory } = setup();
    const controller = new AbortController();
    const onSentenceStreaming = vi.fn();
    const rawText = '{"sentences":[{"display_text":"late","speak_text":"late","action_intent":{"action_id":"turn-head"}}]}\n';
    vi.mocked(replyModel).mockImplementation(async (_config, request) => {
      expect(request.signal).toBe(controller.signal);
      controller.abort();
      request.onStreamDelta?.({ deltaText: rawText, aggregateText: rawText });
      return { rawText, usedModel: 'model' };
    });
    expect(await service.ask('question', { trace: trace as unknown as TraceScope, signal: controller.signal, onSentenceStreaming })).toMatchObject({ ok: false });
    expect(onSentenceStreaming).not.toHaveBeenCalled();
    expect(memory.appendConversation).not.toHaveBeenCalled();
    service.dispose();
  });
});

it.each([undefined, [{ id: 'new-model', efforts: ['low'], effortsSource: 'probe', probedAt: 1 }]])('keeps the caller model without substituting a registry default (%s)', async (models) => {
  const snapshot = { globalModelConfig: { apiKey: 'new-key', baseURL: 'new-url', llmModels: models }, modelConfig: { actions: [] } } as unknown as PetConfigSnapshot;
  const service = new LlmService({ getConfigSnapshot: () => snapshot });
  vi.mocked(replyModel).mockResolvedValueOnce({ rawText: '{"sentences":[{"display_text":"你好"}]}', usedModel: 'new-model' });
  await service.ask('在吗', { model: 'removed-model', reasoningEffort: 'ultra', trace: { record: vi.fn() } as unknown as TraceScope });
  expect(replyModel).toHaveBeenLastCalledWith(expect.objectContaining({ model: 'removed-model', apiKey: 'new-key' }), models ? expect.not.objectContaining({ reasoningEffort: 'ultra' }) : expect.objectContaining({ reasoningEffort: 'ultra' }));
  service.dispose();
});

it('rejects an action-catalog model absent from the registry', async () => {
  const service = new LlmService({ getConfigSnapshot: () => ({ globalModelConfig: { llmModels: [{ id: 'available', efforts: [] }] } } as unknown as PetConfigSnapshot) });
  service.setConfig({ model: 'removed' });
  await expect(service.requestStructured('system', 'user')).rejects.toThrow('动作表模型');
  expect(requestStructuredLLM).not.toHaveBeenCalled();
  service.dispose();
});
