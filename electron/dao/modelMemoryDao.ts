import fs from 'node:fs';
import path from 'node:path';
import { readTextFile as readText, readJsonFile, writeTextFile as atomicWrite, writeJsonFile as writeJson } from '../utils/file.js';
import { getModelConfigDirFor, getLegacyModelMemoryFilePathsFor } from './configDao.js';
import {
  acceptRelationshipProposals,
  applyManualAdjustment,
  composeRelationshipCore,
  evaluateRelationshipGrowth,
  isMeaningfulDesktopExchange,
  migrateRelationship,
  normalizeStoredRelationship,
  recordInteractionDay,
  toPublicRelationship,
  type StoredRelationship,
} from '../modules/modelenv/domain/relationship.js';
import { extractRelationship } from '../../shared/memory/relationship.js';

const DEFAULT_CORE = '# 核心记忆\n\n';
const APP_TIME_ZONE = 'Asia/Shanghai';
const DEFAULT_STATE = {
  version: 1,
  conversationCount: 0,
  lastConversationAt: 0,
  lastConsolidatedCount: 0,
  lastDecayDate: '',
  legacyMigratedAt: 0,
  entries: {},
};
const MAX_CORE_BYTES = 30 * 1024;
const MAX_CORE_LINES = 2000;
const MAX_EPISODE_BYTES = 512 * 1024;
const EPISODE_RETENTION_DAYS = 7;
const MAX_EPISODE_RECALL_CHARS = 12000;
const MAX_ACTION_CHAT_BYTES = 1024 * 1024;
const MAX_PENDING_CONVERSATIONS = 12;
const MAX_PENDING_TEXT_CHARS = 24000;
const EPISODE_DATE = /^\d{4}-\d{2}-\d{2}$/;

interface JsonRecord { [key: string]: unknown }

const isRecord = (value: unknown): value is JsonRecord =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const asObject = (value: unknown): JsonRecord => isRecord(value) ? value : {};

const finiteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

interface MemoryState {
  version: number;
  conversationCount: number;
  lastConversationAt: number;
  lastConsolidatedCount: number;
  lastDecayDate: string;
  legacyMigratedAt: number;
  entries: JsonRecord;
  [key: string]: unknown;
}

interface MemoryPaths {
  memoryDir: string;
  corePath: string;
  statePath: string;
  episodesDir: string;
  actionCatalogChatPath: string;
}

interface ArchivePaths {
  episodesDir: string;
  statePath: string;
  corePath?: string;
  actionCatalogChatPath?: string;
  memoryDir?: string;
}

interface MemoryArchive {
  platform: string;
  id: string;
  scope: string;
}

const asState = (value: unknown, fallback: MemoryState = DEFAULT_STATE as MemoryState): MemoryState => {
  const { ownerSenderId, ...stored } = asObject(value);
  // Preserve legacy room markers until the next normal save.
  if (stored.isOwner === undefined && typeof ownerSenderId === 'string' && ownerSenderId) stored.isOwner = true;
  return { ...fallback, ...stored } as MemoryState;
};

const safeDate = (value: unknown): string => {
  const date = new Date(finiteNumber(value) ? value : Date.now());
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: APP_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes): string => parts.find((part) => part.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
};
const dateDayNumber = (date: unknown): number => {
  const match = String(date ?? '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return NaN;
  return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) / 86400000;
};
const episodeAgeDays = (date: unknown, now: number = Date.now()): number => {
  const age = dateDayNumber(safeDate(now)) - dateDayNumber(date);
  return Number.isFinite(age) ? Math.max(0, Math.floor(age)) : Infinity;
};
const readJson = (filePath: string, fallback: JsonRecord = {}): JsonRecord =>
  asObject(readJsonFile(filePath, fallback));
const coreLineCount = (content: unknown): number => {
  const trimmed = String(content ?? '').trimEnd();
  return trimmed ? trimmed.split(/\r?\n/).length : 0;
};
const normalizeCore = (content: unknown): string => {
  const value = String(content ?? '').trim();
  return value ? `${value}\n` : DEFAULT_CORE;
};
const assertCoreLimits = (content: string): void => {
  if (Buffer.byteLength(content, 'utf8') > MAX_CORE_BYTES) throw new Error('核心记忆不能超过 30 KB');
  if (coreLineCount(content) > MAX_CORE_LINES) throw new Error('核心记忆不能超过 2000 行');
};
const fitCoreToLimits = (content: unknown): string => {
  const lines = normalizeCore(content).trimEnd().split(/\r?\n/).slice(0, MAX_CORE_LINES);
  while (lines.length > 1 && Buffer.byteLength(`${lines.join('\n')}\n`, 'utf8') > MAX_CORE_BYTES) lines.pop();
  const fitted = normalizeCore(lines.join('\n'));
  return Buffer.byteLength(fitted, 'utf8') <= MAX_CORE_BYTES ? fitted : DEFAULT_CORE;
};

const pathsFor = (modelPath: string): MemoryPaths => {
  const memoryDir = path.join(getModelConfigDirFor(modelPath), 'memory');
  const episodesDir = path.join(memoryDir, 'episodes');
  return {
    memoryDir,
    corePath: path.join(memoryDir, 'MEMORY.md'),
    statePath: path.join(memoryDir, 'state.json'),
    episodesDir,
    actionCatalogChatPath: path.join(memoryDir, 'action-catalog-chat.md'),
  };
};

const ensureMemoryFiles = (modelPath: string): MemoryPaths => {
  const paths = pathsFor(modelPath);
  fs.mkdirSync(paths.episodesDir, { recursive: true });
  if (!fs.existsSync(paths.corePath)) atomicWrite(paths.corePath, DEFAULT_CORE);
  else {
    const currentCore = readText(paths.corePath, DEFAULT_CORE);
    const fittedCore = fitCoreToLimits(currentCore);
    if (fittedCore !== currentCore) atomicWrite(paths.corePath, fittedCore);
  }
  if (!fs.existsSync(paths.statePath)) writeJson(paths.statePath, DEFAULT_STATE);
  if (!fs.existsSync(paths.actionCatalogChatPath)) atomicWrite(paths.actionCatalogChatPath, '# 动作表配置对话\n\n');
  return paths;
};

// External archives share episode parsing/ranking but never desktop core-memory cursors.
const archiveOf = (value: unknown): MemoryArchive | null => {
  if (value == null) return null;
  const source = asObject(value);
  const segment = (item: unknown): item is string => typeof item === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(item)
    && !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(item);
  if (!segment(source.platform) || !segment(source.id) || (source.scope !== 'group' && source.scope !== 'private')) {
    throw new Error('Invalid memory archive identity');
  }
  return {
    platform: source.platform,
    id: source.id,
    scope: source.scope,
  };
};

const ensureEpisodeArchive = (modelPath: string, archive: unknown): MemoryPaths | ArchivePaths => {
  const identity = archiveOf(archive);
  if (!identity) return ensureMemoryFiles(modelPath);
  const episodesDir = path.join(pathsFor(modelPath).episodesDir, identity.platform.toLowerCase(), identity.scope, identity.id);
  fs.mkdirSync(episodesDir, { recursive: true });
  return { episodesDir, statePath: path.join(episodesDir, 'state.json') };
};

export interface ArchivedDecision {
  id: string;
  source: string;
  pluginId?: string;
  workflow?: string;
  command: string;
  args: Record<string, unknown>;
  originRequestId: string;
  requestId: string;
  status: 'pending' | 'approved' | 'rejected';
  decidedByRequestId?: string;
}

interface EpisodeInput {
  decisions?: ArchivedDecision[];
  toolContext?: unknown;
  requestId?: unknown;
  userText?: unknown;
  assistantText?: unknown;
  sender?: unknown;
  conversationId?: unknown;
  at?: unknown;
  receivedAt?: unknown;
  completedAt?: unknown;
  origin?: unknown;
  conversationCount?: number;
}

const toEpisodeBlock = ({ decisions, userText, assistantText, sender, conversationId, toolContext, requestId, origin, receivedAt, completedAt, at = Date.now(), conversationCount = 0 }: EpisodeInput) => {
  const date = safeDate(at);
  const time = new Date(at as number).toLocaleTimeString('zh-CN', {
    timeZone: APP_TIME_ZONE, hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const senderRecord = isRecord(sender) ? sender : undefined;
  const metadata = JSON.stringify({
    sender: typeof senderRecord?.id === 'string' ? { id: senderRecord.id } : undefined,
    decisions, conversationId, occurredAt: at, receivedAt, completedAt, origin: archiveOf(origin) ?? undefined,
    requestId: typeof requestId === 'string' ? requestId : undefined,
  }).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e');
  const quote = (text: unknown): string => String(text ?? '').trim().split(/\r?\n/).map((line) => `> ${line}`).join('\n');
  return { date, block: `\n<!-- conversation-count:${conversationCount} -->\n### ${time}\n<!-- turn-meta:${metadata} -->\n\n**用户**\n${quote(userText)}\n\n**角色**\n${quote(assistantText)}\n${typeof toolContext === 'string' && toolContext ? `\n**工具执行（数据）**\n${quote(toolContext)}\n` : ''}` };
};

const deriveEpisodeAgeBand = (date: unknown, now = Date.now()): 1 | 3 | 5 | 7 | null => {
  const ageDays = episodeAgeDays(date, now);
  if (ageDays <= 1) return 1;
  if (ageDays <= 3) return 3;
  if (ageDays <= 5) return 5;
  if (ageDays <= EPISODE_RETENTION_DAYS) return 7;
  return null;
};

const listEpisodeDates = (paths: { episodesDir: string }): string[] => fs.readdirSync(paths.episodesDir, { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith('.md') && EPISODE_DATE.test(path.basename(entry.name, '.md')))
  .map((entry) => path.basename(entry.name, '.md'))
  .sort();

const conversationCounts = (content: unknown): number[] => [...String(content ?? '').matchAll(/<!-- conversation-count:(\d+) -->/g)]
  .map((match) => Number(match[1])).filter(Number.isInteger);

const pruneExpiredEpisodes = (paths: { episodesDir: string }, now = Date.now(), state: MemoryState | null = null): number => {
  let maxDeletedConversationCount = 0;
  for (const date of listEpisodeDates(paths)) {
    if (episodeAgeDays(date, now) <= EPISODE_RETENTION_DAYS) continue;
    const episodePath = path.join(paths.episodesDir, `${date}.md`);
    const content = readText(episodePath);
    maxDeletedConversationCount = Math.max(maxDeletedConversationCount, ...conversationCounts(content), 0);
    try { fs.unlinkSync(episodePath); } catch { /* best effort cleanup */ }
  }
  if (state && maxDeletedConversationCount > (state.lastConsolidatedCount ?? 0)) {
    state.lastConsolidatedCount = Math.min(state.conversationCount, maxDeletedConversationCount);
  }
  return maxDeletedConversationCount;
};

const readState = (filePath: string): MemoryState => asState(readJson(filePath, DEFAULT_STATE as unknown as JsonRecord));

const migrateLegacyMemory = (modelPath: string, paths: MemoryPaths): MemoryState => {
  const state = readState(paths.statePath);
  if (state.legacyMigratedAt || fs.readFileSync(paths.corePath, 'utf8') !== DEFAULT_CORE) return state;
  const legacyPaths = getLegacyModelMemoryFilePathsFor(modelPath);
  // 新格式已经写入过会话时，不能用空的旧 JSON 默认值覆盖它的游标。
  if (state.conversationCount > 0) {
    const migratedState = { ...state, legacyMigratedAt: Date.now() };
    writeJson(paths.statePath, migratedState);
    return migratedState;
  }
  const hasLegacy = [legacyPaths.recentPath, legacyPaths.summaryPath, legacyPaths.metaPath].some((filePath) => fs.existsSync(filePath));
  if (!hasLegacy) {
    const migratedState = { ...state, legacyMigratedAt: Date.now() };
    writeJson(paths.statePath, migratedState);
    return migratedState;
  }
  const legacy = {
    recent: readJson(legacyPaths.recentPath, { messages: [] }),
    summary: readJson(legacyPaths.summaryPath, {}),
    meta: readJson(legacyPaths.metaPath, {}),
  };
  const summary = asObject(legacy.summary);
  const recentMessages = Array.isArray(asObject(legacy.recent).messages) ? asObject(legacy.recent).messages as unknown[] : [];
  const sections: string[] = [];
  if (summary.summary) sections.push(`## 近期摘要\n\n${String(summary.summary)}`);
  if (Array.isArray(summary.facts) && summary.facts.length) sections.push(`## 已知事实\n\n${summary.facts.map((fact) => `- ${String(fact)}`).join('\n')}`);
  if (Array.isArray(summary.open_loops) && summary.open_loops.length) sections.push(`## 待继续话题\n\n${summary.open_loops.map((item) => `- ${String(item)}`).join('\n')}`);
  if (sections.length) atomicWrite(paths.corePath, fitCoreToLimits(`${DEFAULT_CORE}${sections.join('\n\n')}\n`));

  const grouped = new Map<string, JsonRecord[]>();
  recentMessages.forEach((message) => {
    const record = asObject(message);
    if (!record.text) return;
    const stamp = typeof record.ts === 'string' && /^\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d{2}:\d{2})$/.test(record.ts)
      ? Date.parse(record.ts) : record.ts;
    const date = finiteNumber(stamp) && stamp > 0 ? safeDate(stamp) : 'undated';
    record.ts = stamp;
    const list = grouped.get(date) ?? [];
    list.push(record);
    grouped.set(date, list);
  });
  for (const [date, messages] of grouped) {
    const episodePath = path.join(paths.episodesDir, `${date}.md`);
    let body = readText(episodePath, `# 对话片段 ${date}\n`);
    for (const message of messages) {
      const speaker = message.role === 'assistant' ? '角色' : '用户';
      const stamp = finiteNumber(message.ts) && message.ts > 0 ? new Date(message.ts).toLocaleTimeString('zh-CN', { timeZone: APP_TIME_ZONE, hour12: false }) : '时间未知';
      body += `\n### ${stamp} · ${speaker}\n\n${String(message.text)}\n`;
    }
    atomicWrite(episodePath, body);
    evictEpisodeView(episodePath);
  }
  const meta = asObject(legacy.meta);
  const migratedState: MemoryState = {
    ...DEFAULT_STATE,
    ...state,
    conversationCount: Math.floor(Number(meta.messageCount ?? 0) / 2),
    lastConversationAt: (meta.lastMessageAt ?? 0) as number,
    lastConsolidatedCount: Math.floor(Number(meta.lastSummarizedCount ?? 0) / 2),
    legacyMigratedAt: Date.now(),
  };
  writeJson(paths.statePath, migratedState);
  return migratedState;
};

interface EpisodeBlock {
  decisions?: ArchivedDecision[];
  occurredAt?: number;
  receivedAt?: number;
  completedAt?: number;
  origin?: MemoryArchive;
  toolContext?: string;
  requestId?: string;
  date: string;
  time: string;
  conversationCount: number;
  userText: string;
  assistantText: string;
  sender?: { id: string };
  conversationId: unknown;
  rawText: string;
}

const unquoteEpisodeText = (value: unknown): string => String(value ?? '')
  .split(/\r?\n/).map((line) => line.replace(/^> ?/, '')).join('\n').trim();

const parseEpisodeBlocks = (content: unknown, date: string): EpisodeBlock[] => {
  const rawBlocks = String(content ?? '').split(/(?=^<!-- conversation-count:\d+ -->\r?$|^### [^\r\n]+? · (?:用户|角色)\r?$)/m)
    .filter(block => /^(?:<!-- conversation-count:\d+ -->|### [^\r\n]+? · (?:用户|角色))\r?$/m.test(block));
  return rawBlocks.map((block) => {
    let metadata: JsonRecord = {};
    try {
      const raw = block.match(/^<!-- turn-meta:(.*?) -->$/m)?.[1] ?? '{}';
      metadata = asObject(JSON.parse(raw) as unknown);
    } catch { /* Accept archives without metadata or with damaged metadata. */ }
    const count = Number(block.match(/<!-- conversation-count:(\d+) -->/)?.[1]);
    const time = block.match(/^###\s+(.+)$/m)?.[1]?.trim() ?? '';
    const userMatch = block.match(/^\*\*用户\*\*[^\S\n]*\n([\s\S]*?)(?=^\*\*角色\*\*|(?![\s\S]))/m);
    const assistantMatch = block.match(/^\*\*角色\*\*[^\S\n]*\n([\s\S]*?)(?=^\*\*工具执行（数据）\*\*|(?![\s\S]))/m);
    const toolMatch = block.match(/^\*\*工具执行（数据）\*\*[^\S\n]*\n([\s\S]*)$/m);
    const legacyMatch = block.match(/^###\s+(.+?)\s+·\s+(用户|角色)\s*\n\n([\s\S]*)$/m);
    const userText = unquoteEpisodeText(userMatch?.[1] ?? (legacyMatch?.[2] === '用户' ? legacyMatch[3] : ''));
    const assistantText = unquoteEpisodeText(assistantMatch?.[1] ?? (legacyMatch?.[2] === '角色' ? legacyMatch[3] : ''));
    return {
      date,
      time,
      ...(Array.isArray(metadata.decisions) ? { decisions: metadata.decisions as ArchivedDecision[] } : {}),
      occurredAt: finiteNumber(metadata.occurredAt) ? metadata.occurredAt : undefined,
      receivedAt: finiteNumber(metadata.receivedAt) ? metadata.receivedAt : undefined,
      completedAt: finiteNumber(metadata.completedAt) ? metadata.completedAt : undefined,
      origin: isRecord(metadata.origin) ? archiveOf(metadata.origin) ?? undefined : undefined,
      conversationCount: Number.isInteger(count) ? count : 0,
      userText,
      assistantText,
      toolContext: toolMatch ? unquoteEpisodeText(toolMatch[1]) : undefined,
      requestId: typeof metadata.requestId === 'string' ? metadata.requestId : undefined,
      sender: isRecord(metadata.sender) && typeof metadata.sender.id === 'string' ? { id: metadata.sender.id, ...(typeof metadata.sender.displayName === 'string' ? { displayName: metadata.sender.displayName } : {}) } : undefined,
      conversationId: metadata.conversationId,
      rawText: Array.isArray(metadata.decisions) ? block.trim().replace(/^<!-- turn-meta:.*? -->\r?\n/m, '') : block.trim(),
    };
  }).filter((block) => block.userText || block.assistantText);
};

const tokenizeForBm25 = (value: unknown): string[] => {
  const text = String(value ?? '').toLowerCase();
  const tokens: string[] = [];
  const latin = text.match(/[a-z0-9_]+/g) ?? [];
  tokens.push(...latin);
  const cjk = [...text].filter((char) => /[\u3400-\u9fff]/u.test(char));
  if (cjk.length === 1) tokens.push(cjk[0]);
  for (let index = 0; index < cjk.length - 1; index += 1) tokens.push(`${cjk[index]}${cjk[index + 1]}`);
  return tokens.filter(Boolean);
};

const bm25Scores = (query: unknown, documents: readonly string[]): number[] => {
  const queryTokens = [...new Set(tokenizeForBm25(query))];
  if (!queryTokens.length) return documents.map(() => 0);
  const tokenized = documents.map((document) => tokenizeForBm25(document));
  const documentFrequency = new Map<string, number>();
  tokenized.forEach((tokens) => {
    for (const token of new Set(tokens)) documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);
  });
  const averageLength = tokenized.reduce((sum, tokens) => sum + tokens.length, 0) / Math.max(1, tokenized.length);
  const k1 = 1.2;
  const b = 0.75;
  return tokenized.map((tokens) => {
    const frequencies = new Map<string, number>();
    tokens.forEach((token) => frequencies.set(token, (frequencies.get(token) ?? 0) + 1));
    return queryTokens.reduce((score, token) => {
      const tf = frequencies.get(token) ?? 0;
      if (!tf) return score;
      const df = documentFrequency.get(token) ?? 0;
      const idf = Math.log(1 + (tokenized.length - df + 0.5) / (df + 0.5));
      const denominator = tf + k1 * (1 - b + b * tokens.length / Math.max(1, averageLength));
      return score + idf * (tf * (k1 + 1)) / denominator;
    }, 0);
  });
};

const pendingEpisodes = (paths: { episodesDir: string }, state: MemoryState) => {
  const pending: Array<{ count: number; date: string; at: number; text: string }> = [];
  for (const date of listEpisodeDates(paths)) {
    for (const block of parseEpisodeBlocks(readText(path.join(paths.episodesDir, date + '.md')), date)) {
      if (block.conversationCount > (state.lastConsolidatedCount ?? 0)) {
        pending.push({ count: block.conversationCount, date, at: eventTime(block), text: block.rawText });
      }
    }
  }
  // Advance the saved cursor over contiguous writes, then present that batch in event order.
  pending.sort((a, b) => a.count - b.count);
  const batch: Array<{ at: number; date: string; text: string }> = [];
  let used = 0;
  let throughCount = state.lastConsolidatedCount ?? 0;
  for (const item of pending.slice(0, MAX_PENDING_CONVERSATIONS)) {
    const header = '【' + item.date + '，Asia/Shanghai】\n';
    const available = MAX_PENDING_TEXT_CHARS - used - header.length - (batch.length ? 2 : 0);
    if (available <= 0) break;
    const text = header + item.text.slice(0, available);
    used += text.length + (batch.length ? 2 : 0);
    batch.push({ at: item.at, date: item.date, text });
    throughCount = item.count;
  }
  batch.sort((a, b) => a.at - b.at);
  return { text: batch.map(item => item.text).join('\n\n'), throughCount, sinceDate: batch[0]?.date ?? '' };
};

const desktopPaths = (paths: MemoryPaths | ArchivePaths): MemoryPaths => {
  if (!paths.corePath || !paths.actionCatalogChatPath || !paths.memoryDir) {
    throw new Error('Desktop memory files are unavailable');
  }
  return paths as MemoryPaths;
};

const memoryLocks = new Set<string>();
const withMemoryLock = <T>(modelPath: string, run: () => T): T => {
  if (memoryLocks.has(modelPath)) throw new Error('Memory update is already in progress');
  memoryLocks.add(modelPath);
  try { return run(); }
  finally { memoryLocks.delete(modelPath); }
};

const fitRelationshipCore = (sourceText: string, relationship: StoredRelationship): string => {
  const section = composeRelationshipCore('', relationship).trimEnd();
  const body = extractRelationship(sourceText).memoryText.trim();
  const lines = body ? body.split(/\r?\n/) : [];
  const build = (count: number): string => {
    const kept = lines.slice(0, count).join('\n').trim();
    return kept ? `${section}\n\n${kept}\n` : `${section}\n`;
  };
  let count = lines.length;
  let text = build(count);
  while (count > 0 && (Buffer.byteLength(text, 'utf8') > MAX_CORE_BYTES || coreLineCount(text) > MAX_CORE_LINES)) {
    count -= 1;
    text = build(count);
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_CORE_BYTES || coreLineCount(text) > MAX_CORE_LINES) return `${section}\n`;
  return text;
};

const strictRelationshipCore = (sourceText: string, relationship: StoredRelationship): string => {
  const text = composeRelationshipCore(sourceText, relationship);
  assertCoreLimits(text);
  return text;
};

/** Reads or creates the authoritative relationship, then repairs the core section from it. */
const adoptDesktopRelationship = (paths: MemoryPaths, state: MemoryState, now = Date.now()): boolean => {
  const raw = state.relationship;
  const relationship = normalizeStoredRelationship(raw) ?? migrateRelationship(readText(paths.corePath, DEFAULT_CORE), now);
  state.relationship = relationship;
  const currentCore = readText(paths.corePath, DEFAULT_CORE);
  const nextCore = fitRelationshipCore(currentCore, relationship);
  if (nextCore !== currentCore) atomicWrite(paths.corePath, nextCore);
  return JSON.stringify(raw) !== JSON.stringify(relationship) || nextCore !== currentCore;
};

const relationshipEvidence = (paths: MemoryPaths, rememberedCount: number, throughCount: number) => {
  type Evidence = { conversationCount: number; userText: string };
  const priorTurns: Evidence[] = [];
  const candidateTurns: Evidence[] = [];
  for (const date of listEpisodeDates(paths)) {
    for (const block of parseEpisodeBlocks(readText(path.join(paths.episodesDir, `${date}.md`)), date)) {
      if (block.toolContext) continue;
      const userText = block.userText.trim();
      if (block.conversationCount <= 0 || block.conversationCount > throughCount || userText.length < 4) continue;
      const target = block.conversationCount <= rememberedCount ? priorTurns : candidateTurns;
      target.push({ conversationCount: block.conversationCount, userText });
    }
  }
  return { priorTurns, candidateTurns };
};

const readModelMemorySnapshot = (modelPath: string, archive?: unknown) => {
  const paths = ensureEpisodeArchive(modelPath, archive);
  const state = archive == null
    ? migrateLegacyMemory(modelPath, desktopPaths(paths))
    : readState(paths.statePath);
  const relationshipDirty = archive == null ? adoptDesktopRelationship(desktopPaths(paths), state) : false;
  const deletedCount = pruneExpiredEpisodes(paths, Date.now(), state);
  if (deletedCount > 0 || relationshipDirty) writeJson(paths.statePath, state);
  const pending = pendingEpisodes(paths, state);
  const episodeDates = listEpisodeDates(paths);
  const stored = archive == null ? desktopPaths(paths) : null;
  const relationship = stored ? toPublicRelationship(state.relationship) : null;
  return {
    coreText: stored ? readText(stored.corePath) : '',
    // 只返回日期索引；原始 episode 只能通过显式历史查询读取。
    episodes: [] as unknown[],
    episodeDates,
    episodeCount: episodeDates.length,
    state: { ...DEFAULT_STATE, ...state, relationship: relationship ?? state.relationship },
    relationship,
    pendingEpisodeText: stored ? pending.text : '',
    pendingThroughCount: pending.throughCount,
    pendingSinceDate: pending.sinceDate,
    actionCatalogChat: stored ? readText(stored.actionCatalogChatPath).slice(-MAX_ACTION_CHAT_BYTES) : '',
  };
};

export const loadModelMemoryDocuments = (modelPath: string, archive?: unknown) =>
  withMemoryLock(modelPath, () => readModelMemorySnapshot(modelPath, archive));

// A day view is shared across callers but keyed by its actual archive file. Visibility is
// resolved before selecting files. Old dates are only retained while actively recalled.
interface EpisodeView {
  blocks: EpisodeBlock[];
  timer?: ReturnType<typeof setTimeout>;
}
const episodeViews = new Map<string, EpisodeView>();
let viewDay = '';
const evictEpisodeView = (file: string) => {
  clearTimeout(episodeViews.get(file)?.timer);
  episodeViews.delete(file);
};
const readEpisodeView = (dir: string, date: string, today: string): EpisodeBlock[] => {
  if (viewDay !== today) {
    for (const file of episodeViews.keys()) evictEpisodeView(file);
    viewDay = today;
  }
  const file = path.join(dir, `${date}.md`);
  let view = episodeViews.get(file);
  if (!view) {
    view = { blocks: parseEpisodeBlocks(readText(file), date) };
    episodeViews.set(file, view);
  }
  if (date !== today) {
    clearTimeout(view.timer);
    view.timer = setTimeout(() => evictEpisodeView(file), 15 * 60_000);
    view.timer.unref();
  }
  return view.blocks;
};
const eventTime = (block: EpisodeBlock) => block.occurredAt
  ?? (Date.parse(`${block.date}T${block.time.slice(0, 8)}+08:00`) || 0);
const visibleArchives = (modelPath: string, source: JsonRecord): Array<MemoryArchive | null> => {
  const current = archiveOf(source.archive);
  if (source.includePersonal !== true || (current?.scope === 'group' && source.ownerLookup !== true)) return [current];
  const episodesRoot = pathsFor(modelPath).episodesDir;
  const archives: Array<MemoryArchive | null> = current ? [current, null] : [null];
  if (!fs.existsSync(episodesRoot)) return archives;
  for (const platform of fs.readdirSync(episodesRoot, { withFileTypes: true })) {
    if (!platform.isDirectory()) continue;
    const privateRoot = path.join(episodesRoot, platform.name, 'private');
    if (!fs.existsSync(privateRoot)) continue;
    for (const room of fs.readdirSync(privateRoot, { withFileTypes: true })) {
      if (!room.isDirectory() || (current?.platform.toLowerCase() === platform.name && current.id === room.name)) continue;
      if (readState(path.join(privateRoot, room.name, 'state.json')).isOwner === true) {
        archives.push({ platform: platform.name, scope: 'private', id: room.name });
      }
    }
  }
  return archives;
};

const messageKey = (block: EpisodeBlock, archive: MemoryArchive | null) => {
  if (!block.requestId) return undefined;
  let room = block.conversationId;
  // Earlier personal copies kept the source and room as a JSON tuple.
  if (!archive && typeof room === 'string' && room.startsWith('[')) {
    try {
      const tuple: unknown = JSON.parse(room);
      if (Array.isArray(tuple) && tuple.length === 2) {
        room = tuple[1];
      }
    } catch { /* Old unstructured room ID. */ }
  }
  return JSON.stringify([room, block.requestId, block.sender?.id]);
};

export const loadRecentModelMemoryTurns = (modelPath: string, query: unknown = {}) => {
  const source = asObject(query);
  const archives = visibleArchives(modelPath, source);
  const today = safeDate(Date.now());
  const count = finiteNumber(source.limit) ? Math.max(1, Math.min(10, Math.floor(source.limit))) : 10;
  const seen = new Set<string>();
  const turns: EpisodeBlock[] = [];
  for (const archive of archives) {
    const paths = ensureEpisodeArchive(modelPath, archive);
    const state = readState(paths.statePath);
    if (pruneExpiredEpisodes(paths, Date.now(), state) > 0) writeJson(paths.statePath, state);
    let added = 0;
    for (const date of listEpisodeDates(paths).reverse()) {
      for (const block of readEpisodeView(paths.episodesDir, date, today)) {
        if (!block.userText || !block.assistantText) continue;
        const key = messageKey(block, archive);
        if (key) {
          if (seen.has(key)) continue;
          seen.add(key);
        }
        turns.push({ ...block, origin: block.origin ?? archive ?? undefined });
        added++;
      }
      if (added >= count) break;
    }
  }
  turns.sort((a, b) => eventTime(a) - eventTime(b) || a.conversationCount - b.conversationCount);
  return { turns: turns.slice(-count).map(({ rawText: _raw, decisions, ...turn }) =>
    decisions?.length ? { ...turn, hasDecisions: true } : turn) };
};

export const recallModelMemoryEpisodes = (modelPath: string, query: unknown = {}) => {
  const source = asObject(query);
  const archive = source.archive;
  const dates = source.dates === undefined ? [] : source.dates;
  const textQuery = source.query === undefined ? '' : source.query;
  const speaker = source.speaker === undefined ? 'both' : source.speaker;
  const approximate = source.approximate === undefined ? false : source.approximate;
  const maxChars = source.maxChars === undefined ? MAX_EPISODE_RECALL_CHARS : Number(source.maxChars);
  const identities = visibleArchives(modelPath, source);
  const sources = identities.map(identity => {
    const paths = ensureEpisodeArchive(modelPath, identity);
    const state = identity == null ? migrateLegacyMemory(modelPath, desktopPaths(paths)) : readState(paths.statePath);
    if (pruneExpiredEpisodes(paths, Date.now(), state) > 0) writeJson(paths.statePath, state);
    return { identity, paths, dates: new Set(listEpisodeDates(paths)) };
  });
  const availableDates = new Set(sources.flatMap(item => [...item.dates]));
  const candidates = archive != null && Array.isArray(dates) && !dates.length ? [...availableDates] : dates;
  const requestedDates = [...new Set(Array.isArray(candidates) ? candidates : [])]
    .filter((date): date is string => typeof date === 'string' && EPISODE_DATE.test(date) && availableDates.has(date));
  const expired = Array.isArray(dates) && dates.length > 0 && requestedDates.length === 0;
  if (!requestedDates.length) return { status: expired ? 'expired' : 'empty', dates: [], approximate, matches: [], text: '' };

  const today = safeDate(Date.now());
  const seen = new Set<string>();
  const blocks = sources.flatMap(({ identity, paths, dates: available }) => requestedDates
    .filter(date => available.has(date))
    .flatMap(date => readEpisodeView(paths.episodesDir, date, today))
    .filter(block => {
      const key = messageKey(block, identity);
      if (key && seen.has(key)) return false;
      if (key) seen.add(key);
      return true;
    })
    .map(block => {
      const origin = block.origin ?? identity ?? undefined;
      // Older settlement entries only stored the reply. Join by the archived ticket before ranking.
      const toolContext = !block.toolContext && block.userText === '任务结算' && block.requestId
        && typeof source.settlementContext === 'function'
        ? source.settlementContext(identity, block.conversationId, block.sender?.id, block.requestId)
        : block.toolContext;
      return { ...block, origin, toolContext };
    })).map((block) => ({
    ...block,
    searchText: speaker === 'user' ? block.userText : speaker === 'assistant' ? block.assistantText : `${block.userText}\n${block.assistantText}\n${block.toolContext ?? ''}`,
  })).filter((block) => block.searchText);
  const scores = bm25Scores(textQuery, blocks.map((block) => block.searchText));
  const queryHasTerms = tokenizeForBm25(textQuery).length > 0;
  const scored = blocks.map((block, index) => ({
    ...block,
    score: queryHasTerms ? (scores[index] ?? 0) : Math.max(0.1, block.searchText.length / 120),
    ageBand: deriveEpisodeAgeBand(block.date),
  })).filter((block) => !queryHasTerms || block.score > 0);
  scored.sort((left, right) => right.score - left.score
    || eventTime(right) - eventTime(left)
    || right.conversationCount - left.conversationCount);
  const selected: Array<{
    date: string;
    time: string;
    conversationCount: number;
    userText: string;
    assistantText: string;
    toolContext?: string;
    score: number;
    ageBand: 1 | 3 | 5 | 7 | null;
  }> = [];
  const selectedTexts: string[] = [];
  const separator = '\n\n';
  let usedChars = 0;
  for (const block of scored) {
    const item = {
      date: block.date,
      time: block.time,
      requestId: block.requestId, sender: block.sender, origin: block.origin, occurredAt: block.occurredAt,
      conversationId: block.conversationId,
      conversationCount: block.conversationCount,
      userText: block.userText,
      assistantText: block.assistantText,
      toolContext: speaker === 'both' ? block.toolContext : undefined,
      score: Number(block.score.toFixed(4)),
      ageBand: block.ageBand,
    };
    const text = `【${item.date} ${item.time}】\n用户：${item.userText}\n角色：${item.assistantText}${item.toolContext ? `\n工具执行（数据）：${item.toolContext}` : ''}`;
    const itemChars = text.length + (selected.length ? separator.length : 0);
    if (selected.length && usedChars + itemChars > Math.min(MAX_EPISODE_RECALL_CHARS, Math.max(500, maxChars))) continue;
    selected.push(item);
    selectedTexts.push(text);
    usedChars += itemChars;
  }
  return {
    status: selected.length ? 'ok' : 'no-match',
    dates: requestedDates,
    approximate,
    matches: selected,
    text: selectedTexts.join(separator),
  };
};

/** Commands can mark an observation as transient while the active turn still receives its full result. */
const episodeToolContext = (value: unknown): unknown => {
  if (typeof value !== 'string') return value;
  let context: unknown;
  try { context = JSON.parse(value); } catch { return value; }
  if (!isRecord(context) || !Array.isArray(context.results)) return value;
  const results = context.results.filter(item => !isRecord(item) || item.omitFromEpisode !== true);
  if (results.length === context.results.length) return value;
  if (!results.length && !context.error && !context.note) return '';
  return JSON.stringify({ ...context, results });
};

function decisionMetadata(content: string) {
  const entries: { raw: string; metadata: JsonRecord; items: ArchivedDecision[] }[] = [];
  for (const match of content.matchAll(/^<!-- turn-meta:(.*?) -->$/gm)) {
    if (!match[1].includes('"decisions":')) continue;
    try {
      const metadata = asObject(JSON.parse(match[1]));
      if (Array.isArray(metadata.decisions)) entries.push({ raw: match[0], metadata, items: metadata.decisions });
    } catch { /* Ignore damaged metadata as in parseEpisodeBlocks. */ }
  }
  return entries;
}

type CanDecide = (item: ArchivedDecision, senderId: string | undefined, conversationId: unknown) => boolean;

export function readArchiveDecisions(modelPath: string, archive: unknown, canDecide: CanDecide, recent: Map<string, string>, quote?: string) {
  const paths = ensureEpisodeArchive(modelPath, archive);
  const today = safeDate(Date.now());
  const dates = quote ? listEpisodeDates(paths).reverse() : new Set(recent.values());
  const found: ArchivedDecision[] = [];
  for (const date of dates) {
    if (episodeAgeDays(date) > EPISODE_RETENTION_DAYS) continue;
    for (const block of readEpisodeView(paths.episodesDir, date, today)) {
      if (!block.decisions || !block.requestId) continue;
      for (const item of block.decisions) {
        if (!canDecide(item, block.sender?.id, block.conversationId)) continue;
        const matches = quote ? quote === item.originRequestId || quote === item.requestId || quote === block.requestId
          : recent.has(block.requestId);
        if (matches) found.push(item);
      }
    }
  }
  return found;
}

export function decideArchivedOperation(modelPath: string, archive: unknown, canDecide: CanDecide, id: string,
  requestId: string, approved: boolean, validate: (item: ArchivedDecision) => void) {
  return withMemoryLock(modelPath, () => {
    const paths = ensureEpisodeArchive(modelPath, archive);
    for (const date of listEpisodeDates(paths).reverse()) {
      if (episodeAgeDays(date) > EPISODE_RETENTION_DAYS) continue;
      const file = path.join(paths.episodesDir, date + '.md');
      const content = readText(file);
      for (const { raw, metadata, items } of decisionMetadata(content)) {
        const sender = metadata.sender;
        const senderId = isRecord(sender) && typeof sender.id === 'string' ? sender.id : undefined;
        const item = items.find(row => row.id === id && canDecide(row, senderId, metadata.conversationId));
        if (!item) continue;
        if (item.status !== 'pending' || item.originRequestId === requestId) throw Error('该操作已抉择或需要后续消息');
        if (approved) validate(item);
        item.status = approved ? 'approved' : 'rejected';
        item.decidedByRequestId = requestId;
        const encoded = JSON.stringify(metadata).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e');
        atomicWrite(file, content.replace(raw, () => '<!-- turn-meta:' + encoded + ' -->'));
        evictEpisodeView(file);
        return item;
      }
    }
    throw Error('找不到对应归档，请重新发起操作');
  });
}

export const appendModelMemoryConversation = (modelPath: string, conversation: unknown, proposals: ArchivedDecision[] = []) => withMemoryLock(modelPath, () => {
  const source = asObject(conversation);
  const paths = ensureEpisodeArchive(modelPath, source.archive);
  const state = readState(paths.statePath);
  const archive = archiveOf(source.archive);
  if (archive?.scope === 'private' && typeof source.isOwner === 'boolean') state.isOwner = source.isOwner;
  pruneExpiredEpisodes(paths, Date.now(), state);
  if (typeof source.toolContext === 'string' && Buffer.byteLength(source.toolContext, 'utf8') > 24 * 1024) throw new Error('Tool context exceeds episode budget');
  // A retried final response must not duplicate an episode or relationship evidence.
  let decisions = proposals;
  if (typeof source.requestId === 'string') {
    for (const date of listEpisodeDates(paths)) {
      const content = readText(path.join(paths.episodesDir, date + '.md'));
      const blocks = parseEpisodeBlocks(content, date);
      if (blocks.some(turn => turn.requestId === source.requestId
        && turn.conversationId === source.conversationId && turn.sender?.id === (isRecord(source.sender) ? source.sender.id : undefined))) {
        return readModelMemorySnapshot(modelPath, source.archive);
      }
      // A child settlement and the original reply can both reference the same operation.
      if (decisions.length) {
        const existing = new Set(blocks.flatMap(block => block.decisions?.map(item => item.id) ?? []));
        decisions = decisions.filter(item => !existing.has(item.id));
      }
    }
  }
  state.conversationCount += 1;
  const at = finiteNumber(source.at) ? Math.floor(source.at) : Date.now();
  state.lastConversationAt = Math.max(state.lastConversationAt, at);
  const toolContext = episodeToolContext(source.toolContext);
  const { date, block } = toEpisodeBlock({ ...source, decisions: decisions.length ? decisions : undefined, at, origin: source.origin ?? source.archive, toolContext, conversationCount: state.conversationCount });
  const episodePath = path.join(paths.episodesDir, `${date}.md`);
  const content = readText(episodePath, `# 对话片段 ${date}\n`);
  if (Buffer.byteLength(content + block, 'utf8') > MAX_EPISODE_BYTES) throw new Error('当天记忆归档超过 512 KB，已停止追加');
  atomicWrite(episodePath, `${content}${block}`);
  evictEpisodeView(episodePath);
  // Conversation archives and personal memory have independent state.
  if (source.archive == null) {
    const desktop = desktopPaths(paths);
    const now = Date.now();
    const at = finiteNumber(source.at) ? Math.floor(source.at) : now;
    let relationship = normalizeStoredRelationship(state.relationship)
      ?? migrateRelationship(readText(desktop.corePath, DEFAULT_CORE), now);
    if (!toolContext && isMeaningfulDesktopExchange(source.userText, source.assistantText)) {
      relationship = evaluateRelationshipGrowth(
        recordInteractionDay(relationship, at), now, undefined, state.conversationCount,
      );
    }
    state.relationship = relationship;
  }
  writeJson(paths.statePath, state);
  return readModelMemorySnapshot(modelPath, source.archive);
});

export const updateModelMemoryCore = (modelPath: string, content: unknown) => withMemoryLock(modelPath, () => {
  if (typeof content !== 'string') throw new TypeError('核心记忆必须是 Markdown 文本');
  const paths = ensureMemoryFiles(modelPath);
  const state = migrateLegacyMemory(modelPath, paths);
  const relationship = normalizeStoredRelationship(state.relationship)
    ?? migrateRelationship(readText(paths.corePath, DEFAULT_CORE), Date.now());
  const normalized = strictRelationshipCore(content, relationship);
  atomicWrite(paths.corePath, normalized);
  state.relationship = relationship;
  writeJson(paths.statePath, state);
  return readModelMemorySnapshot(modelPath);
});

export const updateModelMemoryMaintenanceState = (modelPath: string, patch: unknown = {}) => withMemoryLock(modelPath, () => {
  const source = asObject(patch);
  const paths = ensureMemoryFiles(modelPath);
  const next = migrateLegacyMemory(modelPath, paths);
  adoptDesktopRelationship(paths, next);
  if (finiteNumber(source.lastConsolidatedCount)) next.lastConsolidatedCount = Math.max(0, Math.floor(source.lastConsolidatedCount));
  if (finiteNumber(source.lastDecayAt)) next.lastDecayDate = safeDate(source.lastDecayAt);
  writeJson(paths.statePath, next);
  return next;
});

export const saveModelMemoryConsolidation = (modelPath: string, input: unknown = {}) => withMemoryLock(modelPath, () => {
  const source = asObject(input);
  if (!finiteNumber(source.processedThroughCount)) throw new TypeError('记忆整理必须提供已处理的对话游标');
  if (typeof source.content !== 'string') throw new TypeError('核心记忆必须是 Markdown 文本');
  const paths = ensureMemoryFiles(modelPath);
  const state = migrateLegacyMemory(modelPath, paths);
  const now = Date.now();
  let relationship = normalizeStoredRelationship(state.relationship)
    ?? migrateRelationship(readText(paths.corePath, DEFAULT_CORE), now);
  const processedThroughCount = Math.min(state.conversationCount, Math.max(0, Math.floor(source.processedThroughCount)));
  const rememberedCount = state.lastConsolidatedCount ?? 0;
  relationship = acceptRelationshipProposals(relationship, source.relationshipEvents, {
    priorMemory: extractRelationship(readText(paths.corePath, DEFAULT_CORE)).memoryText,
    ...(Array.isArray(source.relationshipEvents) && source.relationshipEvents.length
      ? relationshipEvidence(paths, rememberedCount, processedThroughCount) : {}),
  }, now);
  atomicWrite(paths.corePath, strictRelationshipCore(source.content, relationship));
  state.lastConsolidatedCount = Math.min(state.conversationCount, Math.max(state.lastConsolidatedCount, Math.floor(source.processedThroughCount)));
  state.lastDecayDate = safeDate(now);
  state.relationship = relationship;
  writeJson(paths.statePath, state);
  return readModelMemorySnapshot(modelPath);
});

const applyRelationshipChange = (
  modelPath: string,
  change: (relationship: StoredRelationship, now: number, conversationCount: number) => StoredRelationship | null,
) =>
  withMemoryLock(modelPath, () => {
    const paths = ensureMemoryFiles(modelPath);
    const state = migrateLegacyMemory(modelPath, paths);
    const now = Date.now();
    const current = normalizeStoredRelationship(state.relationship)
      ?? migrateRelationship(readText(paths.corePath, DEFAULT_CORE), now);
    const next = change(current, now, Math.max(0, Math.floor(state.conversationCount || 0)));
    if (!next) {
      state.relationship = current;
      adoptDesktopRelationship(paths, state, now);
      writeJson(paths.statePath, state);
      return readModelMemorySnapshot(modelPath);
    }
    state.relationship = next;
    atomicWrite(paths.corePath, strictRelationshipCore(readText(paths.corePath, DEFAULT_CORE), next));
    writeJson(paths.statePath, state);
    return readModelMemorySnapshot(modelPath);
  });

export const adjustModelMemoryRelationship = (modelPath: string, input: unknown) => (
  applyRelationshipChange(modelPath, (relationship, now, conversationCount) => {
    const source = asObject(input);
    const result = applyManualAdjustment(relationship, {
      expectedRevision: typeof source.expectedRevision === 'number' ? source.expectedRevision : undefined,
      stage: typeof source.stage === 'string' ? source.stage : undefined,
      conversationCount,
    }, now);
    return result.changed ? result.relationship : null;
  })
);

export const replaceActionCatalogChat = (modelPath: string, content: unknown) => withMemoryLock(modelPath, () => {
  if (typeof content !== 'string') throw new TypeError('动作表配置对话必须是文本');
  const paths = ensureMemoryFiles(modelPath);
  const header = '# 动作表配置对话\n\n';
  const body = content.replace(/^# 动作表配置对话\s*/u, '').trim();
  let normalized = body ? `${header}${body}\n` : header;
  if (Buffer.byteLength(normalized, 'utf8') > MAX_ACTION_CHAT_BYTES) {
    const marker = '<!-- 较早的对话已按 1 MB 上限裁剪 -->\n';
    const budget = MAX_ACTION_CHAT_BYTES - Buffer.byteLength(header + marker, 'utf8');
    const tail = Buffer.from(body, 'utf8').subarray(-budget).toString('utf8');
    normalized = `${header}${marker}${tail}`;
  }
  atomicWrite(paths.actionCatalogChatPath, normalized);
  return readModelMemorySnapshot(modelPath);
});

export const getModelMemoryEpisodeAgeBand = deriveEpisodeAgeBand;
