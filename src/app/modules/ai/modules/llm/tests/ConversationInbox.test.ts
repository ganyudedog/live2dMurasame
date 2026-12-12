import { describe, expect, it, vi } from 'vitest';
import { ConversationInbox, type ConversationInboxItem } from '../infrastructure/ConversationInbox';

const item = (requestId: string, patch: Partial<ConversationInboxItem> = {}): ConversationInboxItem => ({
  kind: 'user', requestId, source: 'local', channelKey: 'desktop', conversationId: 'desktop',
  isOwner: true, body: requestId, ...patch,
});

describe('ConversationInbox', () => {
  it('serializes records in one conversation and runs different conversations concurrently', async () => {
    const inbox = new ConversationInbox();
    const order: string[] = [];
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const first = inbox.enqueue(item('first'), async () => {
      order.push('first:start');
      await blocked;
      order.push('first:end');
    });
    const second = inbox.enqueue(item('second'), async () => { order.push('second'); });
    const other = inbox.enqueue(item('other', { conversationId: 'other' }), async () => { order.push('other'); });
    await other;
    expect(order).toEqual(['first:start', 'other']);
    expect(inbox.pending().map(record => record.requestId)).toEqual(['first', 'second']);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(['first:start', 'other', 'first:end', 'second']);
  });

  it('deduplicates request ids and report ids across delivery retries', async () => {
    const inbox = new ConversationInbox();
    const run = vi.fn(async () => 'accepted');
    const report = item('report-turn', { kind: 'task', reportId: 'report-1', taskId: 'task-1' });
    const [first, duplicateTurn, duplicateReport] = await Promise.all([
      inbox.enqueue(report, run),
      inbox.enqueue(report, run),
      inbox.enqueue(item('new-turn', { kind: 'task', reportId: 'report-1', taskId: 'task-1' }), run),
    ]);
    expect(first).toBe('accepted');
    expect(duplicateTurn).toBe(first);
    expect(duplicateReport).toBe(first);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('does not deduplicate matching ids from different conversations', async () => {
    const inbox = new ConversationInbox();
    const run = vi.fn(async (value: string) => value);
    const [first, second] = await Promise.all([
      inbox.enqueue(item('same-id', { conversationId: 'conversation-a' }), () => run('a')),
      inbox.enqueue(item('same-id', { conversationId: 'conversation-b' }), () => run('b')),
    ]);
    expect([first, second]).toEqual(['a', 'b']);
    expect(run).toHaveBeenCalledTimes(2);

    const [firstReport, secondReport] = await Promise.all([
      inbox.enqueue(item('report-a', { kind: 'task', conversationId: 'conversation-a', reportId: 'same-report' }), () => run('report-a')),
      inbox.enqueue(item('report-b', { kind: 'task', conversationId: 'conversation-b', reportId: 'same-report' }), () => run('report-b')),
    ]);
    expect([firstReport, secondReport]).toEqual(['report-a', 'report-b']);
    expect(run).toHaveBeenCalledTimes(4);
  });

  it('evicts both keys in completion order while retaining pending work and recent results', async () => {
    const inbox = new ConversationInbox();
    const slow = item('slow', { conversationId: 'other', kind: 'task', reportId: 'slow-report' });
    let release!: () => void;
    const pending = inbox.enqueue(slow, () => new Promise<void>(resolve => { release = resolve; }));
    const oldest = item('old', { kind: 'task', reportId: 'old-report' });
    await inbox.enqueue(oldest, () => 'old');
    for (let i = 0; i < 511; i++) await inbox.enqueue(item(String(i)), () => i);
    expect(await inbox.enqueue(oldest, () => 'duplicate')).toBe('old');
    const recent = item('recent', { kind: 'task', reportId: 'recent-report' });
    await inbox.enqueue(recent, () => 'recent');
    expect(inbox.enqueue({ ...slow, requestId: 'retry' }, vi.fn())).toBe(pending);
    expect(await inbox.enqueue({ ...recent, requestId: 'retry' }, () => 'duplicate')).toBe('recent');
    expect(await inbox.enqueue(item('old'), () => 'new request')).toBe('new request');
    expect(await inbox.enqueue({ ...oldest, requestId: 'again' }, () => 'new report')).toBe('new report');
    release();
    await pending;
  });

  it('releases a report id when processing fails so a later delivery can retry', async () => {
    const inbox = new ConversationInbox();
    const report = item('failed-turn', { kind: 'task', reportId: 'failed-report', taskId: 'task-2' });
    await expect(inbox.enqueue(report, async () => { throw new Error('temporary failure'); })).rejects.toThrow('temporary failure');
    await expect(inbox.enqueue(report, async () => 'retried')).resolves.toBe('retried');
  });
});
