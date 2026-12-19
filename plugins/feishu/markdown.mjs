export const BLOCK_KEY = {
  2: 'text',
  3: 'heading1',
  4: 'heading2',
  5: 'heading3',
  6: 'heading4',
  7: 'heading5',
  8: 'heading6',
  12: 'bullet',
  13: 'ordered',
  14: 'code',
  15: 'quote',
  17: 'todo',
};

export const CODE_LANGUAGE = {
  text: 1,
  plaintext: 1,
  txt: 1,
  bash: 7,
  csharp: 8,
  cs: 8,
  cpp: 9,
  'c++': 9,
  c: 10,
  css: 12,
  dart: 15,
  docker: 18,
  dockerfile: 18,
  go: 22,
  golang: 22,
  html: 24,
  json: 28,
  java: 29,
  javascript: 30,
  js: 30,
  jsx: 30,
  kotlin: 32,
  kt: 32,
  lua: 36,
  markdown: 39,
  md: 39,
  php: 43,
  powershell: 46,
  ps1: 46,
  python: 49,
  py: 49,
  ruby: 52,
  rb: 52,
  rust: 53,
  rs: 53,
  sql: 56,
  sh: 60,
  shell: 60,
  swift: 61,
  typescript: 63,
  ts: 63,
  tsx: 63,
  xml: 66,
  yaml: 67,
  yml: 67,
};

const ESCAPABLE = new Set(['\\', '*', '_', '`', '~', '[', ']', '(', ')', '#', '-', '>']);
const WORD_CHAR = /[A-Za-z0-9]/;
const WHITESPACE = /\s/;
const TRAILING_URL_PUNCT = /[.,;:!?'"]/;
const BARE_URL_STOP = /[\s<>"'`\u2018-\u201F\u3000-\u303F\uFF00-\uFFEF]/;

function normalizeHttpUrl(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function cleanStyle(style) {
  const out = {};
  if (style.bold) out.bold = true;
  if (style.italic) out.italic = true;
  if (style.strikethrough) out.strikethrough = true;
  if (style.inline_code) out.inline_code = true;
  if (style.link?.url) out.link = { url: style.link.url };
  return Object.keys(out).length ? out : undefined;
}

function styleKey(style) {
  if (!style) return '';
  return `${style.bold ? 'b' : ''}${style.italic ? 'i' : ''}${style.strikethrough ? 's' : ''}${style.inline_code ? 'c' : ''}|${style.link?.url ?? ''}`;
}

function pushRun(runs, content, style) {
  if (!content) return;
  const cleaned = cleanStyle(style);
  const key = styleKey(cleaned);
  const previous = runs[runs.length - 1];
  if (previous && previous._key === key) {
    previous.text_run.content += content;
    return;
  }
  const text_run = cleaned ? { content, text_element_style: cleaned } : { content };
  runs.push({ text_run, _key: key });
}

function findBacktickClose(text, from, end, tickCount) {
  let i = from;
  while (i < end) {
    if (text[i] === '`') {
      let count = 0;
      while (i + count < end && text[i + count] === '`') count += 1;
      if (count === tickCount) return i;
      i += count;
    } else {
      i += 1;
    }
  }
  return -1;
}

function findClosingDelimiter(text, from, end, delim, requireWordBoundary) {
  let i = from;
  while (i <= end - delim.length) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < end && ESCAPABLE.has(text[i + 1])) {
      i += 2;
      continue;
    }
    if (ch === '`') {
      let tickCount = 0;
      while (i + tickCount < end && text[i + tickCount] === '`') tickCount += 1;
      const close = findBacktickClose(text, i + tickCount, end, tickCount);
      if (close !== -1) {
        i = close + tickCount;
        continue;
      }
      i += tickCount;
      continue;
    }
    if (delim === '*' && text.startsWith('**', i)) {
      i += 2;
      continue;
    }
    if (text.startsWith(delim, i) && i > from && !WHITESPACE.test(text[i - 1])) {
      // For `**foo *bar***`, let the first `*` close `*bar*` and the last two `*` close `**...**`.
      if (delim === '**' && i + 2 < end && text[i + 2] === '*') {
        i += 1;
        continue;
      }
      if (requireWordBoundary) {
        const after = i + delim.length < end ? text[i + delim.length] : '';
        if (after && WORD_CHAR.test(after)) {
          i += 1;
          continue;
        }
      }
      return i;
    }
    i += 1;
  }
  return -1;
}

function parseMarkdownLink(text, start, end) {
  let depth = 0;
  let closeBracket = -1;
  let i = start + 1;
  while (i < end) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < end && ESCAPABLE.has(text[i + 1])) {
      i += 2;
      continue;
    }
    if (ch === '`') {
      let tickCount = 0;
      while (i + tickCount < end && text[i + tickCount] === '`') tickCount += 1;
      const close = findBacktickClose(text, i + tickCount, end, tickCount);
      i = close !== -1 ? close + tickCount : i + tickCount;
      continue;
    }
    if (ch === '[') depth += 1;
    else if (ch === ']') {
      if (depth === 0) { closeBracket = i; break; }
      depth -= 1;
    }
    i += 1;
  }
  if (closeBracket === -1 || closeBracket + 1 >= end || text[closeBracket + 1] !== '(') return null;

  let urlStart = closeBracket + 2;
  while (urlStart < end && text[urlStart] === ' ') urlStart += 1;
  if (urlStart >= end) return null;

  let rawUrl = '';
  let closeParen = -1;

  if (text[urlStart] === '<') {
    const closeAngle = text.indexOf('>', urlStart + 1);
    if (closeAngle === -1 || closeAngle >= end) return null;
    rawUrl = text.slice(urlStart + 1, closeAngle);
    let rest = closeAngle + 1;
    while (rest < end && text[rest] === ' ') rest += 1;
    if (rest < end && text[rest] === ')') closeParen = rest;
    else {
      // Optional quoted title after <url>
      const paren = text.indexOf(')', rest);
      if (paren === -1 || paren >= end) return null;
      closeParen = paren;
    }
  } else {
    let parenDepth = 0;
    let cursor = urlStart;
    while (cursor < end) {
      const ch = text[cursor];
      if (ch === '(') {
        parenDepth += 1;
      } else if (ch === ')') {
        if (parenDepth === 0) { closeParen = cursor; break; }
        parenDepth -= 1;
      } else if (WHITESPACE.test(ch)) {
        // URL ends before optional title like `(https://example.com "title")`
        rawUrl = text.slice(urlStart, cursor);
        while (cursor < end && text[cursor] === ' ') cursor += 1;
        if (cursor < end && (text[cursor] === '"' || text[cursor] === "'")) {
          const quote = text[cursor];
          const closeQuote = text.indexOf(quote, cursor + 1);
          if (closeQuote === -1 || closeQuote >= end) return null;
          let afterQuote = closeQuote + 1;
          while (afterQuote < end && text[afterQuote] === ' ') afterQuote += 1;
          if (afterQuote < end && text[afterQuote] === ')') {
            closeParen = afterQuote;
            break;
          }
        }
        return null;
      }
      cursor += 1;
    }
    if (closeParen === -1) return null;
    if (!rawUrl) rawUrl = text.slice(urlStart, closeParen);
  }

  const normalized = normalizeHttpUrl(rawUrl);
  if (!normalized) return null;
  return {
    labelStart: start + 1,
    labelEnd: closeBracket,
    url: normalized,
    nextIndex: closeParen + 1,
  };
}

function matchBareUrl(text, start, end) {
  if (!/^https?:\/\//i.test(text.slice(start, start + 8))) return null;
  let cursor = start;
  while (cursor < end && !BARE_URL_STOP.test(text[cursor])) cursor += 1;
  let candidate = text.slice(start, cursor);
  while (candidate.length > 0) {
    const last = candidate[candidate.length - 1];
    if (TRAILING_URL_PUNCT.test(last)) {
      candidate = candidate.slice(0, -1);
      continue;
    }
    if (last === ')' || last === ']' || last === '}') {
      const open = last === ')' ? '(' : last === ']' ? '[' : '{';
      let opens = 0;
      let closes = 0;
      for (const ch of candidate) {
        if (ch === open) opens += 1;
        else if (ch === last) closes += 1;
      }
      if (closes > opens) {
        candidate = candidate.slice(0, -1);
        continue;
      }
    }
    break;
  }
  const normalized = normalizeHttpUrl(candidate);
  if (!normalized) return null;
  return { display: candidate, url: normalized, nextIndex: start + candidate.length };
}

function scanInline(text, start, end, activeStyle, inLink, runs) {
  let i = start;
  while (i < end) {
    const ch = text[i];

    // 1. Backslash escape before Markdown punctuation
    if (ch === '\\' && i + 1 < end && ESCAPABLE.has(text[i + 1])) {
      pushRun(runs, text[i + 1], activeStyle);
      i += 2;
      continue;
    }

    // 2. Inline code (`...` or ``...``) — literal interior, no nested formatting
    if (ch === '`') {
      let tickCount = 0;
      while (i + tickCount < end && text[i + tickCount] === '`') tickCount += 1;
      const close = findBacktickClose(text, i + tickCount, end, tickCount);
      if (close !== -1) {
        let inner = text.slice(i + tickCount, close);
        if (inner.length >= 2 && inner.startsWith(' ') && inner.endsWith(' ') && /[^ ]/.test(inner)) {
          inner = inner.slice(1, -1);
        }
        pushRun(runs, inner, { ...activeStyle, inline_code: true });
        i = close + tickCount;
        continue;
      }
      pushRun(runs, text.slice(i, i + tickCount), activeStyle);
      i += tickCount;
      continue;
    }

    // 3. Markdown link `[label](https://...)`
    if (ch === '[' && !inLink) {
      const link = parseMarkdownLink(text, i, end);
      if (link) {
        const linkStyle = { ...activeStyle, link: { url: encodeURIComponent(link.url) } };
        if (link.labelEnd > link.labelStart) {
          scanInline(text, link.labelStart, link.labelEnd, linkStyle, true, runs);
        } else {
          pushRun(runs, link.url, linkStyle);
        }
        i = link.nextIndex;
        continue;
      }
    }

    // 4. Autolink `<https://...>`
    if (ch === '<' && !inLink) {
      const closeAngle = text.indexOf('>', i + 1);
      if (closeAngle !== -1 && closeAngle < end) {
        const candidate = text.slice(i + 1, closeAngle);
        if (!/\s/.test(candidate)) {
          const normalized = normalizeHttpUrl(candidate);
          if (normalized) {
            pushRun(runs, candidate, { ...activeStyle, link: { url: encodeURIComponent(normalized) } });
            i = closeAngle + 1;
            continue;
          }
        }
      }
    }

    // 5. Bare URL `http://...` / `https://...`
    if ((ch === 'h' || ch === 'H') && !inLink) {
      const bare = matchBareUrl(text, i, end);
      if (bare) {
        pushRun(runs, bare.display, { ...activeStyle, link: { url: encodeURIComponent(bare.url) } });
        i = bare.nextIndex;
        continue;
      }
    }

    // 6. Emphasis / Bold / Strikethrough
    if (ch === '*' || ch === '_' || ch === '~') {
      const prev = i > start ? text[i - 1] : '';
      let matched = false;
      const candidates = ch === '*'
        ? [
          { delim: '***', patch: { bold: true, italic: true }, wordBoundary: false },
          { delim: '**', patch: { bold: true }, wordBoundary: false },
          { delim: '*', patch: { italic: true }, wordBoundary: false },
        ]
        : ch === '_'
          ? [
            { delim: '__', patch: { bold: true }, wordBoundary: true },
            { delim: '_', patch: { italic: true }, wordBoundary: true },
          ]
          : [
            { delim: '~~', patch: { strikethrough: true }, wordBoundary: false },
          ];

      for (const { delim, patch, wordBoundary } of candidates) {
        if (!text.startsWith(delim, i)) continue;
        if (wordBoundary && prev && WORD_CHAR.test(prev)) continue;
        const innerStart = i + delim.length;
        if (innerStart >= end || WHITESPACE.test(text[innerStart])) continue;
        const close = findClosingDelimiter(text, innerStart, end, delim, wordBoundary);
        if (close !== -1) {
          scanInline(text, innerStart, close, { ...activeStyle, ...patch }, inLink, runs);
          i = close + delim.length;
          matched = true;
          break;
        }
      }
      if (matched) continue;
    }

    // 7. Plain character
    pushRun(runs, ch, activeStyle);
    i += 1;
  }
}

/** 将单行 Markdown 行内富文本解析为飞书 Docx `elements` 数组。 */
export function parseInlineElements(content) {
  const text = String(content ?? '');
  if (!text) return [{ text_run: { content: '' } }];
  const runs = [];
  scanInline(text, 0, text.length, {}, false, runs);
  if (!runs.length) return [{ text_run: { content: '' } }];
  return runs.map(({ text_run }) => ({ text_run }));
}

const rawTextBlock = (block_type, content, style = {}) => ({
  block_type,
  [BLOCK_KEY[block_type]]: { elements: [{ text_run: { content } }], style },
});

const richTextBlock = (block_type, content, style = {}) => ({
  block_type,
  [BLOCK_KEY[block_type]]: { elements: parseInlineElements(content), style },
});

const indentWidth = (prefix) => {
  let width = 0;
  for (const ch of prefix) width += ch === '\t' ? 2 : 1;
  return width;
};

const isDivider = (line) => /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(line);

/**
 * 将 Markdown 解析为带嵌套层级的块树，支持行内富文本、分割线、待办和缩进嵌套列表。
 * 每个节点形态为 `{ block, children }`，其中 `block` 可直接提交给飞书 `/children` 接口。
 */
export function markdownToBlockTree(markdown) {
  const lines = String(markdown ?? '').replace(/\r\n/g, '\n').split('\n');
  const roots = [];
  const listStack = [];

  const pushTop = (block) => {
    listStack.length = 0;
    roots.push({ block, children: [] });
  };

  const pushList = (indent, block) => {
    const node = { block, children: [] };
    while (listStack.length > 0 && listStack[listStack.length - 1].indent >= indent) {
      listStack.pop();
    }
    if (listStack.length > 0) {
      listStack[listStack.length - 1].node.children.push(node);
    } else {
      roots.push(node);
    }
    listStack.push({ indent, node });
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim()) continue;

    // 围栏代码块（``` 或 ~~~）
    const fence = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/.exec(line);
    if (fence) {
      const marker = fence[1][0];
      const markerLen = fence[1].length;
      const langToken = fence[2].trim().split(/\s+/)[0]?.toLowerCase() ?? '';
      const language = CODE_LANGUAGE[langToken] ?? 1;
      const body = [];
      const closeFence = new RegExp(`^ {0,3}${marker === '`' ? '`' : '~'}{${markerLen},}[ \\t]*$`);
      index += 1;
      while (index < lines.length && !closeFence.test(lines[index])) {
        body.push(lines[index]);
        index += 1;
      }
      pushTop(rawTextBlock(14, body.join('\n'), { language, wrap: true }));
      continue;
    }

    // 标题（# ~ ######）
    const heading = /^ {0,3}(#{1,6})[ \t]+(.*)$/.exec(line);
    if (heading) {
      const title = heading[2].replace(/[ \t]+#+[ \t]*$/, '');
      pushTop(richTextBlock(2 + heading[1].length, title));
      continue;
    }

    // 水平分割线（--- / *** / ___）
    if (isDivider(line)) {
      pushTop({ block_type: 22, divider: {} });
      continue;
    }

    // 任务待办（- [ ] / - [x]），支持缩进嵌套
    const todo = /^([ \t]*)[-*+][ \t]+\[([ xX])\][ \t]+(.*)$/.exec(line);
    if (todo) {
      pushList(indentWidth(todo[1]), richTextBlock(17, todo[3], { done: todo[2].toLowerCase() === 'x' }));
      continue;
    }

    // 无序列表（- / * / +），支持缩进嵌套
    const bullet = /^([ \t]*)[-*+][ \t]+(.*)$/.exec(line);
    if (bullet) {
      pushList(indentWidth(bullet[1]), richTextBlock(12, bullet[2]));
      continue;
    }

    // 有序列表（1. / 1)），支持缩进嵌套
    const ordered = /^([ \t]*)\d+[.)][ \t]+(.*)$/.exec(line);
    if (ordered) {
      pushList(indentWidth(ordered[1]), richTextBlock(13, ordered[2], { sequence: 'auto' }));
      continue;
    }

    // 引用（> ...），跳过纯空白的 `>` 间隔行
    const quote = /^ {0,3}>[ \t]?(.*)$/.exec(line);
    if (quote) {
      if (quote[1].trim()) pushTop(richTextBlock(15, quote[1]));
      continue;
    }

    // 普通段落
    pushTop(richTextBlock(2, line.trim()));
  }

  return roots;
}

function flattenTree(nodes, out = []) {
  for (const node of nodes) {
    out.push(node.block);
    if (node.children.length) flattenTree(node.children, out);
  }
  return out;
}

/** 命令内部把 Markdown 换成飞书原生块。标题、列表、代码块、分割线、待办与行内富文本均各自还原。 */
export function markdownToBlocks(markdown) {
  return flattenTree(markdownToBlockTree(markdown));
}

const cells = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());

/** 一张 Markdown 表：第一行表头，第二行分隔，其余是记录。 */
export function markdownTable(markdown) {
  const rows = String(markdown ?? '').replace(/\r\n/g, '\n').split('\n').map((line) => line.trim()).filter(Boolean);
  if (rows.length < 2) throw new Error('需要一张带表头和分隔行的 Markdown 表');
  const header = cells(rows[0]);
  const separator = cells(rows[1]);
  if (!header.length || header.some((name) => !name) || new Set(header).size !== header.length) throw new Error('表头不能为空或重名');
  if (separator.length !== header.length || separator.some((cell) => !/^:?-+:?$/.test(cell))) throw new Error('第二行必须是表头分隔');
  const records = rows.slice(2).map((line) => {
    const values = cells(line);
    if (values.length !== header.length) throw new Error('表格每一行的列数必须和表头一致');
    return Object.fromEntries(header.map((name, index) => [name, values[index]]));
  });
  return { header, records };
}
