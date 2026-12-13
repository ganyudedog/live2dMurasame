// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { FloatingComposer } from '../ui/components/FloatingComposer';
import { FloatingComposerService } from '../service/FloatingComposerService';
import type { StateBusService } from '@app/shared/state-bus/StateBusService';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
afterEach(() => vi.unstubAllGlobals());
it('selects files in the pet composer and rejects an invalid selection before publishing any part of the turn', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const bus = { composerDraft: '看图', publishChatRequest: vi.fn(), publishComposerDraft: vi.fn() };
  const service = new FloatingComposerService(bus as unknown as StateBusService);
  service.setFocused(true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(() => root.render(<FloatingComposer service={service} style={{ left: 0, top: 0, width: 320, height: 64 }} onInteractivityChange={() => {}} />));
    const input = host.querySelector('input[type=file]')!;
    const textarea = host.querySelector('textarea')!;
    const photo = new File([Uint8Array.from(atob(png), c => c.charCodeAt(0))], 'test.png', { type: 'image/png' });
    async function send(files: File[], invalid = true) {
      Object.defineProperty(input, 'files', { configurable: true, value: files });
      await act(() => { input.dispatchEvent(new Event('change', { bubbles: true })); });
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)); });
      expect(invalid ? host.querySelector('[role=alert]') : host.querySelector('img')).toBeTruthy();
      await act(() => { textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    }
    for (const files of [Array(5).fill(photo), [new File([new Uint8Array(5 * 1024 * 1024 + 1)], 'big.png', { type: 'image/png' })]]) {
      await send(files);
      expect(host.querySelector('[role=alert]')).toBeTruthy();
      expect(bus.publishChatRequest).not.toHaveBeenCalled();
    }
    const paste = new Event('paste', { bubbles: true });
    Object.defineProperty(paste, 'clipboardData', { value: { files: [photo] } });
    await act(() => { textarea.dispatchEvent(paste); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)); });
    expect(host.querySelector('img')).toBeTruthy();
    expect(host.querySelector('button[aria-label^="移除图片"]')).toBeTruthy();
    await act(() => { (host.querySelector('button[aria-label^="移除图片"]') as HTMLButtonElement).click(); });
    expect(host.querySelector('img')).toBeNull();
    await send([photo], false);
    await act(async () => { await vi.waitFor(() => expect(bus.publishChatRequest).toHaveBeenCalledOnce()); });
    expect(bus.publishChatRequest.mock.calls[0][0]).toMatchObject({ text: '看图', images: [`data:image/png;base64,${png}`] });
  } finally {
    await act(() => root.unmount());
    host.remove();
  }
});

it('shows file types and sizes alongside thumbnails and removes only the chosen file', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const service = new FloatingComposerService({ composerDraft: '' } as StateBusService);
  service.setFocused(true);
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(() => root.render(<FloatingComposer service={service} style={{ left: 0, top: 0, width: 300 }} onInteractivityChange={() => {}} />));
    const name = '季度总结与下季度产品规划-修订版.DOCX';
    const files = [new File([new Uint8Array(1536)], name), new File([new Uint8Array(1048576)], '明细.xlsx'),
      new File([Uint8Array.from(atob(png), char => char.charCodeAt(0))], 'test.png', { type: 'image/png' })];
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: { files } });
    await act(() => { host.querySelector('textarea')!.dispatchEvent(event); });
    const tray = host.querySelector('[aria-label="已添加附件"]')!;
    await vi.waitFor(async () => {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
      expect(tray.querySelector('img')).toBeTruthy();
    });
    expect(tray.textContent).toContain('DOCX·1.5 KB');
    expect(tray.textContent).toContain('XLSX·1 MB');
    expect(tray.querySelector('[title="' + name + '"]')).toBeTruthy();
    await act(() => tray.querySelector<HTMLButtonElement>('[aria-label="移除文件 ' + name + '"]')!.click());
    expect(tray.textContent).not.toContain(name);
    expect(tray.textContent).toContain('明细.xlsx');
    expect(tray.querySelector('img')).toBeTruthy();
  } finally { await act(() => root.unmount()); }
});

it.each(['drop', 'paste'])('submits a document without text via %s', async kind => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const bus = { composerDraft: '', publishChatRequest: vi.fn(), publishComposerDraft: vi.fn() };
  const service = new FloatingComposerService(bus as unknown as StateBusService);
  service.setFocused(true);
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(() => root.render(<FloatingComposer service={service} style={{ left: 0, top: 0, width: 300 }} onInteractivityChange={() => {}} />));
    const bytes = new TextEncoder().encode('document');
    const file = { name: 'sample.xlsx', type: '', size: bytes.byteLength };
    const event = new Event(kind, { bubbles: true, cancelable: true });
    Object.defineProperty(event, kind === 'drop' ? 'dataTransfer' : 'clipboardData', {
      value: { types: ['Files'], files: [{ ...file, slice: () => ({ arrayBuffer: async () => bytes.buffer }) }] },
    });
    await act(() => { host.querySelector('textarea')!.dispatchEvent(event); });
    expect(host.querySelector('[aria-label="已添加附件"]')?.textContent).toContain('XLSX·8 B');
    expect(host.querySelector('[aria-label="已添加附件"] svg')).toBeTruthy();
    await act(() => { host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click(); });
    expect(bus.publishChatRequest).toHaveBeenCalledOnce();
    const [submitted] = bus.publishChatRequest.mock.calls[0][0].files;
    expect(submitted.name).toBe(file.name);
    expect(Array.from(submitted.bytes)).toEqual(Array.from(bytes));
  } finally { await act(() => root.unmount()); }
});

it('stays open while the file dialog is up and sends from the send button', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const bus = { composerDraft: '', publishChatRequest: vi.fn(), publishComposerDraft: vi.fn() };
  const service = new FloatingComposerService(bus as unknown as StateBusService);
  service.setFocused(true);
  const heights: number[] = [];
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(() => root.render(<FloatingComposer service={service} style={{ left: 0, top: 0, width: 300 }}
      onInteractivityChange={() => {}} onHeightChange={(height) => heights.push(height)} />));
    expect(heights.length).toBeGreaterThan(0);
    const sendButton = host.querySelector('button[aria-label="发送"]') as HTMLButtonElement;
    expect(sendButton.disabled).toBe(true);

    await act(() => { (host.querySelector('input[type=file]') as HTMLInputElement).click(); service.setFocused(false); });
    expect(service.visible).toBe(true);
    const input = host.querySelector('input[type=file]')!;
    const photo = new File([Uint8Array.from(atob(png), c => c.charCodeAt(0))], 'test.png', { type: 'image/png' });
    Object.defineProperty(input, 'files', { configurable: true, value: [photo] });
    await act(() => { input.dispatchEvent(new Event('change', { bubbles: true })); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)); });
    expect(service.picking).toBe(false);
    service.setFocused(true);
    await act(async () => { await Promise.resolve(); });

    await act(() => { (host.querySelector('button[aria-label="发送"]') as HTMLButtonElement).click(); });
    await act(async () => { await vi.waitFor(() => expect(bus.publishChatRequest).toHaveBeenCalledOnce()); });
    expect(bus.publishChatRequest.mock.calls[0][0]).toMatchObject({ text: '[附有 1 张图片]', images: [`data:image/png;base64,${png}`] });
  } finally {
    await act(() => root.unmount());
    host.remove();
  }
});
