import { acceptInitialReply } from './model';
import { checkOffline } from './offline';
import { workerData, parentPort } from 'node:worker_threads';
import { join } from 'node:path';
import { z } from 'zod';
import * as scenario from 'registered-case';
import { observed } from './observations';
import { CliService } from '../electron/modules/cli/service/CliService';
import { CallStore } from '../electron/modules/cli/infrastructure/CallStore';
import { AiService } from '../src/app/modules/ai/service/AiService';
import { createDefaultConversationExecutor } from '../src/app/modules/plugin/hosts/ai/createConversationExecutor';
import { ConversationScheduler } from '../src/app/modules/plugin/hosts/ai/ConversationScheduler';
import { ReminderRuntime, reminderStorageKey } from '../src/app/modules/ai/modules/reminders/ReminderRuntime';
import { ConversationInbox } from '../src/app/modules/ai/modules/llm/infrastructure/ConversationInbox';

const noop = () => {};
const log = {
  contextRegistry: {
    register: () => ({ dispose: noop, beginTrace: () => ({ record: noop, end: noop, fail: noop }) }),
  },
};
const memory = new Map<string, string>();
const storage = {
  getItem: (key: string) => memory.get(key) ?? null,
  setItem: (key: string, value: string) => memory.set(key, value),
  removeItem: (key: string) => memory.delete(key),
};
Object.assign(globalThis, { localStorage: storage });
const cli = new CliService(new CallStore(join(workerData.dir, 'calls.json')), {
  read: () => ['plugin:sample'],
  write: noop,
});
const scope = {
  source: 'plugin:sample',
  senderId: 'sample-user',
  conversationId: 'room' in scenario.input ? scenario.input.room : 'sample',
  ...(scenario.entry === 'task-report' ? {
    verifiedPrivateOwner: true,
    memoryArchive: { platform: 'sample', scope: 'private' as const, id: 'owner-private-room' },
  } : {}),
  local: false,
  owner: 'sample',
};
const commands = 'commands' in scenario.doubles ? scenario.doubles.commands
  : 'command' in scenario.doubles ? [scenario.doubles.command] : [];
for (const command of commands)
  cli.registerExternal('sample', command.name, {
    audience: command.audience,
    skill: 'sample',
    description: 'Look up a sample ticket',
    schema: z.record(z.string(), z.unknown()),
    execute: (args) => {
      observed.commands.push({ name: command.name, args });
      observed.audiences.push({ name: command.name, audience: command.audience ?? 'skill' });
      return command.result;
    },
  });
async function run() {
  switch (scenario.entry) {
    case 'cli.invoke': {
      const { input } = scenario;
      observed.result = await cli.invoke(
        { invocationId: 'sample-call', issuedAt: Date.now(), command: input.name, args: input.args },
        scope,
      );
      break;
    }
    case 'conversation.turn': {
      const { input, doubles } = scenario;
      const bus = {
        chatConfig: {},
        publishChatRequest: noop,
        publishChatResponse: (r: { displayText: string; status: string }) =>
          observed.responses.push({ text: r.displayText, status: r.status }),
      };
      const llm = {
        notePresenceInteraction: noop,
        ask: async (text: string) => {
          observed.questions.push(text);
          return { ok: true, reply: { display_text: doubles.reply } };
        },
      };
      const tts = { createDispatcher: () => ({ stop: noop, submit: noop, wait: noop, summary: () => ({}) }) };
      const ai = new AiService(bus as never, log as never, llm as never, tts as never, {} as never);
      await ai.processChatRequest({
        id: 'sample-turn',
        source: 'text',
        status: 'pending',
        createdAt: 1,
        text: input.text,
      });
      break;
    }
    case 'channel.turn': {
      const { input, doubles } = scenario;
      Object.assign(globalThis, {
        window: {
          localStorage: storage,
          CliAPI: {
            open: () => 'sample-session',
            close: async () => {},
            reply: async () => {},
            claim: (_id: string, request: string, text: string) => cli.claim(scope, request, text),
            finish: (_id: string, request: string, result: unknown) => cli.finish(scope, request, result),
            invoke: (_id: string, request: unknown) => cli.invoke(request, scope),
          },
        },
      });
      const execute = createDefaultConversationExecutor(
        { globalModelConfig: { apiKey: 'fixture', llmModels: [{ id: 'fixture', efforts: [] }] } } as never,
        log as never,
      );
      const scheduler = new ConversationScheduler(execute);
      let delivered!: () => void;
      const delivery = new Promise<void>(resolve => { delivered = resolve; });
      const channel = scheduler.openChannel({
        source: scope.source,
        deliverReport: async report => { observed.sent.push({ room: report.conversationId, text: report.text }); delivered(); return { accepted: true }; },
        conversationId: 'default-room',
        interaction: { mode: 'queue' },
      });
      try {
        await new Promise<void>((resolve, reject) => {
          channel.onResponse((response) => {
            if (response.status === 'streaming') return;
            if (response.status !== 'done') {
              reject(Error(`Channel ${response.status}`));
              return;
            }
            observed.sent.push({ room: response.conversationId, text: response.text });
            if (doubles.send) { acceptInitialReply(); resolve(); }
            else reject(Error('Channel sender rejected reply'));
          });
          const result = channel.sendText({
            conversationId: input.room,
            text: input.text,
            sender: { id: scope.senderId },
            isOwner: true,
          });
          if (!result.accepted) reject(Error(`Request rejected: ${result.reason}`));
        });
        await delivery;
      } finally {
        scheduler.dispose();
      }
      break;
    }
    case 'task-report': {
      const { input, doubles } = scenario;
      const inbox = new ConversationInbox();
      const memoryApi = {
        loadRecentTurns: async () => ({ turns: [] }),
        recallEpisodes: async () => ({ text: '' }),
        appendConversation: async () => ({ state: {} }),
      };
      Object.assign(globalThis, {
        window: {
          localStorage: storage,
          MemoryAPI: memoryApi,
          CliAPI: {
            open: () => 'sample-session',
            close: async () => {},
            reply: async () => {},
            claim: (_id: string, request: string, text: string) => cli.claim(scope, request, text),
            finish: (_id: string, request: string, result: unknown) => cli.finish(scope, request, result),
            invoke: (_id: string, request: unknown) => cli.invoke(request, scope),
          },
        },
      });
      const execute = createDefaultConversationExecutor(
        { activeModelPath: '/sample-model', globalModelConfig: { apiKey: 'fixture', llmModels: [{ id: 'fixture', efforts: [] }] } } as never,
        log as never,
      );
      const executor = async (...args: Parameters<typeof execute>) => {
        const result = execute(...args);
        observed.inboxRecords.push(...inbox.pending().map(({ kind, requestId, source, channelKey, conversationId, reportId, taskId, status, detail }) => ({
          kind, requestId, source, channelKey, conversationId, reportId, taskId, status, detail,
        })));
        return result;
      };
      const scheduler = new ConversationScheduler(executor, 4, inbox);
      let delivered!: () => void;
      const delivery = new Promise<void>(resolve => { delivered = resolve; });
      const channel = scheduler.openChannel({
        source: scope.source,
        conversationId: input.room,
        interaction: { mode: 'queue' },
        deliverReport: async report => {
          observed.reports.push({ id: report.id, requestId: report.requestId, conversationId: report.conversationId, text: report.text });
          observed.sent.push({ room: report.conversationId, text: report.text });
          delivered();
          return doubles.send ? { accepted: true } : 'pending';
        },
      });
      try {
        await scheduler.deliverReport(scope.source, input.room, {
          id: input.reportId,
          taskId: input.taskId,
          status: 'completed',
          requestId: input.requestId,
          conversationId: input.room,
          text: input.detail,
          sender: { id: scope.senderId },
          isOwner: true,
          memoryArchive: scope.memoryArchive!,
        });
        await delivery;
      } finally {
        scheduler.dispose();
      }
      break;
    }
    case 'reminder.deliver': {
      const { input, doubles } = scenario;
      const channel = { kind: 'channel' as const, source: scope.source, channelId: 'sample', conversationId: input.room };
      const records = () => JSON.parse(storage.getItem(reminderStorageKey) ?? '[]') as Array<{
        id: string; dueAt: number; sentence: string; task?: string; cron?: string; submittedAt?: number; retryAt?: number;
        channel: { conversationId?: string };
      }>;
      const runtime = new ReminderRuntime({
        desktopDeliver: async () => { throw Error('Unexpected desktop delivery'); },
      });
      let resolveNext: (() => void) | undefined;
      const nextSend = () => new Promise<void>((resolve) => { resolveNext = resolve; });
      try {
        runtime.registerChannel('sample', (record) => {
          if (record.channel.kind !== 'channel') throw Error('Unexpected channel');
          if (record.task) {
            if (record.task === input.report.failTask) throw Error('report failed');
            if (record.task !== input.report.task) throw Error('Unexpected report');
            observed.sent.push({ room: record.channel.conversationId, text: input.report.reply });
            resolveNext?.();
            resolveNext = undefined;
            return { sentence: input.report.reply };
          }
          observed.sent.push({ room: record.channel.conversationId, text: record.sentence });
          resolveNext?.();
          resolveNext = undefined;
          return doubles.send;
        });
        const once = nextSend();
        const { id } = runtime.add(Date.now() + input.afterMs, input.text, channel);
        const hiddenAfterSave = observed.sent.length === 0;
        await once;
        await new Promise((resolve) => setImmediate(resolve));
        observed.pendingBeforeAck = records().some((record) => record.id === id && record.submittedAt !== undefined);
        runtime.confirmDelivery(id, doubles.acknowledge, scope.source);
        observed.pendingAfterAck = records().some((record) => record.id === id);
        const countdownReady = nextSend();
        const countdownDue = Date.now() + input.afterMs;
        const countdown = runtime.add({ dueAt: countdownDue, sentence: input.countdown.sentence }, channel);
        await countdownReady;
        const storedSentence = records().find((record) => record.id === countdown.id)?.sentence ?? '';
        runtime.confirmDelivery(countdown.id, true, scope.source);
        runtime.add({ id: 'report-fail', dueAt: Date.now() + input.afterMs, task: input.report.failTask }, channel);
        const failStarted = Date.now();
        let failed = records().find((record) => record.id === 'report-fail');
        while (failed?.retryAt === undefined) {
          if (Date.now() - failStarted > 1000) throw Error('Failed report was delivered or not retained');
          await new Promise((resolve) => setTimeout(resolve, 10));
          failed = records().find((record) => record.id === 'report-fail');
        }
        const reportReady = nextSend();
        const report = runtime.add({ dueAt: Date.now() + input.afterMs, task: input.report.task }, channel);
        await reportReady;
        await new Promise((resolve) => setImmediate(resolve));
        runtime.confirmDelivery(report.id, true, scope.source);
        const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        const laterParts = new Intl.DateTimeFormat('en-US', {
          timeZone: zone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit',
        }).formatToParts(Date.now() + 30 * 60_000);
        const part = (type: string) => Number(laterParts.find((item) => item.type === type)?.value);
        const recurring = runtime.add({
          schedule: { frequency: 'daily', hour: part('hour'), minute: part('minute') },
          sentence: input.recurring.sentence,
        }, channel);
        const saved = records().find((record) => record.id === recurring.id);
        observed.result = {
          hiddenAfterSave,
          countdown: { storedSentence },
          failedReport: { task: failed?.task, pending: failed?.submittedAt === undefined },
          recurring: { sentence: saved?.sentence, dueAt: saved?.dueAt, cron: saved?.cron, room: saved?.channel.conversationId },
        };
      } finally {
        runtime.dispose();
      }
      break;
    }
    default:
      throw Error('Unsupported case entry');
  }
  checkOffline();
  let failure: string | undefined;
  try {
    if ((await scenario.accept(observed)) === false) throw Error('returned false');
  } catch (error) {
    failure = String(error);
  }
  checkOffline();
  return { ...observed, acceptance: failure ?? null };
}
run().then(
  (output) => parentPort!.postMessage({ output }),
  (error) => parentPort!.postMessage({ error: String(error.stack ?? error) }),
);
