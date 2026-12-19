import type { KnowledgeMatch, KnowledgeRecallResult } from '../../../../shared/ai/knowledge.js';

export interface SearchableKnowledge {
  readonly name: string;
  readonly description: string;
  readonly aliases: readonly string[];
  readonly body: string;
}

export interface PreparedKnowledge<T extends SearchableKnowledge = SearchableKnowledge> {
  readonly entry: T;
  readonly exactTerms: readonly string[];
  readonly chunks: readonly { heading?: string; headingTerms: ReadonlySet<string>; excerpt: string; tf: ReadonlyMap<string, number>; len: number }[];
}

const MAX_CHUNK = 480;
const OVERLAP = 64;
const normalize = (s: string) => s.replace(/\r/g, '').replace(/[\t\u3000]/g, ' ').trim();

export function tokenize(input: string): string[] {
  const text = normalize(input).toLowerCase();
  const tokens: string[] = [];
  for (const [word] of text.matchAll(/[a-z0-9]+(?:[._-][a-z0-9]+)*/g)) {
    if (word.length >= 2) tokens.push(word);
    if (/[._-]/.test(word)) tokens.push(...word.split(/[._-]+/).filter(p => p.length >= 2 && p !== word));
  }
  for (const [run] of text.matchAll(/\p{Script=Han}+/gu)) {
    if (run.length === 1) tokens.push(run);
    else for (let i = 0; i < run.length - 1; i++) tokens.push(run.slice(i, i + 2));
  }
  return tokens;
}

const tfMap = (tokens: readonly string[]) => {
  const map = new Map<string, number>();
  for (const t of tokens) map.set(t, (map.get(t) ?? 0) + 1);
  return map;
};

export function chunkMarkdown(body: string): Array<{ heading?: string; excerpt: string }> {
  const stack: Array<{ level: number; title: string }> = [];
  const sections: Array<{ heading?: string; lines: string[] }> = [];
  let cur: { heading?: string; lines: string[] } = { lines: [] };
  for (const line of normalize(body).split('\n')) {
    const m = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line.trim());
    if (m) {
      if (cur.lines.some(l => l.trim())) sections.push(cur);
      while (stack.length && stack[stack.length - 1].level >= m[1].length) stack.pop();
      stack.push({ level: m[1].length, title: m[2].trim() });
      cur = { heading: stack.map(s => s.title).join(' > '), lines: [] };
    } else cur.lines.push(line);
  }
  if (cur.lines.some(l => l.trim())) sections.push(cur);

  const out: Array<{ heading?: string; excerpt: string }> = [];
  for (const { heading, lines } of sections) {
    const text = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
    for (let start = 0; start < text.length;) {
      const end = Math.min(text.length, start + MAX_CHUNK);
      const excerpt = text.slice(start, end).trim();
      if (excerpt) out.push({ ...(heading ? { heading } : {}), excerpt });
      if (end >= text.length) break;
      start = Math.max(end - OVERLAP, start + 1);
    }
  }
  return out;
}

export function prepareKnowledge<T extends SearchableKnowledge>(entry: T): PreparedKnowledge<T> {
  const parts = chunkMarkdown(entry.body);
  const effective = parts.length ? parts : [{ excerpt: normalize(entry.body) }];
  return {
    entry,
    exactTerms: [...new Set([entry.name, ...entry.aliases].map(s => s.trim().toLowerCase()).filter(Boolean))],
    chunks: effective.map(({ heading, excerpt }) => {
      const headingTerms = new Set(heading ? tokenize(heading) : []);
      const tokens = tokenize([heading, excerpt].filter(Boolean).join(' '));
      return { ...(heading ? { heading } : {}), headingTerms, excerpt, tf: tfMap(tokens), len: tokens.length };
    }),
  };
}

function isStrongExactHit(normalizedQuery: string, term: string): boolean {
  if (/^[a-z0-9._-]+$/.test(term)) {
    return term.length >= 4 && new RegExp(`(?:^|[^a-z0-9])${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^a-z0-9])`).test(normalizedQuery);
  }
  return term.length >= 3 && normalizedQuery.includes(term);
}

export interface SearchOptions {
  limit?: number;
  maxChars?: number;
  maxIndex?: number;
  minScore?: number;
}

export function queryKnowledge<T extends SearchableKnowledge>(
  items: readonly PreparedKnowledge<T>[],
  query = '',
  options: SearchOptions = {},
): KnowledgeRecallResult {
  const maxIndex = Math.max(1, Math.min(100, Math.floor(options.maxIndex ?? 40)));
  const limit = Math.max(1, Math.min(10, Math.floor(options.limit ?? 4)));
  const maxChars = Math.max(200, Math.min(20000, Math.floor(options.maxChars ?? 4000)));
  const minScore = options.minScore ?? 0.35;
  const sorted = [...items].sort((a, b) => a.entry.name.localeCompare(b.entry.name));

  const normalizedQuery = normalize(query).toLowerCase();
  const queryTerms = [...new Set(tokenize(query))];
  const matches: KnowledgeMatch[] = [];

  if (normalizedQuery && queryTerms.length && sorted.length) {
    const allChunks = sorted.flatMap(item => item.chunks.map((chunk, chunkIndex) => ({
      name: item.entry.name,
      strongHit: item.exactTerms.some(term => isStrongExactHit(normalizedQuery, term)),
      chunkIndex,
      ...chunk,
    })));
    const df = new Map<string, number>();
    let totalLen = 0;
    for (const c of allChunks) {
      totalLen += c.len;
      for (const t of c.tf.keys()) df.set(t, (df.get(t) ?? 0) + 1);
    }
    const avgLen = totalLen / Math.max(1, allChunks.length);

    const scored: KnowledgeMatch[] = [];
    for (const c of allChunks) {
      let score = 0;
      let hitTerms = 0;
      const denom = 1.5 * (0.25 + 0.75 * (c.len / Math.max(1, avgLen)));
      for (const term of queryTerms) {
        const freq = c.tf.get(term) ?? 0;
        if (!freq) continue;
        hitTerms += 1;
        const idf = Math.log(1 + (allChunks.length - (df.get(term) ?? 0) + 0.5) / ((df.get(term) ?? 0) + 0.5));
        score += idf * ((freq * 2.5) / (freq + denom)) + (c.headingTerms.has(term) ? idf * 1.4 : 0);
      }
      if (c.strongHit) score += hitTerms > 0 ? 1.2 : 1.0;
      const passes = (c.strongHit && (hitTerms > 0 || c.chunkIndex === 0))
        || (hitTerms > 0 && score >= minScore && (hitTerms >= 2 || hitTerms / queryTerms.length >= 0.35));
      if (passes) scored.push({ name: c.name, ...(c.heading ? { heading: c.heading } : {}), excerpt: c.excerpt, score: Number(score.toFixed(4)) });
    }

    scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
    const perEntryCap = new Set(scored.map(s => s.name)).size <= 1 ? limit : 2;
    const perEntry = new Map<string, number>();
    let usedChars = 0;
    for (const hit of scored) {
      if (matches.length >= limit) break;
      if ((perEntry.get(hit.name) ?? 0) >= perEntryCap) continue;
      const rem = maxChars - usedChars;
      if (rem < 80) break;
      const excerpt = hit.excerpt.length > rem ? `${hit.excerpt.slice(0, rem - 1).trimEnd()}…` : hit.excerpt;
      usedChars += excerpt.length;
      perEntry.set(hit.name, (perEntry.get(hit.name) ?? 0) + 1);
      matches.push({ ...hit, excerpt });
    }
  }

  const prioritized = new Set(matches.map(m => m.name));
  const ordered = sorted.length <= maxIndex
    ? sorted
    : [...sorted.filter(i => prioritized.has(i.entry.name)), ...sorted.filter(i => !prioritized.has(i.entry.name))].slice(0, maxIndex);
  return {
    totalVisible: sorted.length,
    index: ordered.map(({ entry: { name, description, aliases } }) => ({ name, description, ...(aliases.length ? { aliases } : {}) })),
    matches,
  };
}
