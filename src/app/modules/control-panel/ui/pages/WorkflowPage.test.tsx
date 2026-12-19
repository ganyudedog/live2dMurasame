// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import WorkflowPage from './WorkflowPage';
import { requestStructuredLLM } from '@app/modules/ai/modules/llm/infrastructure/llmClient';
import type { ChatConfig } from '@app/shared/state-bus/sharedStateTypes';

vi.mock('@app/modules/ai/modules/llm/infrastructure/llmClient', () => ({ requestStructuredLLM: vi.fn() }));

type Op = { action: string; source: string; kind?: string; key?: string; previous?: string | null };
const config: ChatConfig = { model: 'fixture', apiKey: '', baseURL: '', displayLang: 'zh' };

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.mocked(requestStructuredLLM).mockReset();
  document.body.innerHTML = '';
});

async function mount() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<WorkflowPage config={config} />));
  const find = (label: string, role = 'button') => Array.from(host.querySelectorAll<HTMLElement>(role === 'tab' ? '[role=tab]' : 'button'))
    .find(item => role === 'tab' ? item.textContent?.includes(label) : item.textContent === label);
  return {
    host,
    settle: () => act(async () => { await vi.advanceTimersByTimeAsync(250); }),
    click: (label: string, role = 'button') => act(async () => {
      const button = find(label, role) as HTMLButtonElement | undefined;
      expect(button?.disabled, label).toBe(false);
      button!.click();
    }),
    input: (label: string, value: string) => act(async () => {
      const el = host.querySelector('[aria-label="' + label + '"]')!;
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')!.set!.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }),
    upload: async (text: string, name = 'import.md') => {
      const file = host.querySelector('input[type=file]')!;
      Object.defineProperty(file, 'files', { configurable: true, value: [{ name, size: text.length, text: async () => text }] });
      await act(async () => { file.dispatchEvent(new Event('change', { bubbles: true })); });
    },
    unmount: () => act(async () => root.unmount()),
  };
}

it('keeps imported text and agent corrections in the editor until the user saves', async () => {
  const saved: Op[] = [];
  const source = '---\nname: demo\ndescription: Review\nscope: {channels: [room]}\ncommands: [demo.read]\n---\n# Review';
  vi.stubGlobal('workflowEditor', async (op: Op) => {
    if (op.action === 'list' || op.action === 'capabilities') return [];
    if (op.action === 'save') saved.push(op);
    if (op.action === 'read') return saved.at(-1)?.source;
    return op.source === source
      ? { name: 'demo', description: 'Review', channels: ['room'], commands: ['demo.read'], body: '# Review' }
      : { issue: '缺少前言', body: op.source };
  });
  vi.mocked(requestStructuredLLM).mockResolvedValue({ rawText: JSON.stringify({ source }) } as Awaited<ReturnType<typeof requestStructuredLLM>>);
  const page = await mount();
  await page.upload('Review');
  await page.settle();
  expect(page.host.textContent).toContain('保存草稿');
  expect(requestStructuredLLM).not.toHaveBeenCalled();
  await page.click('Agent 校验纠正');
  await page.settle();
  expect(page.host.textContent).toContain('授权命令');
  expect(page.host.textContent).toContain('demo.read');
  expect(saved).toEqual([]);
  await page.click('源码', 'tab');
  expect(page.host.querySelector('textarea')?.value).toBe(source);
  await page.click('保存');
  expect(saved).toMatchObject([{ kind: 'workflow', key: 'demo', source, previous: null }]);
  await page.unmount();
});

it('creates flows from their own tab and syncs remote changes without replacing edits', async () => {
  const name = '代码审查review';
  const source = '---\nname: 代码审查review\nmount: [{command: gh.pr.review, execute: false}]\n---\n先检查改动';
  let saved = '';
  let notify = () => {};
  const unsubscribe = vi.fn();
  const saves: Op[] = [];
  vi.stubGlobal('onWorkflowChanged', (cb: () => void) => { notify = cb; return unsubscribe; });
  vi.stubGlobal('workflowEditor', async (op: Op) => {
    if (op.action === 'list') return saved ? [{ key: name, flow: true, summary: 'gh.pr.review' }] : [];
    if (op.action === 'capabilities') return op.kind === 'flow' ? [{ name: 'gh.pr.review', description: '提交评审' }] : [];
    if (op.action === 'read') return saved;
    if (op.action === 'save') { saved = op.source; saves.push(op); }
    if (!op.source.startsWith('---')) return { flow: op.kind === 'flow', issue: '缺少前言', body: op.source };
    return { name, flow: true, body: op.source.split('---').at(-1), mount: [{ command: 'gh.pr.review', execute: false }] };
  });
  const model = vi.mocked(requestStructuredLLM);
  model.mockResolvedValue({ rawText: JSON.stringify({ source }) } as Awaited<ReturnType<typeof requestStructuredLLM>>);
  const page = await mount();
  expect(page.host.textContent).not.toContain('新建流程 Skill');
  await page.click('流程 Skill', 'tab');
  await act(async () => { (page.host.querySelector('button[aria-label="新建或导入流程 Skill"]') as HTMLButtonElement).click(); });
  await act(async () => { (document.querySelector('[role=menu] [role=menuitem]') as HTMLButtonElement).click(); });
  expect(document.querySelector('[role=menu]')).toBeNull();
  await page.input('流程名称', name);
  await page.input('流程源码', '提交评审前先检查改动');
  await page.click('Agent 校验纠正');
  const request = model.mock.calls.at(-1)![1];
  expect(request.systemPrompt).toContain('支持中文');
  expect(request.systemPrompt).toContain('execute: false');
  expect(request.systemPrompt).not.toMatch(/scope|channels|constraints/);
  expect(JSON.parse(request.userPrompt)).toMatchObject({ kind: 'flow', name, source: '提交评审前先检查改动', capabilities: [{ name: 'gh.pr.review' }] });
  await page.settle();
  expect(page.host.textContent).toContain('首次只读');
  expect(saved).toBe('');
  await page.click('保存');
  expect(saves).toMatchObject([{ kind: 'flow', key: name, source }]);
  saved = source.replace('先检查改动', '远端更新');
  await act(async () => notify());
  await page.settle();
  expect(page.host.textContent).toContain('远端更新');
  await page.click('源码', 'tab');
  await page.input('流程源码', '我的草稿');
  await act(async () => notify());
  expect(page.host.querySelector('textarea')?.value).toBe('我的草稿');
  await page.unmount();
  expect(unsubscribe).toHaveBeenCalled();
});

it('asks before importing a file of the other kind and never opens it under the wrong tab', async () => {
  const source = '---\nname: review\nmount: [{command: gh.pr.review, execute: false}]\n---\n检查';
  vi.stubGlobal('workflowEditor', async (op: Op) => {
    if (op.action === 'list' || op.action === 'capabilities') return [];
    return { name: 'review', flow: true, body: '检查', mount: [{ command: 'gh.pr.review', execute: false }] };
  });
  const confirm = vi.fn(() => false);
  vi.stubGlobal('confirm', confirm);
  const page = await mount();
  await page.upload(source);
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining('流程 Skill'));
  expect(page.host.querySelector('textarea, [aria-label="工作流名称"]')).toBeNull();

  confirm.mockReturnValue(true);
  await page.upload(source);
  await page.settle();
  expect(page.host.querySelector('[role=tab][aria-selected=true]')?.textContent).toContain('流程 Skill');
  expect((page.host.querySelector('[aria-label="流程名称"]') as HTMLInputElement).value).toBe('review');
  await page.unmount();
});

it('creates personal knowledge entries with agent completion and lays out tab label and count on opposite sides', async () => {
  const name = 'project-alpha';
  const source = '---\nkind: knowledge\nname: project-alpha\ndescription: Alpha 项目说明\naliases: [Alpha, 订单中台]\nscope: {channels: []}\n---\n# 架构\n负责中台研发。';
  let saved = '';
  const saves: Op[] = [];
  vi.stubGlobal('workflowEditor', async (op: Op) => {
    if (op.action === 'list') return saved ? [{ key: name, kind: 'knowledge', summary: 'Alpha 项目说明' }] : [];
    if (op.action === 'capabilities') return [];
    if (op.action === 'read') return saved;
    if (op.action === 'save') { saved = op.source; saves.push(op); }
    if (!op.source.startsWith('---')) return { kind: 'knowledge', flow: false, issue: '缺少前言', body: op.source };
    return {
      kind: 'knowledge',
      flow: false,
      name,
      description: 'Alpha 项目说明',
      aliases: ['Alpha', '订单中台'],
      channels: [],
      body: '# 架构\n负责中台研发。',
    };
  });
  const model = vi.mocked(requestStructuredLLM);
  model.mockResolvedValue({ rawText: JSON.stringify({ source }) } as Awaited<ReturnType<typeof requestStructuredLLM>>);

  const page = await mount();
  const tabs = Array.from(page.host.querySelectorAll<HTMLElement>('[role=tablist][aria-label="类型"] [role=tab]'));
  expect(tabs).toHaveLength(3);
  for (const tab of tabs) expect(tab.className).toContain('justify-between');

  await page.click('知识库', 'tab');
  await page.click('新建知识库');
  await page.input('知识库名称', name);
  await page.input('知识库源码', '我负责 Alpha 订单中台研发');
  await page.click('Agent 校验纠正');
  const request = model.mock.calls.at(-1)![1];
  expect(request.systemPrompt).toContain('kind: knowledge');
  expect(request.systemPrompt).not.toContain('commands: [');
  expect(JSON.parse(request.userPrompt)).toMatchObject({ kind: 'knowledge', name, source: '我负责 Alpha 订单中台研发' });
  await page.settle();
  expect(page.host.textContent).toContain('检索别名');
  expect(page.host.textContent).toContain('订单中台');
  expect(page.host.textContent).toContain('仅主人可见');
  expect(saved).toBe('');
  await page.click('保存');
  expect(saves).toMatchObject([{ kind: 'knowledge', key: name, source, previous: null }]);
  await page.unmount();
});

it('auto-wraps plain Markdown files imported into the knowledge tab so owners can save directly', async () => {
  const saves: Op[] = [];
  vi.stubGlobal('workflowEditor', async (op: Op) => {
    if (op.action === 'list' || op.action === 'capabilities') return [];
    if (op.action === 'save') saves.push(op);
    if (op.action === 'read') return saves.at(-1)?.source ?? '';
    if (op.source.includes('kind: knowledge')) {
      return {
        kind: 'knowledge',
        flow: false,
        name: 'release-guide',
        description: '发布流程',
        aliases: [],
        channels: [],
        body: '# 发布流程\n每周三封板。',
      };
    }
    return { kind: op.kind ?? 'workflow', flow: false, issue: '缺少前言', body: op.source };
  });

  const page = await mount();
  await page.click('知识库', 'tab');
  await page.upload('# 发布流程\n每周三封板。', 'release-guide.md');
  await page.settle();
  expect((page.host.querySelector('[aria-label="知识库名称"]') as HTMLInputElement).value).toBe('release-guide');
  expect(page.host.textContent).toContain('仅主人可见');
  expect(requestStructuredLLM).not.toHaveBeenCalled();
  await page.click('保存');
  expect(saves).toHaveLength(1);
  expect(saves[0]).toMatchObject({ kind: 'knowledge', key: 'release-guide', previous: null });
  expect(saves[0].source).toContain('kind: knowledge');
  expect(saves[0].source).toContain('description: 发布流程');
  await page.unmount();
});
