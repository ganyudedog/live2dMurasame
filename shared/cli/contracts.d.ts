import type { SpanRecord } from '../logging/spanContext.js';
/** Wire contracts only. No renderer service or Node dependencies. */
export interface CommandScope {
  source: string;
  conversationId: string;
  senderId?: string;
  verifiedPrivateOwner?: boolean;
  channelKey?: string;
  memoryArchive?: { platform: string; scope: 'group' | 'private'; id: string };
}
export interface WorkflowIndexEntry { name: string; description: string }
export interface WorkflowTools { body: string; commands: CommandDefinition[]; constraints: Record<string, Record<string, unknown>> }
export interface CommandRequest {
  workflow?: string;
  invocationId: string;
  issuedAt: number;
  requestId?: string;
  originRequestId?: string;
  command: string;
  args: Record<string, unknown>;
  traceId?: string;
  spanId?: string;
  boundary?: string;
}
export interface CommandDefinition {
  name: string;
  audience?: 'core' | 'skill' | 'all';
  description: string;
  skill: string[];
  parameters: Record<string, unknown>;
  instructions?: string;
  /** 不写入工具会话操作记录的参数名。参数仍会传给命令执行函数。 */
  omitFromEpisode?: boolean;
  journalExcludedArgs?: readonly string[];
  /** 当前对话图片注入到该参数，模型工具调用不需要自行提供它。 */
  turnImageArgument?: string;
  taskIdArgument?: string;
  executionMode?: 'parallel' | 'sequential';
}
export type CommandTurnKind = 'user' | 'reminder' | 'task' | 'child';
export interface CommandSession {
  recordSpan?(span: SpanRecord): Promise<void>;
  invoke(request: CommandRequest): Promise<unknown>;
  close(): Promise<void>;
  claim(requestId: string, text: string, kind?: CommandTurnKind, replyToRequestId?: string): Promise<CommandClaim>;
  finish(requestId: string, result: unknown): Promise<void>;
  reply(requestId: string, text: string): Promise<void>;
  compact(input: ContextCompaction & { summary: string }): Promise<boolean>;
}
export interface ContextCompaction { revision: number; throughRequestId: string; text: string }
export interface CommandClaim {
  cached?: unknown;
  context?: string;
  compaction?: ContextCompaction;
}
export interface CliBridgeApi {
  recordSpan?(session: string, span: SpanRecord): Promise<void>;
  open(scope: CommandScope): Promise<string | null>;
  invoke(session: string, request: CommandRequest): Promise<unknown>;
  close(session: string): Promise<void>;
  claim(session: string, requestId: string, text: string, kind?: CommandTurnKind, replyToRequestId?: string): Promise<CommandClaim>;
  finish(session: string, requestId: string, result: unknown): Promise<void>;
  reply(session: string, requestId: string, text: string): Promise<void>;
  compact(session: string, input: ContextCompaction & { summary: string }): Promise<boolean>;
}
