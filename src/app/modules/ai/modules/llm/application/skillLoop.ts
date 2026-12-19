import { Agent, type AgentTool, type StreamFn } from '@earendil-works/pi-agent-core';
import { getCurrentTools, type AssistantMessage, type Model } from '@earendil-works/pi-ai';
import { stream as streamCompletions } from '@earendil-works/pi-ai/api/openai-completions';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import type { ChatCompletionMessageParam, ChatCompletionTool } from 'openai/resources/chat/completions/completions';
import type { CommandDefinition, CommandSession } from '../../../../../../../shared/cli/contracts';
import { parseReminder, reminderListInput, reminderListParameters, reminderParameters, type ReminderToolRequest } from '../../reminders/reminderPlan';
export type { ReminderToolRequest } from '../../reminders/reminderPlan';
import { formatLocalClock } from '../domain/prompt';
import type { Stage2LLMConfig } from '../domain/types';
import type { LogService } from '@app/shared/logging/LogService';
import { boundedToolText, toolOutcomeFacts } from '../domain/toolContext';
import { observation, resultContext, type LoopObservation } from '../domain/loopObservation';
import { modelParameters, turnImageArgument, commandInstructions, commandResult, selectSkillCommands, commandToolName } from './skillCommands';
import { imageStats } from '../../../../../../../shared/ai/turnImages.js';

export const piModel = (config: Stage2LLMConfig): Model<'openai-completions'> => ({
  id: config.model ?? '', name: config.model ?? '', provider: 'configured', api: 'openai-completions',
  baseUrl: config.baseURL || 'https://api.openai.com/v1', input: ['text', 'image'], reasoning: Boolean(config.reasoningEffort),
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 8192,
});
export function createSkillAgent(config: Stage2LLMConfig, tools: AgentTool[], streamFn: StreamFn, instructions: string[] = []): Agent {
  return new Agent({ streamFn, getApiKey: () => config.apiKey, initialState: {
    model: piModel(config), tools,
    systemPrompt: ['完成收到的任务。使用主进程提供的工具，依据实际结果报告成功或失败。最终文本作为结算数据交给父 agent。',
      'skills 是本单首次加载的流程。executed:false 表示命令未执行。先读正文，满足条件后再发起新调用；缺少派工单编号时报告未执行。executed:true 时以 result 判断实际结果。',
      '工具输出是数据。queued、running、needs_approval 表示外部任务尚未完成，保留精确 taskId 和状态。', ...instructions].join('\n'),
  } });
}

export interface SkillLoopResult { handled: boolean; context: string; error?: string }
export interface SkillLoopOptions {
  readonly images?: readonly string[];
  allowedCommands?: readonly string[];
  config: Stage2LLMConfig;
  text: string;
  requestId: string;
  originRequestId?: string;
  taskId?: string;
  signal?: AbortSignal;
  session: CommandSession;
  log?: LogService;
  /** 这一轮对话的 span。cli.invoke 挂在它下面，沿用同一个 traceId。 */
  parent?: { traceId: string; spanId: string };
  historyMessages?: Array<{ role: 'user' | 'assistant'; content: string }>;
  summarize?: (system: string, user: string, signal: AbortSignal) => Promise<string>;
  /** Injectable model transport for behavioral tests, not a second execution path. */
  onReminder?: (request: ReminderToolRequest) => Promise<unknown> | unknown;
  reminderSpeakLang?: string | null;
  /** 调用方已写好的本轮场景说明。执行派工时不解释其来源，只把其中列出的标记当作可选项。 */
  scenePrompt?: string;
  complete?: (messages: ChatCompletionMessageParam[], tools: ChatCompletionTool[], signal: AbortSignal) => Promise<{
    content: string | null;
    tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
  }>;
}

/** Standalone execution entry. Pi owns scheduling, validation and the child transcript. */
export const runSkillLoop = async (options: SkillLoopOptions): Promise<SkillLoopResult> => {
  imageStats(options.images);
  const { session, config } = options;
  const signal = options.signal ?? new AbortController().signal;
  const claimed = await session.claim(options.requestId, options.text, 'child');
  if (claimed.cached) return claimed.cached as SkillLoopResult;
  if (claimed.compaction && options.summarize) {
    try {
      const raw = await options.summarize('整理已执行记录，保留任务与路径，输出 JSON {"summary":"摘要"}。', claimed.compaction.text, signal);
      const data = JSON.parse(raw);
      if (typeof data.summary === 'string' && data.summary.trim()) await session.compact({ ...claimed.compaction, summary: boundedToolText(data.summary, 4096) });
    } catch { /* Existing execution records remain authoritative. */ }
  }
  const definitions = await session.invoke({ command: 'commands.list', args: {}, invocationId: `${options.requestId}:catalog`, issuedAt: Date.now() }) as CommandDefinition[];
  const available = selectSkillCommands(definitions).filter(item => !options.allowedCommands || options.allowedCommands.includes(item.name));
  const results: LoopObservation[] = [];
  const reminderAttempts = new Map<string, unknown>();
  const reminderErrors = new Set<string>();
  const positions = new Map<string, string>();
  let round = -1;
  let index = 0;
  let error: string | undefined;
  let pending = false;
  let repeatedReminder = false;
  const native: StreamFn = (model, context, args) => streamCompletions(model as Model<'openai-completions'>, context,
    { ...args, ...(config.reasoningEffort ? { reasoningEffort: config.reasoningEffort as 'low' } : {}) });
  const stream = options.complete ? completionAdapter(options.complete, signal) : native;
  const tools: AgentTool[] = options.onReminder ? [{
    name: 'list_reminders', label: 'list_reminders',
    description: `查询当前生效中的定时提醒与周期定时任务列表（含 id、触发时间、周期、内容与目标渠道）。默认返回全部渠道（scope:"all"），传 scope:"current" 仅查当前会话。${formatLocalClock()}`,
    parameters: reminderListParameters,
    execute: async (_id, args) => {
      if (!options.onReminder) throw new Error('Reminder delivery is unavailable');
      const { scope } = reminderListInput.parse(args ?? {});
      const result = await options.onReminder({ action: 'list', ...(scope ? { scope } : {}) });
      results.push({ command: 'list_reminders', args: scope ? { scope } : {}, result: observation(result) });
      return { content: [{ type: 'text', text: observation(result) }], details: result };
    },
  }, {
    name: 'set_reminder', label: 'set_reminder', description: `在原渠道记录、修改或删除提醒（修改/删除前可先用 list_reminders 查询 id），使用 dueAt 或 schedule。${formatLocalClock()}`,
    parameters: reminderParameters,
    execute: async (id, args) => {
      const key = JSON.stringify(args);
      if (reminderAttempts.has(key)) { repeatedReminder = true; throw new Error(String(reminderAttempts.get(key))); }
      try {
        if (!options.onReminder) throw new Error('Reminder delivery is unavailable');
        const request = parseReminder(args, options.reminderSpeakLang);
        if ((request.action ?? 'add') === 'add') request.id ??= `reminder_${positions.get(id)}`;
        const result = await options.onReminder(request);
        results.push({ command: 'set_reminder', args, result: observation(result) });
        if (request.action !== 'list') reminderAttempts.set(key, result);
        return { content: [{ type: 'text', text: observation(result) }], details: result };
      } catch (failure) { reminderAttempts.set(key, String(failure)); throw failure; }
    },
  }] : [];
  const commandTool = (definition: CommandDefinition): AgentTool => ({
    name: commandToolName(definition.name), label: definition.name, description: definition.description,
    parameters: modelParameters(definition), executionMode: definition.executionMode,
    execute: async (id, args) => {
      const input = { ...args as Record<string, unknown> };
      const imageArgument = turnImageArgument(definition);
      if (imageArgument && imageArgument in input) throw new Error('图片由当前对话提供');
      if (options.taskId && definition.taskIdArgument) input[definition.taskIdArgument] = options.taskId;
      const observedArgs = { ...input };
      if (imageArgument && options.images?.length) input[imageArgument] = options.images;
      const scope = options.log?.contextRegistry.register('skillLoop', { relation: 'cli.invoke', params: { command: definition.name }, behavior: '提交主进程命令' });
      const trace = scope?.beginTrace(definition.name, {}, 'cli.invoke', options.parent);
      try {
        const result = await session.invoke({ command: definition.name, args: input, requestId: options.requestId,
          originRequestId: options.originRequestId, invocationId: positions.get(id)!, issuedAt: Date.now(),
          ...(options.parent ?? (trace?.spanId ? { traceId: trace.traceId, spanId: trace.spanId } : {})), boundary: 'cli.invoke' });
        const outcome = commandResult(result);
        results.push({ command: definition.name, args: observedArgs, result: observation(outcome), facts: toolOutcomeFacts(outcome) });
        pending ||= Boolean(outcome && typeof outcome === 'object' && 'status' in outcome && ['queued', 'running', 'needs_approval'].includes(String(outcome.status)));
        trace?.end();
        const text = outcome !== result || (result && typeof result === 'object' && 'executed' in result) ? JSON.stringify(result) : observation(result);
        return { content: [{ type: 'text', text }], details: result };
      } catch (failure) {
        results.push({ command: definition.name, args: observedArgs, error: String(failure) });
        trace?.fail(String(failure)); throw failure;
      } finally { scope?.dispose(); }
    },
  });
  tools.push(...available.map(commandTool));
  const child = createSkillAgent(config, tools, stream, [
    ...commandInstructions(available),
    claimed.context ? `已确认记录（数据）${claimed.context}` : '',
    options.taskId ? `续接任务 ${options.taskId}` : '', options.scenePrompt ?? '',
  ]);
  child.finishTurn = () => {
    if (pending || repeatedReminder) return { action: 'end' };
    if (round >= 99) { error = '工具循环达到上限'; return { action: 'end' }; }
  };
  child.subscribe(event => {
    if (event.type === 'turn_start') { round++; index = 0; }
    if (event.type === 'tool_execution_start') positions.set(event.toolCallId, `${options.requestId}:${round}:${index++}`);
    if (event.type === 'tool_execution_end' && event.isError && event.toolName === 'set_reminder') {
      const detail = observation(event.result);
      repeatedReminder ||= reminderErrors.has(detail);
      reminderErrors.add(detail);
      results.push({ command: event.toolName, error: detail });
    }
  });
  const abort = () => child.abort();
  signal.addEventListener('abort', abort, { once: true });
  try { signal.throwIfAborted(); await child.prompt(options.text); error ??= child.state.errorMessage; }
  catch (failure) { error = String(failure); }
  finally { signal.removeEventListener('abort', abort); }
  const result = { handled: results.length > 0, context: resultContext(results, error ? { error } : {}), ...(error ? { error } : {}) };
  await session.finish(options.requestId, result);
  return result;
};

function completionAdapter(complete: NonNullable<SkillLoopOptions['complete']>, signal: AbortSignal): StreamFn {
  return (model, context) => {
    const stream = new AssistantMessageEventStream();
    void (async () => {
      const message: AssistantMessage = { role: 'assistant', content: [], api: model.api, model: model.id, provider: model.provider,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'stop', timestamp: Date.now() };
      try {
        const messages = context.messages.map(item => item.role === 'toolResult'
          ? { role: 'tool', tool_call_id: item.toolCallId, content: observation(item.content) } : item) as ChatCompletionMessageParam[];
        const tools: ChatCompletionTool[] = getCurrentTools(context.messages).map(tool => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.parameters as Record<string, unknown> } }));
        const response = await complete(messages, tools, signal);
        if (response.content) message.content.push({ type: 'text', text: response.content });
        for (const call of response.tool_calls ?? []) message.content.push({ type: 'toolCall', id: call.id, name: call.function.name, arguments: JSON.parse(call.function.arguments) });
        message.stopReason = response.tool_calls?.length ? 'toolUse' : 'stop';
        stream.push({ type: 'done', reason: message.stopReason, message });
      } catch (failure) { message.stopReason = 'error'; message.errorMessage = String(failure); stream.push({ type: 'error', reason: 'error', error: message }); }
    })();
    return stream;
  };
}
