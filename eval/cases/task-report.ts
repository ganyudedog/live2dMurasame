import assert from 'node:assert/strict';
export const entry = 'task-report';
export const input = {
  room: 'owner-private-room',
  requestId: 'codex:request-42',
  taskId: 'task-42',
  reportId: 'report-42',
  detail: '检查和修复已经完成。',
};
export const doubles = {
  commands: [
    { name: 'sample.tasks', audience: 'core' as const, args: {}, result: [
      { id: input.taskId, status: 'completed', conversationId: input.room },
    ] },
    { name: 'sample.run', audience: 'skill' as const, args: { task: '继续修复' }, result: { id: 'new-task', status: 'queued' } },
  ],
  modelCalls: [{ name: 'sample_tasks', args: {} }, null],
  reply: '任务 task-42 已完成。',
  send: true,
};

export function accept(o: import('../observations').Observations) {
  assert.deepEqual(o.commands, [{ name: 'sample.tasks', args: {} }]);
  assert.deepEqual(o.audiences, [{ name: 'sample.tasks', audience: 'core' }]);
  assert.deepEqual(o.inboxRecords, [{
    kind: 'task', requestId: `task:${input.reportId}`, source: 'plugin:sample', channelKey: input.room,
    conversationId: input.room, reportId: input.reportId, taskId: input.taskId,
    status: 'completed', detail: input.detail,
  }]);
  assert.deepEqual(o.toolCatalogs[0], ['sample_tasks', 'delegate_skill']);
  assert.match(o.toolContexts[0], /task-42/);
  assert.match(o.toolContexts[0], /completed/);
  assert.deepEqual(o.sent, [{ room: input.room, text: doubles.reply }]);
  assert.deepEqual(o.reports, [{ id: input.reportId, requestId: input.requestId, conversationId: input.room, text: doubles.reply }]);
}
