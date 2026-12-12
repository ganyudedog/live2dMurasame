import { afterEach, expect, it, vi } from 'vitest';
import { createDefaultConversationExecutor } from './createConversationExecutor';
import { ConversationScheduler } from './ConversationScheduler';
import { ConversationInbox } from '@app/modules/ai/modules/llm/infrastructure/ConversationInbox';

const { model } = vi.hoisted(() => ({ model: vi.fn() }));
vi.mock('@earendil-works/pi-ai/api/openai-completions', async () => { const { fixtureStream } = await import('../../../../../../test/piModelFixture'); return { stream: fixtureStream(model) }; });
import { fixtureCall, fixtureText } from '../../../../../../test/piModelFixture';
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); model.mockReset(); });

it.each([false, true])('routes a late skill failure through inbox and retries delivery (failure=%s)', async failDelivery => {
  vi.useFakeTimers();
  const close = vi.fn(async () => {});
  const invoke = vi.fn(async (_session, request) => request.command === 'commands.list' ? [
    { name: 'jobs.run', skill: 'jobs', description: 'execute', parameters: { type: 'object', properties: {} } },
  ] : {});
  vi.stubGlobal('window', { CliAPI: { open: async () => crypto.randomUUID(), close, invoke,
    claim: async () => ({}), finish: async () => {}, reply: async () => {}, compact: async () => true } });
  let delegated = false;
  model.mockImplementation(async request => {
    const names = request.tools.map((tool: { function: { name: string } }) => tool.function.name);
    if (names.includes('jobs_run')) {
      await new Promise(resolve => setTimeout(resolve, 3000));
      throw new Error('执行端连接失败');
    }
    if (!delegated) { delegated = true; return fixtureCall('delegate_skill', { task: '执行任务' }); }
    const failed = JSON.stringify(request.messages).includes('执行端连接失败');
    return fixtureText(failed ? '任务报错，执行端连接失败' : '正在处理');
  });
  const config = { activeModelPath: '/fixture', globalModelConfig: { apiKey: 'fixture', llmModels: [{ id: 'fixture', efforts: [] }] } };
  const log = { contextRegistry: { register: () => ({ dispose() {}, beginTrace: () => ({ record() {}, end() {}, fail() {} }) }) } };
  const inbox = new ConversationInbox();
  let scheduler: ConversationScheduler;
  const execute = createDefaultConversationExecutor(config as never, log as never);
  scheduler = new ConversationScheduler(execute, 4, inbox);
  const reports = vi.fn(async () => ({ accepted: true as const }));
  if (failDelivery) reports.mockRejectedValueOnce(new Error('delivery unavailable'));
  const channel = scheduler.openChannel({ source: 'plugin:test', conversationId: 'channel', interaction: { mode: 'concurrent', maxConcurrent: 2 }, deliverReport: reports });
  const responses = vi.fn();
  channel.onResponse(responses);
  channel.sendText({ requestId: 'original-message', conversationId: 'original-room', text: '执行任务', sender: { id: 'owner' }, isOwner: true });
  await vi.waitFor(() => expect(responses).toHaveBeenCalledWith(expect.objectContaining({ status: 'done', text: '正在处理', conversationId: 'original-room' })));
  expect(reports).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(3000);
  await vi.waitFor(() => expect(reports).toHaveBeenCalled());
  expect(reports).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ requestId: 'original-message', conversationId: 'original-room', text: '任务报错，执行端连接失败' }));
  await vi.advanceTimersByTimeAsync(10000);
  await vi.waitFor(() => expect(reports).toHaveBeenCalledTimes(failDelivery ? 2 : 1));
  expect(inbox.pending()).toEqual([]);
  scheduler.dispose();
});
