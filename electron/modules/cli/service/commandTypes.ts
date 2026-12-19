import type { Observability } from '../../../../shared/logging/spanContext.js';

/**
 * Identity and correlation ids. Command bodies cannot declare the caller.
 *
 * - IPC caller: `source`, `conversationId`, and `senderId` are fields of the `cli:open` payload.
 *   They are not taken from the IPC frame. The transport verifies WebContents ownership: the
 *   session is stored with the opening `event.sender`, and later calls must use that same
 *   WebContents. It also requires the sender frame URL to be `app:` or the configured Vite
 *   dev origin. The payload values themselves are whatever that renderer supplied.
 *   `local` is true when `source` is `local`. `owner` is derived (`local`, or a stable encoding
 *   of source + conversation + sender) and is the authorization scope.
 * - IPC session id: random id returned by `cli:open`. It binds that payload to one WebContents.
 * - invocationId: client idempotency key for one command call. Retries reuse it with the same args.
 * - requestId: tool-workflow id for claim/finish. It is not an invocation and not a task.
 *   A command executed inside a workflow stores that requestId; otherwise it falls back to invocationId.
 */
/** Legacy registration hint, never used to populate runtime mounts. */
export type CommandSkill = string | readonly string[];

export interface CommandContext {
  signal?: AbortSignal;
  onClose?: (cleanup: () => Promise<void>) => void;
  source: string;
  conversationId: string;
  senderId?: string;
  /** Stable task owner resolved by the kernel when the conversation session opens. */
  principalId?: string;
  channelKey?: string;
  verifiedPrivateOwner?: boolean;
  memoryArchive?: { platform: string; scope: 'group' | 'private'; id: string };
  local: boolean;
  owner: string;
  requestId?: string;
  originRequestId?: string;
  workflow?: string;
  /** Only set by the host for the exact archived operation being resumed. */
  approved?: boolean;
  /** 这一次宿主 span。插件的子 span 接在它下面，不能从共享 host 上读取。 */
  trace?: { traceId: string; spanId: string };
  observability?: Observability;
}

export const isOwner = (context: CommandContext) => context.local || context.verifiedPrivateOwner === true;

export interface CommandCatalogEntry {
  name: string;
  audience: 'core' | 'skill' | 'all';
  description: string;
  skill: string[];
  parameters: Record<string, unknown>;
  /** 该技能的操作说明。agent loop 加载技能时读这里。 */
  instructions?: string;
  /** 不写入工具会话操作记录的参数名。参数仍会传给命令执行函数。 */
  omitFromEpisode?: boolean;
  journalExcludedArgs?: readonly string[];
  /** 当前对话图片注入到该参数，模型工具调用不需要自行提供它。 */
  turnImageArgument?: string;
  taskIdArgument?: string;
  executionMode?: 'parallel' | 'sequential';
}

export interface CommandDependency {
  command: string;
  parameter: string;
  requiredParameter: string;
}

export interface CliCommand<TArgs> {
  requires?: CommandDependency;
  requestKey?: (args: Record<string, unknown>) => unknown;
  audience?: 'core' | 'skill' | 'all';
  schema: { parse: (input: unknown) => TArgs };
  description: string;
  skill?: CommandSkill;
  /** 随技能一起交给 agent loop。同一技能的多条说明会合并。 */
  instructions?: string;
  /** 不写入工具会话操作记录的参数名。参数仍会传给命令执行函数。 */
  omitFromEpisode?: boolean;
  journalExcludedArgs?: readonly string[];
  /** 当前对话图片注入到该参数，模型工具调用不需要自行提供它。 */
  turnImageArgument?: string;
  taskIdArgument?: string;
  executionMode?: 'parallel' | 'sequential';
  /** 目录里直接使用的 JSON Schema。运行时插件跨进程登记时无法传递 Zod。 */
  parameters?: Record<string, unknown>;
  localOnly?: boolean;
  /** 仅内置命令可声明：是否允许写入成员工作流（默认 !localOnly && audience !== 'core'；外部插件仅允许显式收紧为 false）。 */
  workflowEligible?: boolean;
  /** 仅内置命令可声明：是否写入 CallStore（tasks.json），默认 true；只读命令可设为 false。 */
  persist?: boolean;
  execute: (args: TArgs, context: CommandContext, invocationId: string) => unknown | Promise<unknown>;
}
