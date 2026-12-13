import { describe, expect, it, vi } from 'vitest';
import { AiService } from '@app/modules/ai/service/AiService';
import type { AsrService } from '@app/modules/ai/modules/asr/service/AsrService';
import { LlmService } from '@app/modules/ai/modules/llm/service/LlmService';
import type { TtsService } from '@app/modules/ai/modules/tts/service/TtsService';
import type { BootstrapContext } from '@app/core/bootstrapContext';
import { LogService, type BoundaryForward } from '@app/shared/logging/LogService';
import type { StateBusService } from '@app/shared/state-bus/StateBusService';
import type { ChatRequest } from '@app/shared/state-bus/sharedStateTypes';
import { BackendLogService } from '../electron/modules/logging/BackendLogService';

const { create } = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('@earendil-works/pi-ai/api/openai-completions', async () => { const { fixtureStream } = await import('./piModelFixture'); return { stream: fixtureStream(create) }; });
import { fixtureText } from './piModelFixture';

describe('conversation.turn', () => {
  it('completes one renderer trace whose boundary was passed into LogService', async () => {
    const log = new LogService({ windowKind: 'pet', startedAt: 0, configSnapshot: null } satisfies BootstrapContext);
    const backend = new BackendLogService();
    const handed: Array<{ traceId: string; boundary: string; event: string; scope: string }> = [];
    backend.onLineage = (entry) => { handed.push(entry); };
    const forward = vi.fn<BoundaryForward>((payload) => backend.mirrorRenderer(null, payload));
    log.forwardBoundary = forward;
    vi.stubEnv('VITE_CAPTURE_MODEL_BENCHMARK', '1');
    const memory = { get: vi.fn(), appendConversation: vi.fn().mockResolvedValue({}) };
    vi.stubGlobal('window', { MemoryAPI: memory });
    const snapshot = { activeModelPath: 'pet', globalModelConfig: { apiKey: 'test', llmModels: [{ id: 'test', efforts: [], effortsSource: 'none', probedAt: 0 }] },
      modelConfig: { actions: [{ id: 'turn-head', label: '转头', category: 'head' }], tts: { enabled: true, textLang: 'all_ja' } } } as unknown as PetConfigSnapshot;
    const llm = new LlmService({ getConfigSnapshot: () => snapshot, openCommands: async () => ({
      invoke: async () => [], close: async () => {}, claim: async () => ({}), finish: async () => {}, reply: async () => {}, compact: async () => true, recordSpan: async span => backend.recordSpan(span),
    }) });
    const submit = vi.fn(), bubble = vi.fn(), action = vi.fn();
    create.mockImplementationOnce(async () => {
      expect(submit).not.toHaveBeenCalled();
      expect(bubble).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'sentence' }));
      return fixtureText(JSON.stringify({ sentences: [{ speak_text: 'こんにちは、また会えたね。', display_text: '你好，又见面了', action_intent: { action_id: ['turn-head'] } }] }));
    });
    const tts = {
      start: vi.fn(),
      dispose: vi.fn(),
      cancelActive: vi.fn(),
      createDispatcher: vi.fn(() => ({
        submit,
        stop: vi.fn(),
        wait: vi.fn().mockResolvedValue(undefined),
        summary: vi.fn(() => ({})),
      })),
    };
    const asr = { start: vi.fn(), dispose: vi.fn().mockResolvedValue(undefined), running: false };
    const stateBus = { chatConfig: { model: 'test', apiKey: 'test' }, publishChatRequest: vi.fn(), publishChatResponse: vi.fn() };
    const service = new AiService(
      stateBus as unknown as StateBusService,
      log,
      llm as unknown as LlmService,
      tts as unknown as TtsService,
      asr as unknown as AsrService,
    );

    service.onDialogue(bubble);
    service.onAction(action);
    await service.processChatRequest({ id: 'turn-1', text: 'hello', source: 'asr', status: 'pending', createdAt: 1 } satisfies ChatRequest);

    const traces = log.readBoundary('conversation.turn');
    expect(traces.map((trace) => trace.status)).toEqual(['completed']);
    expect(forward).toHaveBeenCalledTimes(1);
    const [call] = forward.mock.calls[0];
    expect(stateBus.publishChatResponse).toHaveBeenCalledWith(expect.objectContaining({
      status: 'done', displayText: '你好，又见面了',
    }));
    expect(call.events.filter(e => e.event === 'call.body')).toEqual([
      expect.objectContaining({ attributes: { input: 'hello', output: '你好，又见面了' } }),
    ]);
    expect(call.startedAt).toBe(performance.timeOrigin + traces[0].startedAt);
    expect(call.endedAt).toBe(performance.timeOrigin + traces[0].endedAt!);
    expect(call.events.every(({ at }) => at >= call.startedAt && at <= call.endedAt)).toBe(true);
    expect(traces[0].events.filter(e => ['tts.dispatch', 'sentence.received'].includes(e.event))
      .map(e => [e.event, e.data?.sentenceIndex])).toEqual([['tts.dispatch', 0], ['sentence.received', 0]]);
    expect(memory.appendConversation).toHaveBeenCalledWith(expect.objectContaining({ assistantText: '你好，又见面了' }));
    expect(handed.filter(e => e.event === 'tts.dispatch')).toHaveLength(1);
    expect(submit).toHaveBeenCalledOnce();
    expect(create).toHaveBeenCalledOnce();
    expect(action).toHaveBeenCalledWith(expect.objectContaining({ intent: { actionId: ['turn-head'] } }));
    expect(submit).toHaveBeenCalledWith('こんにちは、また会えたね。', '', 0);
    for (const failure of ['timeout', 'blank']) {
      create.mockClear();
      const previousSubmits = submit.mock.calls.length;
      create.mockImplementation(async () => {
        if (failure === 'timeout') throw new DOMException('Timed out', 'TimeoutError');
        return fixtureText('  ');
      });
      await service.processChatRequest({ id: failure, text: 'hello', source: 'asr', status: 'pending', createdAt: 2 });
      expect(stateBus.publishChatRequest).toHaveBeenLastCalledWith(expect.objectContaining({ id: failure, status: 'error' }));
      expect(submit).toHaveBeenCalledTimes(previousSubmits);
      expect(memory.appendConversation).toHaveBeenCalledTimes(1);
      expect(create).toHaveBeenCalledOnce();
    }
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await service.dispose();
  });
});
