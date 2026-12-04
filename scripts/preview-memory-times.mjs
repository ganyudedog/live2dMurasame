// node scripts/preview-memory-times.mjs <memory directory> <new review directory> [verified-events.json]
// The review is offline: original/ and proposed/ mirror the affected episode files.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const hash = value => createHash('sha256').update(value).digest('hex');
const formatter = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium', hourCycle: 'h23' });
const parts = at => {
  const values = Object.fromEntries(formatter.formatToParts(at).map(item => [item.type, item.value]));
  return { date: `${values.year}-${values.month}-${values.day}`, time: `${values.hour}:${values.minute}:${values.second}` };
};
function files(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return files(file);
    return entry.isFile() && /^\d{4}-\d{2}-\d{2}\.md$/.test(entry.name) ? [file] : [];
  });
}
function eventKey(meta) {
  let room = meta.conversationId;
  if (typeof room === 'string' && room.startsWith('[')) {
    try { const tuple = JSON.parse(room); if (Array.isArray(tuple) && tuple.length === 2) room = tuple[1]; } catch { /* legacy ID */ }
  }
  return JSON.stringify([meta.requestId, room, meta.sender?.id]);
}
function inside(dir, file) {
  const rel = path.relative(dir, file);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}
export function preview(memory, output, evidence = []) {
  memory = fs.realpathSync(memory);
  output = path.resolve(output);
  if (inside(memory, output) || fs.existsSync(output)) throw Error('Choose a new review directory outside the live archive');
  const evidenceByKey = new Map();
  for (const event of evidence) {
    if (!event.requestId || !event.evidence || !Number.isSafeInteger(event.occurredAt) || event.occurredAt <= 0) throw Error('Incomplete original-message evidence');
    const key = eventKey(event);
    if (evidenceByKey.has(key)) throw Error('Ambiguous evidence for ' + key);
    evidenceByKey.set(key, event);
  }
  const old = new Map(), next = new Map(), moves = [], changes = [];
  for (const file of files(path.join(memory, 'episodes'))) {
    const relative = path.relative(memory, file);
    const text = fs.readFileSync(file, 'utf8');
    old.set(relative, text);
    const blocks = text.split(/(?=^<!-- conversation-count:\d+ -->\r?$)/m);
    const kept = blocks[0]?.startsWith('<!-- conversation-count:') ? [] : [blocks.shift() ?? ''];
    for (const block of blocks) {
      const metadata = block.match(/^<!-- turn-meta:(.+?) -->\r?$/m);
      let meta = {};
      if (metadata) { try { meta = JSON.parse(metadata[1]); } catch { /* preserve damaged block */ } }
      if (Number.isFinite(meta.occurredAt)) { kept.push(block); continue; }
      const source = evidenceByKey.get(eventKey(meta));
      const local = !meta.sender && !meta.conversationId && /^chat_([a-z0-9]+)_[a-z0-9]+$/.exec(meta.requestId ?? '');
      const at = source?.occurredAt ?? (local ? parseInt(local[1], 36) : NaN);
      const oldTime = block.match(/^### (\d{2}:\d{2}:\d{2})\r?$/m)?.[1];
      const oldDate = path.basename(file, '.md');
      const entry = { file: relative, requestId: meta.requestId ?? null, previous: oldDate + ' ' + (oldTime ?? '?') };
      if (!metadata || !oldTime || !Number.isSafeInteger(at) || at <= 0 || at > 8640000000000000) {
        changes.push({ ...entry, status: 'time-unknown' }); kept.push(block); continue;
      }
      const { date, time } = parts(at);
      const completedAt = Date.parse(`${oldDate}T${oldTime}+08:00`);
      const provenance = source?.evidence ?? 'desktop chat request ID';
      const updated = JSON.stringify({ ...meta, occurredAt: at, timeEvidence: provenance,
        ...(Number.isFinite(completedAt) ? { legacyRecordedAt: completedAt } : {}) }).replaceAll('<','\\u003c').replaceAll('>','\\u003e');
      const patched = block.replace(metadata[0].trimEnd(), () => `<!-- turn-meta:${updated} -->`).replace('### ' + oldTime, '### ' + time);
      const target = path.join(path.dirname(relative), date + '.md');
      changes.push({ ...entry, status: 'verified', target, occurredAt: at, evidence: provenance });
      if (target === relative) kept.push(patched);
      else moves.push({ target, date, patched });
    }
    next.set(relative, kept.join(''));
  }
  for (const { target, date, patched } of moves) next.set(target,
    (next.get(target) ?? `# 对话片段 ${date}\n`) + '\n' + patched);
  fs.mkdirSync(output, { recursive: true });
  const revisions = [];
  for (const [relative, body] of next) {
    const before = old.get(relative);
    if (body === before) continue;
    for (const [area, data] of [['original', before], ['proposed', body]]) {
      if (data === undefined) continue;
      const dest = path.join(output, area, relative);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, data, { flag: 'wx' });
    }
    revisions.push({ relative, before: before === undefined ? null : hash(before), after: hash(body) });
  }
  fs.writeFileSync(path.join(output, 'review.json'), JSON.stringify({ memory, revisions, changes }, null, 2));
  return { verified: changes.filter(item => item.status === 'verified').length, uncertain: changes.filter(item => item.status === 'time-unknown').length, files: revisions.length };
}

// Stop archive writers before applying or restoring. Each write is atomic and the manifest is restartable.
export function applyReview(review, restore) {
  const { memory, revisions } = JSON.parse(fs.readFileSync(path.join(review, 'review.json'), 'utf8'));
  const writes = [];
  for (const { relative, before, after } of revisions) {
    const file = path.resolve(memory, relative);
    if (!inside(path.join(memory, 'episodes'), file) || !/^\d{4}-\d{2}-\d{2}\.md$/.test(path.basename(file))) throw Error('Invalid archive path');
    const actual = fs.existsSync(file) ? hash(fs.readFileSync(file)) : null;
    const wanted = restore ? before : after;
    if (actual === wanted) continue;
    if (actual !== (restore ? after : before)) throw Error('Archive changed since review: ' + relative);
    const data = wanted === null ? null : fs.readFileSync(path.join(review, restore ? 'original' : 'proposed', relative));
    if (data && hash(data) !== wanted) throw Error('Review checksum mismatch');
    writes.push({ file, data });
  }
  for (const { file, data } of writes) {
    if (data === null) fs.unlinkSync(file);
    else { const tmp = file + '.' + process.pid + '.tmp'; fs.writeFileSync(tmp, data); fs.renameSync(tmp, file); }
  }
  return writes.length;
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const [mode, output, evidence] = process.argv.slice(2);
  console.log(['--apply','--restore'].includes(mode) ? applyReview(output, mode === '--restore') :
    preview(mode, output, evidence ? JSON.parse(fs.readFileSync(evidence, 'utf8')) : []));
}
