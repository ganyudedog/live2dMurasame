import { expect, it } from 'vitest';
import { NapCatClient } from './NapCatClient';
import { EMPTY_DIRECTORY } from './directory';
import { DEFAULT_NAPCAT_SETTINGS } from './settings';
import type { PluginLogger, PluginStorage } from './types';

const memoryStorage = (seed: Record<string, unknown>): PluginStorage & { values: Map<string, unknown> } => {
  const values = new Map<string, unknown>(Object.entries(seed));
  return {
    values,
    get: async (key, fallback) => values.has(key) ? values.get(key) as never : fallback,
    getTransient: async (_key, fallback) => fallback,
    set: async (key, value) => { values.set(key, value); },
    setTransient: async () => {},
    delete: async (key) => { values.delete(key); },
    deleteTransient: async () => {},
    subscribe: () => () => {},
  };
};

const logger: PluginLogger = { info() {}, warn() {}, error() {} };

it('maps the current sticker catalog when a reminder is queued', async () => {
  const storage = memoryStorage({
    stickerLabel: { '10001': { '0123456789abcdef': { url: 'https://example.com/proud.png', description: '得意' } } },
  });
  const client = new NapCatClient({
    source: 'plugin:live2d.napcat-bridge',
    ai: { openChannel: () => { throw new Error('unused'); }, getModels: () => [], subscribe: () => () => {} },
    logger, storage, settings: DEFAULT_NAPCAT_SETTINGS, directory: EMPTY_DIRECTORY,
    onChannel: () => {}, onReminderReceipt: () => {}, onStatus: () => {},
  });
  expect(await client.sendReminder('九点半了，起来。[得意]', 'reminder-listed', 'qq:user:2655314552')).toBe('submitted');
  expect(await client.sendReminder('九点半了，起来。[关心]', 'reminder-unknown', 'qq:user:2655314552')).toBe('submitted');
  const queued = storage.values.get('onebot.outbox') as Array<{ id: string; message: unknown }>;
  expect(queued.find((item) => item.id === 'reminder-listed')?.message).toEqual([
    { type: 'text', data: { text: '九点半了，起来。' } },
    { type: 'image', data: { file: 'https://example.com/proud.png' } },
  ]);
  expect(queued.find((item) => item.id === 'reminder-unknown')?.message).toEqual([
    { type: 'text', data: { text: '九点半了，起来。[关心]' } },
  ]);
});
