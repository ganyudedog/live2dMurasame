import { imageStats, redactImageData } from '../../../../../../shared/ai/turnImages.js';
import { loadLlmSelection } from '@app/shared/state-bus/llmSelectionCache';
import { MemoryService } from '@app/modules/ai/modules/llm/service/MemoryService';
import { speakerText } from '@app/modules/ai/modules/llm/domain/memory/recentConversation';
import type { PluginConversationExecutor } from './ConversationScheduler';
import type { ConfigService } from '@app/shared/config/ConfigService';
import type { LogService } from '@app/shared/logging/LogService';
import { parseStage2Reply, SentenceStreamParser } from '@app/modules/ai/modules/llm/domain/replyParser';
import { requestStructuredLLM } from '@app/modules/ai/modules/llm/infrastructure/llmClient';
import { buildPersonaPrompt, normalizePersona } from '@app/modules/ai/modules/llm/domain/memory/memoryContext';
import { LlmMemoryRepository } from '@app/modules/ai/modules/llm/infrastructure/LlmMemoryRepository';
import { type ReminderToolRequest } from '@app/modules/ai/modules/llm/application/skillLoop';
import { runCoreAgent } from '@app/modules/ai/modules/llm/application/coreAgent';
import type { CommandSession } from '../../../../../../shared/cli/contracts';
import { CoreConversations } from '@app/modules/ai/modules/llm/infrastructure/CoreConversations';
import { openCommandSession } from '@app/shared/electron/commandSession';
import { classifyConversationError, createDiagnosticId, sanitizeLogDetail } from '../../publicError';

export interface ConversationExecutorOptions {
  readonly conversations?: CoreConversations;
  readonly onReminder?: (request: ReminderToolRequest, context: Parameters<PluginConversationExecutor>[2], options: Parameters<PluginConversationExecutor>[0], origin: Parameters<PluginConversationExecutor>[1]) => Promise<unknown> | unknown;
  readonly signal?: AbortSignal;
}

/** Default host implementation. Plugins only see the public channel contract. */
export const createDefaultConversationExecutor = (
  config: ConfigService,
  log: LogService,
  executorOptions: ConversationExecutorOptions = {},
): PluginConversationExecutor => {
  const conversations = executorOptions.conversations ?? new CoreConversations();
  const lifetime = new AbortController();
  const dispose = () => {
    lifetime.abort();
    if (!executorOptions.conversations) conversations.dispose();
  };
  executorOptions.signal?.addEventListener('abort', dispose, { once: true });
  const personalMemory = new MemoryService(
    () => ({ activeModelPath: config.activeModelPath, globalModelConfig: config.globalModelConfig } as PetConfigSnapshot),
    async (systemPrompt, userPrompt, signal) => {
      const global = config.globalModelConfig;
      const result = await requestStructuredLLM({ apiKey: global?.apiKey, baseURL: global?.baseURL, model: global?.memoryModel }, {
        systemPrompt, userPrompt, signal, stream: false, cachePurpose: 'memory',
        ...(global?.memoryReasoningEffort ? { reasoningEffort: global.memoryReasoningEffort } : {}),
      });
      return result.rawText;
    },
  );
  async function consolidate(runtime: Parameters<MemoryService['consolidateIfNeeded']>[0]) {
    const background = log.contextRegistry.register('MemoryService', {
      relation: 'memory.consolidation', params: { modelPath: runtime.modelPath }, behavior: '后台整理插件对话记忆',
    });
    try {
      const trace = background.beginTrace('consolidateMemory');
      await personalMemory.consolidateIfNeeded(runtime, trace, lifetime.signal);
      trace.end({});
    } finally { background.dispose(); }
  }
  const execute: PluginConversationExecutor = async (options, request, context) => {
    const global = config.globalModelConfig;
    const modelPath = config.activeModelPath ?? null;
    const ensureModelPath = () => {
      if ((config.activeModelPath ?? null) !== modelPath) throw new Error('模型已切换');
    };
    const receivedAt = request.receivedAt ?? Date.now();
    const at = request.occurredAt ?? receivedAt;
    const verifiedOwner = request.isOwner === true;
    const archive = request.memoryArchive;
    const memory = new LlmMemoryRepository();
    const models = global?.llmModels ?? [];
    const { model, effort } = loadLlmSelection(models, 'chat');
    const override = request.reasoningEffort;
    const supportedEfforts = models.find(entry => entry.id === model)?.efforts;
    const reasoningEffort = override && supportedEfforts?.includes(override) ? override : effort;
    const persona = buildPersonaPrompt({ ...normalizePersona(config.modelConfig?.persona), userAddress: '' });
    const scenePrompt = request.systemPrompt?.trim() || options.systemPrompt?.trim() || '';
    // The channel supplies its own relationship, address and scene.
    const systemPrompt = [persona, scenePrompt].filter(Boolean).join('\n\n')
      || '请结合当前对话场景和用户消息自然作答。';
    const speakLang = request.speakLang === undefined ? options.speakLang : request.speakLang;
    const speechEnabled = speakLang != null;
    let displayText = '';
    let speakText = '';
    let releaseChannel!: () => void;
    const channelReady = new Promise<void>(resolve => { releaseChannel = resolve; });
    let commands: CommandSession | null = null;
    let toolContext = '';
    let parser = new SentenceStreamParser();
    const traceContext = log.contextRegistry.register('PluginConversation', {
      relation: 'conversation.request',
      params: { channelId: context.channelId, requestId: context.requestId, source: options.source, model, textLength: request.text.length },
      behavior: '通过插件独立通道执行文本模型请求',
    });
    const trace = traceContext.beginTrace('plugin.conversation', {
      channelId: context.channelId, requestId: context.requestId, source: options.source,
    }, 'plugin.conversation');

    try {
      const stats = imageStats(request.images);
      if (stats.imageCount) trace.record('conversation.images', stats);
      context.signal.throwIfAborted();
      ensureModelPath();
      if (!global || !model) throw new Error('请先在 AI 设置中检测并启用对话模型');
      if (archive && !modelPath) throw new Error('请先选择角色模型以保存对话归档');
      const sessionScope = { source: options.source, conversationId: context.conversationId,
        senderId: request.sender?.id, channelKey: options.conversationId, memoryArchive: archive,
        ...(verifiedOwner ? { verifiedPrivateOwner: true } : {}) };
      commands = await openCommandSession(sessionScope);
      const conversation = conversations.get(modelPath, sessionScope);
      const response = await runCoreAgent({
        fileTexts: context.inboxItem?.fileResults?.map(file => file.text).filter(Boolean),
        conversation, text: request.text, requestId: context.requestId, sender: request.sender, signal: context.signal, channelReady,
        sessionScope, openSession: scope => openCommandSession(scope ?? sessionScope),
        inboxItem: context.inboxItem,
        ...(trace.spanId ? { parent: { traceId: trace.traceId, spanId: trace.spanId } } : {}),
        onReminder: verifiedOwner && executorOptions.onReminder ? reminder => executorOptions.onReminder!(reminder, context, options, request) : undefined,
        deliver: async (id, text, origin) => {
          if (lifetime.signal.aborted) return 'rejected' as const;
          const deliveryStarted = performance.now();
          ensureModelPath();
          const receipt = await options.deliverReport?.({ id, requestId: origin.requestId,
            conversationId: origin.sessionScope?.conversationId ?? context.conversationId, text, sender: origin.sender, trace: origin.trace,
            isOwner: origin.sessionScope?.verifiedPrivateOwner, memoryArchive: origin.sessionScope?.memoryArchive });
          if (receipt === 'rejected') return 'rejected' as const;
          if (typeof receipt !== 'object' || !receipt.accepted) throw new Error('父 agent 回复等待渠道接受回执');
          trace.recordDeliveredTurn?.(request.text, text, options.source, deliveryStarted);
          if (archive && modelPath) await memory.appendConversation({ source: options.source, modelPath, archive: origin.sessionScope?.memoryArchive ?? archive,
            isOwner: origin.sessionScope?.verifiedPrivateOwner,
            requestId: id, conversationId: origin.sessionScope?.conversationId ?? context.conversationId, sender: origin.sender,
            userText: '任务结算', assistantText: text, toolContext: origin.toolContext, at: Date.now(), receivedAt: Date.now(), completedAt: Date.now() });
        },
        config: {
        apiKey: global.apiKey,
        baseURL: global.baseURL,
        model, reasoningEffort, supportedEfforts,
      }, reply: {
        onAttempt: data => trace.record('llm.generation.attempt', data),
        captureBenchmark: payload => trace.captureModelBenchmark(payload),
        images: request.images,
        userText: speakerText(request.text, request.sender), occurredAt: at,
        cue: false,
        toolContext,
        toolsAvailable: Boolean(commands),
        model,
        systemPrompt,
        displayLang: request.displayLang ?? options.displayLang,
        speakLang,
        speechEnabled,
        ...(reasoningEffort ? { reasoningEffort } : {}),
        stream: true,
        signal: context.signal,
        // Streaming responses are previews. Delivery starts with done, after this request returns.
        onAttemptDiscarded: () => {
          parser = new SentenceStreamParser();
          displayText = '';
          speakText = '';
        },
        onStreamDelta: ({ deltaText }) => {
          ensureModelPath();
          for (const event of parser.push(deltaText)) {
            if (event.type !== 'sentence-complete') continue;
            displayText = appendText(displayText, event.sentence.displayText);
            if (speechEnabled) speakText += event.sentence.speakText;
            context.emit({ text: displayText, ...(speakText ? { speakText } : {}), status: 'streaming' });
          }
        },
      } });
      toolContext = response.context;
      context.signal.throwIfAborted();
      ensureModelPath();
      parser.finish();
      let reply;
      try {
        reply = parseStage2Reply(response.rawText);
      } catch (error) {
        trace.record('reply.parse.failed', {
          requestId: context.requestId, conversationId: context.conversationId,
          rawLength: response.rawText.length,
          error: sanitizeLogDetail(error),
        });
        throw error;
      }
      displayText = reply.display_text?.trim() ?? '';
      if (speechEnabled) speakText = reply.speak_text?.trim() ?? '';
      ensureModelPath();
      await commands?.reply(context.requestId, displayText).catch((error) => trace.record('tool.reply.persist.failed', { error: sanitizeLogDetail(error) }));
      context.signal.throwIfAborted();
      const completedAt = Date.now();
      if (archive && modelPath && displayText.trim()) {
        try {
          const saved = await memory.appendConversation({ source: options.source,
            modelPath, archive, isOwner: request.isOwner, sender: request.sender, conversationId: context.conversationId, userText: request.text, assistantText: displayText, at, receivedAt, completedAt, requestId: context.requestId, toolContext,
          });
          if (!saved) throw new Error('Memory persistence is unavailable');
          trace.record('memory.episode.appended', { archive, modelPath, conversationId: context.conversationId, senderPresent: Boolean(request.sender) });
        } catch (error) {
          trace.record('memory.persist.failed', { archive, modelPath, error: sanitizeLogDetail(error) });
        }
      }
      context.signal.throwIfAborted();
      ensureModelPath();
      const runtime = request.personalMemory?.userText.trim() && modelPath && displayText.trim()
        ? { contextText: '', modelPath, memoryState: null } : undefined;
      if (runtime && request.personalMemory) {
        await personalMemory.persistConversation(runtime, request.personalMemory.userText, displayText, trace, {
          requestId: context.requestId, at, receivedAt, completedAt, origin: archive, toolContext, sender: request.sender,
          conversationId: JSON.stringify([options.source, context.conversationId]),
        });
      }
      context.signal.throwIfAborted();
      ensureModelPath();
      context.emit({ text: displayText, ...(speakText ? { speakText } : {}), status: 'done',
        ...(trace.spanId ? { trace: { traceId: trace.traceId, spanId: trace.spanId } } : {}),
      });
      if (!displayText.trim()) trace.record('reply.empty', { source: options.source, requestId: context.requestId });
      if (context.inboxItem?.kind !== 'task') trace.recordDeliveredTurn?.(request.text, displayText, options.source);
      trace.end({ status: 'done', model, responseLength: displayText.length, speechEnabled });
      if (runtime?.memoryState && !lifetime.signal.aborted) {
        void consolidate(runtime).catch(error => console.warn('memory.consolidation.failed', sanitizeLogDetail(error)));
      }
    } catch (error) {
      const cancelled = context.signal.aborted;
      if (cancelled) {
        context.emit({ text: displayText, status: 'cancelled' });
        trace.end({ status: 'cancelled' });
      } else {
        const code = classifyConversationError(error);
        const diagnosticId = createDiagnosticId();
        const detail = sanitizeLogDetail(redactImageData(error instanceof Error ? error.message : String(error), request.images));
        trace.record('conversation.error', { code, diagnosticId, detail });
        context.emit({ text: '', status: 'error', error: code, diagnosticId });
        trace.fail('插件对话请求失败', { model, code, diagnosticId, detail });
      }
    } finally {
      releaseChannel();
      await commands?.close().catch((error) => trace.record('tool.session.close.failed', { error: sanitizeLogDetail(error) }));
      traceContext.dispose();
    }
  };
  execute.dispose = dispose;
  return execute;
};

const appendText = (current: string, next: string): string => current ? `${current}\n${next}` : next;
