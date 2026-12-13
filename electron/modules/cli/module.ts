import { MessageDecisions } from './service/MessageDecisions.js';
import { WorkflowDirectory, registerWorkflowCommands } from './infrastructure/commands/registerWorkflowCommands.js';
import { PiFileAccess } from './infrastructure/PiFileAccess.js';
import path from 'node:path';
import fs from 'node:fs';
import { normalizeShellReadRoots } from '../../dao/globalConfig.js';
import { ToolConversationService } from './service/ToolConversationService.js';
import { JsonToolConversationRepository } from './infrastructure/JsonToolConversationRepository.js';
import { PluginCliGrants } from './infrastructure/PluginCliGrants.js';
import { CallStore } from './infrastructure/CallStore.js';
import { CliService } from './service/CliService.js';
import { registerPiTools } from './infrastructure/commands/registerPiTools.js';
import { registerFileRead, uploadRoot } from './infrastructure/commands/registerFileRead.js';
import { registerConfigCommands } from './infrastructure/commands/registerConfigCommands.js';
import { registerCoreQueryCommands } from './infrastructure/commands/registerCoreQueryCommands.js';
import type { ModelCommandDependencies } from '../modelenv/application/updateModelConfiguration.js';
import type { BackendLogService } from '../logging/BackendLogService.js';

export interface CliModuleDependencies extends ModelCommandDependencies {
  directory: string;
  /** Electron userData，所有文件和 PowerShell 操作都必须排除。 */
  protectedRoot: string;
  log: Pick<BackendLogService, 'lineage'>;
}

const existingDirectories = (paths: string[]): string[] => {
  const next: string[] = [];
  for (const raw of paths) {
    try {
      const directory = fs.realpathSync(raw);
      if (fs.statSync(directory).isDirectory()) next.push(directory);
    } catch { /* 目录已不存在时不再授予读取。 */ }
  }
  return next;
};

const shellReadRootsOf = (settings: unknown): unknown =>
  settings && typeof settings === 'object' ? (settings as { shellReadRoots?: unknown }).shellReadRoots : undefined;

export const createCliModule = ({ directory, protectedRoot, log, ...dependencies }: CliModuleDependencies) => {
  const store = new CallStore(path.join(directory, 'tasks.json'));
  const environment = dependencies.live2dEnvironmentService;
  const grants = new PluginCliGrants(environment);
  const readShellRoots = () => normalizeShellReadRoots(shellReadRootsOf(dependencies.live2dEnvironmentService.root.settings));
  const shellAccess = () => {
    const roots = existingDirectories(readShellRoots());
    const denied = new Set([path.resolve(protectedRoot), ...existingDirectories([protectedRoot])]);
    for (const temp of [uploadRoot, ...existingDirectories([uploadRoot])]) {
      if (roots.some(root => {
        const inside = path.relative(temp, root);
        if (!path.isAbsolute(inside) && inside !== '..' && !inside.startsWith(`..${path.sep}`)) return true;
        const relative = path.relative(root, temp);
        return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
      })) denied.add(temp);
    }
    return { roots, denied: [...denied] };
  };
  const conversations = new ToolConversationService(new JsonToolConversationRepository(path.join(directory, 'conversations')));
  const workflows = new WorkflowDirectory(protectedRoot);
  const decisions = new MessageDecisions(store);
  const cli = new CliService(store, grants, conversations, log, workflows, decisions.capture);
  registerWorkflowCommands(cli, workflows, new PiFileAccess(shellAccess));
  registerPiTools(cli, shellAccess);
  registerFileRead(cli, shellAccess);
  registerConfigCommands(cli, dependencies);
  registerCoreQueryCommands(cli, dependencies, conversations, decisions);
  return { cli, decisions, workflows, dispose: () => store.collect() };
};
