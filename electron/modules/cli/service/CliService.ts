import { readFlows, type Flow } from '../infrastructure/commands/registerSkillCommands.js';
import { callBody } from '../../../../shared/logging/callBody.js';
import { isOwner } from './commandTypes.js';
import { loadWorkflow } from '../infrastructure/commands/registerWorkflowCommands.js';
import type { SkillDirectory } from '../infrastructure/SkillDirectory.js';
import type { PluginCliGrantStore } from './PluginCliGrantStore.js';
import type { ToolConversationService } from './ToolConversationService.js';
import { operationText } from '../domain/toolConversation.js';
import type { CommandClaim, CommandTurnKind } from '../../../../shared/cli/contracts.js';
import { isBoundaryTrace } from '../../../../shared/logging/boundaryTrace.js';
import { createSpanId, isSpanContext } from '../../../../shared/logging/spanContext.js';
import type { BackendLogService } from '../../logging/BackendLogService.js';
import { canonicalCommandSource, commandSourceIdentities } from '../../../../shared/cli/sourceIdentity.js';
import type { MessageDecisions } from './MessageDecisions.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { CallStore } from '../infrastructure/CallStore.js';
import type { CliCommand, CommandCatalogEntry, CommandContext } from './commandTypes.js';

const envelope = z.object({
  invocationId: z.string().min(1).max(240),
  issuedAt: z.number().finite(),
  requestId: z.string().max(200).optional(),
  originRequestId: z.string().max(200).optional(),
  command: z.string().max(100),
  workflow: z.string().min(1).max(80).optional(),
  args: z.record(z.string(), z.unknown()),
  traceId: z.string().min(1).max(200).optional(),
  spanId: z.string().regex(/^[0-9a-f]{16}$/).optional(),
  boundary: z.string().max(40).optional(),
}).strict();

interface StoredCommand {
  requires?: CliCommand<unknown>['requires'];
  requestKey?: CliCommand<unknown>['requestKey'];
  audience: CommandCatalogEntry['audience'];
  schema: { parse: (input: unknown) => unknown };
  description: string;
  skill: string[];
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
const REMOTE_DISABLED = 'Remote command capability is not enabled for this plugin source';
const COMMAND_NAME = /^[a-z][a-zA-Z0-9]*(\.[a-z][a-zA-Z0-9]*)+$/;
const COMMAND_OWNER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,80}$/;

export class CliService {
  private readonly commands = new Map<string, StoredCommand>();
  private flows: Flow[] = [];
  private readonly loaded = new Map<string, Set<string>>();
  private readonly owners = new Map<string, string>();
  private readonly pending = new Map<string, Promise<unknown>>();

  private readonly captureDecision?: MessageDecisions['capture'];
  private readonly skillDirectory?: SkillDirectory;
  private readonly onCommandsChanged?: () => void;
  private readonly grants?: PluginCliGrantStore;
  private readonly store: CallStore;
  private readonly conversations?: ToolConversationService;
  private readonly log?: Pick<BackendLogService, 'lineage'> & Partial<Pick<BackendLogService, 'recordSpan'>>;

  constructor(store: CallStore, grants?: PluginCliGrantStore, conversations?: ToolConversationService, log?: Pick<BackendLogService, 'lineage'> & Partial<Pick<BackendLogService, 'recordSpan'>>, skillDirectory?: SkillDirectory,
    captureDecision?: MessageDecisions['capture'], onCommandsChanged?: () => void) {
    this.onCommandsChanged = onCommandsChanged;
    this.captureDecision = captureDecision;
    this.store = store;
    this.skillDirectory = skillDirectory;
    this.grants = grants;
    this.conversations = conversations;
    this.log = log;
    this.reloadSkills();
  }

  private mounts(command: string) {
    if (command === 'files.read') return [];
    return this.flows.filter(flow => flow.mount.some(item => item.command === command)).map(flow => flow.name);
  }

  reloadSkills() {
    this.flows = this.skillDirectory ? readFlows(this.skillDirectory) : [];
    for (const [name, definition] of this.commands) definition.skill = this.mounts(name);
  }

  missingMounts(mount: Flow['mount']) {
    return mount.filter(item => item.command === 'files.read' || !this.commands.has(item.command)).map(item => item.command);
  }

  register<TArgs>(name: string, definition: CliCommand<TArgs>): void {
    if (this.commands.has(name)) throw new Error(`Duplicate command: ${name}`);
    const instructions = definition.instructions?.trim();
    this.commands.set(name, {
      requires: definition.requires,
      requestKey: definition.requestKey,
      audience: definition.audience ?? 'skill',
      executionMode: definition.executionMode,
      schema: definition.schema,
      description: definition.description,
      skill: this.mounts(name),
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

    if (this.commands.has(name)) throw new Error(`Duplicate command: ${name}`);
    this.owners.set(name, owner);
    this.register(name, definition);
    this.onCommandsChanged?.();
    let removed = false;
    return () => {
      if (removed || this.owners.get(name) !== owner) return;
      removed = true;
      this.owners.delete(name);
      this.commands.delete(name);
      this.onCommandsChanged?.();
    };
  }

  recordAgentSpan(input: unknown): void {
    const span = z.object({
      traceId: z.string().regex(/^[0-9a-f]{32}$/), spanId: z.string().regex(/^[0-9a-f]{16}$/),
      parentSpanId: z.string().regex(/^[0-9a-f]{16}$/),
      name: z.enum(['agent.parent', 'agent.child', 'agent.tool', 'llm.generation']),
      startedAt: z.number().finite(), endedAt: z.number().finite(), status: z.enum(['ok', 'error']),
      attributes: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
      events: z.array(z.object({ name: z.literal('call.body'), at: z.number().finite(),
        attributes: z.object({ input: z.string(), output: z.string() }) })).length(1).optional(),
    }).strict().parse(input);
    if (span.endedAt < span.startedAt) throw new Error('Invalid span interval');
    if (span.name !== 'llm.generation') delete span.events;
    this.log?.recordSpan?.(span);
  }

  isAvailable(context: CommandContext): boolean {
    return context.local || (this.grants?.read() ?? []).some(source => canonicalCommandSource(source) === canonicalCommandSource(context.source));
  }

  authorize(context: CommandContext): void {
    if (!this.isAvailable(context)) {
      throw new Error(REMOTE_DISABLED);
    }
  }

  claim(context: CommandContext, requestId: unknown, text: unknown, kind: CommandTurnKind = 'user', replyToRequestId?: string): CommandClaim {
    const body = z.string().parse(text);
    const key = this.store.workflowKey(context, requestId);
    const legacyKey = `workflow:${createHash('sha256').update(`${context.owner}\0${String(requestId)}`).digest('hex')}`;
    if (this.store.data.calls[legacyKey]) throw new Error('Legacy request has no conversation scope; inspect its task status before submitting a new request');
    const hash = createHash('sha256').update(replyToRequestId ? JSON.stringify([body, replyToRequestId]) : body).digest('hex');
    const previous = this.store.data.calls[key];
    if (previous) {
      if (previous.hash !== hash) throw new Error('Request ID reused with different text');
      if (previous.state === 'done') return { cached: previous.result };
      throw new Error('This request is already executing or was interrupted; inspect task status before sending a new request');
    }
    this.store.data.calls[key] = { hash, state: 'reserved', issuedAt: Date.now(), kind, replyToRequestId };
    this.store.save();
    return this.conversations?.claim(context, String(requestId), body) ?? {};
  }

  finish(context: CommandContext, requestId: unknown, result: unknown): void {
    const loopError = isRecord(result) && result.error !== undefined ? z.string().max(4000).parse(result.error) : undefined;
    if (JSON.stringify(result).length > 50000) throw new Error('Workflow result too large');
    const record = this.store.data.calls[this.store.workflowKey(context, requestId)];
    if (!record) throw new Error('Workflow is not reserved');
    record.state = 'done';
    record.result = result;
    if (record.kind === 'child') this.loaded.delete(this.store.workflowKey(context, requestId));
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

  mountCapabilities() {
    return [...this.commands].filter(([name]) => name !== 'files.read')
      .map(([name, definition]) => ({ name, description: definition.description, audience: definition.audience }));
  }

  workflowCapabilities() {
    return [...this.commands].filter(([name, definition]) => this.workflowEligible(name, definition))
      .map(([name, definition]) => ({ name, description: definition.description, skill: [...definition.skill], requires: definition.requires,
        parameters: definition.toJsonSchema().properties }));
  }

  private workflowEligible(name: string, definition: StoredCommand) {
    return !definition.localOnly && definition.audience !== 'core' && !name.startsWith('skill.')
      && !name.startsWith('workflow.') && !name.startsWith('pi.') && name !== 'files.read';
  }

  validateWorkflow(item: { commands: string[]; constraints: Record<string, Record<string, unknown>> }) {
    for (const name of item.commands) {
      const definition = this.commands.get(name);
      if (!definition || !this.workflowEligible(name, definition)) throw Error('工作流缺少可用能力：' + name);
      const dependency = definition.requires;
      if (!dependency) continue;
      const { command, parameter, requiredParameter } = dependency;
      if (!item.commands.includes(command) || !this.commands.has(command)) {
        throw Error(name + ' 依赖 ' + command + '，请将两者一起写入 commands');
      }
      const value = item.constraints[name]?.[parameter];
      const required = item.constraints[command]?.[requiredParameter];
      if (value !== required) {
        throw Error(name + '.' + parameter + ' 与 ' + command + '.' + requiredParameter + ' 必须绑定相同的值');
      }
    }
  }

  private access(context: CommandContext, workflowName?: string) {
    const granted = this.isAvailable(context);
    if (workflowName && !granted) throw Error(REMOTE_DISABLED);
    const workflow = workflowName && this.skillDirectory ? loadWorkflow(this.skillDirectory, workflowName, context) : undefined;
    if (workflowName && !workflow) throw Error('工作流不可用');
    if (workflow) this.validateWorkflow(workflow);

    const owner = isOwner(context);
    const denial = (name: string, definition: StoredCommand) => {
      if (name === 'decision.resolve' && !granted) return 'Command unavailable';
      if (definition.localOnly && !context.local) return 'Command unavailable';
      // Uploaded attachments are validated by the file reader and never exposed as agent tools.
      if (name === 'files.read') return workflow ? 'Command unavailable' : undefined;
      if (definition.audience !== 'core' && !granted) return REMOTE_DISABLED;
      if (name.startsWith('pi.') && !(granted && owner)) return 'Command unavailable';
      if (workflow) {
        if (definition.audience === 'core' || name.startsWith('skill.')) return 'Command unavailable';
        if (!workflow.commands.includes(name)) return '工作流未授权此命令';
      } else if (!owner && definition.audience !== 'core') {
        return 'Command unavailable outside an authorized workflow';
      }
    };
    return { workflow, denial };
  }

  list(context: CommandContext): CommandCatalogEntry[] {
    return this.catalog(this.access(context).denial);
  }

  private catalog(denial: (name: string, definition: StoredCommand) => string | undefined): CommandCatalogEntry[] {
    return [...this.commands].filter(([name, definition]) => name !== 'files.read' && !denial(name, definition))
      .map(([name, definition]) => ({
        name,
        audience: definition.audience,
        executionMode: definition.executionMode,
        description: definition.description,
        skill: [...definition.skill],
        parameters: definition.toJsonSchema(),
        ...(definition.instructions ? { instructions: definition.instructions } : {}),
        ...(definition.omitFromEpisode === true ? { omitFromEpisode: true } : {}),
        ...(definition.journalExcludedArgs?.length ? { journalExcludedArgs: definition.journalExcludedArgs } : {}),
        ...(definition.turnImageArgument ? { turnImageArgument: definition.turnImageArgument } : {}),
        ...(definition.taskIdArgument ? { taskIdArgument: definition.taskIdArgument } : {}),
      }));
  }

  private authorizedArgs(name: string, definition: StoredCommand, input: unknown, { workflow, denial }: ReturnType<CliService['access']>) {
    const denied = denial(name, definition);
    if (denied) throw Error(denied);
    const args = definition.schema.parse(input);
    for (const [key, expected] of Object.entries(workflow?.constraints[name] ?? {})) {
      if (!isRecord(args) || !Object.hasOwn(args, key) || args[key] !== expected) throw Error('工作流参数不符合约束: ' + key);
    }
    return args;
  }

  prepareExecution(operation: { command: string; pluginId?: string; args: Record<string, unknown> }, context: CommandContext, invocationId: string) {
    const { command, pluginId } = operation;
    const definition = this.commands.get(command);
    if (!definition || this.owners.get(command) !== pluginId) throw Error('原命令当前不可用');
    const args = this.authorizedArgs(command, definition, operation.args, this.access(context, context.workflow));
    return () => definition.execute(args, context, invocationId);
  }

  async invoke(input: unknown, context: CommandContext): Promise<unknown> {
    const request = envelope.parse(input);
    const carried = { traceId: request.traceId, boundary: request.boundary };
    if (isBoundaryTrace(carried)) this.log?.lineage(carried.traceId, carried.boundary, 'cli.execute');
    const access = this.access(context, request.workflow);
    if (request.command === 'commands.list') {
      const { workflow, denial } = access;
      const commands = this.catalog(denial);
      return workflow ? { body: workflow.body, commands, constraints: workflow.constraints } : commands;
    }
    const definition = this.commands.get(request.command);
    if (!definition) throw Error('Command unavailable');
    const args = this.authorizedArgs(request.command, definition, request.args, access);
    if (Date.now() - request.issuedAt > 86400000 || request.issuedAt > Date.now() + 60000) {
      throw new Error('Invocation expired; explicitly submit a new request');
    }
    // Attachment bytes and extracted text must never enter the durable command journal.
    if (request.command === 'files.read') {
      return definition.execute(args, context, request.invocationId);
    }
    return this.invokeOnce(request, context, definition, args);
  }
  private invocationKey(context: CommandContext, invocationId: string) {
    const keys = commandSourceIdentities(context.source).map(source => {
      const boundOwner = JSON.stringify([context.source, context.conversationId, context.senderId ?? '']);
      const owner = context.owner === boundOwner ? JSON.stringify([source, context.conversationId, context.senderId ?? '']) : context.owner;
      return createHash('sha256').update(JSON.stringify([owner, source, context.conversationId, context.senderId ?? '', invocationId])).digest('hex');
    });
    return keys.find(candidate => this.store.data.calls[candidate]) ?? keys[0];
  }

  private invokeOnce(request: z.infer<typeof envelope>, context: CommandContext, definition: StoredCommand, args: unknown) {
    const hash = createHash('sha256').update(JSON.stringify(canonical(request.workflow ? [request.command, args, request.workflow] : [request.command, args]))).digest('hex');
    const ticket = definition.skill.length && request.requestId ? this.store.workflowKey(context, request.requestId) : undefined;
    const claim = ticket ? this.store.data.calls[ticket] : undefined;
    if (definition.skill.length && (claim?.kind !== 'child' || claim.state !== 'reserved')) {
      return { executed: false, error: '缺少有效的派工单编号 requestId' };
    }
    const rawKey = this.invocationKey(context, request.invocationId);
    const prior = this.store.data.calls[rawKey];
    if (prior?.state === 'not-executed') {
      if (prior.hash !== hash || prior.requestId !== request.requestId) throw Error('Invocation conflict: parameters changed');
      return structuredClone(prior.result);
    }
    const origin = request.originRequestId ?? request.requestId;
    if (origin && definition.requestKey && isRecord(args)) {
      const target = definition.requestKey(args);
      request.invocationId = 'once:' + createHash('sha256').update(JSON.stringify([request.command, origin, target])).digest('hex');
    }
    const key = this.invocationKey(context, request.invocationId);
    const legacyKey = createHash('sha256').update(`${context.owner}\0${request.invocationId}`).digest('hex');
    if (this.store.data.calls[legacyKey]) throw new Error('Legacy invocation has no conversation scope; inspect state before submitting a new invocation');
    const previous = this.store.data.calls[key];
    if (previous) {
      if (previous.hash !== hash || (previous.skills && previous.requestId !== request.requestId)) throw new Error('Invocation conflict: parameters changed');
      const pending = this.pending.get(key);
      if (pending) return pending;
      if (previous.state === 'done' || (previous.state === 'failed' && previous.skills)) return structuredClone(previous.skills
        ? { executed: true, result: previous.result, skills: previous.skills } : previous.result);
      if (previous.state === 'failed') throw new Error(previous.error ?? 'Command failed');
      throw new Error('Previous execution outcome is uncertain; inspect state before retrying');
    }
    // Resolve mounts only after authorization and replay checks, before any plugin or operation journal entry.
    const loaded = ticket ? this.loaded.get(ticket) ?? new Set<string>() : undefined;
    const fresh = loaded && definition.skill.length
      ? this.flows.filter(flow => definition.skill.includes(flow.name) && !loaded.has(flow.name)) : [];
    const skills = fresh.map(({ name, body }) => ({ name, body }));
    const blocked = fresh.some(flow => flow.mount.some(item => item.command === request.command && !item.execute));
    if (blocked) {
      this.store.data.calls[rawKey] = { hash, state: 'not-executed', issuedAt: request.issuedAt, requestId: request.requestId,
        result: { executed: false, skills } };
    } else this.store.data.calls[key] = { hash, state: 'reserved', issuedAt: request.issuedAt, requestId: request.requestId };
    this.store.save();
    if (ticket && loaded && fresh.length) {
      for (const item of fresh) loaded.add(item.name);
      this.loaded.set(ticket, loaded);
    }
    const excluded = new Set(definition.journalExcludedArgs ?? []);
    const journalArgs = isRecord(args) && excluded.size
      ? Object.fromEntries(Object.entries(args).filter(([key]) => !excluded.has(key))) : args;
    const operation = { invocationId: request.invocationId, command: request.command, args: operationText(journalArgs) };
    const carriedSpan = { traceId: request.traceId, spanId: request.spanId };
    const parent = isSpanContext(carriedSpan) ? carriedSpan : undefined;
    const pluginId = this.owners.get(request.command);
    const spanId = parent ? createSpanId() : undefined;
    const pluginSpanId = parent && pluginId ? createSpanId() : undefined;
    const startedAt = Date.now();
    const traced = {
      ...context,
      approved: false,
      requestId: request.requestId ?? request.invocationId,
      originRequestId: request.originRequestId,
      workflow: request.workflow,
      ...(parent && spanId ? { trace: { traceId: parent.traceId, spanId: pluginSpanId ?? spanId } } : {}),
    };
    const finishSpan = (status: 'ok' | 'error', output: unknown) => {
      if (!parent || !spanId) return;
      const endedAt = Date.now();
      const body = callBody(request.args, output, endedAt);
      this.log?.recordSpan?.({
        traceId: parent.traceId, spanId, parentSpanId: parent.spanId, name: 'cli.invoke',
        startedAt, endedAt, status, events: body.events,
        attributes: { ...body.attributes, channel: context.source, command: request.command, ...(pluginId ? { pluginId } : {}) },
      });
      if (!blocked && pluginSpanId && pluginId) this.log?.recordSpan?.({
        traceId: parent.traceId, spanId: pluginSpanId, parentSpanId: spanId, name: 'plugin.command',
        startedAt, endedAt: Date.now(), status, attributes: { command: request.command, pluginId },
      });
    };
    if (blocked) {
      const result = this.store.data.calls[rawKey].result;
      finishSpan('ok', result);
      return structuredClone(result);
    }
    if (request.requestId) this.conversations?.operation(context, request.requestId, { ...operation, status: 'pending' });
    const execute = async () => {
      const result = await definition.execute(args, traced, request.invocationId);
      if (!isRecord(result) || result.needsDecision !== true) return result;
      if (!this.captureDecision || !isRecord(args)) throw Error('该操作需要用户在可归档的对话中发起');
      return this.captureDecision(traced, request.command, args, key, pluginId);
    };
    const run = execute().then((result) => {
      const failed = isRecord(result) && (result.ok === false || result.accepted === false || result.success === false || Boolean(result.error) || result.status === 'failed');
      this.store.data.calls[key] = { hash, state: 'done', issuedAt: request.issuedAt, requestId: request.requestId, result, ...(skills.length ? { skills } : {}) };
      this.store.save();
      if (request.requestId) this.conversations?.operation(context, request.requestId,
        { ...operation, status: failed ? 'failed' : 'succeeded', result: operationText(result) }, [journalArgs, result]);
      const response = skills.length ? { executed: true, result, skills } : result;
      finishSpan(failed ? 'error' : 'ok', response);
      return structuredClone(response);
    }, (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      const result = { ok: false, error: message };
      this.store.data.calls[key] = { hash, state: 'failed', issuedAt: request.issuedAt, error: message,
        ...(skills.length ? { requestId: request.requestId, result, skills } : {}) };
      this.store.save();
      if (request.requestId) this.conversations?.operation(context, request.requestId,
        { ...operation, status: 'failed', result: operationText({ error: message }) });
      // A rejected IPC call cannot deliver the newly loaded instructions to the child.
      if (skills.length) {
        const response = { executed: true, result, skills };
        finishSpan('error', response);
        return structuredClone(response);
      }
      finishSpan('error', message);
      throw error;
    }).finally(() => { this.pending.delete(key); });
    this.pending.set(key, run);
    return run;
  }
}
