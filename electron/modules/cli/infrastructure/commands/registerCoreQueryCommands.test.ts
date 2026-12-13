import { MessageDecisions } from '../../service/MessageDecisions.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CallStore } from '../../infrastructure/CallStore.js';
import { CliService } from '../../service/CliService.js';
import type { CommandContext } from '../../service/commandTypes.js';
import { registerCoreQueryCommands } from './registerCoreQueryCommands.js';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));

describe('core memory history command', () => {
  it('uses persisted owner archive markers for the desktop session', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'core-memory-history-'));
    roots.push(root);
    const loadRecentMemoryTurns = vi.fn((_, query) => query.includePersonal
      ? { turns: [{ userText: 'desktop turn' }, { userText: 'marked owner private turn' }] }
      : { turns: [{ userText: 'desktop turn' }] });
    const store = new CallStore(path.join(root, 'calls.json'));
    const cli = new CliService(store);
    registerCoreQueryCommands(cli, {
      live2dEnvironmentService: { snapshot: () => ({ activeModelPath: '/character' }) },
      modelEnvironmentService: { loadRecentMemoryTurns, recallMemoryEpisodes: vi.fn(), getMemory: vi.fn() },
    } as never, { read: vi.fn() } as never, new MessageDecisions(store));
    const context: CommandContext = { source: 'local', conversationId: 'desktop', local: true, owner: 'local' };
    await expect(cli.invoke({ invocationId: 'history', issuedAt: Date.now(), command: 'memory.history', args: {} }, context))
      .resolves.toEqual({ turns: [{ userText: 'desktop turn' }, { userText: 'marked owner private turn' }] });
    expect(loadRecentMemoryTurns).toHaveBeenCalledWith('/character', expect.objectContaining({ includePersonal: true, limit: 10 }));
  });
});
