import { Cron } from 'croner';
import { ConversationInbox, type ConversationInboxItem } from '../llm/infrastructure/ConversationInbox';
import { applyCountdown, calendarDate, countdownDeadline, cronFor, foldCountdown, nextTime, parseReminder, startOfNextDate, type ReminderToolRequest } from './reminderPlan';
export type ReminderChannel =
  | { kind: 'desktop' }
  | { kind: 'channel'; channelId: string; source: string; conversationId: string; requestId?: string; isOwner?: boolean };

export type ReminderChannelDelivery = (
  record: ReminderRecord,
  signal?: AbortSignal,
) => boolean | 'submitted' | { sentence: string; speakText?: string } | Promise<boolean | 'submitted' | { sentence: string; speakText?: string }>;

export interface ReminderRecord {
  id: string;
  dueAt: number;
  sentence: string;
  speakText?: string;
  submittedAt?: number;
  schedule?: ReminderToolRequest['schedule'];
  cron?: string;
  timezone?: string;
  task?: string;
  retryAt?: number;
  submittedText?: string;
  receiptVersion?: string;
  history?: { modelPath: string; archive?: PetMemoryArchive; sender?: PetMemoryTurn['sender'] };
  channel: ReminderChannel;
}

type StoredReminder = ReminderRecord;

const STORAGE_KEY = 'live2d.reminders.v1';
const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const validChannel = (value: unknown): value is StoredReminder['channel'] => {
  if (!isRecord(value) || value.kind === 'desktop') return isRecord(value) && value.kind === 'desktop';
  return value.kind === 'channel' && typeof value.channelId === 'string' && typeof value.source === 'string' && typeof value.conversationId === 'string';
};
const readStored = (): StoredReminder[] => {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]');
    if (!Array.isArray(parsed)) return [];
    // Migrate the old completion flag before any caller can schedule restored records.
    const pending = parsed.flatMap(item => {
      if (!isRecord(item) || !('delivered' in item)) return [item];
      const { delivered, ...rest } = item;
      return delivered === false ? [rest] : [];
    });
    const folded = pending.map((item) => {
      if (!isRecord(item) || typeof item.sentence !== 'string') return item;
      if (!('calculation' in item) && !('target' in item)) return item;
      const { calculation: _calculation, target, ...record } = item;
      return {
        ...record,
        sentence: foldCountdown(item.sentence, target),
        ...(typeof item.speakText === 'string' ? { speakText: foldCountdown(item.speakText, target) } : {}),
      };
    });
    const records = folded.filter((item): item is StoredReminder => isRecord(item)
      && typeof item.id === 'string' && Number.isFinite(item.dueAt) && typeof item.sentence === 'string'
      && (item.speakText === undefined || typeof item.speakText === 'string')
      && (item.submittedAt === undefined || Number.isFinite(item.submittedAt))
      && (item.sentence.trim().length > 0 || typeof item.task === 'string') && validChannel(item.channel));
    if (JSON.stringify(parsed) !== JSON.stringify(records)) writeStored(records);
    return records;
  } catch { return []; }
};
const writeStored = (items: StoredReminder[]): void => localStorage.setItem(STORAGE_KEY, JSON.stringify(items));

interface RuntimeOptions {
    desktopDeliver: (sentence: string, id: string, speakText?: string) => Promise<void>;
    channelDeliver?: ReminderChannelDelivery;
    inbox?: ConversationInbox;
    consumeDesktop?: (item: ConversationInboxItem, signal: AbortSignal) => Promise<string>;
    onDelivered?: (record: ReminderRecord) => void;
}

export class ReminderRuntime {
  private records: StoredReminder[] = readStored();
  private readonly jobs = new Map<string, Cron>();
  private readonly running = new Map<string, AbortController>();
  private disposed = false;
  private readonly channelDeliveries = new Map<string, ReminderChannelDelivery>();
  private readonly channelKeys = new Map<string, string>();

  private readonly options: RuntimeOptions;
  private readonly inbox: ConversationInbox;
  constructor(options: RuntimeOptions) {
    this.inbox = options.inbox ?? new ConversationInbox();
    this.options = options;
    if (options.channelDeliver) this.channelDeliveries.set('*', options.channelDeliver);
  }

  private receiptId(item: ReminderRecord) {
    const id = item.receiptVersion ?? item.id;
    return item.cron ? `${id}@${item.dueAt}` : id;
  }

  private stop(id: string) {
    this.jobs.get(id)?.stop();
    this.jobs.delete(id);
    this.running.get(id)?.abort();
    this.running.delete(id);
  }

  private replace(old: ReminderRecord | undefined, next?: ReminderRecord) {
    const records = this.records.filter(item => item !== old);
    if (next) records.push(next);
    writeStored(records);
    this.records = records;
    if (old) this.stop(old.id);
    if (next) this.arm(next);
  }

  private arm(item: ReminderRecord, wakeAt = item.retryAt ?? item.dueAt) {
    if (this.disposed || item.submittedAt !== undefined || this.running.has(item.id)) return;
    this.jobs.get(item.id)?.stop();
    const at = Math.max(wakeAt, Date.now() + 1);
    this.jobs.set(item.id, new Cron(new Date(at), () => { void this.deliver(item); }));
  }

  start() { this.retryDue(); }

  retryDue() {
    if (this.disposed) return;
    for (const item of this.records) {
      if (item.submittedAt !== undefined || this.running.has(item.id)) continue;
      if ((item.retryAt ?? item.dueAt) <= Date.now()) void this.deliver(item);
      else this.arm(item);
    }
  }

  pendingChannels(source: string) {
    return this.records.flatMap(item => item.channel.kind === 'channel' && item.channel.source === source
      ? [{ channelId: item.channel.channelId, conversationId: item.channel.conversationId, id: this.receiptId(item),
        sentence: item.submittedText ?? item.sentence, submittedAt: item.submittedAt }] : []);
  }

  registerChannel(channelId: string, deliver: ReminderChannelDelivery, channelKey?: string) {
    if (!channelId.trim()) throw Error('提醒渠道标识不能为空');
    this.channelKeys.set(channelId, channelKey ?? channelId);
    this.channelDeliveries.set(channelId, deliver);
    for (const item of this.records) {
      if (item.channel.kind === 'channel' && item.channel.channelId === channelId && !item.submittedAt && !item.retryAt && item.dueAt <= Date.now()) void this.deliver(item);
    }
    return () => {
      if (this.channelDeliveries.get(channelId) !== deliver) return;
      this.channelDeliveries.delete(channelId);
      this.channelKeys.delete(channelId);
    };
  }

  apply(input: ReminderToolRequest, channel: ReminderChannel, history?: ReminderRecord['history']) {
    const request = parseReminder(input);
    if (request.action === 'list') return this.list(channel, request.scope ?? 'all');
    if (request.action === 'update') return this.update(request.id!, request, channel);
    if (request.action === 'remove') return this.remove(request.id!, channel);
    return this.add(request, channel, history);
  }

  list(channel?: ReminderChannel, scope: 'all' | 'current' = 'all') {
    const matchesChannel = (owner: ReminderChannel) => {
      if (!channel || owner.kind !== channel.kind) return false;
      if (owner.kind === 'desktop') return true;
      return channel.kind === 'channel' && owner.source === channel.source && owner.conversationId === channel.conversationId;
    };
    const defaultTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const reminders = this.records
      .filter(item => scope !== 'current' || !channel || matchesChannel(item.channel))
      .slice()
      .sort((a, b) => a.dueAt - b.dueAt)
      .map(item => {
        const timezone = item.timezone ?? defaultTimezone;
        return {
          id: item.id,
          dueAt: item.dueAt,
          dueAtLocal: formatReminderTime(item.dueAt, timezone),
          timezone,
          ...(item.schedule ? { schedule: item.schedule } : {}),
          ...(item.cron ? { cron: item.cron } : {}),
          ...(item.task ? { task: item.task } : { sentence: item.sentence }),
          ...(item.speakText ? { speakText: item.speakText } : {}),
          channel: item.channel.kind === 'desktop'
            ? { kind: 'desktop' as const }
            : { kind: 'channel' as const, source: item.channel.source, conversationId: item.channel.conversationId },
          ...(channel ? { currentChannel: matchesChannel(item.channel) } : {}),
          ...(item.submittedAt !== undefined ? { pendingDelivery: true } : {}),
          ...(item.retryAt !== undefined ? { retryAt: item.retryAt } : {}),
        };
      });
    return { count: reminders.length, reminders };
  }

  private plan(request: ReminderToolRequest, channel: ReminderChannel, history?: ReminderRecord['history'], old?: ReminderRecord): ReminderRecord {
    const timezone = old?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    const schedule = request.schedule ?? (request.dueAt ? undefined : old?.schedule);
    const cron = schedule && cronFor(schedule);
    const dueAt = request.dueAt ?? (request.schedule ? nextTime(cron!, timezone, Date.now()) : old?.dueAt);
    if (!dueAt || dueAt <= Date.now()) throw Error('提醒时间必须在未来');
    const task = request.task ?? (request.sentence ? undefined : old?.task);
    const sentence = task ? '' : request.sentence ?? old?.sentence ?? '';
    const speakText = request.speak_text ?? (request.sentence || task ? undefined : old?.speakText);
    const deadline = task ? undefined : countdownDeadline(sentence, speakText);
    if (deadline && calendarDate(dueAt, timezone) > deadline) throw Error('首次投递超过倒计时期限');
    return { id: old?.id ?? request.id ?? `reminder_${crypto.randomUUID()}`, dueAt, sentence, channel, history, schedule, cron,
      timezone, task, speakText };
  }

  add(input: ReminderToolRequest, channel: ReminderChannel, history?: ReminderRecord['history']): Pick<ReminderRecord, 'id'|'dueAt'|'sentence'>;
  add(dueAt: number, sentence: string, channel: ReminderChannel, speakText?: string, history?: ReminderRecord['history']): Pick<ReminderRecord, 'id'|'dueAt'|'sentence'>;
  add(input: number | ReminderToolRequest, destination: string | ReminderChannel, extra?: ReminderChannel | ReminderRecord['history'], speech?: string, history?: ReminderRecord['history']) {
    const legacy = typeof input === 'number';
    const request = parseReminder(legacy ? { dueAt: input, sentence: destination, speak_text: speech } : input);
    const channel = (legacy ? extra : destination) as ReminderChannel;
    const item = this.plan(request, channel, legacy ? history : extra as ReminderRecord['history']);
    if (this.records.some(record => record.id === item.id)) throw Error('提醒 id 已存在');
    this.replace(undefined, item);
    return { id: item.id, dueAt: item.dueAt, sentence: item.sentence };
  }

  private owned(id: string, channel: ReminderChannel) {
    const item = this.records.find(record => record.id === id);
    const owner = item?.channel;
    if (!item || owner?.kind !== channel.kind || (owner.kind === 'channel' && channel.kind === 'channel' &&
      (owner.source !== channel.source || owner.conversationId !== channel.conversationId))) throw Error('本会话没有该提醒');
    return item;
  }
  update(id: string, patch: ReminderToolRequest, channel: ReminderChannel) {
    const old = this.owned(id, channel);
    const item = this.plan(parseReminder({ ...patch, action: 'update', id }), old.channel, old.history, old);
    if (old.submittedAt !== undefined || this.running.has(id)) item.receiptVersion = `${id}:${crypto.randomUUID()}`;
    else item.receiptVersion = old.receiptVersion;
    this.replace(old, item);
    return { id, dueAt: item.dueAt, sentence: item.sentence };
  }
  remove(id: string, channel: ReminderChannel) {
    this.replace(this.owned(id, channel));
    return { id, removed: true };
  }

  dispose() {
    this.disposed = true;
    for (const item of this.records) this.stop(item.id);
  }

  private complete(item: ReminderRecord, sentence: string) {
    const sent = { ...item, id: this.receiptId(item), sentence };
    let next: ReminderRecord | undefined;
    if (item.cron) {
      const timezone = item.timezone!;
      const dueAt = nextTime(item.cron, timezone, Date.now());
      const deadline = countdownDeadline(item.sentence, item.speakText);
      if (!deadline || calendarDate(dueAt, timezone) <= deadline) next = { ...item, dueAt, retryAt: undefined, submittedAt: undefined, submittedText: undefined };
    }
    this.replace(item, next);
    this.options.onDelivered?.(sent);
  }

  confirmDelivery(id: string, accepted: boolean, source: string) {
    if (this.disposed) return;
    const item = this.records.find(record => this.receiptId(record) === id && record.submittedAt !== undefined);
    if (!item || item.channel.kind !== 'channel' || item.channel.source !== source) return;
    if (accepted) this.complete(item, item.submittedText ?? item.sentence);
    else this.replace(item, { ...item, submittedAt: undefined, submittedText: undefined, retryAt: Date.now() + 30_000 });
  }

  private async deliver(item: ReminderRecord) {
    if (this.disposed || !this.records.includes(item) || this.running.has(item.id) || item.submittedAt !== undefined) return;
    this.jobs.get(item.id)?.stop();
    this.jobs.delete(item.id);
    const send = item.channel.kind === 'channel' && (this.channelDeliveries.get(item.channel.channelId) ?? this.channelDeliveries.get('*'));
    if (item.channel.kind === 'channel' && !send) {
      this.arm(item, Date.now() + 30_000);
      return;
    }
    const caughtUp = missedOccurrence(item);
    if (caughtUp) {
      // 补送最近这一次之前先改到期时刻，回执 id 才对得上这一次。
      item.dueAt = caughtUp;
      writeStored(this.records);
    }
    const controller = new AbortController();
    this.running.set(item.id, controller);
    let retry = false;
    try {
      let sentence = item.sentence;
      let speakText = item.speakText;
      if (!item.task) {
        const today = calendarDate(Date.now(), item.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
        sentence = applyCountdown(sentence, today);
        if (speakText) speakText = applyCountdown(speakText, today);
      }
      if (controller.signal.aborted) return;
      const id = this.receiptId(item);
      if (item.channel.kind === 'desktop') {
        const entry: ConversationInboxItem = { kind: 'reminder', requestId: `${id}:${crypto.randomUUID()}`, reminderId: id,
          source: 'local', channelKey: 'desktop', conversationId: 'desktop', isOwner: true, body: item.task ?? sentence };
        sentence = await this.inbox.enqueue(entry, async () => {
          controller.signal.throwIfAborted();
          if (item.task) {
            if (!this.options.consumeDesktop) throw Error('桌面对话不可用');
            return this.options.consumeDesktop(entry, controller.signal);
          }
          await this.options.desktopDeliver(entry.body, id, speakText);
          return entry.body;
        });
        if (!controller.signal.aborted) this.complete(item, sentence);
      } else if (send) {
        const outbound = { ...item, id, sentence, speakText };
        if (item.task) {
          // 频道先决定收不收。收下后的正文随这次投递结果回来，再记下，回执才能对上。
          const produced = await send(outbound, controller.signal);
          if (controller.signal.aborted) return;
          if (!produced || typeof produced !== 'object') retry = true;
          else if (!produced.sentence.trim()) throw Error('未生成提醒正文');
          else {
            sentence = produced.sentence;
            speakText = produced.speakText;
            item.submittedAt = Date.now();
            item.submittedText = sentence;
            if (speakText) item.speakText = speakText;
            writeStored(this.records);
          }
        } else {
          const { source, conversationId, channelId } = item.channel;
          const accepted = await this.inbox.enqueue({ kind: 'reminder', requestId: crypto.randomUUID(), reminderId: id,
            source, channelKey: this.channelKeys.get(channelId) ?? channelId, conversationId, body: sentence,
            isOwner: item.channel.isOwner === true }, () => {
            controller.signal.throwIfAborted();
            // Persist only at handoff because the sender may acknowledge inline.
            item.submittedAt = Date.now();
            item.submittedText = sentence;
            writeStored(this.records);
            return send(outbound, controller.signal);
          });
          retry = !accepted;
        }
      }
    } catch { retry = true; }
    finally {
      if (this.running.get(item.id) === controller) this.running.delete(item.id);
      if (retry && !controller.signal.aborted) this.replace(item, { ...item, submittedAt: undefined, submittedText: undefined, retryAt: Date.now() + 30_000 });
    }
  }
}
/** 关掉期间错过多次时，取仍在期限以内的最近一次。补送不改周期，失败重试也不改。 */
const missedOccurrence = (item: ReminderRecord): number | undefined => {
  if (!item.cron || !item.timezone || item.retryAt || Date.now() - item.dueAt < 60_000) return;
  const cron = new Cron(item.cron, { timezone: item.timezone });
  const latest = cron.previousRuns(1, new Date(Date.now() + 1))[0];
  if (!latest || latest.getTime() <= item.dueAt) return;
  const deadline = countdownDeadline(item.sentence, item.speakText);
  if (!deadline || calendarDate(latest.getTime(), item.timezone) <= deadline) return latest.getTime();
  const onOrBeforeDeadline = cron.previousRuns(2, new Date(startOfNextDate(deadline, item.timezone)))
    .find((run) => calendarDate(run.getTime(), item.timezone!) <= deadline);
  if (!onOrBeforeDeadline || onOrBeforeDeadline.getTime() <= item.dueAt) return;
  return onOrBeforeDeadline.getTime();
};

const formatReminderTime = (at: number, timezone: string): string => {
  try {
    return new Intl.DateTimeFormat('sv-SE', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(at);
  } catch {
    return new Date(at).toISOString();
  }
};

export const reminderStorageKey = STORAGE_KEY;
