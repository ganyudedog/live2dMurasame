import { registerApp } from '@larksuiteoapi/node-sdk';

import { startService } from './main.mjs';
let stopService;
export function activate(host) { stopService?.(); stopService = startService(host.storage, host.report); }
export function dispose() { stopService?.(); stopService = undefined; }

const API = 'https://open.feishu.cn/open-apis';
const getCredentials = async (host) => {
  const credentials = await host.storage.get('settings');
  if (!credentials?.appId || !credentials?.appSecret) throw new Error('飞书插件未配置 App ID 和 App Secret');
  return credentials;
};
const token = async (credentials) => {
  const response = await fetch(`${API}/auth/v3/tenant_access_token/internal`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ app_id: credentials.appId, app_secret: credentials.appSecret }) });
  const body = await response.json();
  if (!response.ok || body.code !== 0) throw new Error(`飞书鉴权失败: ${body.msg ?? response.status}`);
  return body.tenant_access_token;
};
const request = async (credentials, path, init = {}) => {
  const accessToken = await token(credentials);
  const response = await fetch(`${API}${path}`, { ...init, headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json', ...(init.headers ?? {}) } });
  const body = await response.json();
  if (!response.ok || body.code !== 0) throw Object.assign(new Error(`飞书接口失败 (${body.code ?? response.status}): ${body.msg ?? response.status}`), { code: body.code });
  return body.data ?? body;
};
let registering = false;
async function createApplication({ name, description }, _context, _invocationId, host) {
  if (_context.source === 'plugin:live2d.feishu') {
    const incoming = _context.requestId?.startsWith('feishu:') && host.storage.get(`message.${_context.requestId.slice(7)}`);
    if (!(incoming?.isOwner || incoming?.isDeveloper) || incoming.senderId !== _context.senderId || incoming.conversationId !== _context.conversationId) throw new Error('创建应用需要开发者身份');
  }
  if (registering) throw new Error('已有应用正在等待飞书授权');
  registering = true;
  try {
    const result = await registerApp({
      createOnly: true,
      appPreset: { name, desc: description },
      addons: { preset: false },
      onQRCodeReady({ url, expireIn }) {
        host.storage.set('registrationApproval', { name, url, expiresAt: Date.now() + expireIn * 1000 });
      },
    });
    host.storage.set('settings', { ...host.storage.get('settings'), appId: result.client_id, appSecret: result.client_secret });
    return { appId: result.client_id };
  } catch (error) {
    if (error?.code === 'access_denied') throw new Error('用户已拒绝创建飞书应用');
    if (error?.code === 'expired_token') throw new Error('飞书应用创建授权已过期');
    throw error;
  } finally {
    registering = false;
    host.storage.delete('registrationApproval');
  }
}
async function readDocument({ document, pageToken }, _context, _invocationId, host) {
  const credentials = await getCredentials(host);
  let documentId = document.trim();
  let wiki = false;
  if (!/^[a-zA-Z0-9]+$/.test(documentId)) {
    const url = new URL(documentId);
    const match = url.pathname.match(/^\/(wiki|docx)\/([a-zA-Z0-9]+)\/?$/);
    if (url.protocol !== 'https:' || !/(^|\.)(feishu\.cn|larksuite\.com)$/.test(url.hostname) || !match) throw new Error('请提供飞书 docx 或 wiki 链接或文档 ID');
    documentId = match[2];
    wiki = match[1] === 'wiki';
  }
  const params = new URLSearchParams({ page_size: '20' });
  if (pageToken) params.set('page_token', pageToken);
  const blocks = id => request(credentials, `/docx/v1/documents/${encodeURIComponent(id)}/blocks?${params}`);
  let page;
  try {
    page = await blocks(documentId);
  } catch (error) {
    if (!wiki || ![1770002, 1770004, 1770007, 1770032].includes(error.code)) throw error;
    const { node } = await request(credentials, `/wiki/v2/spaces/get_node?token=${documentId}`);
    if (node.obj_type !== 'docx') throw new Error(`该知识库节点的类型为 ${node.obj_type}`);
    documentId = node.obj_token;
    page = await blocks(documentId);
  }
  return { documentId, ...page };
}
async function updateDocument({ documentId, blockId, block }, _context, _invocationId, host) {
  const id = block.block_id;
  if (typeof id !== 'string' || !id.trim()) throw new Error('请传入读取结果中带 block_id 的完整块');
  if (blockId !== undefined && blockId !== id) throw new Error('blockId 与目标块的 block_id 不一致');
  const content = Object.entries(block).find(([key]) => /^(page|text|heading[1-9]|bullet|ordered|code|quote|todo)$/.test(key))?.[1];
  if (!Array.isArray(content?.elements)) throw new Error('该块没有可更新的文本元素');
  return request(await getCredentials(host), `/docx/v1/documents/${encodeURIComponent(documentId)}/blocks/${encodeURIComponent(id)}`, {
    method: 'PATCH', body: JSON.stringify({ update_text_elements: { elements: content.elements } }),
  });
}
const documentUrl = (documentId) => `https://feishu.cn/docx/${documentId}`;
const failure = (error) => error instanceof Error ? error.message : String(error);
const BLOCK_KEY = { 2: 'text', 3: 'heading1', 4: 'heading2', 5: 'heading3', 6: 'heading4', 7: 'heading5', 8: 'heading6', 12: 'bullet', 13: 'ordered', 14: 'code', 15: 'quote' };
const CODE_LANGUAGE = { text: 1, javascript: 30, js: 30, typescript: 63, ts: 63, python: 49, py: 49, go: 22, rust: 53, java: 29, json: 28, bash: 7, sh: 60, shell: 60, sql: 56, html: 24, css: 12, yaml: 67, yml: 67, markdown: 39, md: 39 };
const textBlock = (block_type, content, style = {}) => ({ block_type, [BLOCK_KEY[block_type]]: { elements: [{ text_run: { content } }], style } });
/** 命令内部把 Markdown 换成飞书原生块。标题、列表、代码块各自成块，不把源码塞进一个文本块。 */
export function markdownToBlocks(markdown) {
  const lines = String(markdown ?? '').replace(/\r\n/g, '\n').split('\n');
  const blocks = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim()) continue;
    const fence = /^```([^`]*)\s*$/.exec(line);
    if (fence) {
      const language = CODE_LANGUAGE[fence[1].trim().toLowerCase()] ?? 1;
      const body = [];
      index += 1;
      while (index < lines.length && !lines[index].startsWith('```')) { body.push(lines[index]); index += 1; }
      blocks.push(textBlock(14, body.join('\n'), { language, wrap: true }));
      continue;
    }
    const heading = /^(#{1,6})[ \t]+(.*)$/.exec(line);
    if (heading) { blocks.push(textBlock(2 + heading[1].length, heading[2])); continue; }
    const bullet = /^[-*][ \t]+(.*)$/.exec(line);
    if (bullet) { blocks.push(textBlock(12, bullet[1])); continue; }
    const ordered = /^\d+[.)][ \t]+(.*)$/.exec(line);
    if (ordered) { blocks.push(textBlock(13, ordered[1], { sequence: 'auto' })); continue; }
    const quote = /^>[ \t]?(.*)$/.exec(line);
    if (quote) { blocks.push(textBlock(15, quote[1])); continue; }
    blocks.push(textBlock(2, line));
  }
  return blocks;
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
async function documentIdFrom(credentials, document) {
  const raw = String(document ?? '').trim();
  if (!raw) throw new Error('请提供飞书 docx 或 wiki 链接或文档 ID');
  if (/^[a-zA-Z0-9]+$/.test(raw)) return raw;
  const url = new URL(raw);
  const match = url.pathname.match(/^\/(wiki|docx)\/([a-zA-Z0-9]+)\/?$/);
  if (url.protocol !== 'https:' || !/(^|\.)(feishu\.cn|larksuite\.com)$/.test(url.hostname) || !match) throw new Error('请提供飞书 docx 或 wiki 链接或文档 ID');
  if (match[1] === 'docx') return match[2];
  const { node } = await request(credentials, `/wiki/v2/spaces/get_node?token=${match[2]}`);
  if (node.obj_type !== 'docx') throw new Error(`该知识库节点的类型为 ${node.obj_type}`);
  return node.obj_token;
}
async function insertChildren(credentials, documentId, parentId, children, index = -1) {
  const created = [];
  for (let offset = 0; offset < children.length; offset += 50) {
    const batch = children.slice(offset, offset + 50);
    const page = await request(credentials, `/docx/v1/documents/${encodeURIComponent(documentId)}/blocks/${encodeURIComponent(parentId)}/children`, {
      method: 'POST', body: JSON.stringify({ children: batch, index: index < 0 ? -1 : index + offset }),
    });
    created.push(...(page.children ?? []));
  }
  return created;
}
async function blockIdsAfter(credentials, documentId, blockId) {
  const items = [];
  let pageToken = '';
  do {
    const params = new URLSearchParams({ page_size: '500' });
    if (pageToken) params.set('page_token', pageToken);
    const page = await request(credentials, `/docx/v1/documents/${encodeURIComponent(documentId)}/blocks?${params}`);
    items.push(...(page.items ?? []));
    pageToken = page.has_more ? page.page_token ?? '' : '';
  } while (pageToken);
  const target = items.find((item) => item.block_id === blockId);
  if (!target?.parent_id) throw new Error('文档中没有这个块');
  const parent = items.find((item) => item.block_id === target.parent_id);
  const siblings = parent?.children ?? items.filter((item) => item.parent_id === target.parent_id).map((item) => item.block_id);
  const at = siblings.indexOf(blockId);
  if (at < 0) throw new Error('文档中没有这个块');
  return { parentId: target.parent_id, index: at + 1 };
}
async function createDocument({ title, markdown }, _context, _invocationId, host) {
  const blocks = markdownToBlocks(markdown);
  if (!blocks.length) throw new Error('Markdown 没有可写入的块');
  const credentials = await getCredentials(host);
  const created = await request(credentials, '/docx/v1/documents', { method: 'POST', body: JSON.stringify({ title }) });
  const documentId = created.document?.document_id;
  if (!documentId) throw new Error('飞书没有返回文档标识');
  const url = documentUrl(documentId);
  try {
    const inserted = await insertChildren(credentials, documentId, documentId, blocks);
    return { documentId, url, blockIds: inserted.map((block) => block.block_id).filter(Boolean) };
  } catch (error) {
    return { documentId, url, error: failure(error) };
  }
}
async function applyMarkdown({ document, markdown, blockId }, _context, _invocationId, host) {
  const blocks = markdownToBlocks(markdown);
  if (!blocks.length) throw new Error('Markdown 没有可写入的块');
  const credentials = await getCredentials(host);
  const documentId = await documentIdFrom(credentials, document);
  const place = blockId ? await blockIdsAfter(credentials, documentId, blockId) : { parentId: documentId, index: -1 };
  const url = documentUrl(documentId);
  try {
    const inserted = await insertChildren(credentials, documentId, place.parentId, blocks, place.index);
    return { documentId, url, blockIds: inserted.map((block) => block.block_id).filter(Boolean) };
  } catch (error) {
    return { documentId, url, error: failure(error) };
  }
}
async function createBoard({ title, document }, _context, _invocationId, host) {
  const credentials = await getCredentials(host);
  let documentId;
  if (document) documentId = await documentIdFrom(credentials, document);
  else {
    const created = await request(credentials, '/docx/v1/documents', { method: 'POST', body: JSON.stringify({ title }) });
    documentId = created.document?.document_id;
    if (!documentId) throw new Error('飞书没有返回文档标识');
  }
  const url = documentUrl(documentId);
  try {
    const inserted = await insertChildren(credentials, documentId, documentId, [{ block_type: 43, board: {} }]);
    const whiteboardId = inserted[0]?.board?.token;
    if (!whiteboardId) return { documentId, url, error: '文档没有返回画板' };
    return { whiteboardId, url: `https://feishu.cn/board/${whiteboardId}`, documentId };
  } catch (error) {
    return { documentId, url, error: failure(error) };
  }
}
async function textFields(credentials, appToken, tableId, header) {
  const listed = await request(credentials, `/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/fields?page_size=100`);
  const fields = listed.items ?? [];
  const primary = fields.find((field) => field.is_primary) ?? fields[0];
  if (!primary?.field_id) throw new Error('飞书没有返回可改名的表头字段');
  await request(credentials, `/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/fields/${encodeURIComponent(primary.field_id)}`, {
    method: 'PUT', body: JSON.stringify({ field_name: header[0], type: 1 }),
  });
  for (const field_name of header.slice(1)) {
    await request(credentials, `/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/fields`, {
      method: 'POST', body: JSON.stringify({ field_name, type: 1 }),
    });
  }
}
async function createBitable({ name, markdown, document }, _context, _invocationId, host) {
  const table = markdownTable(markdown);
  const credentials = await getCredentials(host);
  const created = await request(credentials, '/bitable/v1/apps', { method: 'POST', body: JSON.stringify({ name }) });
  const appToken = created.app?.app_token;
  const tableId = created.app?.default_table_id;
  if (!appToken || !tableId) throw new Error('飞书没有返回多维表格标识');
  const result = { appToken, tableId, url: created.app.url || `https://feishu.cn/base/${appToken}?table=${tableId}`, recordCount: 0 };
  try {
    await textFields(credentials, appToken, tableId, table.header);
    for (let offset = 0; offset < table.records.length; offset += 500) {
      const records = table.records.slice(offset, offset + 500).map((fields) => ({ fields }));
      await request(credentials, `/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/records/batch_create`, {
        method: 'POST', body: JSON.stringify({ records }),
      });
      result.recordCount += records.length;
    }
  } catch (error) {
    return { ...result, error: failure(error) };
  }
  if (!document) return result;
  try {
    const documentId = await documentIdFrom(credentials, document);
    const inserted = await insertChildren(credentials, documentId, documentId, [{ block_type: 18, bitable: { token: `${appToken}_${tableId}`, view_type: 1 } }]);
    const token = inserted[0]?.bitable?.token ?? '';
    if (!token.startsWith(`${appToken}_`)) return { ...result, error: '文档没有放进这张已写入的多维表格' };
    return { ...result, documentId };
  } catch (error) {
    return { ...result, error: failure(error) };
  }
}
const told = '把返回的 url 原样写进回复。结果里有 error 时说明失败原因，不要把正文、画板或记录说成已经完整写入；没有 documentId 就不要说已经放进文档。';
export const commands = [
  {
    name: 'feishu.docx.read', skill: 'feishu', description: '读取飞书文档链接或 ID，返回正文块和可用于编辑的 block_id。',
    instructions: '遇到飞书 docx 或 wiki 文档链接时，用 feishu.docx.read 读取目标。按需用 pageToken 翻页。只有用户明确要求修改时，才修改目标块 elements 中的文字，保留其余元素，然后把 documentId 和修改后的完整块传给 feishu.docx.update。',
    parameters: { type: 'object', required: ['document'], properties: { document: { type: 'string' }, pageToken: { type: 'string' } }, additionalProperties: false },
    execute: readDocument,
  },
  {
    name: 'feishu.docx.update', skill: 'feishu', description: '更新已读取文档块的文本元素。传入 documentId 和修改后的完整块。',
    parameters: { type: 'object', required: ['documentId', 'block'], properties: {
      documentId: { type: 'string' }, blockId: { type: 'string', description: '可省略，若提供须与 block.block_id 一致' },
      block: { type: 'object', description: 'feishu.docx.read 返回的一个完整文本类块，保留 block_id 和修改后的 elements' },
    }, additionalProperties: false },
    execute: updateDocument,
  },
  {
    name: 'feishu.docx.create', audience: 'skill', skill: 'feishu', description: '创建飞书文档，并把 Markdown 转成标题、列表、代码块等原生块后插入。',
    instructions: `用户要求新建文档并给出 Markdown 时使用。${told}`,
    parameters: { type: 'object', required: ['title', 'markdown'], properties: { title: { type: 'string' }, markdown: { type: 'string', description: '正文 Markdown，由命令转成文档块' } }, additionalProperties: false },
    execute: createDocument,
  },
  {
    name: 'feishu.docx.applyMarkdown', audience: 'skill', skill: 'feishu', description: '把 Markdown 转成文档块，追加到文档末尾，或插到指定块之后。不删除已有块。',
    instructions: `用户要求改已有文档、且内容跨段落时使用。只改一块已有文字仍用 feishu.docx.update。blockId 省略则追加到文末；给出时插到该块之后。${told}`,
    parameters: { type: 'object', required: ['document', 'markdown'], properties: {
      document: { type: 'string', description: '文档链接或 documentId' }, markdown: { type: 'string' },
      blockId: { type: 'string', description: '省略则追加到文末；给出则插到这个块之后' },
    }, additionalProperties: false },
    execute: applyMarkdown,
  },
  {
    name: 'feishu.board.create', audience: 'skill', skill: 'feishu', description: '创建空白画板。画板只能放在文档里：给了文档就插入该文档，否则先建一篇同名文档再插入。不绘制节点或连线。',
    instructions: `用户要求画板时使用。返回的是空白画板，不要说上面已有图形。没有传入文档时，documentId 是新建的承载文档。${told}`,
    parameters: { type: 'object', required: ['title'], properties: { title: { type: 'string' }, document: { type: 'string', description: '可选。文档链接或 documentId。省略时先建一篇标题相同的文档，再把画板放进去' } }, additionalProperties: false },
    execute: createBoard,
  },
  {
    name: 'feishu.bitable.create', audience: 'skill', skill: 'feishu', description: '用一张 Markdown 表创建多维表格。表头成为文本字段，表体成为记录。给了文档时插入多维表格块。',
    instructions: `用户给出一张 Markdown 表并要求做成多维表格时使用。字段都是文本，不要声称有人员、日期、单选或公式。recordCount 是已写入的表体行数。${told}`,
    parameters: { type: 'object', required: ['name', 'markdown'], properties: {
      name: { type: 'string' }, markdown: { type: 'string', description: '一张 Markdown 表' },
      document: { type: 'string', description: '可选。文档链接或 documentId，给出则插入多维表格块' },
    }, additionalProperties: false },
    execute: createBitable,
  },
  { name: 'feishu.app.create', skill: 'feishu', description: '调用飞书开放平台创建应用', parameters: { type: 'object', required: ['name', 'description'], properties: { name: { type: 'string' }, description: { type: 'string' } }, additionalProperties: false }, execute: createApplication },
];
