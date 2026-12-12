import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { IpcMain, IpcMainInvokeEvent, WebContents } from 'electron';
import type { CliService } from '../../modules/cli/service/CliService.js';
import type { CommandContext } from '../../modules/cli/service/commandTypes.js';

const scopeSchema = z.object({
  source: z.string().min(1).max(120),
  conversationId: z.string().min(1).max(200),
  verifiedPrivateOwner: z.literal(true).optional(),
  channelKey: z.string().min(1).max(200).optional(),
  // Restored sessions can have obsolete archive metadata. Keep only the room identity.
  memoryArchive: z.object({ platform: z.string().min(1).max(120), scope: z.enum(['group', 'private']), id: z.string().min(1).max(200) }).optional(),
  senderId: z.string().max(120).optional(),
}).strict();

interface BoundSession {
  context: CommandContext;
  sender: WebContents;
}

export const registerCliIpc = ({ ipcMain, cli }: { ipcMain: IpcMain; cli: CliService }): (() => void) => {
  const sessions = new Map<string, BoundSession>();
  const watched = new Set<number>();
  const trusted = (event: IpcMainInvokeEvent): void => {
    const url = new URL(event.senderFrame?.url ?? 'about:blank');
    const dev = process.env.VITE_DEV_SERVER_URL;
    if (url.protocol !== 'app:' && (!dev || url.origin !== new URL(dev).origin)) throw new Error('Untrusted command caller');
  };
  const requireSession = (event: IpcMainInvokeEvent, id: unknown): BoundSession => {
    trusted(event);
    const session = typeof id === 'string' ? sessions.get(id) : undefined;
    if (!session || session.sender !== event.sender) throw new Error('Invalid command session');
    return session;
  };
  ipcMain.handle('cli:open', (event, input: unknown) => {
    trusted(event);
    const scope = scopeSchema.parse(input);
    const local = scope.source === 'local';
    const context: CommandContext = {
      ...scope,
      verifiedPrivateOwner: scope.verifiedPrivateOwner === true,
      principalId: local || (scope.verifiedPrivateOwner && scope.senderId && scope.source.startsWith('plugin:'))
        ? 'local-owner' : JSON.stringify([scope.source, scope.conversationId, scope.senderId ?? '']),
      local,
      owner: local ? 'local' : JSON.stringify([scope.source, scope.conversationId, scope.senderId ?? '']),
    };
    if ([...sessions.values()].filter((item) => item.sender === event.sender).length >= 256) throw new Error('Too many command sessions');
    const id = randomUUID();
    sessions.set(id, { context, sender: event.sender });
    if (!watched.has(event.sender.id)) {
      watched.add(event.sender.id);
      event.sender.once('destroyed', () => {
        watched.delete(event.sender.id);
        for (const [key, session] of sessions) if (session.sender === event.sender) sessions.delete(key);
      });
    }
    return id;
  });
  ipcMain.handle('cli:span', (event, session: unknown, span: unknown) => { requireSession(event, session); cli.recordAgentSpan(span); });
  ipcMain.handle('cli:invoke', (event, session: unknown, request: unknown) => cli.invoke(request, requireSession(event, session).context));
  ipcMain.handle('cli:claim', (event, id: unknown, requestId: unknown, text: unknown) => cli.claim(requireSession(event, id).context, requestId, text));
  ipcMain.handle('cli:finish', (event, id: unknown, requestId: unknown, result: unknown) => {
    cli.finish(requireSession(event, id).context, requestId, result);
  });
  ipcMain.handle('cli:close', (event, id: unknown) => {
    if (typeof id === 'string' && sessions.get(id)?.sender === event.sender) sessions.delete(id);
  });
  ipcMain.handle('cli:reply', (event, id: unknown, requestId: unknown, text: unknown) => cli.reply(requireSession(event, id).context, requestId, text));
  ipcMain.handle('cli:compact', (event, id: unknown, input: unknown) => cli.compact(requireSession(event, id).context, input));
  return () => {
    sessions.clear();
    for (const channel of ['cli:span', 'cli:open', 'cli:invoke', 'cli:close', 'cli:claim', 'cli:finish', 'cli:reply', 'cli:compact']) ipcMain.removeHandler(channel);
  };
};
