import { createHash } from 'node:crypto';
import { z } from 'zod';
import { commandSourceIdentities } from '../../../../shared/cli/sourceIdentity.js';
import type { CommandContext } from '../service/commandTypes.js';
import fs from 'node:fs';
import path from 'node:path';
import type { CommandTurnKind } from '../../../../shared/cli/contracts.js';

export interface CallRecord {
  requestId?: string;
  skills?: { name: string; body: string }[];
  kind?: CommandTurnKind;
  replyToRequestId?: string;
  decisionKeys?: string[];
  visibleDecisions?: string[];
  hash: string;
  state: 'reserved' | 'done' | 'failed' | 'not-executed';
  issuedAt: number;
  result?: unknown;
  error?: string;
}

export interface CliLedger {
  version: 1;
  calls: Record<string, CallRecord>;
}

const DEFAULT_MAX_BYTES = 512 * 1024;
const COLLECT_TTL_MS = 24 * 60 * 60 * 1000;

const emptyLedger = (): CliLedger => ({
  version: 1,
  calls: {},
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const isLedger = (value: unknown): value is CliLedger => {
  if (!isRecord(value) || value.version !== 1) return false;
  return isRecord(value.calls);
};

/** Small single-writer ledger. Atomic replacement; corrupt data fails closed. */
export class CallStore {
  readonly file: string;
  readonly maxBytes: number;
  data: CliLedger;

  constructor(file: string, maxBytes = DEFAULT_MAX_BYTES) {
    this.file = file;
    this.maxBytes = maxBytes;
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!isLedger(parsed)) throw new Error('Invalid CLI ledger');
      this.data = { version: 1, calls: parsed.calls };
    } catch (error: unknown) {
      const missing = error instanceof Error && 'code' in error && error.code === 'ENOENT';
      if (!missing) throw error;
      this.data = emptyLedger();
    }
  }

  workflowKey(context: CommandContext, requestId: unknown): string {
    const id = z.string().min(1).max(200).parse(requestId);
    const keys = commandSourceIdentities(context.source).map(source =>
      `workflow:${createHash('sha256').update(JSON.stringify([source, context.conversationId, context.senderId ?? '', id])).digest('hex')}`);
    return keys.find(key => this.data.calls[key]) ?? keys[0];
  }

  /**
   * Compact ledger by byte size only (no time-based expiry, no cross-invocationId dedup):
   * Tier 1: non-workflow terminal calls (done / failed / not-executed, including skill receipts), oldest first.
   * Tier 2: completed non-active workflow records without pending decision links, oldest first.
   * Reserved records and decisionKeys targets are always preserved.
   * Uses exact per-entry UTF-8 byte accounting to avoid O(N^2) repeated JSON.stringify.
   */
  compact(): string {
    const serialized = JSON.stringify(this.data);
    let totalBytes = Buffer.byteLength(serialized);
    if (totalBytes <= this.maxBytes) return serialized;

    const protectedKeys = new Set<string>();
    for (const call of Object.values(this.data.calls)) {
      for (const decisionKey of call.decisionKeys ?? []) protectedKeys.add(decisionKey);
    }

    const candidates: Array<{ key: string; tier: number; issuedAt: number }> = [];
    for (const [key, call] of Object.entries(this.data.calls)) {
      if (call.state === 'reserved' || protectedKeys.has(key)) continue;
      if (key.startsWith('workflow:')) {
        if (call.decisionKeys?.length) continue;
        candidates.push({ key, tier: 2, issuedAt: call.issuedAt });
      } else {
        candidates.push({ key, tier: 1, issuedAt: call.issuedAt });
      }
    }
    candidates.sort((a, b) => a.tier - b.tier || a.issuedAt - b.issuedAt);

    let remaining = Object.keys(this.data.calls).length;
    for (const candidate of candidates) {
      if (totalBytes <= this.maxBytes) break;
      const call = this.data.calls[candidate.key];
      if (!call) continue;
      // Exact JSON property byte contribution: "key":value plus comma separator (if not the sole remaining key).
      const entryBytes = Buffer.byteLength(JSON.stringify(candidate.key)) + 1 + Buffer.byteLength(JSON.stringify(call)) + (remaining > 1 ? 1 : 0);
      delete this.data.calls[candidate.key];
      remaining -= 1;
      totalBytes -= entryBytes;
    }

    return JSON.stringify(this.data);
  }

  private write(serialized: string): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.tmp`;
    fs.writeFileSync(temp, serialized, { mode: 0o600 });
    fs.renameSync(temp, this.file);
  }

  save(): void {
    this.write(this.compact());
  }

  collect(now = Date.now()): void {
    for (const [key, call] of Object.entries(this.data.calls)) {
      if (now - call.issuedAt > COLLECT_TTL_MS) delete this.data.calls[key];
    }
    this.save();
  }
}
