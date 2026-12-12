import { createHash } from 'node:crypto';
import { commandSourceIdentities } from '../../../../shared/cli/sourceIdentity.js';
import { z } from 'zod';
import type { CommandScope } from '../../../../shared/cli/contracts.js';
import { boundConversationStorage, canCompactTurn, conversationView, limitText, rememberIdentifiers, type ToolConversation, type ToolOperation } from '../domain/toolConversation.js';

export interface ToolConversationRepository {
  read(key: string): ToolConversation;
  write(key: string, state: ToolConversation): void;
}
/** Scope is supplied by the bound backend session, never by a model/tool argument. */
export class ToolConversationService {
  private readonly repository: ToolConversationRepository;
  constructor(repository: ToolConversationRepository) { this.repository = repository; }
  read(scope: CommandScope): ToolConversation {
    return structuredClone(this.load(scope));
  }
  private key(scope: CommandScope, source = commandSourceIdentities(scope.source)[0]): string {
    return createHash('sha256').update(JSON.stringify([source, scope.conversationId, scope.senderId ?? ''])).digest('hex');
  }
  private load(scope: CommandScope): ToolConversation {
    const key = this.key(scope);
    const current = this.repository.read(key);
    for (const source of commandSourceIdentities(scope.source).slice(1)) {
      if (current.migratedSources?.includes(source)) continue;
      const previous = this.repository.read(this.key(scope, source));
      const turns = new Map(previous.turns.map(turn => [turn.requestId, turn]));
      for (const turn of current.turns) {
        const old = turns.get(turn.requestId);
        const operations = new Map((old?.operations ?? []).map(operation => [operation.invocationId, operation]));
        for (const operation of turn.operations) operations.set(operation.invocationId, operation);
        turns.set(turn.requestId, { ...old, ...turn, operations: [...operations.values()] });
      }
      current.turns = [...turns.values()];
      current.facts = [...new Set([...previous.facts, ...current.facts])];
      current.summary = [...new Set([previous.summary, current.summary].filter(Boolean))].join('\n');
      current.revision = Math.max(previous.revision, current.revision) + 1;
      current.migratedSources = [...(current.migratedSources ?? []), source];
      boundConversationStorage(current);
      this.repository.write(key, current);
    }
    return current;
  }
  private change(scope: CommandScope, update: (state: ToolConversation) => void) {
    const key = this.key(scope);
    const state = this.load(scope);
    update(state);
    state.revision++;
    boundConversationStorage(state);
    this.repository.write(key, state);
    return state;
  }
  claim(scope: CommandScope, requestId: string, text: string) {
    const state = this.change(scope, (data) => {
      if (!data.turns.some((turn) => turn.requestId === requestId)) {
        data.turns.push({ requestId, userText: limitText(text, 6000), loopStatus: 'running', operations: [] });
      }
    });
    return conversationView(state, requestId);
  }
  operation(scope: CommandScope, requestId: string, operation: ToolOperation, identifiers?: unknown): void {
    this.change(scope, (state) => {
      const turn = state.turns.find((item) => item.requestId === requestId);
      if (!turn) return; // Direct CLI calls do not invent conversational turns.
      const index = turn.operations.findIndex((item) => item.invocationId === operation.invocationId);
      if (index < 0) turn.operations.push(operation); else turn.operations[index] = operation;
      rememberIdentifiers(state, identifiers);
    });
  }
  finish(scope: CommandScope, requestId: string, error?: string): void {
    this.change(scope, (state) => {
      const turn = state.turns.find((item) => item.requestId === requestId);
      if (turn) {
        turn.loopStatus = error === undefined ? 'completed' : 'failed';
        turn.loopError = error === undefined ? undefined : limitText(error, 2000);
      }
    });
  }
  reply(scope: CommandScope, requestId: unknown, text: unknown): void {
    const id = z.string().max(200).parse(requestId);
    const assistantText = z.string().max(50000).parse(text);
    this.change(scope, (state) => {
      const turn = state.turns.find((item) => item.requestId === id);
      if (!turn) throw new Error('Unknown conversation request');
      turn.assistantText = limitText(assistantText, 6000);
    });
  }
  compact(scope: CommandScope, input: unknown): boolean {
    const data = z.object({ revision: z.number().int().nonnegative(), throughRequestId: z.string().max(200),
      text: z.string().max(50000), summary: z.string().min(1).max(6000) }).strict().parse(input);
    const key = this.key(scope);
    const state = this.load(scope);
    const end = state.turns.findIndex((turn) => turn.requestId === data.throughRequestId);
    if (state.revision !== data.revision || end < 0 || end >= state.turns.length - 2
      || state.turns.slice(0, end + 1).some((turn) => !canCompactTurn(turn))) return false;
    state.summary = limitText(data.summary, 4096);
    state.turns = state.turns.slice(end + 1);
    state.revision++;
    this.repository.write(key, state);
    return true;
  }
}
