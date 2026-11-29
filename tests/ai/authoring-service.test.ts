import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { AiServiceError, AuthoringAiService, chatCompletion, sha256 } from '../../src/ai/index.ts';
import type { AuthoringAiInput } from '../../src/ai/authoring-service.ts';
import type { AiErrorCode, AiProviderConfig } from '../../src/shared/ai.ts';
import { config, jsonCompletion, mockVault } from './helpers.ts';

const isCode = (code: AiErrorCode) => (error: unknown) => error instanceof AiServiceError && error.detail.code === code;
const sample = { title: '合成题', mode: 'acm', markdown: '读取两个整数。', lowConfidence: ['mode'], missing: [], samples: [
  { input: '1 2', expected: '3', expectedSource: 'inferred' }, { input: '0 0', expectedSource: 'missing' },
] };
const extract = (requestId = 'extract', images: AuthoringAiInput['images'] = []): AuthoringAiInput => ({ requestId, kind: 'extract', text: '  原文\n不省略空格。\n', images });
const answer = (body: unknown) => jsonCompletion(JSON.stringify(body), false);

function png(color: number, side = 1) {
  const chunk = (name: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(name), data]);
    const length = Buffer.alloc(4), crc = Buffer.alloc(4);
    length.writeUInt32BE(data.length); crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.from('00000001000000010806000000', 'hex');
  header.writeUInt32BE(side); header.writeUInt32BE(side, 4);
  const rowBytes = 1 + side * 4;
  const pixels = Buffer.alloc(rowBytes * side, color);
  for (let row = 0; row < side; row++) pixels[row * rowBytes] = 0;
  const bytes = Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels, { level: 0 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  return { image: { hash: sha256(bytes), width: side, height: side, bytes: bytes.length }, bytes };
}

test('consent freezes exact text and distinct PNG bytes on the real HTTP wire', async t => {
  const requests: { authorization: string | undefined; url: string | undefined; body: { model: string; messages: unknown[] } }[] = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push({ authorization: request.headers.authorization, url: request.url, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
    const reply = answer(sample);
    response.writeHead(reply.status, Object.fromEntries(reply.headers));
    response.end(await reply.text());
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const provider: AiProviderConfig = { ...config(), baseUrl: `http://127.0.0.1:${address.port}`, vision: 'supported' };
  let credentialsRead = 0;
  const fixture = mockVault();
  const service = new AuthoringAiService({ resolveProvider: () => provider, vault: { ...fixture, withKey: (...args) => { credentialsRead++; return fixture.withKey(...args); } } });
  t.after(() => service.stopAll());
  const image = png(15), other = png(40, 240), originals = [Buffer.from(image.bytes), Buffer.from(other.bytes)];
  for (const images of [[], [image], [image, other]]) {
    const count = images.length;
    const input = extract(`request-${count}`, images);
    const preview = await service.prepare(input);
    assert.equal(preview.text, input.text);
    assert.deepEqual(preview.images, images.map(item => item.image));
    assert.deepEqual(preview.provider, { id: provider.id, model: provider.model, endpoint: `${provider.baseUrl}/chat/completions`, vision: 'supported' });
    assert.equal(preview.hasKey, true);
    assert.equal(requests.length, count);
    assert.equal(credentialsRead, count);
    if (count === 2) { preview.images.reverse(); image.bytes.fill(0); }
    const result = await service.execute(preview.requestId);
    assert.equal(result.kind, 'extract'); assert.equal(result.extraction.title, sample.title);
    assert.deepEqual(result.extraction.samples, sample.samples);
    assert.ok(result.extraction.missing.includes('constraints'));
    assert.deepEqual(result.extraction.lowConfidence, ['mode']);
    const wire = requests[count];
    assert.equal(wire.authorization, 'Bearer synthetic-unit-key-12345');
    assert.equal(wire.url, '/chat/completions'); assert.equal(wire.body.model, provider.model);
    assert.deepEqual(wire.body.messages[1], { role: 'user', content: count === 0 ? input.text : [
      { type: 'text', text: input.text },
      ...originals.slice(0, count).map(bytes => ({ type: 'image_url', image_url: { url: `data:image/png;base64,${bytes.toString('base64')}` } })),
    ] });
    assert.ok(!JSON.stringify(wire.body).includes('synthetic-unit-key-12345'));
    await assert.rejects(service.execute(preview.requestId), isCode('AUTHORING_PREVIEW_EXPIRED'));
  }
});

test('no-key, text-only and unknown image capability stop before model transmission', async t => {
  let provider: AiProviderConfig | null = null;
  let hasKey = false;
  let calls = 0;
  const service = new AuthoringAiService({ resolveProvider: () => provider,
    vault: { ...mockVault(), hasKey: async () => hasKey }, fetchImpl: async () => { calls++; return answer(sample); } });
  t.after(() => service.stopAll());
  const requests = [null, config(), { ...config(), vision: 'text-only' as const }, config()];
  for (const [index, value] of requests.entries()) {
    provider = value; hasKey = index > 1;
    const input = extract(`unavailable-${index}`, [png(55)]);
    const preview = await service.prepare(input);
    assert.ok(preview.unavailable);
    assert.equal(preview.hasKey, hasKey);
    await assert.rejects(service.execute(input.requestId), isCode('AUTHORING_PREVIEW_EXPIRED'));
  }
  assert.equal(calls, 0);
  const preview = await service.prepare(extract());
  assert.equal(preview.unavailable, undefined);
  assert.equal((await service.execute(preview.requestId)).kind, 'extract');
  assert.equal(calls, 1);
});

test('transport & content limits reject forged or oversized images, oversized text and HTTP vision rejection', async t => {
  let calls = 0;
  const service = new AuthoringAiService({ resolveProvider: () => ({ ...config(), vision: 'supported' }), vault: mockVault(),
    fetchImpl: async () => { calls++; return new Response('private refusal', { status: 400 }); } });
  t.after(() => service.stopAll());
  const fixture = png(33);
  const wrong = { ...fixture, image: { ...fixture.image, hash: 'a'.repeat(64) } };
  await assert.rejects(service.prepare(extract('wrong', [wrong])), isCode('INVALID_REQUEST'));
  await assert.rejects(service.prepare(extract('duplicate', [fixture, fixture])), isCode('INVALID_REQUEST'));
  const oversized = Buffer.alloc(8 * 1024 * 1024 + 1);
  await assert.rejects(service.prepare(extract('large-image', [{ bytes: oversized, image: { ...fixture.image, bytes: oversized.length } }])), isCode('AUTHORING_INPUT_TOO_LARGE'));
  await assert.rejects(service.prepare({ ...extract(), text: '甲'.repeat(39000) }), isCode('AUTHORING_INPUT_TOO_LARGE'));
  await assert.rejects(service.prepare({ ...extract(), text: '已转义的文字' + '\t'.repeat(60000) }), isCode('AUTHORING_INPUT_TOO_LARGE'));
  assert.equal(calls, 0);
  const preview = await service.prepare(extract('rejected', [fixture]));
  await assert.rejects(service.execute(preview.requestId), error => isCode('VISION_REJECTED')(error) && !String(error).includes('private refusal'));
  assert.equal(calls, 1);
  await assert.rejects(chatCompletion({ config: config(), key: 'synthetic-key', signal: new AbortController().signal,
    messages: [{ role: 'user', content: 'x'.repeat(128 * 1024) }], fetchImpl: async () => { calls++; return answer(sample); } }), isCode('INVALID_REQUEST'));
  assert.equal(calls, 1);
});

test('one format repair uses original material and fixed directions, and every action has its own schema', async t => {
  const payloads: string[] = [];
  let response = answer(sample);
  let malformed = false;
  const service = new AuthoringAiService({ resolveProvider: config, vault: mockVault(), fetchImpl: async (_url, init) => {
    payloads.push(String(init?.body));
    if (malformed && payloads.length === 1) return jsonCompletion('not JSON with private model string');
    return response.clone();
  } });
  t.after(() => service.stopAll());
  malformed = true;
  await service.prepare(extract());
  assert.equal((await service.execute('extract')).kind, 'extract');
  assert.equal(payloads.length, 2);
  assert.ok(!payloads[1].includes('private model string'));
  assert.ok(JSON.parse(payloads[1]).messages[1].content.startsWith(extract().text));
  for (const kind of ['reference', 'generator', 'diagnose'] as const) {
    const field = kind === 'diagnose' ? 'diagnosis' : 'code';
    const expected = { [field]: kind === 'diagnose' ? '参考值与实测值不同。' : 'print(42)\n' };
    response = answer(expected);
    await service.prepare({ requestId: kind, kind, text: '合成题和对应格式', images: [] });
    assert.deepEqual(await service.execute(kind), { requestId: kind, kind, ...expected });
  }
  response = answer({ code: 'print(42)', executed: true });
  const count = payloads.length;
  await service.prepare({ requestId: 'invalid', kind: 'reference', text: '合成题', images: [] });
  await assert.rejects(service.execute('invalid'), isCode('FORMAT_INVALID'));
  assert.equal(payloads.length, count + 2);
});

test('escaped credentials in model content cannot be shown or enter a repair call', async t => {
  let calls = 0;
  const service = new AuthoringAiService({ resolveProvider: config, vault: mockVault(), fetchImpl: async () => {
    calls++;
    return jsonCompletion('{"code":"\\u0073ynthetic-unit-key-12345"}');
  } });
  t.after(() => service.stopAll());
  await service.prepare({ requestId: 'echo', kind: 'generator', text: '合成题', images: [] });
  await assert.rejects(service.execute('echo'), error => isCode('POLICY_VIOLATION')(error) && !String(error).includes('synthetic-unit-key-12345'));
  assert.equal(calls, 1);
});

test('expired, duplicate, cancelled and provider-changed approvals cannot cause later execution', async t => {
  const activeProvider = config();
  let started = () => {};
  const called = new Promise<void>(resolve => { started = resolve; });
  let reply = (_value: Response) => {};
  const late = new Promise<Response>(resolve => { reply = resolve; });
  let signal: AbortSignal | null | undefined;
  let calls = 0;
  const service = new AuthoringAiService({ resolveProvider: () => activeProvider, vault: mockVault(), previewTtlMs: 30, fetchImpl: (_url, init) => {
    calls++; signal = init?.signal; started(); return late;
  } });
  t.after(() => service.stopAll());
  await service.prepare(extract('expired'));
  await delay(45);
  await assert.rejects(service.execute('expired'), isCode('AUTHORING_PREVIEW_EXPIRED'));
  await service.prepare(extract('changed'));
  activeProvider.model = 'another-model';
  await assert.rejects(service.execute('changed'), isCode('AUTHORING_PREVIEW_EXPIRED'));
  assert.equal(calls, 0);
  await service.prepare(extract('active'));
  const work = service.execute('active'); await called;
  await assert.rejects(service.execute('active'), isCode('AUTHORING_PREVIEW_EXPIRED'));
  service.cancel('active');
  await assert.rejects(work, isCode('CANCELLED'));
  assert.equal(signal?.aborted, true);
  reply(answer(sample));
  await service.prepare(extract('on-restore'));
  await service.stopAll();
  await assert.rejects(service.execute('on-restore'), isCode('AUTHORING_PREVIEW_EXPIRED'));
  assert.equal(calls, 1);
});

test('a real provider deadline aborts a stalled response stream', async t => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write('data: {"choices":[{"delta":{"content":"{"},"index":0}]}\n\n');
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const service = new AuthoringAiService({ resolveProvider: () => ({ ...config(), timeoutMs: 1000, baseUrl: `http://127.0.0.1:${address.port}` }), vault: mockVault() });
  t.after(() => service.stopAll());
  await service.prepare(extract());
  const started = Date.now();
  await assert.rejects(service.execute('extract'), isCode('TIMEOUT'));
  assert.ok(Date.now() - started >= 950);
});
