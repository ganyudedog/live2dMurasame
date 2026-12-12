import type { PluginCliGrantStore } from './PluginCliGrantStore.js';
import type { ToolConversationService } from './ToolConversationService.js';
import { operationText } from '../domain/toolConversation.js';
import type { CommandClaim } from '../../../../shared/cli/contracts.js';
import { isBoundaryTrace } from '../../../../shared/logging/boundaryTrace.js';
import { createSpanId, isSpanContext } from '../../../../shared/logging/spanContext.js';
import type { BackendLogService } from '../../logging/BackendLogService.js';
import { canonicalCommandSource, commandSourceIdentities } from '../../../../shared/cli/sourceIdentity.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { CallStore } from '../infrastructure/CallStore.js';
import type { CliCommand, CommandCatalogEntry, CommandContext, CommandSkill } from './commandTypes.js';

const envelope = z.object({
  invocationId: z.string().min(1).max(240),
  issuedAt: z.number().finite(),
  requestId: z.string().max(200).optional(),
  originRequestId: z.string().max(200).optional(),
  command: z.string().max(100),
  args: z.record(z.string(), z.unknown()),
  traceId: z.string().min(1).max(200).optional(),
  spanId: z.string().regex(/^[0-9a-f]{16}$/).optional(),
  boundary: z.string().max(40).optional(),
}).strict();

interface StoredCommand {
  audience: CommandCatalogEntry['audience'];
  schema: { parse: (input: unknown) => unknown };
  description: string;
  skill: CommandSkill;
  instructions?: string;
  omitFromEpisode?: boolean;
  journalExcludedArgs?: readonly string[];
  turnImageArgument?: string;
  taskIdArgument?: string;
  executionMode?: 'parallel' | 'sequential';
  localOnly: boolean;
  toJsonSchema: () => Record<string, unknown>;
  execute: (args: unknown, context: CommandContext, invocationId: string) => unknown | Promise<unknown>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const canonical = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonical);
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
};

const jsonSchemaOf = (schema: { parse: (input: unknown) => unknown }): Record<string, unknown> => {
  const generated: unknown = z.toJSONSchema(schema as z.ZodType);
  return isRecord(generated) ? generated : {};
};

/**
 * Command registration, authorization, runtime validation, and idempotent dispatch.
 */
const COMMAND_NAME = /^[a-z][a-zA-Z0-9]*(\.[a-z][a-zA-Z0-9]*)+$/;
const COMMAND_SKILL = /^[a-z][a-z0-9-]{0,32}$/;
const COMMAND_OWNER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,80}$/;

export class CliService {
  private readonly commands = new Map<string, StoredCommand>();
  private readonly owners = new Map<string, string>();
  private readonly pending = new Map<string, Promise<unknown>>();

  private readonly grants?: PluginCliGrantStore;
  private readonly store: CallStore;
  private readonly conversations?: ToolConversationService;
  private readonly log?: Pick<BackendLogService, 'lineage'> & Partial<Pick<BackendLogService, 'recordSpan'>>;

  constructor(store: CallStore, grants?: PluginCliGrantStore, conversations?: ToolConversationService, log?: Pick<BackendLogService, 'lineage'> & Partial<Pick<BackendLogService, 'recordSpan'>>) {
    this.store = store;
    this.grants = grants;
    this.conversations = conversations;
    this.log = log;
  }

  register<TArgs>(name: string, definition: CliCommand<TArgs>): void {
    if (this.commands.has(name)) throw new Error(`Duplicate command: ${name}`);
    const instructions = definition.instructions?.trim();
    this.commands.set(name, {
      audience: definition.audience ?? 'skill',
      executionMode: definition.executionMode,
      schema: definition.schema,
      description: definition.description,
      skill: definition.skill,
      ...(instructions ? { instructions } : {}),
      ...(definition.omitFromEpisode === true ? { omitFromEpisode: true } : {}),
      ...(definition.journalExcludedArgs?.length ? { journalExcludedArgs: [...definition.journalExcludedArgs] } : {}),
      ...(definition.turnImageArgument ? { turnImageArgument: definition.turnImageArgument } : {}),
      ...(definition.taskIdArgument ? { taskIdArgument: definition.taskIdArgument } : {}),
      localOnly: definition.localOnly ?? false,
      toJsonSchema: () => definition.parameters ?? jsonSchemaOf(definition.schema),
      execute: (args, context, invocationId) => definition.execute(definition.schema.parse(args), context, invocationId),
    });
  }

  /**
   * 启动后登记外部命令。下一次 agent loop 拉目录时就能调用。
   * 不能覆盖已有命令。返回的函数会撤下该命令。
   */
  registerExternal<TArgs extends Record<string, unknown>>(owner: string, name: string, definition: CliCommand<TArgs>): () => void {
    if (!COMMAND_OWNER.test(owner)) throw new Error('Invalid command owner');
    if (!COMMAND_NAME.test(name) || name.length > 100 || name === 'commands.list') throw new Error('Invalid command name');
    if (!COMMAND_SKILL.test(definition.skill)) throw new Error('Invalid command skill');
    if (this.commands.has(name)) throw new Error(`Duplicate command: ${name}`);
    this.owners.set(name, owner);
    this.register(name, definition);
    let removed = false;
    return () => {
      if (removed || this.owners.get(name) !== owner) return;
      removed = true;
      this.owners.delete(name);
      this.commands.delete(name);
    };
  }

  recordAgentSpan(input: unknown): void {
    const span = z.object({
      traceId: z.string().regex(/^[0-9a-f]{32}$/), spanId: z.string().regex(/^[0-9a-f]{16}$/),
      parentSpanId: z.string().regex(/^[0-9a-f]{16}$/),
      name: z.enum(['agent.parent', 'agent.child', 'agent.tool']),
      startedAt: z.number().finite(), endedAt: z.number().finite(), status: z.enum(['ok', 'error']),
      attributes: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
    }).strict().parse(input);
    if (span.endedAt < span.startedAt) throw new Error('Invalid span interval');
    this.log?.recordSpan?.(span);
  }

  isAvailable(context: CommandContext): boolean {
    return context.local || (this.grants?.read() ?? []).some(source => canonicalCommandSource(source) === canonicalCommandSource(context.source));
  }

  authorize(context: CommandContext): void {
    if (!this.isAvailable(context)) {
      throw new Error('Remote command capability is not enabled for this plugin source');
    }
  }

  workflowKey(context: CommandContext, requestId: unknown): string {
    const id = z.string().min(1).max(200).parse(requestId);
    const keys = commandSourceIdentities(context.source).map(source =>
      `workflow:${createHash('sha256').update(JSON.stringify([source, context.conversationId, context.senderId ?? '', id])).digest('hex')}`);
    return keys.find(key => this.store.data.calls[key]) ?? keys[0];
  }

  claim(context: CommandContext, requestId: unknown, text: unknown): CommandClaim {
    const body = z.string().parse(text);
    const key = this.workflowKey(context, requestId);
    const legacyKey = `workflow:${createHash('sha256').update(`${context.owner}\0${String(requestId)}`).digest('hex')}`;
    if (this.store.data.calls[legacyKey]) throw new Error('Legacy request has no conversation scope; inspect its task status before submitting a new request');
    const hash = createHash('sha256').update(body).digest('hex');
    const previous = this.store.data.calls[key];
    if (previous) {
      if (previous.hash !== hash) throw new Error('Request ID reused with different text');
      if (previous.state === 'done') return { cached: previous.result };
      throw new Error('This request is already executing or was interrupted; inspect task status before sending a new request');
    }
    this.store.data.calls[key] = { hash, state: 'reserved', issuedAt: Date.now() };
    this.store.save();
    return this.conversations?.claim(context, String(requestId), body) ?? {};
  }

  finish(context: CommandContext, requestId: unknown, result: unknown): void {
    const loopError = isRecord(result) && result.error !== undefined ? z.string().max(4000).parse(result.error) : undefined;
    if (JSON.stringify(result).length > 50000) throw new Error('Workflow result too large');
    const record = this.store.data.calls[this.workflowKey(context, requestId)];
    if (!record) throw new Error('Workflow is not reserved');
    record.state = 'done';
    record.result = result;
    this.store.save();
    this.conversations?.finish(context, String(requestId), loopError);
  }

  reply(context: CommandContext, requestId: unknown, text: unknown): void {
    this.conversations?.reply(context, requestId, text);
  }

  compact(context: CommandContext, input: unknown): boolean {
    this.authorize(context);
    return this.conversations?.compact(context, input) ?? false;
  }

  canReadFiles(context: CommandContext): boolean {
    return context.local || (context.verifiedPrivateOwner === true && this.isAvailable(context));
  }

  list(context: CommandContext): CommandCatalogEntry[] {
    const granted = this.isAvailable(context);
    return [...this.commands].filter(([name, definition]) => (context.local || !definition.localOnly)
      && name !== 'files.read'
      && (!name.startsWith('pi.') || this.canReadFiles(context))
      && (granted || definition.audience === 'core')).map(([name, definition]) => ({
      name,
      audience: definition.audience,
      executionMode: definition.executionMode,
      description: definition.description,
      skill: definition.skill,
      parameters: definition.toJsonSchema(),
      ...(definition.instructions ? { instructions: definition.instructions } : {}),
      ...(definition.omitFromEpisode === true ? { omitFromEpisode: true } : {}),
      ...(definition.journalExcludedArgs?.length ? { journalExcludedArgs: definition.journalExcludedArgs } : {}),
      ...(definition.turnImageArgument ? { turnImageArgument: definition.turnImageArgument } : {}),
      ...(definition.taskIdArgument ? { taskIdArgument: definition.taskIdArgument } : {}),
    }));
  }

  async invoke(input: unknown, context: CommandContext): Promise<unknown> {
    const request = envelope.parse(input);
    const carried = { traceId: request.traceId, boundary: request.boundary };
    if (isBoundaryTrace(carried)) this.log?.lineage(carried.traceId, carried.boundary, 'cli.execute');
    if (request.command === 'commands.list') return this.list(context);
    const definition = this.commands.get(request.command);
    if (!definition || (definition.localOnly && !context.local)) throw new Error('Command unavailable');
    // files.read validates local paths separately and accepts member uploads.
    if (definition.audience !== 'core' && request.command !== 'files.read') this.authorize(context);
    if (request.command.startsWith('pi.') && !this.canReadFiles(context)) throw new Error('Command unavailable');
    const args = definition.schema.parse(request.args);
    if (Date.now() - request.issuedAt > 86400000 || request.issuedAt > Date.now() + 60000) {
      throw new Error('Invocation expired; explicitly submit a new request');
    }
    // Attachment bytes and extracted text must never enter the durable command journal.
    if (request.command === 'files.read') return definition.execute(args, context, request.invocationId);
    const keys = commandSourceIdentities(context.source).map(source => {
      const boundOwner = JSON.stringify([context.source, context.conversationId, context.senderId ?? '']);
      const owner = context.owner === boundOwner ? JSON.stringify([source, context.conversationId, context.senderId ?? '']) : context.owner;
      return createHash('sha256').update(JSON.stringify([owner, source, context.conversationId, context.senderId ?? '', request.invocationId])).digest('hex');
    });
    const key = keys.find(candidate => this.store.data.calls[candidate]) ?? keys[0];
    const legacyKey = createHash('sha256').update(`${context.owner}\0${request.invocationId}`).digest('hex');
    if (this.store.data.calls[legacyKey]) throw new Error('Legacy invocation has no conversation scope; inspect state before submitting a new invocation');
    const hash = createHash('sha256').update(JSON.stringify(canonical([request.command, args]))).digest('hex');
    const previous = this.store.data.calls[key];
    if (previous) {
      if (previous.hash !== hash) throw new Error('Invocation conflict: parameters changed');
      const pending = this.pending.get(key);
      if (pending) return pending;
      if (previous.state === 'done') return structuredClone(previous.result);
      if (previous.state === 'failed') throw new Error(previous.error ?? 'Command failed');
      throw new Error('Previous execution outcome is uncertain; inspect state before retrying');
    }
    this.store.data.calls[key] = { hash, state: 'reserved', issuedAt: request.issuedAt };
    this.store.save();
    const excluded = new Set(definition.journalExcludedArgs ?? []);
    const journalArgs = isRecord(args) && excluded.size
      ? Object.fromEntries(Object.entries(args).filter(([key]) => !excluded.has(key))) : args;
    const operation = { invocationId: request.invocationId, command: request.command, args: operationText(journalArgs) };
    const carriedSpan = { traceId: request.traceId, spanId: request.spanId };
    const parent = isSpanContext(carriedSpan) ? carriedSpan : undefined;
    const pluginId = parent ? this.owners.get(request.command) : undefined;
    const spanId = parent ? createSpanId() : undefined;
    const pluginSpanId = parent && pluginId ? createSpanId() : undefined;
    const startedAt = Date.now();
    const traced = {
      ...context,
      requestId: request.requestId ?? request.invocationId,
      originRequestId: request.originRequestId,
      ...(parent && spanId ? { trace: { traceId: parent.traceId, spanId: pluginSpanId ?? spanId } } : {}),
    };
    const finishSpan = (status: 'ok' | 'error') => {
      if (!parent || !spanId) return;
      this.log?.recordSpan?.({
        traceId: parent.traceId, spanId, parentSpanId: parent.spanId, name: 'cli.invoke',
        startedAt, endedAt: Date.now(), status,
        attributes: { command: request.command, ...(pluginId ? { pluginId } : {}) },
      });
      if (pluginSpanId && pluginId) this.log?.recordSpan?.({
        traceId: parent.traceId, spanId: pluginSpanId, parentSpanId: spanId, name: 'plugin.command',
        startedAt, endedAt: Date.now(), status, attributes: { command: request.command, pluginId },
      });
    };
    if (request.requestId) this.conversations?.operation(context, request.requestId, { ...operation, status: 'pending' });
    const run = Promise.resolve().then(() => definition.execute(args, traced, request.invocationId)).then((result) => {
      this.store.data.calls[key] = { hash, state: 'done', issuedAt: request.issuedAt, result };
      this.store.save();
      if (request.requestId) this.conversations?.operation(context, request.requestId,
        { ...operation, status: 'succeeded', result: operationText(result) }, [journalArgs, result]);
      finishSpan('ok');
      return structuredClone(result);
    }, (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      this.store.data.calls[key] = { hash, state: 'failed', issuedAt: request.issuedAt, error: message };
      this.store.save();
      if (request.requestId) this.conversations?.operation(context, request.requestId,
        { ...operation, status: 'failed', result: operationText({ error: message }) });
      finishSpan('error');
      throw error;
    }).finally(() => { this.pending.delete(key); });
    this.pending.set(key, run);
    return run;
  }
}
