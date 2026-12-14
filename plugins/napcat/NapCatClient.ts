import { checkImageCount, imageFromBase64, imageStats, MAX_IMAGE_BYTES } from '../../shared/ai/turnImages.js';
import { OneBotConnection } from './OneBotConnection';
import { Outbox } from './Outbox';
import { readMessage, readQuote, type Segment } from './protocol';
import { composeQqTurn } from './turn';
import { ConversationLanes } from './inbound';
import { isQqUserId, privateUserAllowlist, type BridgeDirectory } from './directory';
import { loadStickerLabels, syncStickerCatalog, type StickerRule } from './stickers/catalog';
import { stickerPrompt } from './stickers/prompt';
import { stickerMessage } from './stickers/reply';
import { normalizeInteractionSettings, type NapCatSettings } from './settings';
import type { BridgeRuntimeStatus } from './status';
import type {
  AiHostApi,
  ConversationChannel,
  ConversationResponse,
  PluginLogger,
  PluginStorage,
  ReminderRecord,
} from './types';

type Message = NonNullable<ReturnType<typeof readMessage>>;
interface Options {
  ai: AiHostApi;
  logger: PluginLogger;
  storage: PluginStorage;
  settings: NapCatSettings;
  directory: BridgeDirectory;
  /** 与 CLI 白名单相同，形如 plugin:插件 id。 */
  source: string;
  onChannel: (id: string) => void;
  onReminderReceipt: (id: string) => void;
  onStatus: (status: BridgeRuntimeStatus) => void;
}
interface Admission {
  message: Message;
  stickers: StickerRule[];
  release?: () => void;
}

export class NapCatClient {
  private readonly socket: OneBotConnection;
  private readonly outbox: Outbox;
  private channel?: ConversationChannel;
  private readonly lanes = new ConversationLanes();
  private readonly incoming = new Map<string, Message>();
  private incomingWrites = Promise.resolve();
  private readonly admissions = new Map<string, Admission>();
  private settings: NapCatSettings;
  private directory: BridgeDirectory;
  private stopped = false;
  /** QQ 账号。收藏表情按这个账号读取；生命周期或消息到达前，存储里只有一个账号时用那一个。 */
  private account = '';
  /** 已经收下、尚未把正文放进提醒发件箱的到点任务。 */
  private reserved = 0;
  private connectionGeneration = 0;
  private reopen = false;
  private readonly options: Options;
  constructor(options: Options) {
    this.options = options;
    this.settings = options.settings;
    this.directory = options.directory;
    this.socket = new OneBotConnection(
      this.settings.bridgeUrl,
      this.settings.token,
      options.logger,
      (frame) => this.receive(frame),
      () => {
        this.connectionGeneration++;
        this.outbox.connected();
        for (const message of this.incoming.values()) this.admit(message);
      },
      (connection) => options.onStatus({ connection, updatedAt: Date.now() }),
    );
    this.outbox = new Outbox(options.storage, options.logger, this.socket, options.onReminderReceipt);
  }
  async start(
    pendingReminders: readonly {
      id: string;
      sentence: string;
      channelId: string;
      conversationId: string;
      submittedAt?: number;
    }[] = [],
  ) {
    await this.outbox.restore();
    for (const message of await this.options.storage.get<Message[]>('onebot.inbox', []) ?? []) this.incoming.set(message.requestId, message);
    if (this.stopped) return;
    this.openChannel();
    for (const record of pendingReminders) {
      this.options.onChannel(record.channelId);
      if (record.submittedAt !== undefined)
        await this.sendReminder(record.sentence, record.id, record.conversationId);
    }
    if (!this.stopped) this.socket.start();
  }
  private openChannel() {
    const channel = this.options.ai.openChannel({
      source: this.options.source,
      deliverReport: async report => {
        const account = this.account;
        if (!account || !report.requestId.startsWith(account + ':') || this.blocked(report.conversationId)) return 'pending';
        const message = await this.outgoingMessage(report.text);
        if (this.account !== account || this.blocked(report.conversationId)) return 'pending';
        return this.outbox.deliverReport({ id: report.id, conversationId: report.conversationId, message, parent: report.trace });
      },
      conversationId: 'qq',
      interaction: normalizeInteractionSettings(this.settings),
      displayLang: this.settings.displayLang,
      speakLang: this.settings.speakLang || null,
    });
    this.channel?.dispose();
    this.channel = channel;
    channel.onResponse((response) => this.respond(response));
    this.options.onChannel(channel.id);
  }
  updateDirectory(directory: BridgeDirectory) {
    this.directory = directory;
  }
  updateSettings(next: NapCatSettings) {
    this.reopen ||=
      JSON.stringify(normalizeInteractionSettings(this.settings)) !==
      JSON.stringify(normalizeInteractionSettings(next));
    this.settings = next;
    this.socket.configure(next.bridgeUrl, next.token);
    this.refreshChannel();
  }
  private refreshChannel() {
    if (!this.reopen || this.stopped || this.admissions.size || this.reserved) return;
    this.reopen = false;
    this.openChannel();
  }
  private receive(frame: unknown) {
    if (
      frame &&
      typeof frame === 'object' &&
      'meta_event_type' in frame &&
      frame.meta_event_type === 'lifecycle' &&
      'self_id' in frame &&
      isQqUserId(String(frame.self_id))
    ) {
      void this.refreshStickers(String(frame.self_id)).catch(() =>
        this.options.logger.info('stickers.refresh.unavailable'),
      );
      return;
    }
    const message = readMessage(frame, this.settings.wakeWords, privateUserAllowlist(this.directory));
    if (!message || !this.channel || this.stopped) return;
    this.admit(message);
  }
  private admit(message: Message): void {
    if (this.stopped || !this.channel) return;
    const policy = normalizeInteractionSettings(this.settings);
    if (
      this.admissions.has(message.requestId) ||
      this.admissions.size >= policy.maxConcurrent + policy.maxQueued
    )
      return;
    const admission: Admission = { message, stickers: [] };
    this.admissions.set(message.requestId, admission);
    this.incoming.set(message.requestId, message);
    void this.saveIncoming().then(() => this.lanes
      .run(message.conversationId, policy.mode !== 'interrupt', () => this.submit(admission)))
      .catch(() => this.options.logger.error('message.submit.failed'))
      .finally(async () => {
        if (!this.stopped && await this.outbox.hasReply(message.requestId)) {
          this.incoming.delete(message.requestId);
          await this.saveIncoming();
        }
        this.admissions.delete(message.requestId);
        this.refreshChannel();
      });
  }
  private saveIncoming(): Promise<void> {
    const snapshot = [...this.incoming.values()];
    const write = this.incomingWrites.then(() => this.options.storage.set('onebot.inbox', snapshot));
    this.incomingWrites = write.catch(() => {});
    return write;
  }

  private async refreshStickers(account: string) {
    this.account = account;
    const generation = this.connectionGeneration;
    const result = await this.socket.request('fetch_custom_face', { count: 200 }, 3000);
    if (!result.ok || !Array.isArray(result.data)) return;
    const items = await Promise.all(
      result.data
        .filter((url): url is string => typeof url === 'string' && /^https?:\/\//.test(url))
        .map(async (url) => {
          const { host, pathname } = new URL(url);
          const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(host + pathname));
          const id = Array.from(new Uint8Array(hash, 0, 8), (byte) =>
            byte.toString(16).padStart(2, '0'),
          ).join('');
          return { id, url, description: '' };
        }),
    );
    if (!this.stopped && this.connectionGeneration === generation)
      await syncStickerCatalog(this.options.storage, account, items);
  }
  private async readImage(segment: Record<string, unknown>) {
    if (Number(segment.file_size) > MAX_IMAGE_BYTES) throw new Error('单张图片不能超过 5 MB');
    const file = String(segment.file ?? '');
    if (file.startsWith('data:image/')) { imageStats([file]); return file; }
    if (file.startsWith('base64://')) return imageFromBase64(file.slice(9));
    let url = segment.url;
    if (!url || segment.file_id) {
      const response = await this.socket.request('get_image', { file: segment.file_id ?? file }, 15000);
      const data = response.data as { base64?: string; url?: string } | undefined;
      if (response.ok && data?.base64) return imageFromBase64(data.base64);
      url ||= data?.url;
      if (!url) throw new Error('无法读取 QQ 消息图片');
    }
    const address = new URL(String(url));
    if (!['http:', 'https:'].includes(address.protocol) || !/(^|\.)(qq\.com(?:\.cn)?|qpic\.cn)$/i.test(address.hostname)) {
      throw new Error('无效的 QQ 图片地址');
    }
    address.protocol = 'https:';
    const response = await fetch(address, { referrerPolicy: 'no-referrer', redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(15000) });
    if (!response.ok || !response.body) throw new Error('无法下载 QQ 消息图片');
    const reader = response.body.getReader();
    const parts: string[] = [];
    let size = 0;
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.length;
      if (size > MAX_IMAGE_BYTES) { await reader.cancel(); throw new Error('单张图片不能超过 5 MB'); }
      for (let i = 0; i < chunk.value.length; i += 8192) parts.push(String.fromCharCode(...chunk.value.subarray(i, i + 8192)));
    }
    return imageFromBase64(btoa(parts.join('')), response.headers.get('Content-Type')?.split(';')[0]);
  }
  private async readDocument(segment: Record<string, unknown>, message: Message) {
    let name = String(segment.file_name ?? segment.file ?? segment.name ?? '');
    const max = 20 * 1024 * 1024;
    const oversized = () => ({ name, error: 'tooLarge' as const });
    const fileId = segment.file_id ?? segment.id;
    let stage = 'get_file';
    try {
      if (Number(segment.file_size ?? segment.size) > max) return oversized();
      let encoded = String(segment.base64 ?? '');
      let url = segment.url;
      if (!encoded && fileId) {
        const response = await this.socket.request('get_file', { file_id: fileId, file: fileId, base64: true }, 15000);
        const data = response.ok ? response.data as { base64?: string; file_name?: string; url?: string; file_size?: number } | undefined : undefined;
        if (Number(data?.file_size) > max) return oversized();
        name = data?.file_name || name;
        encoded = data?.base64 ?? '';
        url = data?.url || url;
        // NapCat in Docker returns a container path as url when enableLocalFile2Url is off.
        if (!encoded && typeof url === 'string' && !/^https?:\/\//i.test(url)) {
          stage = 'download_file_stream';
          url = undefined;
          let bytes: Uint8Array | undefined;
          let offset = 0;
          let index = 0;
          let tooLarge = false;
          const stream = await this.socket.request(stage, { file_id: fileId }, 30000, frame => {
            if (frame.data_type === 'file_info') {
              const size = Number(frame.file_size);
              tooLarge = size > max;
              if (bytes || tooLarge || !Number.isSafeInteger(size) || size < 0) throw Error('无效的文件大小');
              bytes = new Uint8Array(size);
              return;
            }
            if (!bytes || frame.index !== index || typeof frame.data !== 'string' ||
                frame.data.length > Math.ceil((bytes.length - offset) / 3) * 4) throw Error('无效的文件分块');
            const raw = atob(frame.data);
            if (raw.length !== frame.size || offset + raw.length > bytes.length) throw Error('文件分块长度不符');
            for (let i = 0; i < raw.length; i++) bytes[offset++] = raw.charCodeAt(i);
            index++;
          });
          if (tooLarge) return oversized();
          const end = stream.data as { data_type?: string; total_bytes?: number; total_chunks?: number } | undefined;
          if (stream.ok && bytes && end?.data_type === 'file_complete' && end.total_bytes === offset &&
              end.total_chunks === index && bytes.length === offset) return { name, bytes };
        }
      }
      if (!encoded && !url && fileId) {
        const group = message.archive.scope === 'group';
        stage = group ? 'get_group_file_url' : 'get_private_file_url';
        const params = group
          ? { group_id: message.archive.id, file_id: fileId, busid: segment.busid ?? segment.bus_id ?? 0 }
          : { user_id: message.sender.id, file_id: fileId };
        const response = await this.socket.request(stage, params, 15000);
        if (response.ok) url = (response.data as { url?: string } | undefined)?.url;
      }
      if (encoded) {
        stage = 'decode';
        encoded = encoded.replace(/^base64:\/\//, '');
        if (encoded.length > Math.ceil(max / 3) * 4) return oversized();
        const raw = atob(encoded);
        if (raw.length > max) return oversized();
        const bytes = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
        return { name, bytes };
      }
      const address = new URL(String(url));
      if (!['http:', 'https:'].includes(address.protocol) || !/(^|\.)qq\.com(?:\.cn)?$/i.test(address.hostname)) {
        throw new Error('无效的 QQ 文件地址');
      }
      address.protocol = 'https:';
      stage = 'download';
      const response = await fetch(address, { referrerPolicy: 'no-referrer', redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(15000) });
      if (!response.ok || !response.body) throw new Error('无法下载 QQ 文件');
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.length;
        if (size > max) {
          await reader.cancel();
          return oversized();
        }
        chunks.push(chunk.value);
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      return { name, bytes };
    } catch {
      this.options.logger.warn('file.download.failed', { requestId: message.requestId, stage });
      return { name, error: 'io' as const };
    }
  }

  private async submit(admission: Admission) {
    const { message } = admission;
    if (this.stopped || (await this.outbox.hasReply(message.requestId))) return;
    this.account = message.self;
    admission.stickers = await this.labeledStickers(message.self);
    const relationship = message.sender.id === this.directory.ownerUserId
      ? await this.options.ai.getRelationship?.().catch(() => null)
      : null;
    const quoted = message.replyId
      ? await this.socket.request('get_msg', { message_id: message.replyId }, 3000)
      : undefined;
    if (
      this.stopped ||
      (message.archive.scope === 'private' &&
        !privateUserAllowlist(this.directory).includes(message.sender.id))
    )
      return;
    const quote = quoted ? readQuote(quoted.ok ? quoted.data : undefined, message.self) : undefined;
    let images: string[];
    try {
      const segments = [...message.images, ...(quote?.images ?? [])];
      checkImageCount(segments.length);
      images = await Promise.all(segments.map(segment => this.readImage(segment)));
    } catch {
      if (!this.stopped) await this.outbox.enqueue({ id: message.requestId, conversationId: message.conversationId,
        message: [{ type: 'text', data: { text: '图片读取失败。本轮最多 4 张，每张不超过 5 MB，请重新发送。' } }] });
      return;
    }
    if (this.stopped || (message.archive.scope === 'private' && !privateUserAllowlist(this.directory).includes(message.sender.id))) return;
    const documents = [...(message.files ?? []), ...(quote?.files ?? [])];
    const files = await Promise.all(documents.map(segment => this.readDocument(segment, message)));
    if (this.stopped) return;
    const turn = composeQqTurn({
      ...message,
      directory: this.directory,
      ownerAddress: relationship?.userAddress,
      ownerRelationship: relationship?.line,
      scenePrompt: [this.settings.systemPrompt, stickerPrompt(admission.stickers)]
        .filter(Boolean)
        .join('\n\n'),
      quote,
    });
    const done = new Promise<void>((resolve) => {
      admission.release = resolve;
    });
    const owner = message.sender.id === this.directory.ownerUserId;
    const replyToRequestId = message.replyId
      ? await this.options.storage.get<string>('onebot.reply.' + message.replyId) ?? `${message.self}:${message.conversationId}:${message.replyId}`
      : undefined;
    const result = this.channel!.sendText({
      ...turn, replyToRequestId,
      ...(images.length ? { images } : {}),
      ...(files.length ? { files } : {}),
      requestId: message.requestId,
      conversationId: message.conversationId,
      interactionKey: message.conversationId,
      sender: message.sender,
      memoryArchive: message.archive,
      occurredAt: message.occurredAt,
      receivedAt: message.receivedAt,
      isOwner: owner,
      ...(owner ? { personalMemory: { userText: message.text } } : {}),
      reasoningEffort: this.settings.reasoningEffort,
      displayLang: this.settings.displayLang,
      speakLang: this.settings.speakLang || null,
    });
    if (result.accepted) await done;
  }
  private respond(response: ConversationResponse) {
    const admission = this.admissions.get(response.requestId);
    if (!admission?.release || response.status === 'streaming') return;
    const release = admission.release;
    admission.release = undefined;
    if (response.status === 'error' && response.diagnosticId) {
      void this.outbox.enqueue({ id: response.requestId, conversationId: admission.message.conversationId,
        message: [{ type: 'text', data: { text: `这轮对话处理失败。（${response.diagnosticId}）` } }], parent: response.trace,
      }).catch(() => this.options.logger.error('outbox.enqueue.failed')).finally(release);
      return;
    }
    if (response.status !== 'done' || !response.text.trim()) {
      release();
      return;
    }
    const message: Segment[] = stickerMessage(response.text, admission.stickers);
    if (!message.length) {
      release();
      return;
    }
    void this.outbox
      .enqueue({
        id: response.requestId,
        conversationId: admission.message.conversationId,
        message,
        parent: response.trace,
      })
      .catch(() => this.options.logger.error('outbox.enqueue.failed'))
      .finally(release);
  }
  async sendReminder(text: string, id: string, conversationId: string): Promise<false | 'submitted'> {
    if (this.blocked(conversationId)) return false;
    await this.enqueueReminder(text, id, conversationId);
    return 'submitted';
  }
  async deliverReminder(record: ReminderRecord, signal?: AbortSignal): Promise<false | 'submitted' | { sentence: string; speakText?: string }> {
    const conversationId = record.channel.kind === 'channel' ? record.channel.conversationId : '';
    if (record.channel.kind !== 'channel' || !this.channel || this.blocked(conversationId)) return false;
    const task = record.task?.trim();
    if (!task) return this.sendReminder(record.sentence, record.id, conversationId);
    this.reserved += 1;
    try {
      if (signal?.aborted || this.stopped) return false;
      const generated = await this.composeReminder(task, conversationId, signal, record);
      if (signal?.aborted || this.stopped) return false;
      await this.enqueueReminder(generated.sentence, record.id, conversationId);
      return generated.speakText ? generated : { sentence: generated.sentence };
    } finally {
      this.reserved -= 1;
      this.refreshChannel();
    }
  }
  private blocked(conversationId: string) {
    return this.stopped || this.reserved > 0 || this.admissions.size > 0 || !/^qq:(user|group):[1-9]\d{4,19}$/.test(conversationId);
  }
  private async labeledStickers(account: string): Promise<StickerRule[]> {
    if (!account) return [];
    const labels = await loadStickerLabels(this.options.storage);
    return Object.entries(labels[account] ?? {})
      .map(([id, item]) => ({ id, ...item }))
      .filter((item) => /^[a-f0-9]{16}$/.test(item.id) && item.description.trim() && /^https?:\/\//.test(item.url))
      .slice(0, 12);
  }
  private async currentStickers() {
    if (this.account) return this.labeledStickers(this.account);
    const labels = await loadStickerLabels(this.options.storage);
    const accounts = Object.keys(labels);
    return accounts.length === 1 ? this.labeledStickers(accounts[0]) : [];
  }
  private async outgoingMessage(text: string): Promise<Segment[]> {
    const message = stickerMessage(text, await this.currentStickers());
    return message.length ? message : [{ type: 'text', data: { text } }];
  }
  private async enqueueReminder(text: string, id: string, conversationId: string) {
    return this.outbox.enqueue({
      id,
      conversationId,
      message: await this.outgoingMessage(text),
      reminder: true,
    });
  }
  private composeReminder(task: string, conversationId: string, signal: AbortSignal | undefined, record: ReminderRecord) {
    const channel = this.channel;
    if (!channel) return Promise.reject(Error('频道未打开'));
    const requestId = `reminder_${crypto.randomUUID()}`;
    const sender = (record as ReminderRecord & { history?: { sender?: { id: string; displayName?: string } } }).history?.sender;
    return new Promise<{ sentence: string; speakText?: string }>((resolve, reject) => {
      let settled = false;
      const stop = channel.onResponse((response) => {
        if (response.requestId !== requestId || response.status === 'streaming') return;
        if (response.status === 'done' && response.text.trim())
          finish(() => resolve({ sentence: response.text, ...(response.speakText ? { speakText: response.speakText } : {}) }));
        else finish(() => reject(Error('未生成提醒正文')));
      });
      const abort = () => {
        channel.cancel(requestId);
        finish(() => reject(Error('取消')));
      };
      const finish = (run: () => void) => {
        if (settled) return;
        settled = true;
        stop();
        signal?.removeEventListener('abort', abort);
        run();
      };
      if (signal?.aborted) {
        finish(() => reject(Error('取消')));
        return;
      }
      signal?.addEventListener('abort', abort, { once: true });
      const scene = this.settings.systemPrompt.trim();
      const accepted = channel.sendText({
        text: task, requestId, conversationId, interactionKey: conversationId,
        inboxKind: 'reminder', reminderId: record.id,
        ...(scene ? { systemPrompt: scene } : {}),
        ...(sender ? { sender } : {}),
        isOwner: Boolean(sender?.id && sender.id === this.directory.ownerUserId),
        ...(record.history?.archive ? { memoryArchive: record.history.archive } : {}),
      });
      if (!accepted.accepted) finish(() => reject(Error('频道未收下')));
    });
  }
  async dispose() {
    this.stopped = true;
    this.socket.dispose();
    const drained = this.outbox.dispose();
    for (const admission of this.admissions.values()) admission.release?.();
    this.channel?.dispose();
    await drained;
  }
}
