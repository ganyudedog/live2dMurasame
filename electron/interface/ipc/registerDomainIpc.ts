import { registerLive2dEnvIpc } from './registerLive2dEnvIpc.js';
import { registerModelenvIpc } from './registerModelenvIpc.js';
import { registerMemoryIpc } from './registerMemoryIpc.js';
import { registerWindowIpc } from './registerWindowIpc.js';
import { registerAsrIpc } from './registerAsrIpc.js';
import { registerPluginIpc } from './registerPluginIpc.js';
import { ipcMain, shell, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';
import { canonicalCommandSource } from '../../../shared/cli/sourceIdentity.js';
import { parseExternalUrl } from '../../infrastructure/system/externalUrl.js';
import { createShellAccess, createTurnFileReader } from '../../infrastructure/system/turnFileReader.js';
import { PluginCliGrants } from '../../modules/cli/infrastructure/PluginCliGrants.js';
import type { Live2dEnvironmentService } from '../../modules/live2denv/application/Live2dEnvironmentService.js';
import type { ModelEnvironmentService } from '../../modules/modelenv/application/ModelEnvironmentService.js';
import type { WindowApplicationService } from '../../modules/window/WindowApplicationService.js';
import type { PluginStorageService } from '../../modules/plugins/PluginStorageService.js';
import type { BackendLogService } from '../../modules/logging/BackendLogService.js';

export interface DomainDependencies {
  live2dEnvironmentService: Live2dEnvironmentService;
  modelEnvironmentService: ModelEnvironmentService;
  windowApplicationService: WindowApplicationService;
  pickModelFile: () => Promise<string | null>;
  pickTtsPath: (kind: string) => Promise<string | null>;
  scheduleAutoLaunchSetting: (enabled: unknown) => void;
  getMainWindow: () => Electron.BrowserWindow | null;
  logService: BackendLogService;
  pluginStorageService: PluginStorageService;
  protectedRoot?: string;
}

const assertTrustedRenderer = (event: IpcMainInvokeEvent): void => {
  const url = new URL(event.senderFrame?.url ?? 'about:blank');
  const dev = process.env.VITE_DEV_SERVER_URL;
  if (url.protocol !== 'app:' && (!dev || url.origin !== new URL(dev).origin)) throw new Error('Untrusted system caller');
};

export const registerDomainIpc = (dependencies: DomainDependencies) => {
  const live2denv = registerLive2dEnvIpc(dependencies);
  const domainDependencies = { ...dependencies, ...live2denv };
  registerModelenvIpc(domainDependencies);
  registerMemoryIpc(domainDependencies);
  registerWindowIpc(dependencies);
  registerPluginIpc(dependencies);
  const asrRuntime = registerAsrIpc({
    live2dEnvironmentService: dependencies.live2dEnvironmentService,
    channelPrefix: 'ddd:live2denv:asr',
    log: dependencies.logService,
  });
  ipcMain.on('ddd:system:renderer-trace', (event: IpcMainEvent, payload: unknown = {}) => {
    const body = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload as Record<string, unknown> : {};
    dependencies.logService.mirrorRenderer(event, body);
  });
  ipcMain.handle('ddd:system:open-external', async (_event, value: unknown) => {
    const url = parseExternalUrl(value);
    if (!url) return false;
    await shell.openExternal(url);
    return true;
  });
  if (dependencies.protectedRoot) {
    const grants = new PluginCliGrants(dependencies.live2dEnvironmentService);
    const readTurnFile = createTurnFileReader({
      access: createShellAccess(dependencies.live2dEnvironmentService, dependencies.protectedRoot),
      isGranted: source => grants.read().some(item => canonicalCommandSource(item) === canonicalCommandSource(source)),
    });
    ipcMain.handle('ddd:system:read-turn-file', (event, payload: unknown) => {
      assertTrustedRenderer(event);
      return readTurnFile(payload);
    });
  }
  return { ...live2denv, asrRuntime };
};
