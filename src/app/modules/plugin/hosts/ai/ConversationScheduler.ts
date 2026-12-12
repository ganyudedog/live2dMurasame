import { canonicalCommandSource } from '../../../../../../shared/cli/sourceIdentity.js';
import { imageStats } from '../../../../../../shared/ai/turnImages.js';
import type { ChannelReport } from '../../types/ai';
import type {
  ConversationChannel,
  ConversationChannelOptions,
  ConversationRequest,
  ConversationRequestResult,
  ConversationResponse,
  Disposable,
} from '../../types';
import { ConversationInbox, type ConversationInboxItem } from '@app/modules/ai/modules/llm/infrastructure/ConversationInbox';
import { classifyConversationError, toPublicError } from '../../publicError';

export interface PluginConversationExecutionContext {
  readonly channelId: string;
  readonly requestId: string;
  readonly conversationId: string;
  readonly signal: AbortSignal;
  readonly inboxItem?: ConversationInboxItem;
  emit(response: Omit<ConversationResponse, 'channelId' | 'requestId' | 'conversationId'>): void;
}

export type PluginConversationExecutor = ((
  options: ConversationChannelOptions,
  request: ConversationRequest,
  context: PluginConversationExecutionContext,
) => Promise<void>) & { dispose?: () => void };

type Job = { id: string; controller: AbortController; run: () => Promise<void>; item: ConversationInboxItem; onFailure?: () => void };
type PoolJob = {
  key: string;
  group: string;
  limit: number;
  run: () => Promise<void>;
  onStart: () => void;
  onError: (error: unknown) => void;
  onComplete: () => void;
};
interface ConversationPool {
  readonly inbox: ConversationInbox;
  enqueue(job: PoolJob): 'running' | 'queued' | 'disposed';
  cancelQueued(key: string): boolean;
  isDisposed(): boolean;
}
const makeId = (prefix: string): string => `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

/** Per-channel policy and a shared execution pool. AiHost is the public API. */
export class ConversationScheduler implements ConversationPool {
  readonly inbox: ConversationInbox;
  private readonly channels = new Set<PluginConversationChannel>();
  private readonly execute: PluginConversationExecutor;
  private readonly maxConcurrent: number;
  private readonly waiting: PoolJob[] = [];
  private readonly running = new Set<string>();
  private readonly groupCounts = new Map<string, number>();
  private readonly processingReports = new Map<string, string>();
  private readonly deliveredReports = new Map<string, { accepted: true; receiptId?: string }>();
  private readonly reportsInFlight = new Set<string>();
  private disposed = false;


  constructor(
    execute: PluginConversationExecutor,
    maxConcurrent = 4,
    inbox = new ConversationInbox(),
  ) {
    this.execute = execute;
    this.inbox = inbox;
    this.maxConcurrent = clamp(maxConcurrent, 1, 16);
  }

  openChannel(options: ConversationChannelOptions, proactiveSender?: (text: string, requestId: string, conversationId: string) => boolean): ConversationChannel {
    if (this.disposed) throw new Error('Conversation host is disposed');
    const channel = new PluginConversationChannel(
      options, this.execute, this, () => this.channels.delete(channel), proactiveSender,
    );
    this.channels.add(channel);
    return channel;
  }

  async deliverReport(source: string, channelKey: string | undefined, report: ChannelReport) {
    if (report.status !== 'completed' && report.status !== 'failed') return 'pending';
    const channel = [...this.channels].find(({ options }) =>
      canonicalCommandSource(options.source) === canonicalCommandSource(source) && options.conversationId === channelKey && options.deliverReport);
    if (!channel) return 'pending';
    const delivered = this.deliveredReports.get(report.id);
    if (delivered) return delivered;
    const generated = this.processingReports.get(report.id);
    if (generated) {
      const result = await channel.options.deliverReport?.({ ...report, requestId: report.requestId, text: generated });
      if (typeof result === 'object' && result.accepted) {
        this.deliveredReports.set(report.id, result);
        this.processingReports.delete(report.id);
      }
      return result ?? 'pending';
    }
    if (this.reportsInFlight.has(report.id)) return 'pending';
    this.reportsInFlight.add(report.id);
    const queued = channel.enqueueTaskReport(report, async text => {
      this.processingReports.set(report.id, text);
      try {
        const result = await channel.options.deliverReport?.({ ...report, requestId: report.requestId, text });
        if (typeof result === 'object' && result.accepted) {
          this.deliveredReports.set(report.id, result);
          this.processingReports.delete(report.id);
        }
      } finally {
        this.reportsInFlight.delete(report.id);
      }
    }, () => {
      this.reportsInFlight.delete(report.id);
    });
    if (!queued) this.reportsInFlight.delete(report.id);
    return 'pending';
  }

  enqueue(job: PoolJob): 'running' | 'queued' | 'disposed' {
    if (this.disposed) return 'disposed';
    const queued = this.running.size >= this.maxConcurrent || this.waiting.length > 0;
    this.waiting.push(job);
    this.pump();
    return queued ? 'queued' : 'running';
  }

  cancelQueued(key: string): boolean {
    const index = this.waiting.findIndex((job) => job.key === key);
    if (index < 0) return false;
    this.waiting.splice(index, 1);
    this.pump();
    return true;
  }

  isDisposed(): boolean { return this.disposed; }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    [...this.channels].forEach((channel) => channel.dispose());
    this.channels.clear();
    this.execute.dispose?.();
  }

  private pump(): void {
    while (!this.disposed && this.running.size < this.maxConcurrent && this.waiting.length) {
      const index = this.waiting.findIndex(job => (this.groupCounts.get(job.group) ?? 0) < job.limit);
      if (index < 0) return;
      const job = this.waiting.splice(index, 1)[0];
      if (!job) return;
      this.running.add(job.key);
      this.groupCounts.set(job.group, (this.groupCounts.get(job.group) ?? 0) + 1);
      job.onStart();
      let execution: Promise<void>;
      try {
        execution = job.run();
      } catch (error) {
        execution = Promise.reject(error);
      }
      void execution.catch(job.onError).finally(() => {
        this.running.delete(job.key);
        this.groupCounts.set(job.group, (this.groupCounts.get(job.group) ?? 1) - 1);
        job.onComplete();
        this.pump();
      });
    }
  }
}

class PluginConversationChannel implements ConversationChannel {
  readonly id = makeId('channel');
  readonly options: ConversationChannelOptions;
  private readonly listeners = new Set<(response: ConversationResponse) => void>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly conversations = new Map<string, string>();
  /** Requests reserved in the host pool, including globally queued requests. */
  private readonly scheduled = new Set<string>();
  private readonly active = new Set<string>();
  private readonly terminal = new Set<string>();
  private readonly failed = new Set<string>();
  private readonly replies = new Map<string, ConversationResponse>();
  private readonly maxConcurrent: number;
  private readonly maxQueued: number;
  private disposed = false;
  private closing = false;
  private readonly execute: PluginConversationExecutor;
  private readonly scheduler: ConversationPool;
  private readonly onDisposed: () => void;
  private readonly proactiveSender?: (text: string, requestId: string, conversationId: string) => boolean;

  constructor(
    options: ConversationChannelOptions,
    execute: PluginConversationExecutor,
    scheduler: ConversationPool,
    onDisposed: () => void,
    proactiveSender?: (text: string, requestId: string, conversationId: string) => boolean,
  ) {
    this.execute = execute;
    this.scheduler = scheduler;
    this.onDisposed = onDisposed;
    this.proactiveSender = proactiveSender ?? options.proactiveSender;
    this.options = normalizeOptions(options);
    this.maxConcurrent = this.options.interaction.mode === 'queue' ? 1 : this.options.interaction.maxConcurrent ?? 1;
    this.maxQueued = this.options.interaction.maxQueued ?? 16;
  }

  sendText(request: ConversationRequest): ConversationRequestResult {
    return this.enqueue(request);
  }

  sendProactive(text: string, requestId = makeId('proactive'), conversationId = this.options.conversationId): boolean {
    if (this.disposed || this.closing || !text.trim()) return false;
    return this.proactiveSender?.(text.trim(), requestId, conversationId) ?? false;
  }

  enqueueTaskReport(report: ChannelReport, onReply: (text: string) => Promise<void>, onFailure: () => void): boolean {
    if (this.disposed || this.closing) return false;
    const requestId = `task:${report.id}`;
    const request: ConversationRequest = {
      requestId,
      text: report.text,
      ...(report.sender ? { sender: report.sender } : {}),
      isOwner: report.isOwner === true,
      ...(report.memoryArchive ? { memoryArchive: report.memoryArchive } : {}),
    };
    const controller = new AbortController();
    this.controllers.set(requestId, controller);
    this.conversations.set(requestId, report.conversationId);
    const inboxItem: ConversationInboxItem = {
      kind: 'task', requestId, reportId: report.id, taskId: report.taskId ?? report.id, dispatchId: report.dispatchId,
      originRequestId: report.requestId,
      status: report.status ?? 'unknown', detail: report.text, body: report.text,
      source: this.options.source, channelKey: this.options.conversationId,
      conversationId: report.conversationId, isOwner: report.isOwner === true,
      ...(report.sender ? { sender: report.sender } : {}),
      ...(report.memoryArchive ? { archive: report.memoryArchive } : {}),
    };
    this.submit({
      id: requestId,
      controller,
      item: inboxItem,
      onFailure,
      run: async () => {
        try {
          let response: ConversationResponse | undefined;
          await this.execute(this.options, request, {
            channelId: this.id, requestId, conversationId: report.conversationId, signal: controller.signal,
            inboxItem,
            emit: value => {
              if (value.status === 'done') response = { ...value, channelId: this.id, requestId, conversationId: report.conversationId };
            },
          });
          if (!response?.text.trim()) throw new Error('Task report conversation produced no reply');
          this.terminal.add(requestId);
          await onReply(response.text);
        } catch (error) {
          onFailure();
          throw error;
        }
      },
    });
    return true;
  }

  private enqueue(request: ConversationRequest): ConversationRequestResult {
    const requestId = request.requestId?.trim() || makeId('request');
    try { imageStats(request.images); } catch { return { requestId, accepted: false, reason: 'invalid' }; }
    const receivedAt = request.receivedAt ?? Date.now();
    const text = request.text.trim() || (request.images?.length ? `[附有 ${request.images.length} 张图片]` : '');
    if (!text) return { requestId, accepted: false, reason: 'invalid' };
    if (this.disposed || this.closing || this.scheduler.isDisposed()) {
      return { requestId, accepted: false, reason: 'disposed' };
    }
    if (this.controllers.has(requestId)) return { requestId, accepted: false, reason: 'duplicate' };
    const conversationId = request.conversationId?.trim() || this.options.conversationId;
    const cached = this.replies.get(JSON.stringify([conversationId, requestId]));
    if (cached) {
      queueMicrotask(() => { if (!this.disposed) this.listeners.forEach(listener => listener(cached)); });
      return { requestId, accepted: true };
    }

    const controller = new AbortController();
    this.controllers.set(requestId, controller);
    this.conversations.set(requestId, conversationId);
    const queuedCount = this.controllers.size - this.active.size - 1;
    const waitingForSlot = this.scheduled.size >= this.maxConcurrent || this.scheduler.inbox.hasConversation(this.options.source, this.options.conversationId, conversationId);
    if (waitingForSlot && queuedCount >= this.maxQueued) {
      this.removeRequest(requestId);
      return { requestId, accepted: false, reason: 'queue-full' };
    }
    this.submit({
      id: requestId,
      controller,
      item: {
        kind: request.inboxKind === 'reminder' ? 'reminder' : 'user', requestId,
        source: this.options.source, channelKey: this.options.conversationId, conversationId,
        body: text, isOwner: request.isOwner === true, sender: request.sender,
        archive: request.memoryArchive, images: request.images, reminderId: request.reminderId,
      },
      run: () => this.run(requestId, { ...request, receivedAt, requestId, text, ...(request.images ? { images: [...request.images] } : {}) }, controller),
    });
    return {
      requestId,
      accepted: true,
      ...(this.active.has(requestId) ? {} : { reason: 'queued' as const }),
    };
  }

  cancel(requestId?: string): void {
    for (const id of requestId ? [requestId] : [...this.controllers.keys()]) {
      const controller = this.controllers.get(id);
      if (!controller || this.terminal.has(id)) continue;
      this.emit(id, { text: '', status: 'cancelled' }, controller);
      controller.abort();
      if (this.scheduler.inbox.cancelQueued({ source: this.options.source, channelKey: this.options.conversationId,
        conversationId: this.conversations.get(id) ?? this.options.conversationId, requestId: id })) this.removeRequest(id);
    }
  }

  onResponse(listener: (response: ConversationResponse) => void): Disposable {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  dispose(): void {
    if (this.disposed || this.closing) return;
    this.closing = true;
    this.cancel();
    this.disposed = true;
    this.listeners.clear();
    this.onDisposed();
  }

  private submit(job: Job): void {
    const completion = this.scheduler.inbox.enqueue(job.item, () => new Promise<void>((resolve, reject) => {
      if (job.controller.signal.aborted || this.disposed) { reject(new Error('请求已取消')); return; }
      this.scheduled.add(job.id);
      const abort = () => {
        if (this.scheduler.cancelQueued(this.poolKey(job.id))) reject(new Error('请求已取消'));
      };
      job.controller.signal.addEventListener('abort', abort, { once: true });
      const status = this.scheduler.enqueue({
        key: this.poolKey(job.id), group: this.id, limit: this.maxConcurrent,
        onStart: () => this.active.add(job.id),
        run: async () => {
          await job.run();
          if (!this.terminal.has(job.id) && !job.controller.signal.aborted) {
            this.emit(job.id, publicFailure('executor ended without a terminal response'), job.controller);
          }
          if (this.failed.has(job.id)) throw new Error('本轮回复未成功完成');
        },
        onError: reject,
        onComplete: () => {
          job.controller.signal.removeEventListener('abort', abort);
          this.active.delete(job.id);
          this.scheduled.delete(job.id);
          resolve();
        },
      });
      if (status === 'disposed') reject(new Error('Conversation host is disposed'));
    }));
    void completion.catch(error => { job.onFailure?.(); this.emit(job.id, publicFailure(error), job.controller); })
      .finally(() => { if (this.controllers.get(job.id) === job.controller) this.removeRequest(job.id); });
  }

  private async run(
    requestId: string,
    request: ConversationRequest,
    controller: AbortController,
  ): Promise<void> {
    if (controller.signal.aborted) return;
    const conversationId = this.conversations.get(requestId) ?? this.options.conversationId;
    await this.execute(this.options, request, {
      channelId: this.id,
      requestId,
      conversationId,
      signal: controller.signal,
      inboxItem: { kind: request.inboxKind === 'reminder' ? 'reminder' : 'user', requestId,
        source: this.options.source, channelKey: this.options.conversationId, conversationId,
        body: request.text, isOwner: request.isOwner === true, archive: request.memoryArchive,
        sender: request.sender, images: request.images, reminderId: request.reminderId },
      emit: (response) => this.emit(requestId, response, controller),
    });
  }

  private removeRequest(id: string): void {
    this.controllers.delete(id);
    this.conversations.delete(id);
    this.terminal.delete(id);
    this.failed.delete(id);
    this.scheduled.delete(id);
    this.active.delete(id);
  }

  private poolKey(id: string): string { return `${this.id}/${id}`; }

  private emit(
    id: string,
    response: Omit<ConversationResponse, 'channelId' | 'requestId' | 'conversationId'>,
    controller?: AbortController,
  ): void {
    if (this.disposed || (controller && this.controllers.get(id) !== controller) || this.terminal.has(id)) return;
    if (response.status !== 'streaming') this.terminal.add(id);
    if (response.status === 'error' || response.status === 'cancelled' || (response.status === 'done' && !response.text.trim())) this.failed.add(id);
    const full: ConversationResponse = {
      channelId: this.id,
      requestId: id,
      conversationId: this.conversations.get(id) ?? this.options.conversationId,
      ...response,
    };
    if (response.status === 'done' && response.text.trim()) this.replies.set(JSON.stringify([full.conversationId, id]), full);
    this.listeners.forEach((listener) => {
      try { listener(full); } catch (error) { console.error('[PluginConversation] response listener failed', error); }
    });
  }
}

const normalizeOptions = (options: ConversationChannelOptions): ConversationChannelOptions => {
  const mode = options.interaction.mode;
  const maxConcurrent = mode === 'queue' ? 1 : clamp(options.interaction.maxConcurrent ?? 1, 1, 8);
  const maxQueued = clamp(options.interaction.maxQueued ?? 16, 0, 100);
  const interaction = mode === 'queue'
    ? { mode: 'queue' as const, maxConcurrent: 1 as const, maxQueued }
    : mode === 'interrupt'
      ? { mode: 'interrupt' as const, maxConcurrent, maxQueued }
      : { mode: 'concurrent' as const, maxConcurrent, maxQueued };
  return {
    ...options,
    source: options.source.trim() || 'plugin',
    conversationId: options.conversationId.trim() || 'conversation',
    interaction,
  };
};

const clamp = (value: number, min: number, max: number): number => Number.isFinite(value)
  ? Math.max(min, Math.min(max, Math.floor(value))) : min;

const publicFailure = (error: unknown) => {
  const mapped = toPublicError(classifyConversationError(error));
  return { text: '', status: 'error' as const, error: mapped.code, diagnosticId: mapped.diagnosticId };
};
