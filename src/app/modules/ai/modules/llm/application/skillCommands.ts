import type { CommandDefinition } from '../../../../../../../shared/cli/contracts';

const builtinSkillInstructions: Record<string, string> = {
  settings: '先 config.get 读取目标配置与 revision，再提交最小 patch；不要修改凭据。明确目标模型；冲突时重新读取。保存成功不代表外部服务预热成功。',
  development: '使用文件工具和 powershell 查询实际路径。shellReadRoots 限制文件与 PowerShell 的操作范围，不授予插件工作目录权限。路径访问被拒绝时说明原因。执行插件任务时加载对应技能，由插件登记和管理工作目录。',
  knowledge: '查询或维护个人知识库时先用 kb.search / kb.get 核对现有条目；不要用公网搜索替代已收录的个人知识。更新条目时先读原文再整份替换；scope.channels 留空 [] 仅主人可见，["current"] 绑定当前来源与会话，其他会话需带来源前缀（<source>:<conversationId>），["*"] 对所有已授权渠道开放。',
};
// Executor-owned turn inputs are declared by the command. Only model-authored arguments enter tool history.
export function turnImageArgument(definition: CommandDefinition): string | undefined {
  const argument = definition.turnImageArgument?.trim();
  if (!argument) return undefined;
  const properties = definition.parameters.properties;
  return properties && typeof properties === 'object' && Object.hasOwn(properties, argument) ? argument : undefined;
}
export function modelParameters(definition: CommandDefinition) {
  const schema = definition.parameters;
  const argument = turnImageArgument(definition);
  const properties = schema.properties as Record<string, unknown> | undefined;
  if (!properties || !argument) return schema;
  const { [argument]: _turnInput, ...visible } = properties;
  return { ...schema, properties: visible, ...(Array.isArray(schema.required) ? { required: schema.required.filter(name => name !== argument) } : {}) };
}
export function commandInstructions(commands: CommandDefinition[]): string[] {
  const instructions = new Set<string>();
  for (const command of commands) {
    if (command.name.startsWith('config.')) instructions.add(builtinSkillInstructions.settings);
    if (command.name.startsWith('pi.')) instructions.add(builtinSkillInstructions.development);
    if (command.name.startsWith('kb.')) instructions.add(builtinSkillInstructions.knowledge);
    if (command.instructions?.trim()) instructions.add(command.instructions.trim());
  }
  return [...instructions];
}

export function commandResult(value: unknown) {
  return value && typeof value === 'object' && 'executed' in value && value.executed === true
    && 'skills' in value && Array.isArray(value.skills) && 'result' in value ? value.result : value;
}

export const selectSkillCommands = (catalog: CommandDefinition[]) => catalog.filter(item => item.audience !== 'core');
export const commandToolName = (name: string) => name.startsWith('pi.') ? name.slice(3) : name.replaceAll('.', '_');
