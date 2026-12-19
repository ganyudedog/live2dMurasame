import { registerSkillCommands } from './infrastructure/commands/registerSkillCommands.js';
import { registerKnowledgeCommands } from './infrastructure/commands/registerKnowledgeCommands.js';
import { MessageDecisions } from './service/MessageDecisions.js';
import { registerWorkflowCommands } from './infrastructure/commands/registerWorkflowCommands.js';
import { SkillDirectory } from './infrastructure/SkillDirectory.js';
import { PiFileAccess } from './infrastructure/PiFileAccess.js';
import path from 'node:path';
import { createShellAccess } from '../../infrastructure/system/turnFileReader.js';
import { ToolConversationService } from './service/ToolConversationService.js';
import { JsonToolConversationRepository } from './infrastructure/JsonToolConversationRepository.js';
import { PluginCliGrants } from './infrastructure/PluginCliGrants.js';
import { CallStore } from './infrastructure/CallStore.js';
import { CliService } from './service/CliService.js';
import { registerPiTools } from './infrastructure/commands/registerPiTools.js';
import { registerConfigCommands } from './infrastructure/commands/registerConfigCommands.js';
import { registerCoreQueryCommands } from './infrastructure/commands/registerCoreQueryCommands.js';
import type { ModelCommandDependencies } from '../modelenv/application/updateModelConfiguration.js';
import type { BackendLogService } from '../logging/BackendLogService.js';

export interface CliModuleDependencies extends ModelCommandDependencies {
  directory: string;
  /** Electron userData，所有文件和 PowerShell 操作都必须排除。 */
  protectedRoot: string;
  onEditorChanged?: () => void;
  log: Pick<BackendLogService, 'lineage'>;
}

export const createCliModule = ({ directory, protectedRoot, log, onEditorChanged, ...dependencies }: CliModuleDependencies) => {
  const store = new CallStore(path.join(directory, 'tasks.json'));
  const environment = dependencies.live2dEnvironmentService;
  const grants = new PluginCliGrants(environment);
  const shellAccess = createShellAccess(environment, protectedRoot);
  const conversations = new ToolConversationService(new JsonToolConversationRepository(path.join(directory, 'conversations')));
  const skillDirectory = new SkillDirectory(protectedRoot, onEditorChanged);
  const decisions = new MessageDecisions(store);
  const cli = new CliService(store, grants, conversations, log, skillDirectory, decisions.capture, onEditorChanged);
  const fileAccess = new PiFileAccess(shellAccess);
  registerWorkflowCommands(cli, skillDirectory, fileAccess);
  registerSkillCommands(cli, skillDirectory);
  registerKnowledgeCommands(cli, skillDirectory, fileAccess);
  registerPiTools(cli, shellAccess);
  registerConfigCommands(cli, dependencies);
  registerCoreQueryCommands(cli, dependencies, conversations, decisions);
  return { cli, decisions, skillDirectory, dispose: () => store.collect() };
};
