import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryService } from '../service/MemoryService';

afterEach(() => vi.unstubAllGlobals());

describe('LLM-backed memory consolidation', () => {
  it('supplies recent turns even before core memory has been consolidated', async () => {
    const turns = [{ date: '2026-10-23', time: '12:00', conversationCount: 1,
      userText: '能说你喜欢我吗', assistantText: '有些不好意思' }];
    vi.stubGlobal('window', { MemoryAPI: {
      get: vi.fn(async () => ({ coreText: '# 核心记忆' })),
      loadRecentTurns: vi.fn(async () => ({ turns })),
    } });
    const service = new MemoryService(() => ({ activeModelPath: 'model-a' }) as PetConfigSnapshot);
    const runtime = await service.resolve('可是我想听嘛');
    expect(runtime.historyMessages).toEqual([
      { role: 'user', content: '【2026-10-23 12:00，Asia/Shanghai，旧档记录时间】\n能说你喜欢我吗' }, { role: 'assistant', content: '有些不好意思' },
    ]);
  });

  it('defers owner conversation history to the core query', async () => {
    const loadRecentTurns = vi.fn(async () => ({ turns: [{ userText: '窄范围记录', assistantText: '不应预加载' }] }));
    const recallEpisodes = vi.fn(async () => ({ text: '窄范围召回' }));
    vi.stubGlobal('window', { MemoryAPI: {
      get: vi.fn(async () => ({ coreText: '稳定记忆' })), loadRecentTurns, recallEpisodes,
    } });
    const service = new MemoryService(() => ({ activeModelPath: 'model-a' }) as PetConfigSnapshot);
    const runtime = await service.resolve('之前说过什么', undefined, undefined, undefined, { deferConversationHistory: true });
    expect(loadRecentTurns).not.toHaveBeenCalled();
    expect(recallEpisodes).not.toHaveBeenCalled();
    expect(runtime.historyMessages).toBeUndefined();
    expect(runtime.contextText).toContain('稳定记忆');
    expect(runtime.contextText).not.toContain('窄范围');
  });

  it('summarizes only a bounded new batch and persists it through the memory bridge', async () => {
    const saved = { coreText: '# 核心记忆\n', state: { conversationCount: 8, lastConsolidatedCount: 8 } };
    const consolidate = vi.fn().mockResolvedValue(saved);
    vi.stubGlobal('window', { MemoryAPI: { consolidate } });
    const request = vi.fn().mockResolvedValue(JSON.stringify({
      coreText: '## 当前关系\n- 阶段：亲密。我们在一起。\n\n# 核心记忆\n\n## 稳定偏好\n- 喜欢日语语音\n',
      processedThroughCount: 8,
      relationshipEvents: [
        { kind: 'stage-change', stage: '亲密' },
        { kind: 'shared-experience', experienceId: 'voice', summary: '喜欢日语语音', stage: '亲密' },
        { kind: 'shared-experience', experienceId: 'voice', summary: '喜欢日语语音' },
      ],
    }));
    const trace = { record: vi.fn() };
    const service = new MemoryService(() => ({ globalModelConfig: { memoryModel: 'memory-model' } }) as unknown as PetConfigSnapshot, request);
    const runtime = {
      contextText: '', modelPath: 'model-a',
      memoryState: {
        modelPath: 'model-a', modelKey: 'model-a',
        coreText: '# 核心记忆\n',
        pendingEpisodeText: '【2026-10-23，Asia/Shanghai】\n### 12:00\n'.padEnd(24000, '字'),
        pendingThroughCount: 8,
        state: { version: 1, conversationCount: 8, lastConversationAt: Date.now() - 86400000, lastConsolidatedCount: 0, lastDecayDate: '' },
      },
    };

    const pendingText = runtime.memoryState.pendingEpisodeText;
    await service.consolidateIfNeeded(runtime, trace as never);
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0][1].endsWith(pendingText)).toBe(true);
    expect(consolidate).toHaveBeenCalledWith({
      modelPath: 'model-a',
      content: '# 核心记忆\n\n## 稳定偏好\n- 喜欢日语语音',
      processedThroughCount: 8,
      relationshipEvents: [{ kind: 'shared-experience', experienceId: 'voice', summary: '喜欢日语语音' }],
    });
    const system = String(request.mock.calls[0]?.[0] ?? '');
    expect(system).not.toContain('必须保留一节「## 当前关系」');
    expect(system).toContain('不能在事件里写阶段');
    expect(runtime.memoryState).toBe(saved);
    expect(trace.record).toHaveBeenCalledWith('memory.consolidated', expect.objectContaining({ processedThroughCount: 8 }));
  });

  it('does not ask the LLM before a batch threshold or accept a forged cursor', async () => {
    const consolidate = vi.fn();
    vi.stubGlobal('window', { MemoryAPI: { consolidate } });
    const request = vi.fn().mockResolvedValue(JSON.stringify({ coreText: '# 核心记忆', processedThroughCount: 99 }));
    const service = new MemoryService(() => ({ globalModelConfig: { memoryModel: 'memory-model' } }) as unknown as PetConfigSnapshot, request);
    const runtime = {
      contextText: '', modelPath: 'model-a', memoryState: {
        modelPath: 'model-a', modelKey: 'model-a',
        coreText: '# 核心记忆', pendingEpisodeText: '待整理', pendingThroughCount: 7,
        state: { version: 1, conversationCount: 7, lastConversationAt: Date.now(), lastConsolidatedCount: 0, lastDecayDate: new Date().toLocaleDateString('sv-SE') },
      },
    };

    await service.consolidateIfNeeded(runtime);
    expect(request).not.toHaveBeenCalled();

    runtime.memoryState.pendingThroughCount = 8;
    runtime.memoryState.state.conversationCount = 8;
    runtime.memoryState.state.lastConversationAt = Date.now() - 86400000;
    await service.consolidateIfNeeded(runtime);
    expect(request).toHaveBeenCalledOnce();
    expect(consolidate).not.toHaveBeenCalled();
  });

  it('skips consolidation with an explicit trace when no memory model is configured', async () => {
    const consolidate = vi.fn();
    vi.stubGlobal('window', { MemoryAPI: { consolidate } });
    const request = vi.fn();
    // 没配记忆整理模型就不调用，也不借用对话模型。
    const service = new MemoryService(() => ({ globalModelConfig: { memoryModel: '' } }) as unknown as PetConfigSnapshot, request);
    const trace = { record: vi.fn() };
    const runtime = {
      contextText: '', modelPath: 'model-a', memoryState: {
        modelPath: 'model-a', modelKey: 'model-a', coreText: '# 核心记忆',
        pendingEpisodeText: '待整理', pendingThroughCount: 8,
        state: { version: 1, conversationCount: 8, lastConversationAt: Date.now() - 86400000, lastConsolidatedCount: 0, lastDecayDate: '' },
      },
    };

    await service.consolidateIfNeeded(runtime, trace as never);
    expect(request).not.toHaveBeenCalled();
    expect(consolidate).not.toHaveBeenCalled();
    expect(trace.record).toHaveBeenCalledWith('memory.consolidation.skipped',
      expect.objectContaining({ reason: 'no-memory-model' }));
  });

  it('reads the relationship state even when core text claims another stage', async () => {
    vi.stubGlobal('window', { MemoryAPI: {
      get: vi.fn(async () => ({
        coreText: '## 当前关系\n- 阶段：亲密。我们在一起。',
        relationship: { needsSelection: false, line: '阶段：信赖。可以提起一起经历过的事。', stage: '信赖', mode: 'growth', revision: 4 },
      })),
      loadRecentTurns: vi.fn(async () => ({ turns: [] })),
    } });
    const service = new MemoryService(() => ({ activeModelPath: 'model-a' }) as PetConfigSnapshot);
    const runtime = await service.resolve('今天过得怎么样');
    expect(runtime.relationshipStage).toContain('信赖');
    expect(runtime.relationshipStage).not.toContain('亲密');
  });

  it('asks the consolidator to add, change and delete quoted branches', async () => {
    const consolidate = vi.fn().mockResolvedValue({ coreText: '# 核心记忆\n' });
    vi.stubGlobal('window', { MemoryAPI: { consolidate } });
    const request = vi.fn().mockResolvedValue(JSON.stringify({
      coreText: '# 核心记忆\n- 喜欢直接一点\n',
      processedThroughCount: 8,
      relationshipEvents: [
        { kind: 'note', title: '亲近表达', text: '用户接受更亲近的说法', quote: '我喜欢你', stage: '亲密' },
        { kind: 'update', quote: '我喜欢你', title: '亲近表达', text: '改为普通相处', basis: '普通一点就好' },
        { kind: 'delete', quote: '我喜欢你', basis: '普通一点就好', permission: 'shell' },
        { kind: 'note', title: '关照', text: '用户会主动问近况', quote: '你今天还好吗' },
      ],
    }));
    const service = new MemoryService(() => ({ globalModelConfig: { memoryModel: 'memory-model' } }) as unknown as PetConfigSnapshot, request);
    const runtime = {
      contextText: '', modelPath: 'model-a',
      memoryState: {
        modelPath: 'model-a', modelKey: 'model-a',
        coreText: '# 核心记忆\n',
        pendingEpisodeText: '用户：我喜欢你。\n角色：知道了。',
        pendingThroughCount: 8,
        relationship: {
          stage: '亲近', revision: 1, line: '阶段：亲近。',
          branches: [{ title: '亲近表达', text: '用户接受更亲近的说法', quote: '我喜欢你' }],
        },
        state: { version: 1, conversationCount: 8, lastConversationAt: Date.now() - 86400000, lastConsolidatedCount: 0, lastDecayDate: '' },
      },
    };
    await service.consolidateIfNeeded(runtime as never);
    const system = String(request.mock.calls[0]?.[0] ?? '');
    const user = String(request.mock.calls[0]?.[1] ?? '');
    expect(system).toContain('更改');
    expect(system).toContain('删除');
    expect(system).toContain('不能在事件里写阶段');
    expect(user).toContain('quote：我喜欢你');
    expect(consolidate).toHaveBeenCalledWith(expect.objectContaining({
      relationshipEvents: [
        { kind: 'update', quote: '我喜欢你', title: '亲近表达', text: '改为普通相处', basis: '普通一点就好' },
        { kind: 'note', title: '关照', text: '用户会主动问近况', quote: '你今天还好吗' },
      ],
    }));
  });
});
