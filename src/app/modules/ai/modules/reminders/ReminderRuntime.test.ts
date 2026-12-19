import { ConversationInbox } from '../llm/infrastructure/ConversationInbox';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AiService } from '@app/modules/ai/service/AiService';
import { createPluginHosts } from '@app/modules/plugin/hosts/createPluginHosts';
import { calendarDate, parseReminder } from './reminderPlan';
import { ReminderRuntime, reminderStorageKey } from './ReminderRuntime';

const storage = new Map<string, string>();
const local = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => { storage.set(key, value); },
  removeItem: (key: string) => { storage.delete(key); },
};

const timezone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const localParts = (at: number, zone: string) => {
  const bag = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: zone, hourCycle: 'h23', weekday: 'short',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(at).map((part) => [part.type, part.value]));
  const weekdays: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    year: Number(bag.year), month: Number(bag.month), day: Number(bag.day),
    hour: Number(bag.hour), minute: Number(bag.minute), weekday: weekdays[bag.weekday],
  };
};
const atLocal = (ymd: string, hour: number, minute: number, zone: string) => {
  const [year, month, day] = ymd.split('-').map(Number);
  let t = Date.UTC(year, month - 1, day, hour, minute);
  for (let i = 0; i < 4; i += 1) {
    const parts = localParts(t, zone);
    if (parts.year === year && parts.month === month && parts.day === day && parts.hour === hour && parts.minute === minute) return t;
    t += Date.UTC(year, month - 1, day, hour, minute) - Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
  }
  throw new Error(`无法换算 ${ymd} ${hour}:${minute}`);
};
const shiftDate = (ymd: string, days: number) => {
  const [year, month, day] = ymd.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
};
const stored = () => JSON.parse(storage.get(reminderStorageKey) ?? '[]') as Array<Record<string, unknown>>;

beforeEach(() => {
  storage.clear();
  vi.stubGlobal('localStorage', local);
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-19T00:00:00.000Z'));
});

describe('ReminderRuntime', () => {
  it('folds the legacy date into display and speech text and persists only the embedded dates on reload', () => {
    const base = { channel: { kind: 'desktop' }, id: 'countdown', dueAt: Date.now() + 60000 };
    storage.set(reminderStorageKey, JSON.stringify([{ ...base, sentence: '还有{days}天', speakText: 'あと{days:2026-12-05}日',
      target: '2026-12-04', calculation: { name: 'days_until', date: '2026-12-03' } }]));
    const options = { desktopDeliver: vi.fn() };
    new ReminderRuntime(options).dispose();
    expect(stored()).toEqual([{ ...base, sentence: '还有{days:2026-12-04}天', speakText: 'あと{days:2026-12-05}日' }]);
    const migrated = storage.get(reminderStorageKey);
    new ReminderRuntime(options).dispose();
    expect(storage.get(reminderStorageKey)).toBe(migrated);
  });

  it('restores distinct display and speech text for desktop delivery', async () => {
    const desktopDeliver = vi.fn(async () => undefined);
    const first = new ReminderRuntime({ desktopDeliver });
    const { id } = first.add(Date.now() + 1000, '开会了', { kind: 'desktop' }, '会議の時間です。');
    first.dispose();
    new ReminderRuntime({ desktopDeliver }).start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(desktopDeliver).toHaveBeenCalledWith('开会了', id, '会議の時間です。');
  });

  it('retains a submission until confirmed across a reload', async () => {
    const deliver = vi.fn<() => boolean | 'submitted'>().mockReturnValueOnce('submitted').mockReturnValue(true);
    const options = { desktopDeliver: async () => undefined, onDelivered: vi.fn() };
    const first = new ReminderRuntime(options);
    first.registerChannel('c', deliver);
    const { id } = first.add(Date.now() + 1000, '开会', { kind: 'channel', channelId: 'c', source: 'plugin', conversationId: 'room' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(JSON.parse(storage.get(reminderStorageKey)!)[0].submittedAt).toBe(Date.now());
    first.dispose();
    const restored = new ReminderRuntime(options);
    restored.registerChannel('c', deliver);
    expect(deliver).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(120_000);
    restored.retryDue();
    restored.confirmDelivery(id, false, 'wrong-plugin');
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(JSON.parse(storage.get(reminderStorageKey)!)[0]).toHaveProperty('submittedAt');
    restored.confirmDelivery(id, true, 'plugin');
    restored.confirmDelivery(id, true, 'plugin');
    expect(options.onDelivered).toHaveBeenCalledTimes(1);
    expect(JSON.parse(storage.get(reminderStorageKey)!)).toEqual([]);
  });

  it('retries an explicit negative receipt after the delay', async () => {
    const runtime = new ReminderRuntime({ desktopDeliver: async () => undefined });
    const deliver = vi.fn<() => boolean | 'submitted'>().mockReturnValueOnce('submitted').mockReturnValue(true);
    runtime.registerChannel('c', deliver);
    const { id } = runtime.add(Date.now() + 1, '开会', { kind: 'channel', channelId: 'c', source: 'plugin', conversationId: 'room' });
    await vi.advanceTimersByTimeAsync(1);
    runtime.confirmDelivery(id, false, 'plugin');
    expect(JSON.parse(storage.get(reminderStorageKey)!)[0]).not.toHaveProperty('submittedAt');
    await vi.advanceTimersByTimeAsync(29_999);
    expect(deliver).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(JSON.parse(storage.get(reminderStorageKey)!)[0].id).toBe(id);
    runtime.confirmDelivery(id, true, 'plugin');
    expect(JSON.parse(storage.get(reminderStorageKey)!)).toEqual([]);
  });

  it('discards legacy completed records and migrates pending ones without a flag', () => {
    const base = { channel: { kind: 'desktop' }, dueAt: Date.now() + 1, sentence: '开会' };
    storage.set(reminderStorageKey, JSON.stringify([{ ...base, id: 'done', delivered: true }, { ...base, id: 'pending', delivered: false }]));
    new ReminderRuntime({ desktopDeliver: async () => undefined }).start();
    expect(JSON.parse(storage.get(reminderStorageKey)!)).toEqual([{ ...base, id: 'pending' }]);
  });

  it('retries overdue failed desktop speech and records history only after success', async () => {
    const desktopDeliver = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
    const onDelivered = vi.fn();
    const runtime = new ReminderRuntime({ desktopDeliver, onDelivered });
    runtime.add(Date.now() + 100, '开会', { kind: 'desktop' });
    await vi.advanceTimersByTimeAsync(30_099);
    expect(desktopDeliver).toHaveBeenCalledTimes(1);
    expect(onDelivered).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(desktopDeliver).toHaveBeenCalledTimes(2);
    expect(onDelivered).toHaveBeenCalledTimes(1);
    expect(JSON.parse(storage.get(reminderStorageKey)!)).toEqual([]);
  });
  it('persists and delivers desktop reminders once', async () => {
    const delivered: string[] = [];
    const runtime = new ReminderRuntime({
      desktopDeliver: async (sentence) => { delivered.push(sentence); },
    });
    runtime.start();
    runtime.add(Date.now() + 1000, '去洗澡', { kind: 'desktop' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(delivered).toEqual(['去洗澡']);
    expect(JSON.parse(storage.get(reminderStorageKey)!)).toEqual([]);
    runtime.retryDue();
    expect(delivered).toEqual(['去洗澡']);
  });

  it('keeps disconnected channel reminders pending until registration', async () => {
    const sent: string[] = [];
    const runtime = new ReminderRuntime({ desktopDeliver: async () => undefined });
    runtime.start();
    runtime.add(Date.now() + 1000, '频道提醒', { kind: 'channel', channelId: 'c1', source: 'qq', conversationId: 'chat-1' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(sent).toEqual([]);
    const stop = runtime.registerChannel('c1', (record) => { sent.push(record.sentence); return true; });
    expect(sent).toEqual(['频道提醒']);
    stop();
  });

  it('does not spin while a channel is unavailable and resumes after reload', async () => {
    const dueAt = Date.now() + 1000;
    const first = new ReminderRuntime({ desktopDeliver: async () => undefined });
    first.start();
    first.add(dueAt, '断线提醒', { kind: 'channel', channelId: 'offline', source: 'qq', conversationId: 'room' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(JSON.parse(storage.get(reminderStorageKey)!)[0]).toMatchObject({ sentence: '断线提醒' });
    first.dispose();
    const sent: string[] = [];
    const second = new ReminderRuntime({ desktopDeliver: async () => undefined });
    second.registerChannel('offline', (record) => { sent.push(record.sentence); return true; });
    second.start();
    expect(sent).toEqual(['断线提醒']);
  });

  it('delivers due records in due-time order', async () => {
    const delivered: string[] = [];
    const runtime = new ReminderRuntime({ desktopDeliver: async (sentence) => { delivered.push(sentence); } });
    runtime.start();
    runtime.add(Date.now() + 2000, '后', { kind: 'desktop' });
    runtime.add(Date.now() + 1000, '先', { kind: 'desktop' });
    await vi.advanceTimersByTimeAsync(2000);
    expect(delivered).toEqual(['先', '后']);
  });

  it('saves a daily reminder without showing it, then says the new sentence only at the new time', async () => {
    const delivered: string[] = [];
    const runtime = new ReminderRuntime({ desktopDeliver: async (sentence) => { delivered.push(sentence); } });
    const zone = timezone();
    const first = localParts(Date.now() + 2 * 60_000, zone);
    const second = localParts(Date.now() + 5 * 60_000, zone);
    const channel = { kind: 'desktop' as const };
    const { id } = runtime.add({ schedule: { frequency: 'daily', hour: first.hour, minute: first.minute }, sentence: '旧句子' }, channel);
    expect(delivered).toEqual([]);
    expect(stored()[0]).toMatchObject({
      id, sentence: '旧句子', dueAt: Date.now() + 2 * 60_000, cron: `${first.minute} ${first.hour} * * *`, channel,
    });
    runtime.update(id, { schedule: { frequency: 'daily', hour: second.hour, minute: second.minute }, sentence: '新句子' }, channel);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(delivered).toEqual([]);
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(delivered).toEqual(['新句子']);
    expect(stored()[0]).toMatchObject({ id, sentence: '新句子' });
    expect(stored()[0].dueAt).toBeGreaterThan(Date.now());
  });

  it('stops a removed reminder and leaves no record after the original time', async () => {
    const delivered: string[] = [];
    const runtime = new ReminderRuntime({ desktopDeliver: async (sentence) => { delivered.push(sentence); } });
    const when = localParts(Date.now() + 2 * 60_000, timezone());
    const channel = { kind: 'desktop' as const };
    const { id } = runtime.add({ schedule: { frequency: 'daily', hour: when.hour, minute: when.minute }, sentence: '旧句子' }, channel);
    runtime.remove(id, channel);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(delivered).toEqual([]);
    expect(stored()).toEqual([]);
  });

  it('rearms the saved reminder on start and does not deliver from a storage read alone', async () => {
    const delivered: string[] = [];
    const desktopDeliver = async (sentence: string) => { delivered.push(sentence); };
    const first = new ReminderRuntime({ desktopDeliver });
    const when = localParts(Date.now() + 2 * 60_000, timezone());
    first.add({ schedule: { frequency: 'daily', hour: when.hour, minute: when.minute }, sentence: '重启后仍要说' }, { kind: 'desktop' });
    first.dispose();
    const revived = new ReminderRuntime({ desktopDeliver });
    revived.start();
    await vi.advanceTimersByTimeAsync(2 * 60_000 - 1);
    expect(delivered).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(delivered).toEqual(['重启后仍要说']);
    revived.dispose();
    const idle = new ReminderRuntime({ desktopDeliver: async (sentence) => { delivered.push(`再次${sentence}`); } });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(delivered).toEqual(['重启后仍要说']);
    idle.dispose();
  });

  it('shows the desktop sentence for this reminder id and keeps the countdown template', async () => {
    const events: { type: string; conversationId?: string; text?: string }[] = [];
    const ai = new AiService({} as never, {} as never, {} as never, { playbackEvent: undefined } as never, {} as never);
    ai.onDialogue((event) => events.push(event));
    const runtime = new ReminderRuntime({
      desktopDeliver: (sentence, id, speakText) => ai.deliverReminder(sentence, id, speakText),
    });
    const zone = timezone();
    const when = localParts(Date.now() + 60_000, zone);
    const target = shiftDate(calendarDate(Date.now(), zone), 10);
    const { id } = runtime.add({
      schedule: { frequency: 'daily', hour: when.hour, minute: when.minute },
      sentence: `距离期限还有{days:${target}}天`,
    }, { kind: 'desktop' });
    expect(events).toEqual([]);
    expect(stored()[0].sentence).toBe(`距离期限还有{days:${target}}天`);
    expect(stored()[0].calculation).toBeUndefined();
    await vi.advanceTimersByTimeAsync(60_000);
    const sentence = events.find((event) => event.type === 'sentence');
    expect(sentence).toMatchObject({ conversationId: expect.stringContaining(id), text: expect.stringMatching(/^距离期限还有\d+天$/) });
    expect(sentence?.text).not.toContain('{days}');
    expect(stored()[0].sentence).toBe(`距离期限还有{days:${target}}天`);
  });

  it.each([true, false, undefined])('restores creator isOwner=%s before handing off a queued sentence', async isOwner => {
    const inbox = new ConversationInbox();
    const source = 'plugin:live2d.feishu';
    const conversationId = 'oc_chat';
    let release!: () => void;
    const busy = inbox.enqueue({ source, conversationId, channelKey: 'feishu', kind: 'user', requestId: 'busy',
      body: 'hello', isOwner: true }, () => new Promise<void>(resolve => { release = resolve; }));
    const creator = new ReminderRuntime({ desktopDeliver: vi.fn() });
    const { id } = creator.add({ dueAt: Date.now() + 1000, sentence: '喝水' },
      { kind: 'channel', source, conversationId, channelId: 'old', isOwner });
    creator.dispose();
    const runtime = new ReminderRuntime({ inbox, desktopDeliver: vi.fn() });
    runtime.start();
    const send = vi.fn(async () => true);
    runtime.registerChannel('old', send, 'feishu');
    await vi.advanceTimersByTimeAsync(1000);
    expect(inbox.pending().at(-1)).toMatchObject({ kind: 'reminder', reminderId: id, isOwner: isOwner === true });
    expect(stored()[0].submittedAt).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
    release();
    await busy;
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledOnce();
    runtime.confirmDelivery(id, true, source);
    expect(stored()).toEqual([]);
    runtime.dispose();
  });

  it('does not deliver a morning report when the conversation request fails, then shows the reply', async () => {
    const delivered: string[] = [];
    const consumeDesktop = vi.fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce('今天先出门');
    const runtime = new ReminderRuntime({
      desktopDeliver: async (sentence) => { delivered.push(sentence); },
      consumeDesktop,
    });
    runtime.add({ dueAt: Date.now() + 1000, task: '写一份早报' }, { kind: 'desktop' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(delivered).toEqual([]);
    expect(stored()[0]).toMatchObject({ task: '写一份早报' });
    expect(stored()[0].submittedAt).toBeUndefined();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(consumeDesktop).toHaveBeenCalledTimes(2);
    expect(delivered).toEqual([]);
    expect(stored()).toEqual([]);
  });

  it('asks the channel before a due task and retries without a body while the channel is busy', async () => {
    const generate = vi.fn(async () => '不该先生成');
    const deliver = vi.fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce({ sentence: '今天先出门' });
    const runtime = new ReminderRuntime({ desktopDeliver: async () => undefined, consumeDesktop: generate });
    const channel = { kind: 'channel' as const, channelId: 'room', source: 'plugin', conversationId: 'chat' };
    runtime.registerChannel('room', deliver);
    const { id } = runtime.add({ dueAt: Date.now() + 1000, task: '写一份早报' }, channel);
    await vi.advanceTimersByTimeAsync(1000);
    expect(generate).not.toHaveBeenCalled();
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver.mock.calls[0][0]).toMatchObject({ id, task: '写一份早报', sentence: '' });
    expect(stored()[0]).toMatchObject({ id, task: '写一份早报', sentence: '' });
    expect(stored()[0].submittedAt).toBeUndefined();
    expect(stored()[0].retryAt).toEqual(expect.any(Number));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(stored()[0]).toMatchObject({ submittedText: '今天先出门' });
    runtime.confirmDelivery(id, true, 'plugin');
    expect(stored()).toEqual([]);
  });

  it('retries a failed repeating reminder without skipping ahead, then schedules the next one', async () => {
    const delivered: string[] = [];
    const desktopDeliver = vi.fn(async (sentence: string) => { delivered.push(sentence); });
    desktopDeliver.mockRejectedValueOnce(new Error('offline'));
    const runtime = new ReminderRuntime({ desktopDeliver });
    const when = localParts(Date.now() + 60_000, timezone());
    const { id, dueAt } = runtime.add({
      schedule: { frequency: 'daily', hour: when.hour, minute: when.minute }, sentence: '每天喝水',
    }, { kind: 'desktop' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(delivered).toEqual([]);
    expect(stored()[0]).toMatchObject({ id, dueAt });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(delivered).toEqual(['每天喝水']);
    expect(stored()[0].dueAt).toBeGreaterThan(dueAt);
    expect(stored()[0].sentence).toBe('每天喝水');
  });

  it('keeps the same occurrence until the channel accepts it', async () => {
    const runtime = new ReminderRuntime({ desktopDeliver: async () => undefined });
    const sent: number[] = [];
    runtime.registerChannel('room', (record) => { sent.push(record.dueAt); return 'submitted'; });
    const when = localParts(Date.now() + 60_000, timezone());
    const channel = { kind: 'channel' as const, channelId: 'room', source: 'plugin', conversationId: 'chat' };
    const { id, dueAt } = runtime.add({
      schedule: { frequency: 'daily', hour: when.hour, minute: when.minute }, sentence: '频道每日',
    }, channel);
    await vi.advanceTimersByTimeAsync(60_000);
    runtime.confirmDelivery(`${id}@${dueAt}`, false, 'plugin');
    expect(stored()[0]).toMatchObject({ id, dueAt });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(sent).toEqual([dueAt]);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toEqual([dueAt, dueAt]);
    runtime.confirmDelivery(`${id}@${dueAt}`, true, 'plugin');
    expect(stored()[0].dueAt).toBeGreaterThan(dueAt);
    expect(stored().some((record) => record.id === id)).toBe(true);
  });

  it('catches up the deadline day once and then removes a finished countdown', async () => {
    const zone = timezone();
    const target = shiftDate(calendarDate(Date.now(), zone), 10);
    vi.setSystemTime(atLocal(shiftDate(target, -3), 8, 0, zone));
    const delivered: string[] = [];
    let seenDue = 0;
    const desktopDeliver = async (sentence: string) => {
      seenDue = Number(stored()[0]?.dueAt);
      delivered.push(sentence);
    };
    const early = new ReminderRuntime({ desktopDeliver });
    early.add({
      schedule: { frequency: 'daily', hour: 9, minute: 0 }, sentence: `还有{days:${target}}天`,
    }, { kind: 'desktop' });
    early.dispose();
    vi.setSystemTime(atLocal(shiftDate(target, 2), 12, 0, zone));
    const revived = new ReminderRuntime({ desktopDeliver });
    revived.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(delivered).toEqual(['还有0天']);
    expect(calendarDate(seenDue, zone)).toBe(target);
    expect(stored()).toEqual([]);
  });

  it('rejects a second record with the same id and does not accept a cron string', () => {
    const runtime = new ReminderRuntime({ desktopDeliver: async () => undefined });
    const dueAt = Date.now() + 60_000;
    runtime.add({ id: 'same', dueAt, sentence: '一次' }, { kind: 'desktop' });
    expect(() => runtime.add({ id: 'same', dueAt, sentence: '另一条' }, { kind: 'desktop' })).toThrow(/已存在/);
    expect(stored()).toHaveLength(1);
    expect(stored()[0].sentence).toBe('一次');
    expect(() => parseReminder({ dueAt, sentence: '该睡了', speak_text: '该睡了' }, null)).toThrow(/不要提交 speak_text/);
    expect(parseReminder({ dueAt, schedule: { frequency: 'daily', hour: 22, minute: 0 }, sentence: '该睡了' }, 'all_zh')).toMatchObject({ dueAt, sentence: '该睡了' });
    expect(parseReminder({ dueAt, sentence: '该睡了', speak_text: '该睡了' }, 'all_zh').speak_text).toBe('该睡了');
    expect(() => parseReminder({ dueAt, sentence: '一次', cron: '0 9 * * *' })).toThrow();
    expect(() => parseReminder({ dueAt, sentence: '还有{days}天' })).toThrow(/\{days:YYYY-MM-DD\}/);
    expect(() => parseReminder({ dueAt, sentence: '还有{days}天', calculation: { name: 'days_until', date: '2027-06-01' } })).toThrow();
    const when = localParts(Date.now() + 3 * 86_400_000, timezone());
    const weekly = runtime.add({
      schedule: { frequency: 'weekly', weekday: when.weekday, hour: when.hour, minute: when.minute }, sentence: '每周',
    }, { kind: 'desktop' });
    expect(stored().find((record) => record.id === weekly.id)?.cron).toBe(`${when.minute} ${when.hour} * * ${when.weekday}`);
  });

  it('reaches the desktop dialogue through the pet reminder host', async () => {
    const seen: { text: string; id: string }[] = [];
    const generate = vi.fn(async () => ({ sentence: '该喝水了' }));
    let apply: ((request: unknown) => { id: string }) | undefined;
    const hosts = createPluginHosts({
      windowKind: 'pet',
      log: { contextRegistry: { register: () => ({ beginTrace: () => ({ record() {}, end() {}, fail() {}, traceId: 't', spanId: 's' }), dispose() {} }) } } as never,
      config: { globalModelConfig: { llmModels: [] }, activeModelPath: 'pet', modelConfig: { tts: { enabled: false }, persona: {} } } as never,
      electron: { bridge: {} } as never,
      ai: {
        deliverReminder: async (text: string, id: string) => { seen.push({ text, id }); },
        consumeDesktop: generate,
        bindReminderSink: (sink: (request: unknown) => { id: string }) => { apply = sink; },
      } as never,
    });
    const dueAt = Date.now() + 1000;
    const { id } = apply!({ dueAt, sentence: '该喝水了' });
    expect(seen).toEqual([]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(seen).toEqual([{ text: '该喝水了', id }]);
    expect(generate).not.toHaveBeenCalled();
    hosts.dispose();
  });

  it('catches up only the latest of several missed repeats', async () => {
    const delivered: string[] = [];
    const desktopDeliver = async (sentence: string) => { delivered.push(sentence); };
    const when = localParts(Date.now() + 60_000, timezone());
    const first = new ReminderRuntime({ desktopDeliver });
    first.add({ schedule: { frequency: 'daily', hour: when.hour, minute: when.minute }, sentence: '每日' }, { kind: 'desktop' });
    first.dispose();
    vi.setSystemTime(Date.now() + 3 * 86_400_000 + 120_000);
    const revived = new ReminderRuntime({ desktopDeliver });
    revived.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(delivered).toEqual(['每日']);
    const next = Number(stored()[0].dueAt);
    expect(next).toBeGreaterThan(Date.now());
    expect(next - Date.now()).toBeLessThan(86_400_000);
  });

  it('lists active reminders sorted by dueAt with channel scoping and safe metadata', () => {
    const runtime = new ReminderRuntime({ desktopDeliver: async () => undefined });
    const later = Date.now() + 120_000;
    const sooner = Date.now() + 60_000;
    const qq = { kind: 'channel' as const, channelId: 'qq-1', source: 'plugin:live2d.napcat-bridge', conversationId: 'qq:user:1', requestId: 'secret-req', isOwner: true };
    const feishu = { kind: 'channel' as const, channelId: 'fs-1', source: 'plugin:live2d.feishu', conversationId: 'oc_news', isOwner: true };

    runtime.add({ id: 'r-later', dueAt: later, task: '生成每日资讯' }, feishu, { modelPath: '/secret/model' });
    runtime.add({ id: 'r-sooner', dueAt: sooner, sentence: '去喝水' }, qq);
    runtime.add({ id: 'r-desktop', dueAt: later + 60_000, sentence: '休息一下' }, { kind: 'desktop' });

    const all = runtime.apply({ action: 'list' }, qq) as { count: number; reminders: Array<Record<string, unknown>> };
    expect(all.count).toBe(3);
    expect(all.reminders.map(item => item.id)).toEqual(['r-sooner', 'r-later', 'r-desktop']);
    expect(all.reminders[0]).toMatchObject({
      id: 'r-sooner',
      dueAt: sooner,
      sentence: '去喝水',
      currentChannel: true,
      channel: { kind: 'channel', source: 'plugin:live2d.napcat-bridge', conversationId: 'qq:user:1' },
    });
    expect(typeof all.reminders[0].dueAtLocal).toBe('string');
    expect(all.reminders[1]).toMatchObject({
      id: 'r-later',
      task: '生成每日资讯',
      currentChannel: false,
      channel: { kind: 'channel', source: 'plugin:live2d.feishu', conversationId: 'oc_news' },
    });
    expect(all.reminders[1]).not.toHaveProperty('history');
    expect(all.reminders[0].channel).not.toHaveProperty('requestId');

    const currentOnly = runtime.apply({ action: 'list', scope: 'current' }, qq) as { count: number; reminders: Array<{ id: string }> };
    expect(currentOnly.count).toBe(1);
    expect(currentOnly.reminders.map(item => item.id)).toEqual(['r-sooner']);

    expect(() => parseReminder({ action: 'list', sentence: '非法字段' })).toThrow(/不接受写入字段/);
    expect(() => parseReminder({ action: 'add', scope: 'all', dueAt: sooner, sentence: '非法字段' })).toThrow(/scope 仅用于 list/);
    runtime.dispose();
  });
});
