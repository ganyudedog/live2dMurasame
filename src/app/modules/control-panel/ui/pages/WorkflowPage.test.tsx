// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import WorkflowPage from './WorkflowPage';
import { requestStructuredLLM } from '@app/modules/ai/modules/llm/infrastructure/llmClient';

vi.mock('@app/modules/ai/modules/llm/infrastructure/llmClient', () => ({ requestStructuredLLM: vi.fn() }));

it('keeps imported text and agent corrections in the editor until the user saves', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const saved: string[] = [];
  const source = '---\nname: demo\ndescription: Review\nscope: {channels: [room]}\ncommands: [demo.read]\n---\n# Review';
  vi.stubGlobal('workflowEditor', async (op: { action: string; source: string }) => {
    if (op.action === 'list' || op.action === 'capabilities') return [];
    if (op.action === 'save') saved.push(op.source);
    return op.source === source ? { name: 'demo', body: '# Review' } : { issue: '缺少前言', body: op.source };
  });
  vi.mocked(requestStructuredLLM).mockResolvedValue({ rawText: JSON.stringify({ source }) } as Awaited<ReturnType<typeof requestStructuredLLM>>);
  const click = (label: string) => act(async () => {
    const button = Array.from(host.querySelectorAll('button')).find(item => item.textContent === label);
    expect(button?.disabled).toBe(false);
    button!.click();
  });
  try {
    await act(async () => root.render(<WorkflowPage config={{ model: 'fixture', apiKey: '', baseURL: '', displayLang: 'zh' }} />));
    const input = host.querySelector('input[type=file]')!;
    Object.defineProperty(input, 'files', { value: [{ size: 8, text: async () => 'Review' }] });
    await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(host.textContent).toContain('保存草稿');
    expect(requestStructuredLLM).not.toHaveBeenCalled();
    await click('Agent 校验纠正');
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(host.textContent).toContain('Review');
    expect(saved).toEqual([]);
    await click('Source');
    expect(host.querySelector('textarea')?.value).toBe(source);
    await click('保存');
    expect(saved).toEqual([source]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
