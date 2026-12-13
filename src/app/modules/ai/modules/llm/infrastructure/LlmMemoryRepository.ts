export class LlmMemoryRepository {
  async loadRecentTurns(payload: { modelPath: string; archive?: PetMemoryArchive; includePersonal?: boolean }): Promise<PetMemoryTurn[]> {
    return (await window.MemoryAPI?.loadRecentTurns?.(payload))?.turns ?? [];
  }

  async get(modelPath?: string): Promise<PetModelMemoryState | null> {
    return await window.MemoryAPI?.get?.({ modelPath }) ?? null;
  }

  recallEpisodes(payload: {
    includePersonal?: boolean;
    archive?: PetMemoryArchive;
    modelPath: string;
    dates: string[];
    query?: string;
    speaker?: 'user' | 'assistant' | 'both';
    approximate?: boolean;
    maxChars?: number;
  }) {
    return window.MemoryAPI?.recallEpisodes?.(payload);
  }

  appendConversation(payload: { modelPath: string; source?: string; archive?: PetMemoryArchive; isOwner?: boolean; sender?: { id: string; displayName?: string }; conversationId?: string; userText: string; assistantText: string; requestId?: string; toolContext?: string; at?: number; receivedAt?: number; completedAt?: number; origin?: PetMemoryArchive }) {
    return window.MemoryAPI?.appendConversation?.(payload);
  }

  updateCore(payload: { modelPath: string; content: string }) {
    return window.MemoryAPI?.updateCore?.(payload);
  }

  consolidate(payload: { modelPath: string; content: string; processedThroughCount: number; relationshipEvents?: Array<{ kind: string; experienceId?: string; summary?: string; title?: string; text?: string; quote?: string; basis?: string }> }) {
    return window.MemoryAPI?.consolidate?.(payload);
  }

  adjustRelationship(payload: { modelPath?: string; expectedRevision: number; stage: string }) {
    return window.MemoryAPI?.adjustRelationship?.(payload);
  }
}
