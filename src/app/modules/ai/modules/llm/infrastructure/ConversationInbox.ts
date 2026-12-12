export interface ConversationInboxItem {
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
  run: () => Promise<unknown>;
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

  enqueue<T>(item: ConversationInboxItem, run: () => Promise<T> | T): Promise<T> {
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
    const settleFailure = (error: unknown) => {
      if (this.accepted.get(identity) === completion) this.accepted.delete(identity);
      if (reportIdentity && this.reports.get(reportIdentity) === completion) this.reports.delete(reportIdentity);
      rejectEntry(error);
    };
    const settleSuccess = (value: unknown) => {
      // Only completed entries can be evicted. A slow request still owns both keys.
      this.completed.push({ identity, reportIdentity });
      if (this.completed.length > completedLimit) {
        const oldest = this.completed.shift()!;
        this.accepted.delete(oldest.identity);
        if (oldest.reportIdentity) this.reports.delete(oldest.reportIdentity);
      }
      resolveEntry(value as T);
    };
    lane.entries.push({ item, run: async () => run(), resolve: settleSuccess, reject: settleFailure });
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

  private async drain(laneKey: string, lane: InboxLane) {
    if (lane.running) return;
    lane.running = true;
    try {
      while (lane.entries.length) {
        const entry = lane.entries.shift();
        if (!entry) continue;
        lane.current = entry.item;
        try {
          entry.resolve(await entry.run());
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
