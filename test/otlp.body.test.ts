import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, it, vi } from 'vitest';
import { callBody } from '../shared/logging/callBody.js';
import { BackendLogService } from '../electron/modules/logging/BackendLogService';

it('bounds UTF-8 input and output together after removing embedded secrets and image bytes', () => {
  const body = callBody([{ apiKey: 'private', content: '{"token":"private","text":"hello"}' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,YWJj' } }], '文'.repeat(40000), 1);
  const { input, output } = body.events[0].attributes;
  expect(input).not.toMatch(/private|YWJj|apiKey|token/);
  expect(input).toContain('"imageBytes":3');
  expect(output).not.toContain('�');
  expect(Buffer.byteLength(input + output)).toBeLessThanOrEqual(32768);
  expect(body.attributes.truncated).toBe(true);
});

it('retries only the failed trace export and stops after HTTP acceptance', async () => {
  const requests: string[] = [];
  const paths: string[] = [];
  let reject = false;
  const server = createServer(async (req, res) => {
    let text = '';
    req.setEncoding('utf8');
    for await (const chunk of req) text += chunk;
    paths.push(req.url ?? '');
    requests.push(text);
    res.writeHead(reject ? 400 : requests.length === 1 ? 503 : 200, { 'content-type': 'application/json', 'Retry-After': '1' });
    res.end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw Error('No HTTP port');
    vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', 'http://127.0.0.1:' + addr.port);
    vi.stubEnv('OTEL_SERVICE_NAME', 'test-pet');
    const backend = new BackendLogService();
    const traceId = '1'.repeat(32);
    const spanId = '2'.repeat(16);
    backend.recordSpan({ name: 'conversation.turn', traceId, spanId, startedAt: 100, endedAt: 110,
      status: 'ok', ...callBody('hello', 'reply', 110) });
    await backend.flush();
    await backend.flush();
    expect(paths).toEqual(['/v1/traces', '/v1/traces']);
    expect(requests[0]).toBe(requests[1]);
    const resource = JSON.parse(requests[1]).resourceSpans[0];
    expect(resource.resource.attributes).toContainEqual({ key: 'service.name', value: { stringValue: 'test-pet' } });
    expect(resource.scopeSpans[0].spans).toMatchObject([{ traceId, spanId, events: [{ name: 'call.body', attributes: [
      { key: 'input', value: { stringValue: 'hello' } }, { key: 'output', value: { stringValue: 'reply' } },
    ] }] }]);

    reject = true;
    backend.recordSpan({ name: 'conversation.turn', traceId, spanId: '3'.repeat(16), startedAt: 120, endedAt: 130,
      status: 'ok', ...callBody('rejected', 'not replayed', 130) });
    await backend.flush();
    expect(requests.at(-1)).toContain('not replayed');
    reject = false;
    const beforeRecovery = requests.length;
    backend.recordSpan({ name: 'conversation.turn', traceId, spanId: '4'.repeat(16), startedAt: 140, endedAt: 150,
      status: 'ok', ...callBody('fresh', 'new reply', 150) });
    await backend.flush();
    expect(requests).toHaveLength(beforeRecovery + 1);
    expect(requests.at(-1)).toContain('new reply');
    expect(requests.at(-1)).not.toContain('not replayed');
  } finally {
    vi.unstubAllEnvs();
    server.close();
  }
}, 15000);
