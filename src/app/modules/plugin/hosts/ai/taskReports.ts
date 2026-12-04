import type { AiHost } from './AiHost';
import type { AiService } from '@app/modules/ai/service/AiService';
import type { LogService } from '@app/shared/logging/LogService';

interface Report {
  id: string; taskId: string; status: string; detail: string;
  source: string; channelKey?: string; conversationId: string; requestId: string;
  trace?: { traceId: string; spanId: string };
}

export function receiveTaskReports(ai: Pick<AiHost, 'deliverReport'>, desktop: Pick<AiService, 'deliverReminder'>, log: LogService) {
  const store = globalThis.window?.PluginStorageAPI;
  if (!store?.get || !store.set) return () => {};
  const read = (key: string) => store.get!('kernel.results', key);
  const write = (key: string, value: unknown) => store.set!('kernel.results', key, value);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let dirty = false;
  async function deliver(report: Report) {
    if (await read('accepted.' + report.id) || await read('unknown.' + report.id)) return;
    const scope = log.contextRegistry.register('TaskReport', { relation: 'task.delivery', params: { taskId: report.taskId }, behavior: '任务结果返回原会话' });
    const trace = scope.beginTrace('task.delivery', {}, 'plugin.conversation', report.trace);
    const ids = { taskId: report.taskId, requestId: report.requestId, reportId: report.id };
    try {
      controller.signal.throwIfAborted();
      const message = { id: report.id, conversationId: report.conversationId, requestId: report.requestId, text: report.detail };
      let state;
      if (report.source === 'local') {
        await desktop.deliverReminder(message.text, message.id);
        state = { accepted: true };
      } else {
        state = await ai.deliverReport(report.source, report.channelKey, message);
      }
      if (typeof state === 'object') await write('accepted.' + report.id, state);
      else if (state === 'unknown') await write('unknown.' + report.id, true);
      trace.end({ ...ids, status: typeof state === 'object' ? 'accepted' : state });
      return state === 'pending';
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
