import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { registerAuthoringAi } from '../../src/desktop/authoring-ai-controller.ts';
import type { AuthoringAiResult, AuthoringRequest } from '../../src/shared/authoring-ai.ts';
import { PracticeStore } from '../../src/storage/practice-store.ts';

async function setup(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'tilian-authoring-boundary-'));
  const store = new PracticeStore(join(directory, 'practice.sqlite'));
  t.after(() => { store.close(); return rm(directory, { recursive: true, force: true }); });
  const draft = store.beginIntake();
  const saved = store.saveIntake({ ...draft, fields: { ...draft.fields, sourceText: '合成题面文字', markdown: '草稿中的独立题面' } });
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const state: { allowed: boolean; epoch: number; calls: string[]; cancelled: string[] } = { allowed: true, epoch: 1, calls: [], cancelled: [] };
  const req: AuthoringRequest = { kind: 'extract', requestId: randomUUID(), draftId: draft.id,
    revision: saved.revision, includeText: true, imageHashes: [] };
  let complete = (_result: AuthoringAiResult) => {};
  const pending = new Promise<AuthoringAiResult>(resolve => { complete = resolve; });
  let start = () => {};
  const started = new Promise<void>(resolve => { start = resolve; });
  const clear = registerAuthoringAi({ handle: (channel, handler) => handlers.set(channel, handler), store: () => store,
    epoch: () => state.epoch, allowed: () => state.allowed, readImage: async () => { throw new Error('Unexpected image read'); },
    service: () => ({
      prepare: async input => ({ requestId: input.requestId, kind: input.kind, text: input.text, images: [],
        provider: { id: 'fixture', model: 'fixture', endpoint: 'https://example.invalid/chat/completions', vision: 'unknown' }, hasKey: true }),
      execute: requestId => { state.calls.push(requestId); start(); return pending; },
      cancel: requestId => { state.cancelled.push(requestId); },
    }),
  });
  t.after(clear);
  async function invoke(channel: string, args: unknown) {
    const handler = handlers.get(channel); assert.ok(handler);
    return handler(args);
  }
  function editTitle(title: string) { return store.saveIntake({ ...saved, fields: { ...saved.fields, title } }); }
  return { store, req, saved, state, invoke, editTitle, complete, started };
}

test('main process blocks strict or stale material before sending', async t => {
  const f = await setup(t);
  f.state.allowed = false;
  await assert.rejects(f.invoke('authoring:prepare', f.req), /请在普通练习/);
  f.state.allowed = true;
  const preview = await f.invoke('authoring:prepare', f.req);
  assert.ok(preview && typeof preview === 'object' && 'text' in preview);
  assert.equal(preview.text, f.saved.fields.sourceText);
  const edited = f.editTitle('保留用户手工编辑');
  await assert.rejects(f.invoke('authoring:run', f.req.requestId), /草稿已变化/);
  assert.deepEqual(f.state.calls, []);
  assert.deepEqual(f.state.cancelled, [f.req.requestId]);
  assert.deepEqual(f.store.getIntakeDraft(f.req.draftId), edited);
});

test('main process suppresses a late result after a newer edit or strict-scope transition', async t => {
  for (const cause of ['draft edit', 'strict scope']) await t.test(cause, async t => {
    const f = await setup(t);
    await f.invoke('authoring:prepare', f.req);
    const answer = f.invoke('authoring:run', f.req.requestId);
    await f.started;
    const expected = cause === 'draft edit' ? f.editTitle('请求期间的新标题') : f.saved;
    if (cause === 'strict scope') { f.state.allowed = false; f.state.epoch++; }
    f.complete({ requestId: f.req.requestId, kind: 'extract', extraction: { title: '迟到的模型标题', missing: [], lowConfidence: [] } });
    await assert.rejects(answer, /草稿已变化|工作区已变化/);
    assert.deepEqual(f.state.calls, [f.req.requestId]);
    assert.deepEqual(f.state.cancelled, [f.req.requestId]);
    assert.deepEqual(f.store.getIntakeDraft(f.req.draftId), expected);
    await assert.rejects(f.invoke('authoring:run', f.req.requestId), /预览/);
  });
});
