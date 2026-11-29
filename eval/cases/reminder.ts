import assert from 'node:assert/strict';
export const entry = 'reminder.deliver';
export const input = {
  afterMs: 300,
  room: 'sample-room',
  text: '样例提醒',
  countdown: { sentence: '距离期限还有{days:2027-06-01}天' },
  report: { task: '根据今天的安排写早报', reply: '今天先出门', failTask: '写一份失败的早报' },
  recurring: { sentence: '每天下午提醒喝水' },
};
export const doubles = { send: 'submitted' as const, acknowledge: true };
interface ReminderResult {
  hiddenAfterSave: boolean;
  countdown: { storedSentence: string };
  failedReport: { task: string; pending: boolean };
  recurring: { sentence: string; dueAt: number; cron: string; room: string };
}
export function accept(o: import('../observations').Observations) {
  const result = o.result as ReminderResult;
  assert.equal(result.hiddenAfterSave, true);
  assert.equal(o.sent.length, 3);
  assert.deepEqual(o.sent[0], { room: input.room, text: input.text });
  assert.equal(o.sent[1].room, input.room);
  assert.match(o.sent[1].text, /^距离期限还有\d+天$/);
  assert.notEqual(o.sent[1].text, input.countdown.sentence);
  assert.equal(result.countdown.storedSentence, input.countdown.sentence);
  assert.deepEqual(o.sent[2], { room: input.room, text: input.report.reply });
  assert.equal(o.sent.some((item) => item.text === input.report.task || item.text === input.report.failTask), false);
  assert.equal(o.pendingBeforeAck, true);
  assert.equal(o.pendingAfterAck, false);
  assert.equal(result.failedReport.pending, true);
  assert.equal(result.failedReport.task, input.report.failTask);
  assert.equal(result.recurring.sentence, input.recurring.sentence);
  assert.equal(result.recurring.room, input.room);
  assert.match(result.recurring.cron, /^\d{1,2} \d{1,2} \* \* \*$/);
  assert.ok(result.recurring.dueAt > Date.now());
  assert.deepEqual(o.commands, []);
}
