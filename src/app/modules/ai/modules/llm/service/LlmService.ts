import { redactImageData } from '../../../../../../../shared/ai/turnImages.js';
import { findLlmModel, resolveChatEffort } from '../../../../../../../shared/ai/llmModels.js';
import { ActionCatalogService } from './ActionCatalogService';
import { MemoryService } from './MemoryService';
import { isString, normalizeReplyText, normalizeDisplayLang, normalizeSpeakLang } from '../domain/config';
import type { TraceScope, LogService } from '@app/shared/logging/LogService';
import { requestStructuredLLM } from '../infrastructure/llmClient';
import { parseStage2Reply, SentenceStreamParser, type ParsedSentence } from '../domain/replyParser';
import type { ActionCapability } from '../../../../live2d/modules/actions/domain/types';
import type { ReasoningEffort, ReasoningSummaryEvent, Stage2AskResult, Stage2LLMConfig } from '../domain/types';
import type { GenerationProgress } from '../domain/action-catalog/generation';
import { type ReminderToolRequest } from '../application/skillLoop';
import { runCoreAgent } from '../application/coreAgent';
import { createPresenceRuntime, type PresenceRuntimeOptions } from '../infrastructure/presenceRuntime';
import type { CommandSession } from '../../../../../../../shared/cli/contracts';
import type { ConversationInboxItem } from '../infrastructure/ConversationInbox';
import { PiConversation } from '../infrastructure/PiConversation';

interface Stage2AskOptions {
  readonly images?: readonly string[];
  receivedAt?: number;
  requestId?: string;
  inboxItem?: ConversationInboxItem;
  signal?: AbortSignal;
  trace: TraceScope;
  model?: string;
  temperature?: number;
  apiKey?: string;
  baseURL?: string;
  /** 本轮对话的思考深度；空值表示该模型不接受 reasoning_effort，请求里不带该字段。 */
  reasoningEffort?: ReasoningEffort | '';
  // 同一解析器分别报告字段就绪和整句完成，共享连续的业务句子编号。
  onSentenceStreaming?: (sentence: ParsedSentence) => void;
  hasSubmittedSpeech?: () => boolean;
  onSentenceSpeechReady?: (sentence: { sentenceIndex: number; speakText: string }) => void;
  onSentenceDisplayReady?: (sentence: { sentenceIndex: number; displayText: string }) => void;
  onReasoningSummary?: (event: ReasoningSummaryEvent) => void;
  presenceLine?: string;
  /** 主动开口的提示，不冠以「用户输入」。 */
  cue?: boolean;
  reminderChannel?: { kind: 'desktop'; onReminder: (request: ReminderToolRequest) => Promise<unknown> | unknown } | {
    kind: 'channel';
    channelId: string;
    source: string;
    conversationId: string;
    onReminder: (request: ReminderToolRequest) => Promise<unknown> | unknown;
  };
}

interface LlmServiceOptions {
  log?: LogService;
  defaultConfig?: Stage2LLMConfig;
  getConfigSnapshot: () => PetConfigSnapshot | null | undefined;
  openCommands?: () => Promise<CommandSession | null>;
}

interface RuntimeBridgeConfig {
  apiKey: string;
  baseURL: string;
  model: string;
  temperature: number;
}

interface Stage2LanguageProfile {
  displayLang: 'zh' | 'en' | 'ja' | 'ko';
  speakLang: 'all_zh' | 'all_en' | 'all_ja' | 'all_ko' | 'all_yue' | 'auto';
}

// 发送对话请求，获取模型回复，并根据当前的人设、核心记忆和按需召回的历史片段构建上下文，同时输出逐句动作目标和持久化记忆。
export class LlmService {
  readonly actionCatalog: ActionCatalogService;
  private config: Stage2LLMConfig;
  private readonly getConfigSnapshot: LlmServiceOptions['getConfigSnapshot'];
  private readonly memory: MemoryService;
  private readonly log?: LogService;
  private readonly openCommands?: LlmServiceOptions['openCommands'];
  private readonly presence: ReturnType<typeof createPresenceRuntime>;

  constructor(options: LlmServiceOptions) {
    this.openCommands = options.openCommands;
    this.log = options.log;
    this.actionCatalog = new ActionCatalogService((system, user, signal, requestOptions) =>
      this.requestStructured(system, user, signal, requestOptions));
    this.getConfigSnapshot = options.getConfigSnapshot;
    this.config = options.defaultConfig ?? {};
    this.memory = new MemoryService(this.getConfigSnapshot,
      (system, user, signal) => this.requestMemoryStructured(system, user, signal));
    this.presence = createPresenceRuntime(this.log);
  }

  private readonly conversations = new Map<string, PiConversation>();
  private feedback?: (id: string, sentences: ParsedSentence[]) => Promise<void>;

  bindParentReply(deliver: NonNullable<LlmService['feedback']>): void { this.feedback = deliver; }

  bindPresence(options: PresenceRuntimeOptions): void {
    this.presence.bind(options);
  }

  notePresenceInteraction(at = Date.now()): void {
    this.presence.noteUserInteraction(at);
  }

  setConfig(patch: Partial<RuntimeBridgeConfig> & { reasoningEffort?: ReasoningEffort | '' }): RuntimeBridgeConfig {
    const next: Stage2LLMConfig = { ...this.config };
    if (isString(patch.apiKey)) next.apiKey = patch.apiKey.trim();
    if (isString(patch.baseURL)) next.baseURL = patch.baseURL.trim();
    // 模型允许被显式清空：用户删掉所有模型后，动作表生成应当报“未配置”而不是沿用上一个模型。
    if (typeof patch.model === 'string') next.model = patch.model.trim();
    // 深度只接受显式值：空串表示该模型不接受 reasoning_effort，请求体里不带这个字段。
    if (patch.reasoningEffort !== undefined) next.reasoningEffort = patch.reasoningEffort;
    if (typeof patch.temperature === 'number' && Number.isFinite(patch.temperature)) {
      next.temperature = Math.max(0, Math.min(1.5, patch.temperature));
    }
    this.config = next;
    return this.getConfig();
  }

  getConfig(): RuntimeBridgeConfig {
    const globalConfig = this.getConfigSnapshot()?.globalModelConfig;
    return {
      apiKey: this.config.apiKey ?? globalConfig?.apiKey?.trim() ?? '',
      baseURL: this.config.baseURL ?? globalConfig?.baseURL?.trim() ?? '',
      // 这里是动作表生成用的模型（对话请求在 ask() 里显式带上自己的模型）。
      model: this.config.model ?? '',
      temperature: typeof this.config.temperature === 'number' ? this.config.temperature : 0.4,
    };
  }

  /** 动作表生成：模型与思考深度来自前端的动作表选择，缺一就不猜。 */
  async requestStructured(systemPrompt: string, userPrompt: string, signal?: AbortSignal, requestOptions?: {
    onReasoningSummary?: (text: string) => void;
    task?: { taskId: string; versionId: string; stage?: GenerationProgress['stage'] };
  }): Promise<string> {
    const model = this.config.model?.trim() ?? '';
    if (!model) throw new Error('未选择动作表模型，请先在动作设置里选择');
    const models = this.getConfigSnapshot()?.globalModelConfig?.llmModels;
    if (!findLlmModel(models, model)) throw new Error('动作表模型不在已启用的模型清单中');
    const reasoningEffort = resolveChatEffort(models, model, this.config.reasoningEffort);
    const config = this.resolveConfig({ model });
    const context = this.log?.contextRegistry.register('LlmService', {
      relation: 'actionCatalog.request', params: { model: config.model, reasoningEffort, ...requestOptions?.task },
      behavior: '动作任务请求与摘要、缓存用量',
    });
    const trace = context?.beginTrace('requestStructured');
    let reasoningSummary = '';
    try {
      const result = await requestStructuredLLM(config, { systemPrompt, userPrompt, signal, stream: true,
        ...(reasoningEffort ? { reasoningEffort } : {}),
        onReasoningSummary: (event) => {
          reasoningSummary = (reasoningSummary + (event.delta ?? event.text)).slice(-2000);
          requestOptions?.onReasoningSummary?.(reasoningSummary);
        } });
      if (reasoningSummary) trace?.record('reasoning.summary', { text: reasoningSummary });
      const usage = { ...(result.usage ?? { cacheStatus: 'unreported' }) };
      trace?.record('prompt-cache.usage', usage);
      trace?.end({ model: result.usedModel, ...usage });
      return result.rawText;
    } catch (error) {
      trace?.fail('动作表配置请求失败', { model: config.model }, error);
      throw error;
    } finally { context?.dispose(); }
  }

  private async requestMemoryStructured(systemPrompt: string, userPrompt: string, signal?: AbortSignal): Promise<string> {
    const globalConfig = this.getConfigSnapshot()?.globalModelConfig;
    const memoryModel = globalConfig?.memoryModel?.trim() ?? '';
    if (!memoryModel) throw new Error('未选择记忆整理模型，请先在 AI 设置的记忆整理里选择');
    // 记忆整理用独立模型与深度：它由后台自动触发，所以这两项由后端持久化，不走前端缓存。
    const config = this.resolveConfig({ model: memoryModel });
    const reasoningEffort = globalConfig?.memoryReasoningEffort;
    const context = this.log?.contextRegistry.register('LlmService', {
      relation: 'memory.consolidation', params: { model: config.model, reasoningEffort },
      behavior: '使用结构化 LLM 请求归纳对话记忆，再由 Electron 持久化核心记忆',
    });
    const trace = context?.beginTrace('consolidateMemory');
    try {
      const result = await requestStructuredLLM(config, {
        systemPrompt, userPrompt, signal, stream: false, cachePurpose: 'memory',
        ...(reasoningEffort ? { reasoningEffort } : {}),
      });
      const usage = { ...(result.usage ?? { cacheStatus: 'unreported' }) };
      trace?.record('prompt-cache.usage', usage);
      trace?.end({ model: result.usedModel, ...usage });
      return result.rawText;
    } catch (error) {
      trace?.fail('记忆整理请求失败', { model: config.model }, error);
      throw error;
    } finally { context?.dispose(); }
  }

  async ask(userText: string, options: Stage2AskOptions): Promise<Stage2AskResult> {
    const cleanText = String(userText ?? '').trim();
    if (!cleanText) {
      return { ok: false, error: '请输入有效文本' };
    }

    // 已保存动作表以 Electron 下发的配置快照为准，不依赖渲染器挂载或后置事件绑定。
    // 只投影语义目录给日常对话；用快照中的模型身份丢弃切模后的旧回复。
    const snapshot = this.getConfigSnapshot();
    const modelKey = snapshot?.modelKey ?? null;
    const modelPath = snapshot?.activeModelPath ?? null;
    let toolsHandled = false;
    const requestId = options.requestId ?? crypto.randomUUID();
    let releaseChannel!: () => void;
    const channelReady = new Promise<void>(resolve => { releaseChannel = resolve; });
    let commandSession: CommandSession | null | undefined;
    const assertCurrentModel = () => {
      options.signal?.throwIfAborted();
      const current = this.getConfigSnapshot();
      if (!toolsHandled && ((current?.modelKey ?? null) !== modelKey || (current?.activeModelPath ?? null) !== modelPath)) {
        throw new Error('模型已切换，已丢弃旧回复');
      }
    };
    const actionCapability: Pick<ActionCapability, 'actions'> = {
      actions: (snapshot?.modelConfig?.actions ?? []).map(({ id, label, category, description }) => ({
        id, label, category, ...(description === undefined ? {} : { description }),
      })),
    };
    options.trace.record('action.capabilitySnapshot', {
      source: 'model-config-snapshot', modelPath, modelKey,
      actionCount: actionCapability.actions.length,
      actions: actionCapability.actions,
    });
    try {
      assertCurrentModel();
      const models = snapshot?.globalModelConfig?.llmModels;
      if (models) options = { ...options, reasoningEffort: resolveChatEffort(models, options.model ?? this.getConfig().model, options.reasoningEffort) };
      const resolved = this.resolveConfig(options);
      assertCurrentModel();
      const receivedAt = options.receivedAt ?? Date.now();
      const memoryRuntime = await this.memory.resolve(cleanText, options.trace, snapshot, receivedAt,
        { deferConversationHistory: true });
      commandSession = await this.openCommands?.().catch((error) => {
        options.trace.record('tool.session.unavailable', { reason: String(error) });
        return null;
      });
      if (options.inboxItem?.kind === 'task' && !commandSession) throw new Error('任务回报的查询会话不可用');
      let toolContext = '';
      assertCurrentModel();
      const turnSnapshot = toolsHandled ? this.getConfigSnapshot() : snapshot;
      const languageProfile = this.resolveLanguageProfile(turnSnapshot);
      const speechEnabled = Boolean(turnSnapshot?.modelConfig?.tts?.enabled);
      const start = performance.now();
      let firstDeltaLatencyMs = -1;
      let streamedRawText = '';
      const createParser = () => new SentenceStreamParser((diagnostic) => options.trace.record('action.stream', {
        ...diagnostic, modelKey, modelPath,
      }));
      let parser = createParser();
      let speechPublished = false;
      let textPublished = false;
      // 首次提交语音前仍可重新生成；暂存字幕和动作，避免放弃的正文出现在气泡里。
      const pendingEvents: ReturnType<SentenceStreamParser['push']> = [];
      const flushEvents = () => {
        for (const event of pendingEvents.splice(0)) {
          if (options.signal?.aborted) return;
          assertCurrentModel();
          if (event.type === 'display-ready') {
            options.onSentenceDisplayReady?.({ sentenceIndex: event.sentenceIndex, displayText: event.displayText });
            textPublished ||= Boolean(options.onSentenceDisplayReady);
          } else if (event.type === 'sentence-complete') {
            options.onSentenceStreaming?.(speechEnabled ? event.sentence : { ...event.sentence, speakText: '' });
            textPublished ||= Boolean(options.onSentenceStreaming);
          }
        }
      };
      const publishSentences = (rawText: string) => {
        if (options.signal?.aborted) return;
        assertCurrentModel();
        // 网络返回的最终文本会 trim；与已消费流相同则不重复提交。
        if (rawText.trim() === streamedRawText.trim()) return;
        if (!rawText.startsWith(streamedRawText)) throw new Error('LLM 流式输出不是追加文本');
        const events = parser.push(rawText.slice(streamedRawText.length));
        streamedRawText = rawText;
        for (const event of events) {
          if (options.signal?.aborted) return;
          assertCurrentModel();
          if (event.type === 'speech-ready') {
            if (speechEnabled && options.onSentenceSpeechReady) {
              options.onSentenceSpeechReady({ sentenceIndex: event.sentenceIndex, speakText: event.speakText });
              speechPublished = options.hasSubmittedSpeech?.() ?? true;
            }
          } else pendingEvents.push(event);
          if (speechPublished || (!speechEnabled && event.type === 'sentence-complete')) flushEvents();
        }
      };

      const key = JSON.stringify([modelPath, 'local', 'desktop']);
      const conversation = this.conversations.get(key) ?? new PiConversation(key);
      this.conversations.set(key, conversation);
      const llmResult = await runCoreAgent({
        fileTexts: options.inboxItem?.fileResults?.map(file => file.text).filter(Boolean),
        conversation, text: cleanText, requestId, signal: options.signal, channelReady,
        sessionScope: { source: 'local', conversationId: 'desktop' },
        inboxItem: options.inboxItem,
        openSession: () => this.openCommands?.() ?? Promise.resolve(null),
        ...(options.trace.spanId ? { parent: { traceId: options.trace.traceId, spanId: options.trace.spanId } } : {}),
        onReminder: options.reminderChannel?.onReminder,
        deliver: async (id, text, _origin, presentation) => {
          const deliveryStarted = performance.now();
          if (!this.feedback) throw new Error('桌面父 agent 回复出口尚未就绪');
          await this.feedback(id, presentation.sentences);
          options.trace.recordDeliveredTurn?.(userText, text, 'local', deliveryStarted);
          await this.memory.persistConversation(memoryRuntime, '任务结算', text, options.trace,
            { requestId: id, toolContext: _origin.toolContext, at: Date.now(), receivedAt: Date.now(), completedAt: Date.now() });
        },
        config: {
          apiKey: resolved.apiKey,
          baseURL: resolved.baseURL,
          model: resolved.model,
          supportedEfforts: models?.find(entry => entry.id === resolved.model)?.efforts,
          temperature: resolved.temperature, reasoningEffort: options.reasoningEffort,
        },
        reply: {
          onAttempt: data => options.trace.record('llm.generation.attempt', data),
          captureBenchmark: payload => options.trace.captureModelBenchmark(payload),
          userText: cleanText, occurredAt: receivedAt, images: options.images,
          model: resolved.model,
          temperature: resolved.temperature,
          memoryContext: memoryRuntime.contextText,
          toolContext,
          toolsAvailable: Boolean(commandSession),
          presenceLine: options.cue ? undefined : options.presenceLine ?? this.presence.consumePrompt() ?? undefined,
          cue: options.cue,
          personaPrompt: memoryRuntime?.personaPrompt,
          relationshipStage: memoryRuntime?.relationshipStage,
          historyMessages: memoryRuntime?.historyMessages,
          actionCapability: toolsHandled ? undefined : actionCapability,
          displayLang: languageProfile.displayLang,
          speechEnabled,
          speakLang: languageProfile.speakLang,
          // 未选择深度时不携带该字段，避免把 undefined 交给请求适配器。
          ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
          stream: true,
          signal: options.signal,
          onReasoningSummary: (event) => {
            if (options.signal?.aborted) return;
            assertCurrentModel();
            options.onReasoningSummary?.(event);
          },
          hasPublishedSentence: () => speechPublished || textPublished,
          onAttemptDiscarded: () => {
            parser = createParser();
            streamedRawText = '';
            pendingEvents.length = 0;
            firstDeltaLatencyMs = -1;
          },
          onStreamDelta: ({ deltaText, aggregateText }) => {
            if (options.signal?.aborted) return;
            assertCurrentModel();
            if (firstDeltaLatencyMs < 0 && String(deltaText).trim()) {
              firstDeltaLatencyMs = Math.round(performance.now() - start);
              options.trace.record('ask.stream.firstDelta', {
                latencyMs: firstDeltaLatencyMs,
              });
            }

            publishSentences(aggregateText);
          },
        },
      });
      toolContext = llmResult.context;
      toolsHandled = llmResult.handled;

      assertCurrentModel();

      options.trace.record('ask.usage', { ...(llmResult.usage ?? { cacheStatus: 'unreported' }) });
      publishSentences(llmResult.rawText);
      parser.finish();

      // 解析回复
      const reply = parseStage2Reply(llmResult.rawText);
      flushEvents();
      if (!reply.meta) reply.meta = {};
      reply.meta.model = reply.meta.model ?? llmResult.usedModel;
      reply.meta.latency_ms = Math.round(performance.now() - start);
      if (firstDeltaLatencyMs >= 0) {
        reply.meta.first_delta_ms = firstDeltaLatencyMs;
      }
      reply.meta.provider = reply.meta.provider ?? 'openai-compatible';

      // 双文本协议：display_text 用于前端展示，speak_text 用于 TTS。
      const displayText = normalizeReplyText(reply.display_text);
      const speakText = speechEnabled ? normalizeReplyText(reply.speak_text) : '';
      reply.display_text = displayText;
      reply.speak_text = speakText;
      assertCurrentModel();
      await commandSession?.reply(requestId, displayText).catch((error) => options.trace.record('tool.reply.persist.failed', { error: String(error) }));
      assertCurrentModel();
      await this.memory.persistConversation(memoryRuntime, cleanText, displayText, options.trace, { requestId, toolContext, at: receivedAt, receivedAt, completedAt: Date.now() });
      assertCurrentModel();
      // 整理在回复已经交付后后台运行，不增加当前 TTS/动作链路的首包延迟。
      if (memoryRuntime) void this.memory.consolidateIfNeeded(memoryRuntime, options.trace, options.signal);

      options.trace.record('ask.ok', {
        model: reply.meta.model,
        latencyMs: reply.meta.latency_ms,
        firstDeltaMs: firstDeltaLatencyMs >= 0 ? firstDeltaLatencyMs : undefined,
        actionId: reply.action_intent?.actionId,
        hasDisplayText: Boolean(displayText),
        hasSpeakText: Boolean(speakText),
        displayLang: languageProfile.displayLang,
        speakLang: languageProfile.speakLang,
        reasoningEffort: options.reasoningEffort ?? undefined,
        memoryEpisodes: memoryRuntime?.episodeRecall?.matches?.length
          ?? memoryRuntime?.memoryState?.episodeCount
          ?? memoryRuntime?.memoryState?.episodeDates?.length
          ?? 0,
        memoryConversations: memoryRuntime?.memoryState?.state?.conversationCount ?? 0,
      });

      return {
        ok: true,
        reply,
        memory: {
          contextText: memoryRuntime?.contextText ?? '',
          episodeCount: memoryRuntime?.episodeRecall?.matches?.length
            ?? memoryRuntime?.memoryState?.episodeCount
            ?? memoryRuntime?.memoryState?.episodeDates?.length
            ?? 0,
        },
        rawText: llmResult.rawText,
      };
    } catch (e) {
      const message = redactImageData(String(e instanceof Error ? e.message : e), options.images);
      options.trace.record('ask.failed', { err: message });
      return {
        ok: false,
        error: message,
      };
    } finally {
      releaseChannel();
      await commandSession?.close().catch((error) => options.trace.record('tool.session.close.failed', { error: String(error) }));
    }
  }

  dispose(): void {
    for (const runtime of this.conversations.values()) runtime.dispose();
    this.conversations.clear();
    void this.presence.stop();
    this.memory.dispose();
  }

  async previewMemoryContext(userText = ''): Promise<{ contextText: string; episodeCount: number }> {
    const runtime = await this.memory.resolve(userText);
    return {
      contextText: runtime.contextText,
      episodeCount: runtime.episodeRecall?.matches?.length
        ?? runtime.memoryState?.episodeCount
        ?? runtime.memoryState?.episodeDates?.length
        ?? 0,
    };
  }

  private resolveConfig(options: Stage2LLMConfig = {}): RuntimeBridgeConfig {
    const merged: Stage2LLMConfig = {
      ...this.getConfig(),
      ...options,
    };

    if (!isString(merged.model)) throw new Error('未配置 AI 模型，请先在控制面板 AI 页填写');

    const temperature = typeof merged.temperature === 'number' && Number.isFinite(merged.temperature)
      ? Math.max(0, Math.min(1.5, merged.temperature))
      : 0.4;

    if (!isString(merged.apiKey)) {
      throw new Error('未检测到 API Key，请先在控制面板 AI 页填写');
    }

    return {
      apiKey: merged.apiKey,
      baseURL: isString(merged.baseURL) ? merged.baseURL : '',
      model: merged.model,
      temperature,
    };
  }

  private resolveLanguageProfile(snapshot: PetConfigSnapshot | null | undefined): Stage2LanguageProfile {
    const displayLang = normalizeDisplayLang(snapshot?.globalModelConfig?.displayLang);
    // speakText 语言直接跟随模型 TTS 配置（textLang）。
    const speakLang = normalizeSpeakLang(snapshot?.modelConfig?.tts?.textLang);
    return { displayLang, speakLang };
  }
}
