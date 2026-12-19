import type { AiHost } from './AiHost';
import type { AiService } from '@app/modules/ai/service/AiService';
import type { LogService } from '@app/shared/logging/LogService';
import type { ConversationInboxItem } from '@app/modules/ai/modules/llm/infrastructure/ConversationInbox';

interface Report {
  dispatchId?: string;
  id: string; taskId: string; status: string; detail: string;
  source: string; channelKey?: string; conversationId: string; requestId: string;
  trace?: { traceId: string; spanId: string };
  senderId?: string;
  verifiedPrivateOwner?: boolean;
  memoryArchive?: { platform: string; scope: 'group' | 'private'; id: string };
}

export function receiveTaskReports(ai: Pick<AiHost, 'deliverReport'>, desktop: Pick<AiService, 'submitInboxItem' | 'onTextResponse'>, log: LogService) {
  const store = globalThis.window?.PluginStorageAPI;
  if (!store?.get || !store.set) return () => {};
  const read = (key: string) => store.get!('kernel.results', key);
  const write = (key: string, value: unknown) => store.set!('kernel.results', key, value);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let dirty = false;
  async function deliver(report: Report) {
    if (report.status !== 'completed' && report.status !== 'failed') return false;
    if (await read('accepted.' + report.id) || await read('rejected.' + report.id)) return;
    const scope = log.contextRegistry.register('TaskReport', { relation: 'task.delivery', params: { taskId: report.taskId }, behavior: '任务结果返回原会话' });
    const trace = scope.beginTrace('task.delivery', {}, 'plugin.conversation', report.trace);
    const ids = { taskId: report.taskId, requestId: report.requestId, reportId: report.id };
    try {
      controller.signal.throwIfAborted();
      let state;
      if (report.source === 'local') {
        state = await new Promise<{ accepted: true } | 'pending'>((resolve) => {
          const finish = (result: { accepted: true } | 'pending') => {
            clearTimeout(timer);
            controller.signal.removeEventListener('abort', abort);
            off();
            resolve(result);
          };
          const abort = () => finish('pending');
          controller.signal.addEventListener('abort', abort, { once: true });
          const off = desktop.onTextResponse(response => {
            if (response.requestId !== report.id || response.status === 'streaming') return;
            finish(response.status === 'done' ? { accepted: true } : 'pending');
          });
          const timer = setTimeout(() => finish('pending'), 120_000);
          const inboxItem: ConversationInboxItem = {
            kind: 'task', requestId: report.id, originRequestId: report.requestId,
            reportId: report.id, taskId: report.taskId, dispatchId: report.dispatchId, status: report.status,
            source: report.source, channelKey: report.channelKey ?? report.conversationId,
            conversationId: report.conversationId, body: report.detail, detail: report.detail,
            isOwner: report.source === 'local' || report.verifiedPrivateOwner === true,
            ...(report.senderId ? { sender: { id: report.senderId } } : {}),
            ...(report.memoryArchive ? { archive: report.memoryArchive } : {}),
          };
          desktop.submitInboxItem(inboxItem);
        });
      } else {
        state = await ai.deliverReport(report.source, report.channelKey, {
          id: report.id, taskId: report.taskId, dispatchId: report.dispatchId, status: report.status, requestId: report.requestId,
          conversationId: report.conversationId, text: report.detail, trace: report.trace,
          ...(report.senderId ? { sender: { id: report.senderId } } : {}),
          isOwner: report.verifiedPrivateOwner === true,
          ...(report.memoryArchive ? { memoryArchive: report.memoryArchive } : {}),
        });
      }
      if (typeof state === 'object') await write('accepted.' + report.id, state);
      if (state === 'rejected') await write('rejected.' + report.id, true);

      trace.end({ ...ids, status: typeof state === 'object' ? 'accepted' : state });
      return typeof state !== 'object' && state !== 'rejected';
    } catch (error) {
      trace.fail('任务回报未确认', ids, error);
      return true;
    } finally { scope.dispose(); }
  }
  async function flush() {
    if (controller.signal.aborted) return;
    if (running) { dirty = true; return; }
    clearTimeout(timer);
    running = true;
    let retry = false;
    try {
      const reports = await read('reports');
      for (const report of Array.isArray(reports) ? reports as Report[] : []) {
        controller.signal.throwIfAborted();
        if (await deliver(report)) retry = true;
      }
    } catch { retry = true; }
    finally {
      running = false;
      if (!controller.signal.aborted && (dirty || retry)) timer = setTimeout(() => void flush(), dirty ? 0 : 5000);
      dirty = false;
    }
  }
  const off = store.onChanged?.('kernel.results', key => { if (key === 'reports') void flush(); });
  void flush();
  return () => { off?.(); controller.abort(); clearTimeout(timer); };
}
