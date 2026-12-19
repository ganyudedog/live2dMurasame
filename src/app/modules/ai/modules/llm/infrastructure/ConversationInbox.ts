import { withoutFileNames } from '../domain/fileContent';
import type { FileResult, TurnFile } from '../../../../../../../shared/ai/turnFiles';

export interface ConversationInboxItem {
  readonly replyToRequestId?: string;
  readonly files?: readonly TurnFile[];
  readonly fileResults?: readonly FileResult[];
  /** Original user text before attachment excerpts are appended into `body`. */
  readonly rawBody?: string;
  readonly kind: 'user' | 'task' | 'reminder';
  readonly requestId: string;
  readonly source: string;
  readonly conversationId: string;
  readonly channelKey?: string;
  readonly sender?: { readonly id: string; readonly displayName?: string };
  readonly isOwner: boolean;
  readonly archive?: { readonly platform: string; readonly scope: 'group' | 'private'; readonly id: string };
  readonly body: string;
  readonly images?: readonly string[];
  readonly reportId?: string;
  readonly originRequestId?: string;
  readonly taskId?: string;
  readonly dispatchId?: string;
  readonly status?: string;
  readonly detail?: string;
  readonly reminderId?: string;
}

type InboxEntry = {
  item: ConversationInboxItem;
  run: (item: ConversationInboxItem) => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
};
type InboxLane = { entries: InboxEntry[]; running: boolean; current?: ConversationInboxItem };
const completedLimit = 512;

/** Renderer-owned FIFO for conversation records from every producer. */
export class ConversationInbox {
  private readonly lanes = new Map<string, InboxLane>();
  private readonly accepted = new Map<string, Promise<unknown>>();
  private readonly reports = new Map<string, Promise<unknown>>();
  private readonly completed: { identity: string; reportIdentity?: string }[] = [];

  enqueue<T>(item: ConversationInboxItem, run: (ready: ConversationInboxItem) => Promise<T> | T): Promise<T> {
    const laneKey = JSON.stringify([item.source, item.channelKey ?? '', item.conversationId]);
    const identity = `${laneKey}\u0000${item.requestId}`;
    const reportIdentity = item.reportId ? `${laneKey}\u0000${item.reportId}` : undefined;
    const previous = this.accepted.get(identity) ?? (reportIdentity ? this.reports.get(reportIdentity) : undefined);
    if (previous) return previous as Promise<T>;

    let lane = this.lanes.get(laneKey);
    if (!lane) {
      lane = { entries: [], running: false };
      this.lanes.set(laneKey, lane);
    }

    let resolveEntry!: (value: T) => void;
    let rejectEntry!: (error: unknown) => void;
    const completion = new Promise<T>((resolve, reject) => {
      resolveEntry = resolve;
      rejectEntry = reject;
    });
    this.accepted.set(identity, completion);
    if (reportIdentity) this.reports.set(reportIdentity, completion);
    const rememberCompletion = () => {
      this.completed.push({ identity, reportIdentity });
      if (this.completed.length > completedLimit) {
        const oldest = this.completed.shift()!;
        this.accepted.delete(oldest.identity);
        if (oldest.reportIdentity) this.reports.delete(oldest.reportIdentity);
      }
    };
    const entry: InboxEntry = {
      item,
      run: async ready => run(ready),
      resolve: value => {
        rememberCompletion();
        resolveEntry(value as T);
      },
      reject: error => {
        // Once files have been consumed, a duplicate must not parse or dispatch them again.
        if (entry.item.fileResults?.length) rememberCompletion();
        else {
          this.accepted.delete(identity);
          if (reportIdentity) this.reports.delete(reportIdentity);
        }
        rejectEntry(error);
      },
    };
    lane.entries.push(entry);
    void this.drain(laneKey, lane);
    return completion;
  }

  cancelQueued(item: Pick<ConversationInboxItem, 'source' | 'channelKey' | 'conversationId' | 'requestId'>): boolean {
    const lane = this.lanes.get(JSON.stringify([item.source, item.channelKey ?? '', item.conversationId]));
    const index = lane?.entries.findIndex(entry => entry.item.requestId === item.requestId) ?? -1;
    if (!lane || index < 0) return false;
    const [entry] = lane.entries.splice(index, 1);
    entry.reject(new Error('请求已取消'));
    return true;
  }

  hasConversation(source: string, channelKey: string, conversationId: string): boolean {
    return this.lanes.has(JSON.stringify([source, channelKey, conversationId]));
  }

  pending(): readonly ConversationInboxItem[] {
    return [...this.lanes.values()].flatMap(lane => [
      ...(lane.current ? [lane.current] : []),
      ...lane.entries.map(entry => entry.item),
    ]);
  }

  private async readFiles(entry: InboxEntry, lane: InboxLane) {
    const { files, ...record } = entry.item;
    const reader = typeof window === 'undefined' ? undefined : window.SystemAPI?.readTurnFile;
    const scope = { source: record.source, ...(record.isOwner ? { isOwner: true } : {}) };
    const names = files?.map(file => 'path' in file ? file.path : file.name) ?? [];
    const results: FileResult[] = [];
    for (const file of files ?? []) {
      if ('error' in file) {
        results.push({ text: '', truncated: false, error: file.error });
        continue;
      }
      try {
        if (!reader) throw Error('Missing SystemAPI.readTurnFile');
        const result = await reader(file, scope);
        results.push({ ...result, text: withoutFileNames(result.text, names) });
      } catch { results.push({ text: '', truncated: false, error: 'io' }); }
    }
    const sections = results.map(result => result.error ? `【文件内容】\n读取失败（${result.error}），请告知用户该文件未读成。`
      : `【文件内容】\n${result.text}${result.truncated ? '\n[内容已截断]' : ''}`);
    const rawBody = record.rawBody ?? withoutFileNames(record.body, names);
    const body = [rawBody, ...sections].filter(Boolean).join('\n\n').trimEnd();
    entry.item = { ...record, rawBody, body, fileResults: results };
    lane.current = entry.item;
  }

  private async drain(laneKey: string, lane: InboxLane) {
    if (lane.running) return;
    lane.running = true;
    try {
      while (lane.entries.length) {
        const entry = lane.entries.shift();
        if (!entry) continue;
        lane.current = entry.item;
        try {
          if (entry.item.files?.length) await this.readFiles(entry, lane);
          entry.resolve(await entry.run(entry.item));
        } catch (error) {
          entry.reject(error);
        } finally {
          lane.current = undefined;
        }
      }
    } finally {
      lane.running = false;
      if (!lane.entries.length) this.lanes.delete(laneKey);
    }
  }
}
