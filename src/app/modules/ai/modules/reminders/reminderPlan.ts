import { Cron } from 'croner';
import { z } from 'zod';

const schedule = z.strictObject({
  frequency: z.enum(['daily', 'weekly']), weekday: z.int().min(0).max(6).optional(),
  hour: z.int().min(0).max(23), minute: z.int().min(0).max(59),
});
const countdownMark = () => /\{days(?::(\d{4}-\d{2}-\d{2}))?\}/g;
export const reminderListInput = z.strictObject({
  scope: z.enum(['all', 'current']).optional(),
});
export type ReminderListRequest = z.infer<typeof reminderListInput>;
export const reminderListParameters = z.toJSONSchema(reminderListInput);
export const reminderInput = z.strictObject({
  action: z.enum(['list', 'add', 'update', 'remove']).optional(), id: z.string().trim().min(1).optional(),
  scope: z.enum(['all', 'current']).optional(),
  dueAt: z.int().positive().optional(), schedule: schedule.optional(),
  sentence: z.string().trim().min(1).optional(), speak_text: z.string().trim().min(1).optional(),
  task: z.string().trim().min(1).optional(),
});
export type ReminderToolRequest = z.infer<typeof reminderInput>;
export const reminderParameters = z.toJSONSchema(reminderInput);
export function parseReminder(input: unknown, speech?: string | null) {
  const request = reminderInput.parse(input);
  const { action = 'add', id, schedule, dueAt, sentence, task, scope } = request;
  if (action === 'list') {
    if (id !== undefined || dueAt !== undefined || schedule !== undefined || sentence !== undefined || request.speak_text !== undefined || task !== undefined) {
      throw Error('查询列表 list 不接受写入字段');
    }
    return request;
  }
  if (scope !== undefined) throw Error('scope 仅用于 list 查询');
  if (action !== 'add' && !id) throw Error('修改或删除需要原提醒 id');
  if (action === 'remove') return request;
  if (dueAt !== undefined && (dueAt <= Date.now() || !Number.isFinite(new Date(dueAt).getTime()))) throw Error('提醒时间必须在未来');
  if (schedule && (schedule.frequency === 'weekly') !== (schedule.weekday !== undefined)) throw Error('星期仅用于每周提醒，0 为星期日');
  if (task && (sentence || request.speak_text)) throw Error('生成任务 task 不能同时提交成品句 sentence 或 speak_text');
  if (action === 'add' && (!(dueAt || schedule) || !(sentence || task))) throw Error('需要时间和成品句或生成任务');
  if ([sentence, request.speak_text].some((text) => text && !countdownReady(text))) throw Error('倒计时写成 {days:YYYY-MM-DD}');
  if (speech === null && request.speak_text) throw Error('未要求朗读，把要发出的话写在 sentence，不要提交 speak_text');
  return request;
}
export function cronFor(rule: NonNullable<ReminderToolRequest['schedule']>) {
  return `${rule.minute} ${rule.hour} * * ${rule.weekday ?? '*'}`;
}
export function nextTime(cron: string, timezone: string, now: number) {
  const next = new Cron(cron, { timezone }).nextRun(new Date(now));
  if (!next) throw Error('没有未来的提醒时间');
  return next.getTime();
}
export function calendarDate(at: number, timezone: string) {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
}
/** 该日历日的下一日期在此时区开始的时刻。用来取期限当天及之前的最后一次。 */
export function startOfNextDate(date: string, timezone: string): number {
  let lo = Date.parse(`${date}T00:00:00Z`) - 14 * 3_600_000;
  let hi = Date.parse(`${date}T00:00:00Z`) + 38 * 3_600_000;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (calendarDate(mid, timezone) <= date) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
const isIsoDate = (value: string) => {
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
};
const countdownReady = (text: string) => [...text.matchAll(countdownMark())].every((mark) => mark[1] !== undefined && isIsoDate(mark[1]));
/** 成品句里的 {days:YYYY-MM-DD} 取最晚的那个公历日，作为这条提醒的期限。 */
export function countdownDeadline(sentence: string, speakText?: string) {
  const dates = [sentence, speakText].flatMap((text) => [...(text ?? '').matchAll(countdownMark())].map((mark) => mark[1])).filter((date): date is string => date !== undefined && isIsoDate(date));
  return dates.sort().at(-1);
}
/** 到点时把成品句里的日期换成剩余天数。存下来的仍是带日期的原句。 */
export function applyCountdown(text: string, today: string) {
  return text.replace(countdownMark(), (_mark, date: string | undefined) => {
    if (!date || !isIsoDate(date)) throw Error('倒计时计算失败');
    const days = daysBetween(today, date);
    if (!Number.isFinite(days)) throw Error('倒计时计算失败');
    return String(Math.max(0, days));
  });
}
/** 旧记录把期限放在 target，句中只有 {days}。读出时折进句子，之后不再保留这两个字段。 */
export function foldCountdown(sentence: string, legacyDate: unknown) {
  if (typeof legacyDate !== 'string' || !isIsoDate(legacyDate) || !sentence.includes('{days}') || sentence.includes('{days:')) return sentence;
  return sentence.replaceAll('{days}', `{days:${legacyDate}}`);
}
export function daysBetween(from: string, to: string) {
  const [ay, am, ad] = from.split('-').map(Number);
  const [by, bm, bd] = to.split('-').map(Number);
  if (![ay, am, ad, by, bm, bd].every((part) => Number.isInteger(part))) return Number.NaN;
  return Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / 86_400_000);
}
