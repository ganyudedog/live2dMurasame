import { describe, expect, it, vi } from 'vitest';
import { registerApp } from '@larksuiteoapi/node-sdk';
import { commands, markdownToBlocks } from './cli.mjs';

vi.mock('@larksuiteoapi/node-sdk', () => ({ registerApp: vi.fn() }));
const create = commands.find(command => command.name === 'feishu.app.create').execute;
const args = { name: 'Demo', description: 'Example' };

describe('feishu.app.create', () => {
  it('publishes the authorization link and returns only the approved app ID', async () => {
    const storage = new Map([['settings', { enabled: true, appId: 'old' }]]);
    registerApp.mockImplementationOnce(async options => {
      expect(options.appPreset).toEqual({ name: 'Demo', desc: 'Example' });
      expect(options.createOnly).toBe(true);
      options.onQRCodeReady({ url: 'https://example.test/approve', expireIn: 60 });
      expect(storage.get('registrationApproval').url).toBe('https://example.test/approve');
      return { client_id: 'sample', client_secret: 'secret' };
    });
    await expect(create(args, { source: 'plugin:live2d.feishu', requestId: 'child' }, '1', { storage })).resolves.toEqual({ appId: 'sample' });
    expect(storage.get('settings')).toEqual({ enabled: true, appId: 'sample', appSecret: 'secret' });
    expect([...storage.keys()]).toEqual(['settings']);
    expect(storage.has('registrationApproval')).toBe(false);
  });
  it.each(['access_denied', 'expired_token'])('clears pending approval after %s', async code => {
    const storage = new Map();
    registerApp.mockImplementationOnce(async options => {
      options.onQRCodeReady({ url: 'https://example.test/approve', expireIn: 60 });
      throw Object.assign(new Error(), { code });
    });
    await expect(create(args, {}, '2', { storage })).rejects.toThrow(code === 'access_denied' ? /拒绝/ : /过期/);
    expect(storage.size).toBe(0);
  });
});

describe('feishu.docx.update', () => {
  const update = commands.find(command => command.name === 'feishu.docx.update').execute;
  const host = { storage: new Map([['settings', { appId: 'app', appSecret: 'secret' }]]) };
  it('converts a heading block into a text patch and preserves rich text elements', async () => {
    const elements = [{ text_run: { content: 'edited', text_element_style: { bold: true } } }];
    const block = { block_id: 'heading', parent_id: 'doc', block_type: 3, heading1: { elements, style: {} } };
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ code: 0, tenant_access_token: 'token' }))
      .mockResolvedValueOnce(Response.json({ code: 0, data: { block } }));
    try {
      await expect(update({ documentId: 'doc', block }, {}, '1', host)).resolves.toEqual({ block });
      const [url, init] = fetch.mock.calls[1];
      expect(url).toMatch(/\/documents\/doc\/blocks\/heading$/);
      expect(init.method).toBe('PATCH');
      expect(JSON.parse(init.body)).toEqual({ update_text_elements: { elements } });
    } finally { fetch.mockRestore(); }
  });
  it('rejects conflicting IDs and unsupported blocks before submission', async () => {
    const args = { documentId: 'doc', block: { block_id: 'table', table: {} } };
    await expect(update({ ...args, blockId: 'other' }, {}, '2', host)).rejects.toThrow(/不一致/);
    await expect(update(args, {}, '3', host)).rejects.toThrow(/文本元素/);
  });
});

const command = (name) => commands.find((item) => item.name === name);
const host = { storage: new Map([['settings', { appId: 'app', appSecret: 'secret' }]]) };
const ok = (data) => Response.json({ code: 0, data });
const token = () => Response.json({ code: 0, tenant_access_token: 'token' });
const responses = (...bodies) => {
  const fetch = vi.spyOn(globalThis, 'fetch');
  for (const body of bodies) fetch.mockResolvedValueOnce(token()).mockResolvedValueOnce(body);
  return fetch;
};
const apiCalls = (fetch) => fetch.mock.calls.filter(([url]) => !String(url).includes('/auth/'));
const markdown = '# 标题\n\n- 一项\n\n```js\nconst n = 1;\n```';

describe('feishu document commands', () => {
  const create = command('feishu.docx.create').execute;
  const apply = command('feishu.docx.applyMarkdown').execute;
  const board = command('feishu.board.create').execute;
  const bitable = command('feishu.bitable.create').execute;

  it('registers the new commands for the same skill audience as document update', () => {
    for (const name of ['feishu.docx.create', 'feishu.docx.applyMarkdown', 'feishu.board.create', 'feishu.bitable.create']) {
      expect(command(name)).toMatchObject({ audience: 'skill', skill: 'feishu' });
    }
    expect(command('feishu.app.create').audience).toBeUndefined();
  });

  it('turns markdown into native blocks instead of one source paragraph', () => {
    const blocks = markdownToBlocks(markdown);
    expect(blocks.map((block) => block.block_type)).toEqual([3, 12, 14]);
    expect(blocks[0].heading1.elements[0].text_run.content).toBe('标题');
    expect(blocks[1].bullet.elements[0].text_run.content).toBe('一项');
    expect(blocks[2].code.style.language).toBe(30);
    expect(JSON.stringify(blocks)).not.toContain('# 标题');
  });

  it('returns the document url after feishu accepts the created blocks', async () => {
    const fetch = responses(ok({ document: { document_id: 'dox1' } }), ok({ children: [{ block_id: 'h' }, { block_id: 'b' }, { block_id: 'c' }] }));
    try {
      await expect(create({ title: '周记', markdown }, {}, '1', host)).resolves.toEqual({
        documentId: 'dox1', url: 'https://feishu.cn/docx/dox1', blockIds: ['h', 'b', 'c'],
      });
      const [url, init] = apiCalls(fetch)[1];
      expect(url).toBe('https://open.feishu.cn/open-apis/docx/v1/documents/dox1/blocks/dox1/children');
      expect(JSON.parse(init.body).index).toBe(-1);
      expect(JSON.parse(init.body).children.map((block) => block.block_type)).toEqual([3, 12, 14]);
    } finally { fetch.mockRestore(); }
  });

  it('keeps the new document when inserting markdown fails and does not claim the body was written', async () => {
    const fetch = responses(ok({ document: { document_id: 'dox1' } }), Response.json({ code: 1, msg: '插入失败' }));
    try {
      const result = await create({ title: '周记', markdown }, {}, '2', host);
      expect(result).toEqual({ documentId: 'dox1', url: 'https://feishu.cn/docx/dox1', error: expect.stringMatching(/插入失败/) });
      expect(result.blockIds).toBeUndefined();
    } finally { fetch.mockRestore(); }
  });

  it('does not create a document when the token is rejected', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ code: 1, msg: '密钥无效' }, { status: 401 }));
    try {
      await expect(create({ title: '周记', markdown }, {}, '3', host)).rejects.toThrow(/鉴权/);
      expect(fetch.mock.calls.some(([url]) => String(url).includes('/documents'))).toBe(false);
    } finally { fetch.mockRestore(); }
  });

  it('inserts markdown after the named block and resolves a wiki link to the docx token', async () => {
    const fetch = responses(
      ok({ node: { obj_type: 'docx', obj_token: 'dox9' } }),
      ok({ items: [
        { block_id: 'dox9', children: ['keep', 'here'] },
        { block_id: 'keep', parent_id: 'dox9' },
        { block_id: 'here', parent_id: 'dox9' },
      ], has_more: false }),
      ok({ children: [{ block_id: 'new' }] }),
    );
    try {
      await expect(apply({ document: 'https://example.feishu.cn/wiki/wikiToken', markdown: '下一段', blockId: 'here' }, {}, '4', host)).resolves.toEqual({
        documentId: 'dox9', url: 'https://feishu.cn/docx/dox9', blockIds: ['new'],
      });
      const [url, init] = apiCalls(fetch)[2];
      expect(url).toBe('https://open.feishu.cn/open-apis/docx/v1/documents/dox9/blocks/dox9/children');
      expect(JSON.parse(init.body).index).toBe(2);
      expect(apiCalls(fetch).some(([called]) => String(called).includes('/wiki/v2/spaces/get_node?token=wikiToken'))).toBe(true);
    } finally { fetch.mockRestore(); }
  });

  it('creates a blank board inside a new document, or in the given document', async () => {
    const fetch = responses(
      ok({ document: { document_id: 'dox-board' } }),
      ok({ children: [{ block_id: 'blk', board: { token: 'board1' } }] }),
      ok({ children: [{ block_id: 'blk2', board: { token: 'board2' } }] }),
    );
    try {
      await expect(board({ title: '草图' }, {}, '5', host)).resolves.toEqual({
        whiteboardId: 'board1', url: 'https://feishu.cn/board/board1', documentId: 'dox-board',
      });
      expect(apiCalls(fetch)[0][0]).toBe('https://open.feishu.cn/open-apis/docx/v1/documents');
      expect(JSON.parse(apiCalls(fetch)[0][1].body)).toEqual({ title: '草图' });
      expect(JSON.parse(apiCalls(fetch)[1][1].body).children).toEqual([{ block_type: 43, board: {} }]);
      await expect(board({ title: '草图', document: 'dox1' }, {}, '6', host)).resolves.toEqual({
        whiteboardId: 'board2', url: 'https://feishu.cn/board/board2', documentId: 'dox1',
      });
      expect(apiCalls(fetch)[2][0]).toBe('https://open.feishu.cn/open-apis/docx/v1/documents/dox1/blocks/dox1/children');
    } finally { fetch.mockRestore(); }
  });

  it('keeps the host document when the board block is rejected', async () => {
    const fetch = responses(
      ok({ document: { document_id: 'dox-board' } }),
      Response.json({ code: 999, msg: 'rejected' }),
    );
    try {
      await expect(board({ title: '草图' }, {}, '16', host)).resolves.toEqual({
        documentId: 'dox-board', url: 'https://feishu.cn/docx/dox-board', error: '飞书接口失败 (999): rejected',
      });
    } finally { fetch.mockRestore(); }
  });

  it('writes text fields and one record per markdown row, and reports a partial write', async () => {
    const fetch = responses(
      ok({ app: { app_token: 'app1', default_table_id: 'tbl1' } }),
      ok({ items: [{ field_id: 'fld', field_name: '文本', is_primary: true, type: 1 }] }),
      ok({ field: { field_id: 'fld', field_name: '名称', type: 1 } }),
      ok({ field: { field_id: 'fld2', field_name: '数量', type: 1 } }),
      ok({ records: [{}, {}] }),
    );
    const table = '| 名称 | 数量 |\n| --- | --- |\n| 笔 | 1 |\n| 纸 | 2 |';
    try {
      await expect(bitable({ name: '采购', markdown: table }, {}, '7', host)).resolves.toEqual({
        appToken: 'app1', tableId: 'tbl1', url: 'https://feishu.cn/base/app1?table=tbl1', recordCount: 2,
      });
      const apis = apiCalls(fetch);
      expect(JSON.parse(apis[2][1].body)).toEqual({ field_name: '名称', type: 1 });
      expect(JSON.parse(apis[3][1].body)).toEqual({ field_name: '数量', type: 1 });
      expect(JSON.parse(apis[4][1].body).records).toEqual([{ fields: { 名称: '笔', 数量: '1' } }, { fields: { 名称: '纸', 数量: '2' } }]);
    } finally { fetch.mockRestore(); }
  });

  it('returns the written count when a later record batch fails and does not claim the document insert', async () => {
    const rows = Array.from({ length: 501 }, (_, index) => `| ${index} |`).join('\n');
    const fetch = responses(
      ok({ app: { app_token: 'app1', default_table_id: 'tbl1', url: 'https://feishu.cn/base/app1' } }),
      ok({ items: [{ field_id: 'fld', is_primary: true }] }),
      ok({ field: { field_id: 'fld' } }),
      ok({ records: [] }),
      Response.json({ code: 1, msg: '写入中断' }),
    );
    try {
      const result = await bitable({ name: '长表', markdown: `| 名称 |\n| --- |\n${rows}`, document: 'dox1' }, {}, '8', host);
      expect(result).toMatchObject({ appToken: 'app1', tableId: 'tbl1', url: 'https://feishu.cn/base/app1', recordCount: 500 });
      expect(result.error).toMatch(/写入中断/);
      expect(result.documentId).toBeUndefined();
    } finally { fetch.mockRestore(); }
  });

  it('returns the table url when the document block is not the written table', async () => {
    const fetch = responses(
      ok({ app: { app_token: 'app1', default_table_id: 'tbl1' } }),
      ok({ items: [{ field_id: 'fld', is_primary: true }] }),
      ok({ field: {} }),
      ok({ records: [{}] }),
      ok({ children: [{ bitable: { token: 'other_tbl' } }] }),
    );
    try {
      const result = await bitable({ name: '采购', markdown: '| 名称 |\n| --- |\n| 笔 |', document: 'dox1' }, {}, '9', host);
      expect(result.recordCount).toBe(1);
      expect(result.documentId).toBeUndefined();
      expect(result.error).toMatch(/没有放进/);
    } finally { fetch.mockRestore(); }
  });
});
