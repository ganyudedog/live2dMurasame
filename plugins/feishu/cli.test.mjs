import { describe, expect, it, vi } from 'vitest';
import { registerApp } from '@larksuiteoapi/node-sdk';
import { commands, markdownToBlocks, markdownToBlockTree, parseInlineElements } from './cli.mjs';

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

  it('parses inline bold, italic, strikethrough, inline code, markdown links, and bare urls', () => {
    expect(parseInlineElements('**链接**：http://www.gamelook.com.cn/2026/12/609010/')).toEqual([
      { text_run: { content: '链接', text_element_style: { bold: true } } },
      { text_run: { content: '：' } },
      {
        text_run: {
          content: 'http://www.gamelook.com.cn/2026/12/609010/',
          text_element_style: { link: { url: encodeURIComponent('http://www.gamelook.com.cn/2026/12/609010/') } },
        },
      },
    ]);

    expect(parseInlineElements('**一句话说明：** 标识 `__vite-browser-external` 与 `server.fs`，见 [**文档**](https://example.com/a_(b))。')).toEqual([
      { text_run: { content: '一句话说明：', text_element_style: { bold: true } } },
      { text_run: { content: ' 标识 ' } },
      { text_run: { content: '__vite-browser-external', text_element_style: { inline_code: true } } },
      { text_run: { content: ' 与 ' } },
      { text_run: { content: 'server.fs', text_element_style: { inline_code: true } } },
      { text_run: { content: '，见 ' } },
      {
        text_run: {
          content: '文档',
          text_element_style: { bold: true, link: { url: encodeURIComponent('https://example.com/a_(b)') } },
        },
      },
      { text_run: { content: '。' } },
    ]);

    expect(parseInlineElements('~~旧版~~ *斜体* ***加粗斜体*** <https://feishu.cn>')).toEqual([
      { text_run: { content: '旧版', text_element_style: { strikethrough: true } } },
      { text_run: { content: ' ' } },
      { text_run: { content: '斜体', text_element_style: { italic: true } } },
      { text_run: { content: ' ' } },
      { text_run: { content: '加粗斜体', text_element_style: { bold: true, italic: true } } },
      { text_run: { content: ' ' } },
      { text_run: { content: 'https://feishu.cn', text_element_style: { link: { url: encodeURIComponent('https://feishu.cn/') } } } },
    ]);
  });

  it('avoids false positives on snake_case, math, windows paths, non-http links, and keeps code blocks raw', () => {
    expect(parseInlineElements('变量 foo_bar_baz 和 2 * 3 * 4 与 C:\\Users\\test\\file 和 [本地](relative.md)')).toEqual([
      { text_run: { content: '变量 foo_bar_baz 和 2 * 3 * 4 与 C:\\Users\\test\\file 和 [本地](relative.md)' } },
    ]);
    expect(parseInlineElements('详情（https://en.wikipedia.org/wiki/Foo_(bar)），以及 https://example.com/p.')).toEqual([
      { text_run: { content: '详情（' } },
      {
        text_run: {
          content: 'https://en.wikipedia.org/wiki/Foo_(bar)',
          text_element_style: { link: { url: encodeURIComponent('https://en.wikipedia.org/wiki/Foo_(bar)') } },
        },
      },
      { text_run: { content: '），以及 ' } },
      {
        text_run: {
          content: 'https://example.com/p',
          text_element_style: { link: { url: encodeURIComponent('https://example.com/p') } },
        },
      },
      { text_run: { content: '.' } },
    ]);
    expect(parseInlineElements('\\*转义\\* 与未闭合 **文本')).toEqual([
      { text_run: { content: '*转义* 与未闭合 **文本' } },
    ]);

    const codeBlocks = markdownToBlocks('```ts\nconst x = "**raw** https://example.com";\n```');
    expect(codeBlocks).toEqual([
      {
        block_type: 14,
        code: {
          elements: [{ text_run: { content: 'const x = "**raw** https://example.com";' } }],
          style: { language: 63, wrap: true },
        },
      },
    ]);
  });

  it('converts dividers, todos, quotes, and nested lists into a block tree and inserts children under parent blocks', async () => {
    const richDoc = [
      '## 概览',
      '> 第一行 **重点**',
      '>',
      '> 第二行',
      '---',
      '- [ ] 待办项',
      '- [x] 已完成项',
      '- 父条目',
      '  - **链接**：https://example.com/a',
      '  - 子说明',
      '    - 孙级要点',
    ].join('\n');

    const tree = markdownToBlockTree(richDoc);
    expect(tree.map((node) => node.block.block_type)).toEqual([4, 15, 15, 22, 17, 17, 12]);
    expect(tree[3].block).toEqual({ block_type: 22, divider: {} });
    expect(tree[4].block.todo.style).toEqual({ done: false });
    expect(tree[5].block.todo.style).toEqual({ done: true });
    expect(tree[6].children.map((child) => child.block.block_type)).toEqual([12, 12]);
    expect(tree[6].children[1].children.map((grand) => grand.block.block_type)).toEqual([12]);

    const fetch = responses(
      ok({ document: { document_id: 'dox-rich' } }),
      ok({ children: [
        { block_id: 'h2' },
        { block_id: 'q1' },
        { block_id: 'q2' },
        { block_id: 'div' },
        { block_id: 't1' },
        { block_id: 't2' },
        { block_id: 'p1' },
      ] }),
      ok({ children: [{ block_id: 'c1' }, { block_id: 'c2' }] }),
      ok({ children: [{ block_id: 'g1' }] }),
    );
    try {
      const result = await create({ title: '富文本测试', markdown: richDoc }, {}, 'rich-1', host);
      expect(result).toEqual({
        documentId: 'dox-rich',
        url: 'https://feishu.cn/docx/dox-rich',
        blockIds: ['h2', 'q1', 'q2', 'div', 't1', 't2', 'p1', 'c1', 'c2', 'g1'],
      });
      const apis = apiCalls(fetch);
      expect(apis[1][0]).toBe('https://open.feishu.cn/open-apis/docx/v1/documents/dox-rich/blocks/dox-rich/children');
      expect(apis[2][0]).toBe('https://open.feishu.cn/open-apis/docx/v1/documents/dox-rich/blocks/p1/children');
      expect(apis[3][0]).toBe('https://open.feishu.cn/open-apis/docx/v1/documents/dox-rich/blocks/c2/children');
      const childPayload = JSON.parse(apis[2][1].body).children;
      expect(childPayload[0].bullet.elements).toEqual([
        { text_run: { content: '链接', text_element_style: { bold: true } } },
        { text_run: { content: '：' } },
        {
          text_run: {
            content: 'https://example.com/a',
            text_element_style: { link: { url: encodeURIComponent('https://example.com/a') } },
          },
        },
      ]);
    } finally { fetch.mockRestore(); }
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
