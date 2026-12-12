import { afterEach, describe, expect, it, vi } from 'vitest';
import { observable, runInAction } from 'mobx';
import { AiService } from '../service/AiService';
import type { LlmService } from '../modules/llm/service/LlmService';
import type { TtsService } from '../modules/tts/service/TtsService';
import type { AsrService } from '../modules/asr/service/AsrService';
import type { StateBusService } from '@app/shared/state-bus/StateBusService';
import type { ChatRequest } from '@app/shared/state-bus/sharedStateTypes';
import type { LogService } from '@app/shared/logging/LogService';

const request = (id: string): ChatRequest => ({ id, text: id, source: 'asr', status: 'pending', createdAt: 1 });
const setup = (ownsConversationRuntime = true) => {
  let speechStart!: () => void;
  let final!: (request: ChatRequest) => void;
  const offStart = vi.fn();
  const offFinal = vi.fn();
  const asr = {
    start: vi.fn(),
    dispose: vi.fn().mockResolvedValue(undefined),
    onSpeechStart: vi.fn((listener: () => void) => { speechStart = listener; return offStart; }),
    onFinal: vi.fn((listener: typeof final) => { final = listener; return offFinal; }),
  };
  const llm = {
    ask: vi.fn<LlmService['ask']>(), dispose: vi.fn(),
    bindPresence: vi.fn(), notePresenceInteraction: vi.fn(), bindParentReply: vi.fn<LlmService['bindParentReply']>(),
  };
  const consumers = new Map<string, { submit: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; wait: ReturnType<typeof vi.fn>; summary: ReturnType<typeof vi.fn> }>();
  const tts = { start: vi.fn(), dispose: vi.fn(), cancelActive: vi.fn(), createDispatcher: vi.fn((id: string) => {
    const consumer = { submit: vi.fn(), stop: vi.fn(), wait: vi.fn().mockResolvedValue(undefined), summary: vi.fn() };
    consumers.set(id, consumer);
    return consumer;
  }) };
  const stateBus = observable({ chatConfig: {}, chatRequest: null as ChatRequest | null,
    publishChatRequest: vi.fn(), publishChatResponse: vi.fn() },
    { publishChatRequest: false, publishChatResponse: false });
  const trace = { end: vi.fn(), fail: vi.fn(), record: vi.fn() };
  const log = { contextRegistry: { register: () => ({ beginTrace: () => trace, dispose: vi.fn() }) } };
  const service = new AiService(stateBus as unknown as StateBusService, log as unknown as LogService,
    llm as unknown as LlmService, tts as unknown as TtsService, asr as unknown as AsrService, ownsConversationRuntime);
  service.start();
  return { service, llm, tts, asr, trace, stateBus, consumers, offStart, offFinal, speechStart: () => speechStart(), final: (r: ChatRequest) => final(r) };
};

describe('voice interruption orchestration', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('delivers projected speech and per-sentence actions for a parent follow-up', async () => {
    const { service, llm, consumers, stateBus } = setup();
    const dialogue = vi.fn(); const action = vi.fn();
    service.onDialogue(dialogue); service.onAction(action);
    const deliver = llm.bindParentReply.mock.calls[0][0];
    const completion = deliver('followup', [
      { sentenceIndex: 0, displayText: '完成了。', speakText: '完了したよ。', actionIntent: { actionId: ['wave'] } },
      { sentenceIndex: 1, displayText: '来看看。', speakText: '見てね。' },
    ]);
    consumers.get('followup')!.summary.mockReturnValue({ completed: true });
    await completion;
    expect(consumers.get('followup')!.submit.mock.calls).toEqual([['完了したよ。', '完成了。', 0], ['見てね。', '来看看。', 1]]);
    expect(action).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'followup_s0', intent: { actionId: ['wave'] } }));
    expect(dialogue).toHaveBeenCalledWith(expect.objectContaining({ type: 'sentence', requestId: 'followup_s1', text: '来看看。' }));
    expect(stateBus.publishChatResponse).toHaveBeenCalledWith(expect.objectContaining({ id: 'followup', displayText: '完成了。\n来看看。', status: 'done' }));
    await service.dispose();
  });

  it('passes desktop attachments to the model once and publishes only text on failure and cancellation', async () => {
    const { service, llm, stateBus, trace } = setup();
    const images = ['data:image/png;base64,AQID'];
    try {
      await expect(service.processChatRequest({ ...request('oversize'), images: Array(5).fill(images[0]) })).rejects.toThrow();
      expect(stateBus.publishChatRequest).not.toHaveBeenCalled();
      expect(llm.ask).not.toHaveBeenCalled();
      llm.ask.mockResolvedValueOnce({ ok: false, error: 'offline' });
      await service.processChatRequest({ ...request('failed'), source: 'text', images });
      expect(llm.ask).toHaveBeenCalledWith('failed', expect.objectContaining({ images }));
      expect(trace.record).toHaveBeenCalledWith('conversation.images', { imageCount: 1, imageBytes: 3 });
      llm.ask.mockImplementationOnce(async () => { service.cancel(); return { ok: false }; });
      await service.processChatRequest({ ...request('cancel'), images });
      expect(JSON.stringify(stateBus.publishChatRequest.mock.calls)).not.toContain('base64');
    } finally { await service.dispose(); }
  });
  it('completes an ordinary turn without subscribing to kernel tasks', async () => {
    const { service, llm, stateBus } = setup();
    llm.ask.mockResolvedValueOnce({ ok: true, reply: { display_text: 'Hello' } });
    await service.processChatRequest(request('normal'));
    expect(llm.ask).toHaveBeenCalledOnce();
    expect(stateBus.publishChatResponse).toHaveBeenCalledWith(expect.objectContaining({ id: 'normal', displayText: 'Hello', status: 'done' }));
    await service.dispose();
  });
  it('releases a task report id after an error response so the report can retry', async () => {
    const { service, llm, stateBus } = setup();
    const item = { kind: 'task' as const, requestId: 'report-1', reportId: 'report-1', taskId: 'task-1', status: 'completed',
      source: 'local', channelKey: 'desktop', conversationId: 'desktop', isOwner: true, body: '任务结果', detail: '完成' };
    const request = { id: item.requestId, text: item.body, source: 'text' as const, status: 'pending' as const, createdAt: 1 };
    llm.ask.mockResolvedValueOnce({ ok: false, error: 'offline' });
    llm.ask.mockResolvedValueOnce({ ok: true, reply: { display_text: '任务状态已核实' } });
    service.submitInboxItem(item);
    await expect(service.processChatRequest(request)).rejects.toThrow('任务回报没有生成可交付的回复');
    expect(stateBus.publishChatResponse).toHaveBeenCalledWith(expect.objectContaining({ id: item.requestId, status: 'error' }));
    service.submitInboxItem(item);
    await service.processChatRequest(request);
    expect(llm.ask).toHaveBeenCalledTimes(2);
    expect(stateBus.publishChatResponse).toHaveBeenLastCalledWith(expect.objectContaining({ id: item.requestId, status: 'done' }));
    await service.dispose();
  });
  it('executes a broadcast request only in the pet, retaining the panel LLM for action authoring', async () => {
    const pet = setup(true);
    const panel = setup(false);
    const dialogue = vi.fn();
    pet.service.onDialogue(dialogue);
    pet.llm.ask.mockImplementation(async (_text, options) => {
      options.onSentenceSpeechReady?.({ sentenceIndex: 0, speakText: 'voice' });
      options.onSentenceDisplayReady?.({ sentenceIndex: 0, displayText: 'one authoritative answer' });
      options.onSentenceStreaming?.({ sentenceIndex: 0, speakText: 'voice', displayText: 'one authoritative answer' });
      return { ok: true };
    });
    const broadcast = { ...request('shared-chat'), source: 'text' as const };
    // Different renderer snapshots receive the same pending patch before either
    // renderer's processing patch can round-trip through the worker.
    runInAction(() => {
      pet.stateBus.chatRequest = { ...broadcast };
      panel.stateBus.chatRequest = { ...broadcast };
    });
    await vi.waitFor(() => expect(pet.service.processing).toBe(false));
    expect(pet.llm.ask).toHaveBeenCalledOnce();
    expect(panel.llm.ask).not.toHaveBeenCalled();
    expect(panel.tts.start).not.toHaveBeenCalled();
    expect(panel.asr.start).not.toHaveBeenCalled();
    expect(panel.tts.createDispatcher).not.toHaveBeenCalled();
    expect(panel.stateBus.publishChatResponse).not.toHaveBeenCalled();
    expect(pet.consumers.get('shared-chat')?.submit).toHaveBeenCalledOnce();
    expect(dialogue).toHaveBeenCalledWith(expect.objectContaining({ type: 'sentence', text: 'one authoritative answer' }));
    expect(pet.stateBus.publishChatResponse).toHaveBeenLastCalledWith(expect.objectContaining({
      status: 'done', displayText: 'one authoritative answer',
    }));
    await panel.service.processChatRequest(broadcast);
    expect(panel.llm.ask).not.toHaveBeenCalled();
    expect(panel.service.llm).toBe(panel.llm);
    // Starting the module again or receiving the pending snapshot twice cannot resubmit speech.
    pet.service.start();
    runInAction(() => { pet.stateBus.chatRequest = { ...broadcast }; });
    expect(pet.llm.ask).toHaveBeenCalledOnce();
    expect(pet.tts.start).toHaveBeenCalledOnce();
    await panel.service.dispose();
    expect(pet.tts.dispose).not.toHaveBeenCalled();
    await pet.service.dispose();
  });

  it('identifies missing speech as text fallback without disposing TTS and speaks on the next turn', async () => {
    const { service, llm, consumers, tts, trace } = setup();
    llm.ask.mockImplementationOnce(async (_text, options) => {
      options.onSentenceStreaming?.({ sentenceIndex: 0, speakText: '', displayText: 'text-only story' });
      return { ok: true, reply: { display_text: 'text-only story', speak_text: '' } };
    });
    await service.processChatRequest(request('story'));
    expect(consumers.get('story')?.submit).not.toHaveBeenCalled();
    expect(trace.end).toHaveBeenCalledWith(expect.objectContaining({ tts: expect.objectContaining({
      sentencesWithoutSpeech: 1, notSubmittedReason: 'missing-speak-text',
    }) }));
    expect(tts.dispose).not.toHaveBeenCalled();
    llm.ask.mockImplementationOnce(async (_text, options) => {
      options.onSentenceStreaming?.({ sentenceIndex: 0, speakText: 'voice', displayText: 'next answer' });
      return { ok: true };
    });
    await service.processChatRequest(request('next'));
    expect(consumers.get('next')?.submit).toHaveBeenCalledWith('voice', 'next answer', 0);
    await service.dispose();
  });

  it('keeps early speech independent of action listeners and cancels a lingering completed pose', async () => {
    const { service, llm, consumers, speechStart } = setup();
    const actions = vi.fn();
    const dialogue = vi.fn();
    service.onAction(() => { throw new Error('animation failed'); });
    service.onAction(actions);
    service.onDialogue(dialogue);
    llm.ask.mockImplementation(async (_text, options) => {
      options.onSentenceSpeechReady?.({ sentenceIndex: 0, speakText: 'voice' });
      expect(consumers.get('chat')?.submit).toHaveBeenCalledOnce();
      expect(actions).not.toHaveBeenCalled();
      options.onSentenceStreaming?.({ sentenceIndex: 0, speakText: 'voice', displayText: 'text',
        actionIntent: { actionId: [['cheek', 'turn-head'], 'blink'] } });
      return { ok: true };
    });
    await service.processChatRequest(request('chat'));
    expect(service.lastError).toBeNull();
    expect(actions).toHaveBeenCalledWith({ conversationId: 'chat', requestId: 'chat_s0',
      hasSpeech: true, intent: { actionId: [['cheek', 'turn-head'], 'blink'] } });
    expect(consumers.get('chat')?.submit).toHaveBeenCalledOnce();
    expect(dialogue).toHaveBeenCalledWith({ type: 'completed', conversationId: 'chat' });
    speechStart();
    expect(dialogue).toHaveBeenLastCalledWith({ type: 'cancelled', conversationId: 'chat' });
    await service.dispose();
  });

  it('queues recognized ASR text behind the cancelled turn in the inbox', async () => {
    const { service, llm, tts, stateBus, consumers, speechStart, final } = setup();
    let resolveOld!: (result: { ok: boolean }) => void;
    llm.ask.mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }));
    llm.ask.mockImplementationOnce(() => new Promise(() => {}));
    const old = service.processChatRequest(request('old'));
    const oldOptions = llm.ask.mock.calls[0][1];
    oldOptions.onSentenceStreaming?.({ displayText: 'old speech', speakText: 'old speech', sentenceIndex: 0 });
    speechStart();
    expect(oldOptions.signal?.aborted).toBe(true);
    expect(tts.cancelActive).toHaveBeenCalledWith('barge-in');
    expect(service.processing).toBe(false);
    expect(stateBus.publishChatResponse).toHaveBeenCalledWith(expect.objectContaining({ id: 'old', status: 'cancelled' }));
    final(request('new'));
    expect(service.activeRequestId).toBeNull();
    expect(service.conversationInbox.pending().map(item => item.requestId)).toContain('new');
    const callsBeforeLateOutput = stateBus.publishChatResponse.mock.calls.length;
    oldOptions.onSentenceStreaming?.({ displayText: 'late speech', speakText: 'late speech', sentenceIndex: 1 });
    resolveOld({ ok: true });
    await old;
    await vi.waitFor(() => expect(service.activeRequestId).toBe('new'));
    expect(consumers.get('old')?.submit).toHaveBeenCalledOnce();
    expect(stateBus.publishChatResponse.mock.calls).toHaveLength(callsBeforeLateOutput);
    expect(service.activeRequestId).toBe('new');
    expect(service.processing).toBe(true);
    await service.dispose();
  });

  it('ignores late failure from a cancelled request without cancelling the new TTS', async () => {
    const { service, llm, tts } = setup();
    let rejectOld!: (error: Error) => void;
    llm.ask.mockImplementationOnce(() => new Promise((_, reject) => { rejectOld = reject; }));
    llm.ask.mockImplementationOnce(() => new Promise(() => {}));
    const old = service.processChatRequest(request('old'));
    void service.processChatRequest(request('new'));
    const cancellations = tts.cancelActive.mock.calls.length;
    rejectOld(new Error('late network failure'));
    await old;
    expect(tts.cancelActive.mock.calls).toHaveLength(cancellations);
    expect(service.lastError).toBeNull();
    expect(service.activeRequestId).toBe('new');
    await service.dispose();
  });

  it('releases speech subscriptions on disposal', async () => {
    const { service, offStart, offFinal } = setup();
    await service.dispose();
    expect(offStart).toHaveBeenCalledOnce();
    expect(offFinal).toHaveBeenCalledOnce();
  });

  it('pairs early speech and translation using the same TTS request id without duplicate submission', async () => {
    const { service, llm, consumers } = setup();
    const events = vi.fn();
    service.onDialogue(events);
    let finish!: () => void;
    llm.ask.mockImplementation(() => new Promise((resolve) => { finish = () => resolve({ ok: true }); }));
    const task = service.processChatRequest(request('chat'));
    const options = llm.ask.mock.calls[0][1];
    options.onSentenceSpeechReady?.({ sentenceIndex: 0, speakText: 'Japanese' });
    expect(consumers.get('chat')?.submit).toHaveBeenCalledWith('Japanese', '', 0);
    expect(events).toHaveBeenCalledWith({ type: 'started', conversationId: 'chat' });
    options.onSentenceDisplayReady?.({ sentenceIndex: 0, displayText: 'Chinese' });
    expect(events.mock.calls.filter(([event]) => event.type === 'sentence')).toHaveLength(0);
    options.onSentenceStreaming?.({ sentenceIndex: 0, displayText: 'Chinese', speakText: 'Japanese' });
    expect(consumers.get('chat')?.submit).toHaveBeenCalledOnce();
    expect(events.mock.calls.filter(([event]) => event.type === 'sentence')).toHaveLength(1);
    options.onSentenceSpeechReady?.({ sentenceIndex: 1, speakText: 'more Japanese' });
    options.onSentenceDisplayReady?.({ sentenceIndex: 1, displayText: 'more Chinese' });
    options.onSentenceStreaming?.({ sentenceIndex: 1, displayText: 'more Chinese', speakText: 'more Japanese' });
    expect(consumers.get('chat')?.submit).toHaveBeenLastCalledWith('more Japanese', '', 1);
    expect(events).toHaveBeenCalledWith({ type: 'sentence', conversationId: 'chat', requestId: 'chat_s1', text: 'more Chinese', hasSpeech: true });
    expect(consumers.get('chat')?.submit).toHaveBeenCalledTimes(2);
    finish();
    await task;
    expect(events).toHaveBeenLastCalledWith({ type: 'completed', conversationId: 'chat' });
    await service.dispose();
  });
});
