import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { bindAiBubble } from '@app/core/bindings/bindAiBubble';
import type { Live2dService } from '@app/modules/live2d/service/Live2dService';
import { BubbleDialogueService } from '@app/modules/live2d/modules/bubble/service/BubbleDialogueService';
import { ChatBubble } from '@app/modules/live2d/modules/bubble/ui/components/ChatBubble';
import { LogService } from '@app/shared/logging/LogService';
import { createDefaultConversationExecutor } from '@app/modules/plugin/hosts/ai/createConversationExecutor';
import type { ConfigService } from '@app/shared/config/ConfigService';
import { AiService } from '@app/modules/ai/service/AiService';
import type { AsrService } from '@app/modules/ai/modules/asr/service/AsrService';
import { LlmService } from '@app/modules/ai/modules/llm/service/LlmService';
import type { TtsService } from '@app/modules/ai/modules/tts/service/TtsService';
import type { BootstrapContext } from '@app/core/bootstrapContext';
import type { StateBusService } from '@app/shared/state-bus/StateBusService';

const userData = vi.hoisted(() => vi.fn<() => string>());
vi.mock('electron', () => ({ app: { isReady: () => true, getPath: userData } }));
const { create } = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('@earendil-works/pi-ai/api/openai-completions', async () => { const { fixtureStream } = await import('./piModelFixture'); return { stream: fixtureStream(create) }; });


import { registerPiTools } from '../electron/modules/cli/infrastructure/commands/registerPiTools';
import { PiConversation } from '../src/app/modules/ai/modules/llm/infrastructure/PiConversation';
import { fixtureCall, fixtureStream, fixtureText } from './piModelFixture';
import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { JsonModelMemoryRepository } from '../electron/infrastructure/persistence/JsonModelMemoryRepository';
import { collectUploads, registerFileRead } from '../electron/modules/cli/infrastructure/commands/registerFileRead';
import { CliService } from '../electron/modules/cli/service/CliService';
import { CallStore } from '../electron/modules/cli/infrastructure/CallStore';
import { ConversationInbox } from '../src/app/modules/ai/modules/llm/infrastructure/ConversationInbox';

afterEach(() => vi.unstubAllGlobals());

it('hands off anonymous ordered content once before releasing the hashed upload', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-test-'));
  try {
    const uploads = path.join(root, 'uploads');
    const source = path.join(root, 'original.md');
    fs.writeFileSync(source, '本机正文');
    const cli = new CliService(new CallStore(path.join(root, 'calls.json')));
    registerFileRead(cli, () => ({ roots: [root], denied: [uploads] }), uploads);
    const inbox = new ConversationInbox();
    const release: (() => Promise<void>)[] = [];
    const context = { local: true, source: 'local', owner: 'local', conversationId: 'desktop',
      onClose: (cleanup: () => Promise<void>) => release.push(cleanup) };
    const invoke = vi.fn((_id: string, request: unknown) => cli.invoke(request, context));
    const close = vi.fn(async () => {
      expect(inbox.pending()[0].body).toContain('【文件内容】\n上传正文');
      expect(inbox.pending()[0].files).toBeUndefined();
      expect(fs.readdirSync(uploads, { recursive: true }).some(file => /[0-9a-f]{64}\.txt$/.test(String(file)))).toBe(true);
      await Promise.all(release.map(fn => fn()));
    });
    vi.stubGlobal('window', { CliAPI: { open: async () => 'session', invoke, close } });
    const item = { kind: 'user' as const, source: 'local', conversationId: 'desktop', requestId: 'unique', isOwner: true,
      body: '概括', files: [{ name: 'secret.txt', bytes: new TextEncoder().encode('上传正文') }, { path: source }] };
    const run = vi.fn((ready: { body: string }) => {
      expect(fs.readdirSync(uploads)).toEqual([]);
      expect(fs.readFileSync(source, 'utf8')).toBe('本机正文');
      return ready.body;
    });
    const result = inbox.enqueue(item, run);
    expect(inbox.pending()[0].files).toHaveLength(2);
    expect(inbox.enqueue(item, run)).toBe(result);
    expect(await result).toBe('概括\n\n【文件内容】\n上传正文\n\n【文件内容】\n本机正文');
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke).toHaveBeenCalledWith('session', expect.objectContaining({ command: 'files.read' }));
    expect(run).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it('shares reads with the child while keeping writes delegated and local paths owner-only', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tools-test-'));
  const file = path.join(root, 'source.md');
  const uploads = path.join(root, 'uploads');
  const access = () => ({ roots: [root], denied: [uploads] });
  const cli = new CliService(new CallStore(path.join(root, 'calls.json')), { read: () => ['plugin:test'] } as never);
  registerFileRead(cli, access, uploads);
  registerPiTools(cli, access);
  const member = { local: false, owner: 'member', source: 'plugin:test', conversationId: 'group' };
  const owner = { ...member, verifiedPrivateOwner: true };
  const request = (args: unknown) => ({ command: 'files.read', args, invocationId: crypto.randomUUID(), issuedAt: Date.now() });
  const deliver = vi.fn(async () => {});
  let parent = 0, child = 0;
  const runtime = new PiConversation(crypto.randomUUID(), fixtureStream(({ tools, messages }) => {
    const names = tools.map(tool => tool.function.name);
    expect(names).toEqual(expect.arrayContaining(['read', 'grep', 'find', 'ls']));
    expect(names).not.toContain('files_read');
    const body = JSON.stringify(messages);
    if (names.includes('delegate_skill')) {
      expect(names).not.toContain('write');
      if (parent++ === 0) return fixtureCall('read', { path: file });
      if (parent === 2) return fixtureCall('delegate_skill', { task: '改写 source.md' });
      return fixtureText(body.includes('写入完毕') ? '已更新 source.md' : '处理中');
    }
    if (child++ === 0) {
      expect(body).toContain('旧正文');
      expect(body).not.toContain('source.md');
      return fixtureCall('ls', { path: '.' });
    }
    if (child === 2) {
      expect(body).toContain('source.md');
      return fixtureCall('write', { path: 'source.md', content: '新正文' });
    }
    return fixtureText('写入完毕');
  }));
  try {
    fs.writeFileSync(file, '旧正文');
    expect(cli.list(member)).toEqual([]);
    expect(cli.list(owner).filter(entry => entry.audience === 'all')).toHaveLength(4);
    expect(await cli.invoke(request({ path: file }), member)).toMatchObject({ error: 'denied' });
    expect(await cli.invoke(request({ path: path.dirname(root) + '/outside.md' }), owner)).toMatchObject({ error: 'denied' });
    expect(await cli.invoke(request({ name: 'a.txt', bytes: new TextEncoder().encode('正文') }), { ...member, source: 'plugin:other' })).toMatchObject({ text: '正文' });
    const result = await runtime.run({ requestId: 'edit', text: '改写 ' + file, persona: '测试', config: { model: 'fixture', apiKey: 'fixture' },
      openSession: async () => ({ invoke: (input: unknown) => cli.invoke(input, owner), close: async () => {} }) as never, deliver });
    expect(result).not.toHaveProperty('archiveText');
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledWith(expect.any(String), '已更新 source.md', expect.anything()));
    expect(fs.readFileSync(file, 'utf8')).toBe('新正文');
  } finally {
    runtime.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('does not reparse a consumed attachment after the consumer fails', async () => {
  const inbox = new ConversationInbox();
  const invoke = vi.fn(async () => ({ text: '正文', truncated: false }));
  const close = vi.fn(async () => {});
  vi.stubGlobal('window', { CliAPI: { open: async () => 'session', invoke, close } });
  const item = { kind: 'user' as const, source: 'local', conversationId: 'desktop', requestId: 'duplicate',
    body: '读取', isOwner: true, files: [{ name: 'input.txt', bytes: new TextEncoder().encode('正文') }] };
  const consume = vi.fn(async () => { throw new Error('generation failed'); });
  const first = inbox.enqueue(item, consume);
  await expect(first).rejects.toThrow('generation failed');
  expect(inbox.enqueue(item, consume)).toBe(first);
  expect(invoke).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
  expect(consume).toHaveBeenCalledOnce();
  expect(inbox.pending()).toEqual([]);
});

it.each(['desktop', 'group'])('delivers DOCX content and archives the anonymous turn on %s', async target => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-test-'));
  const cli = new CliService(new CallStore(path.join(root, 'calls.json')));
  registerFileRead(cli, () => ({ roots: [], denied: [] }), path.join(root, 'uploads'));
  const context = { local: target === 'desktop', source: target === 'desktop' ? 'local' : 'plugin:test', owner: target, conversationId: target };
  const invoke = vi.fn(async (_id: string, input: unknown) => cli.invoke(input, context));
  userData.mockReturnValue(root);
  const repository = new JsonModelMemoryRepository();
  const memory = { get: vi.fn(), appendConversation: vi.fn(async (turn: unknown) => repository.appendConversation(root, turn)) };
  const api = { open: async () => 'session', invoke, close: async () => {}, claim: async () => ({}), finish: vi.fn(async () => {}), reply: vi.fn(async () => {}), recordSpan: vi.fn(async () => {}) };
  vi.stubGlobal('window', { MemoryAPI: memory, CliAPI: api });
  const log = new LogService({ windowKind: 'pet', startedAt: 0, configSnapshot: null } satisfies BootstrapContext);
  const snapshot = { activeModelPath: 'pet', globalModelConfig: { apiKey: 'test', llmModels: [{ id: 'test', efforts: [], effortsSource: 'none', probedAt: 0 }] } } as unknown as PetConfigSnapshot;
  // A minimal OOXML package containing a single paragraph.
  const files = [{ name: 'private.docx', bytes: new Uint8Array(docxSample) }];
  const text = '编号是什么';
  create.mockImplementationOnce(({ messages }) => {
    const prompt = JSON.stringify(messages);
    expect(prompt).not.toContain('private.docx');
    const number = prompt.match(/蓝桥编号(\d+)/)?.[1];
    return fixtureText('编号为' + number);
  });
  try {
    if (target === 'desktop') {
      const llm = new LlmService({ getConfigSnapshot: () => snapshot, openCommands: async () => ({ ...api, invoke: input => invoke('session', input), compact: async () => true }) });
      const submit = vi.fn(), bubble = vi.fn();
      const tts = {
        start: vi.fn(),
        dispose: vi.fn(),
        cancelActive: vi.fn(),
        createDispatcher: vi.fn(() => ({
          submit,
          stop: vi.fn(),
          wait: vi.fn().mockResolvedValue(undefined),
          summary: vi.fn(() => ({})),
        })),
      };
      const asr = { start: vi.fn(), dispose: vi.fn().mockResolvedValue(undefined), running: false };
      const stateBus = { chatConfig: { model: 'test', apiKey: 'test' }, publishChatRequest: vi.fn(), publishChatResponse: vi.fn() };
      const service = new AiService(
        stateBus as unknown as StateBusService,
        log,
        llm as unknown as LlmService,
        tts as unknown as TtsService,
        asr as unknown as AsrService,
      );
  
      const dialogue = new BubbleDialogueService();
      const unbind = bindAiBubble(service, { dialogue, setMotionText: vi.fn() } as unknown as Live2dService);
      service.onDialogue(bubble);
      await service.processChatRequest({ id: 'desktop-doc', source: 'text', status: 'pending', createdAt: Date.now(), text, files });
      expect(bubble).toHaveBeenCalledWith(expect.objectContaining({ type: 'sentence', text: '编号为7391' }));
      expect(stateBus.publishChatResponse).toHaveBeenCalledWith(expect.objectContaining({
        id: 'desktop-doc', status: 'done', displayText: '编号为7391',
      }));
      await vi.waitFor(() => expect(dialogue.measurementRequest).toBeTruthy());
      dialogue.submitMeasurement({ ...dialogue.measurementRequest!, width: 138, height: 24, lineCount: 1 });
      await vi.waitFor(() => expect(dialogue.displayedText).toBe('编号为7391'), { timeout: 2500 });
      const html = renderToStaticMarkup(createElement(ChatBubble, {
        text: dialogue.text!, displayText: dialogue.displayedText, side: 'start', tail: { y: 14 }, autoAdvance: false,
      }));
      expect(html).toContain('aria-label="编号为7391"');
      unbind();
      dialogue.dispose();
      await service.dispose();
    } else {
      const execute = createDefaultConversationExecutor(snapshot as unknown as ConfigService, log);
      const emit = vi.fn();
      const inbox = new ConversationInbox();
      await inbox.enqueue({ kind: 'user', requestId: 'group-doc', source: context.source, conversationId: target, isOwner: false, body: text, files },
        ready => execute({ source: context.source, conversationId: target, interaction: { mode: 'queue' } },
          { text: ready.body, sender: { id: 'user' }, memoryArchive: { platform: 'qq', scope: 'group', id: target } },
          { requestId: ready.requestId, inboxItem: ready, channelId: 'channel', conversationId: target, signal: new AbortController().signal, emit }));
      expect(emit).toHaveBeenCalledWith(expect.objectContaining({ status: 'done', text: '编号为7391' }));
    }
    const archive = target === 'desktop' ? undefined : { platform: 'qq', scope: 'group', id: target };
    const saved = new JsonModelMemoryRepository().loadRecentTurns(root, { archive });
    expect(saved).toMatchObject({ turns: [{ userText: '编号是什么\n\n【文件内容】\n蓝桥编号7391', assistantText: '编号为7391' }] });
    expect(memory.appendConversation).toHaveBeenCalledWith(expect.objectContaining({ userText: '编号是什么\n\n【文件内容】\n蓝桥编号7391', assistantText: '编号为7391' }));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it('cleans expired hashes and rejected uploads, preserves originals and reports bounded results', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cleanup-test-'));
  try {
    const uploads = path.join(root, 'uploads');
    const dir = path.join(uploads, 'turn-123456');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'a'.repeat(64) + '.txt'), 'expired');
    fs.utimesSync(dir, 0, 0);
    await collectUploads(uploads);
    expect(fs.readdirSync(uploads)).toEqual([]);
    const cli = new CliService(new CallStore(path.join(root, 'calls.json')));
    registerFileRead(cli, () => ({ roots: [root], denied: [uploads] }), uploads);
    const invoke = (args: unknown) => cli.invoke({ command: 'files.read', args, issuedAt: Date.now(), invocationId: crypto.randomUUID() },
      { source: 'local', local: true, owner: 'local', conversationId: 'desktop' });
    const original = path.join(root, 'empty.txt');
    fs.writeFileSync(original, '');
    expect(await invoke({ path: original })).toEqual({ error: 'empty', text: '', truncated: false });
    expect(fs.existsSync(original)).toBe(true);
    expect(await invoke({ name: 'big.csv', bytes: new Uint8Array(20 * 1024 * 1024 + 1) })).toMatchObject({ error: 'tooLarge' });
    expect(await invoke({ name: 'broken.docx', bytes: new Uint8Array([1, 2]) })).toEqual({ error: 'conversion', text: '', truncated: false });
    expect(await invoke({ name: 'long.md', bytes: new TextEncoder().encode('文'.repeat(24001)) })).toEqual({ text: '文'.repeat(24000), truncated: true });
    expect(fs.readdirSync(uploads)).toEqual([]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

const docxSample = Buffer.from('UEsDBBQAAAAIAJijjF2sbhJangAAANwAAAATAAAAW0NvbnRlbnRfVHlwZXNdLnhtbF2PsQ7CMBBDf6XKitqrGBhQ24UdGPiBU3JtI5pclBwF/p4EpA6Mlu1nubu9A6Xq5RafejWLhCNA0jM5TA0H8tkZOTqULOMEAfUdJ4J92x5AsxfyUkthqKG7rBSjNVRdMcoZHfUKnhwNGNYPl5NNpqnq9KuV5V5hCIvVKJY9rN78bdY8jlbT1i+0EFlTStZPbmk2x6H1u4KHoYPvqeEDUEsDBBQAAAAIAJmjjF0xMM5dhgAAAKIAAAARAAAAd29yZC9kb2N1bWVudC54bWyzKbdKyU8uzU3NK1GoyM3JK7Yqt1XKKCkpsNLXL07OSM1NLNbLL0jNA8ql5RflJpYAuUXp+uX5RSkFRfnJqcXFmXnpuTn6RgYGZvq5iZl5SnZAI5PyUypBdAGIKAIRJXYvJs99tnDp8z3TnvZvNze2NLTRB4mCSKACIAlUCyQhOoEMmKvsAFBLAQIUABQAAAAIAJmjjF2sbhJangAAANwAAAATAAAAAAAAAAAAAAAAAAAAAABbQ29udGVudF9UeXBlc10ueG1sUEsBAhQAFAAAAAgAmaOMXTEwzl2GAAAAogAAABEAAAAAAAAAAAAAAAAAzwAAAHdvcmQvZG9jdW1lbnQueG1sUEsFBgAAAAACAAIAgAAAAIQBAAAAAA==', 'base64');

it('converts local Office documents through pi.read after checking the allowed roots', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-office-'));
  try {
    const cli = new CliService(new CallStore(path.join(root, 'calls.json')));
    registerPiTools(cli, () => ({ roots: [root], denied: [] }));
    const invoke = (path: string) => cli.invoke({ command: 'pi.read', args: { path }, issuedAt: Date.now(), invocationId: crypto.randomUUID() },
      { source: 'local', local: true, owner: 'local', conversationId: 'desktop' });
    fs.writeFileSync(path.join(root, 'sample.DOCX'), docxSample);
    const result = await invoke('sample.DOCX') as { content: { text: string }[] };
    expect(result.content[0].text).toContain('编号');
    fs.writeFileSync(path.join(root, 'broken.xlsx'), 'invalid');
    await expect(invoke('broken.xlsx')).rejects.toThrow();
    await expect(invoke('../outside.docx')).rejects.toThrow();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it('reads a local file directly in the parent without dispatch', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'parent-read-'));
  const source = path.join(root, 'private.md');
  const cli = new CliService(new CallStore(path.join(root, 'calls.json')));
  registerPiTools(cli, () => ({ roots: [root], denied: [] }));
  const context = { source: 'local', local: true, owner: 'local', conversationId: 'desktop' };
  const commands: string[] = [];
  const invoke = async (request: { command: string }) => {
    commands.push(request.command);
    return cli.invoke(request, context);
  };
  const deliver = vi.fn(async () => {});
  let round = 0;
  const runtime = new PiConversation(crypto.randomUUID(), fixtureStream(({ messages }) => {
    if (round++ === 0) return fixtureCall('read', { path: source });
    const number = JSON.stringify(messages).match(/编号(\d+)/)?.[1];
    return fixtureText('private.md 的编号为' + number);
  }));
  try {
    fs.writeFileSync(source, '编号8675');
    const result = await runtime.run({ requestId: 'local-read', text: '读取 ' + source, persona: '测试',
      config: { model: 'fixture', apiKey: 'fixture' }, openSession: async () => ({ invoke, close: async () => {} }) as never, deliver });
    expect(result.text).toBe('private.md 的编号为8675');
    expect(result).not.toHaveProperty('archiveText');
    expect(commands).toEqual(['commands.list', 'pi.read']);
    expect(deliver).not.toHaveBeenCalled();
  } finally {
    runtime.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
