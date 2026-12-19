import { afterEach, expect, it, vi } from 'vitest';
import { receiveTaskReports } from './taskReports';
const log = { contextRegistry: { register: () => ({ dispose() {}, beginTrace: () => ({ end() {}, fail() {} }) }) } };
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
it('replays only terminal reports and marks accepted only after channel acceptance', async () => {
  const records = new Map<string, unknown>();
  let changed!: (key: string) => void;
  vi.stubGlobal('window', { PluginStorageAPI: {
    get: async (_scope: string, key: string) => records.get(key),
    set: async (_scope: string, key: string, value: unknown) => { records.set(key, value); },
    onChanged: (_scope: string, callback: (key: string) => void) => { changed = callback; return () => {}; },
  } });
  const reports = ['queued', 'running', 'needs_approval', 'completed', 'failed'].map(status => ({
    id: status, taskId: 'task', dispatchId: 'original-child', status, requestId: 'origin', source: 'plugin:test', channelKey: 'channel', conversationId: 'room', detail: status,
  }));
  records.set('reports', reports);
  const deliverReport = vi.fn(async () => 'pending' as 'pending' | 'rejected' | { accepted: true });
  const desktop = { submitInboxItem: vi.fn(), onTextResponse: vi.fn() };
  let stop = receiveTaskReports({ deliverReport } as never, desktop as never, log as never);
  await vi.waitFor(() => expect(deliverReport).toHaveBeenCalledTimes(2));
  expect(deliverReport.mock.calls.map(call => (call as unknown[])[2])).toEqual([
    expect.objectContaining({ status: 'completed', dispatchId: 'original-child' }), expect.objectContaining({ status: 'failed', dispatchId: 'original-child' }),
  ]);
  expect(records.has('accepted.completed')).toBe(false);
  deliverReport.mockResolvedValueOnce({ accepted: true }).mockResolvedValueOnce('rejected');
  changed('reports');
  await vi.waitFor(() => expect(records.get('accepted.completed')).toEqual({ accepted: true }));
  expect(records.get('accepted.failed')).toBeUndefined();
  expect(records.get('rejected.failed')).toBe(true);
  stop(); deliverReport.mockClear();
  stop = receiveTaskReports({ deliverReport } as never, desktop as never, log as never);
  await Promise.resolve(); await Promise.resolve();
  expect(deliverReport).not.toHaveBeenCalled();
  expect(desktop.submitInboxItem).not.toHaveBeenCalled();
  stop();
});
