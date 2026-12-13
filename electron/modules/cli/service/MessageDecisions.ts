import { randomUUID } from 'node:crypto';
import { canonicalCommandSource } from '../../../../shared/cli/sourceIdentity.js';
import { decideArchivedOperation, readArchiveDecisions, type ArchivedDecision } from '../../../dao/modelMemoryDao.js';
import type { CallStore } from '../infrastructure/CallStore.js';
import { isOwner, type CommandContext } from './commandTypes.js';
import type { CliService } from './CliService.js';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

export class MessageDecisions {
  private readonly store: CallStore;

  constructor(store: CallStore) {
    this.store = store;
  }

  private canDecide(context: CommandContext) {
    return (item: ArchivedDecision, senderId: string | undefined, conversationId: unknown) =>
      item.source === canonicalCommandSource(context.source)
      && (context.local || conversationId === context.conversationId)
      && (isOwner(context) || Boolean(senderId && senderId === context.senderId));
  }

  readonly capture = (context: CommandContext, command: string, args: Record<string, unknown>, key: string, pluginId?: string) => {
    const requestId = context.requestId;
    if (!requestId) throw Error('缺少操作请求 ID');
    const originRequestId = context.originRequestId ?? requestId;
    const turn = this.store.data.calls[this.store.workflowKey(context, originRequestId)];
    if (turn?.kind !== 'user' || (!context.local && !context.memoryArchive) || (!isOwner(context) && !context.senderId)) {
      throw Error('该操作需要用户在可归档的对话中发起');
    }
    // The first archived reply (immediate or delayed) takes the decision from the normal command receipt.
    for (const id of new Set([originRequestId, requestId])) {
      const record = this.store.data.calls[this.store.workflowKey(context, id)];
      if (record) (record.decisionKeys ??= []).push(key);
    }
    const decision: ArchivedDecision = { id: randomUUID(), command, args, originRequestId, requestId,
      pluginId, workflow: context.workflow, source: canonicalCommandSource(context.source), status: 'pending' };
    return { status: 'pending', decision, instruction: '尚未执行。请转述操作和目标，询问提出者是否同意，等待后续消息。' };
  };

  forArchive(turn: Record<string, unknown>): ArchivedDecision[] {
    if (typeof turn.requestId !== 'string' || !turn.requestId || turn.requestId.length > 200 || turn.origin) return [];
    const local = !turn.archive;
    if (!local && (typeof turn.source !== 'string' || typeof turn.conversationId !== 'string')) return [];
    const context: CommandContext = { local, owner: '', source: local ? 'local' : String(turn.source),
      conversationId: local ? 'desktop' : String(turn.conversationId),
      senderId: isRecord(turn.sender) ? String(turn.sender.id) : undefined,
      memoryArchive: turn.archive as CommandContext['memoryArchive'] };
    const record = this.store.data.calls[this.store.workflowKey(context, turn.requestId)];
    return (record?.decisionKeys ?? []).flatMap(key => {
      const result = this.store.data.calls[key]?.result;
      if (!isRecord(result) || !isRecord(result.decision) || result.decision.source !== canonicalCommandSource(context.source)) return [];
      return [result.decision as unknown as ArchivedDecision];
    });
  }

  view(context: CommandContext, modelPath: string, turns: unknown[]) {
    if (!context.requestId) return [];
    const turn = this.store.data.calls[this.store.workflowKey(context, context.requestId)];
    if (turn?.kind !== 'user' || turn.state !== 'reserved') return [];
    const recent = new Map<string, string>();
    for (const row of turns) {
      if (isRecord(row) && row.hasDecisions && typeof row.requestId === 'string' && typeof row.date === 'string') {
        recent.set(row.requestId, row.date);
      }
    }
    const quote = turn.replyToRequestId;
    if (!quote && !recent.size) return [];
    const decisions = readArchiveDecisions(modelPath, context.memoryArchive, this.canDecide(context), recent, quote);
    turn.visibleDecisions = decisions.filter(item => item.status === 'pending').map(item => item.id);
    return decisions.map(({ id, command, args, status, originRequestId }) => ({
      id, command, target: args, status, originRequestId, quoted: Boolean(quote),
    }));
  }

  async resolve(cli: CliService, context: CommandContext, modelPath: string, id: string, approved: boolean) {
    const requestId = context.requestId;
    if (!requestId || (context.originRequestId && context.originRequestId !== requestId)) {
      throw Error('需要提出者本人或主人在后续对话中抉择');
    }
    const turn = this.store.data.calls[this.store.workflowKey(context, requestId)];
    if (turn?.kind !== 'user' || turn.state !== 'reserved' || !turn.visibleDecisions?.includes(id)) {
      throw Error('请引用待确认的消息或重新发起操作');
    }
    cli.authorize(context);
    let execute: (() => unknown) | undefined;
    decideArchivedOperation(modelPath, context.memoryArchive, this.canDecide(context), id, requestId, approved, item => {
      execute = cli.prepareExecution(item, { ...context, approved: true, workflow: item.workflow }, 'decision:' + id);
    });
    if (!execute) return { id, status: 'rejected' };
    return { id, status: 'completed', result: await execute() };
  }
}
