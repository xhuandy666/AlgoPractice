import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const root = resolve(import.meta.dirname, '..');
const fixture = await build({
  stdin: { resolveDir: root, loader: 'tsx', sourcefile: 'intake-ai-fixture.tsx', contents: `
    import { createRoot } from 'react-dom/client';
    import { IntakeDialog } from './src/renderer/IntakeDialog';
    import { Statement } from './src/renderer/ui';
    import { createIntakeFields, previewIntake, validateIntakeFields } from './src/shared/interview-intake';
    import './tokens.css';
    import './src/renderer/styles.css';
    const app = createRoot(document.querySelector('main'));
    const calls = [];
    const running = new Map();
    let open = false, generation = 0, start = {}, draft, published, config, delayedPrepare;
    const api = {
      beginIntake: async () => structuredClone(draft),
      saveIntake: async input => {
        if (input.id !== draft.id || input.revision !== draft.revision) throw Error('CAS');
        draft = { ...draft, revision: draft.revision + 1, fields: validateIntakeFields(input.fields) };
        return structuredClone(draft);
      },
      similarIntake: async () => [],
      prepareAuthoringAi: async request => {
        assertCurrent(request);
        calls.push(['prepare', request]);
        const preview = {
          requestId: request.requestId, kind: 'extract',
          text: request.includeText ? draft.fields.sourceText ?? draft.fields.markdown : '请提取所选截图中的题目。',
          images: request.imageHashes.map(hash => draft.fields.images.find(image => image.hash === hash)),
          provider: { id: 'fixture', model: config.model, endpoint: 'https://example.test/v1/chat/completions', vision: config.vision },
          hasKey: config.hasKey,
        };
        if (config.delayPrepare) return new Promise(resolve => { delayedPrepare = () => { delayedPrepare = null; resolve(preview); }; });
        return preview;
      },
      runAuthoringAi: async requestId => {
        calls.push(['run', requestId]);
        return new Promise((resolve, reject) => running.set(requestId, { resolve, reject }));
      },
      cancelAuthoringAi: async requestId => { calls.push(['cancel', requestId]); },
      confirmIntake: async (id, revision) => {
        assertCurrent({ draftId: id, revision });
        const preview = previewIntake(draft.fields, draft.problemId);
        if (!preview.canConfirm) throw Error('invalid preview');
        calls.push(['confirm', id]);
        return { id: draft.problemId, version: 'fixture', content: preview.content };
      },
    };
    function assertCurrent(request) {
      if (request.draftId !== draft.id || request.revision !== draft.revision) throw Error('草稿修订不匹配');
    }
    function render() {
      app.render(open ? <IntakeDialog key={generation} api={api} start={start} lists={[]} onClose={() => { open = false; render(); }}
        onSaved={problem => { open = false; published = problem.content; render(); }}
        onSimilar={() => {}} onAiSettings={() => { open = false; calls.push(['settings']); render(); }}/>
        : published ? <article aria-label="正式题面"><Statement content={published}/></article> : <button onClick={reopen}>重新打开速录</button>);
    }
    function reopen() { open = true; generation++; render(); }
    window.fixture = {
      calls, reopen, draft: () => draft, published: () => published,
      reset(options = {}) {
        config = { model: 'fixture-vision', vision: 'supported', hasKey: true, ...options };
        const images = Array.from({ length: options.images ?? 0 }, (_, index) => ({ hash: String(options.duplicateImages ? 1 : index + 1).repeat(64), width: options.duplicateImages ? 120 : 120 + index, height: 480, bytes: 90 }));
        draft = { id: crypto.randomUUID(), problemId: 'custom-' + crypto.randomUUID(), baseVersion: null, revision: 1,
          fields: { ...createIntakeFields(), title: '本机草稿', markdown: options.text ?? '原始聊天文字。', images } };
        published = null;
        start = {};
        reopen();
      },
      finish(requestId, extraction) { running.get(requestId).resolve({ kind: 'extract', requestId, extraction }); running.delete(requestId); },
      fail(requestId, reason) { running.get(requestId).reject(new Error(reason)); running.delete(requestId); },
      finishPrepare() { delayedPrepare(); },
    };
  ` },
  bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', write: false, outfile: 'intake-ai-fixture.js', logLevel: 'silent',
});
let remoteHits = 0;
const server = createServer((request, response) => {
  if (request.url !== '/') {
    if (request.url?.startsWith('/external-')) remoteHits++;
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<!doctype html><html lang="zh-CN"><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><main></main></body></html>');
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + server.address().port;
let browser;
const checks = [];
try {
  browser = await chromium.launch({ headless: true, ...(process.env.ALGOPRACTICE_TEST_BROWSER ? { channel: process.env.ALGOPRACTICE_TEST_BROWSER } : {}) });
  const page = await browser.newPage({ viewport: { width: 1050, height: 850 } });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin);
  await page.addStyleTag({ content: fixture.outputFiles.find(file => file.path.endsWith('.css')).text });
  await page.addScriptTag({ content: fixture.outputFiles.find(file => file.path.endsWith('.js')).text });
  const button = name => page.getByRole('button', { name, exact: true });
  const title = page.getByLabel('标题', { exact: true });
  const editor = page.getByRole('region', { name: '录入题目' });
  const consent = page.locator('[aria-label="本次发送内容"]');
  const result = page.locator('[aria-label="AI 提取结果"]');
  const getCalls = type => page.evaluate(type => window.fixture.calls.filter(call => call[0] === type).map(call => call[1]), type);
  async function reset(options) {
    await page.evaluate(options => window.fixture.reset(options), options);
    await title.waitFor();
  }
  async function start() {
    await button('AI 提取').click();
    await button('核对发送内容').waitFor();
  }
  async function prepare() {
    await button('核对发送内容').click();
    await consent.waitFor();
  }
  async function send() {
    await button('发送并提取').click();
    await page.getByText('模型正在提取，仍可继续编辑草稿…', { exact: true }).waitFor();
    return (await getCalls('run')).at(-1);
  }
  async function cancelled(id) {
    await page.waitForFunction(id => window.fixture.calls.some(call => call[0] === 'cancel' && call[1] === id), id);
  }
  const finish = (requestId, extraction) => page.evaluate(({ requestId, extraction }) => window.fixture.finish(requestId, extraction), { requestId, extraction });
  const aiSuggestion = { title: '模型建议', markdown: '整理后的文字', lowConfidence: [], missing: [] };
  const evidence = resolve(process.env.ALGOPRACTICE_AI_EVIDENCE ?? resolve(root, '.local/stage4'));
  await mkdir(evidence, { recursive: true });

  await reset({ text: '精确原文\n**第二行**' });
  await start();
  await prepare();
  assert.deepEqual(await getCalls('run'), []);
  assert.equal(await consent.getByLabel('将发送的文字').textContent(), '精确原文\n**第二行**');
  assert.match(await consent.textContent(), /fixture-vision.*支持视觉/);
  assert.equal(await consent.getByRole('img').count(), 0);
  const request = await send();
  const riskyText = '安全正文 <b>粗体保留</b>\n\n<form><input value="测试非允许标签"></form>\n\n![外部图](' + origin + '/external-image.png)';
  await finish(request, {
    ...aiSuggestion, title: '查表', markdown: riskyText, mode: 'acm', difficulty: '中等', tags: ['哈希表'], inputFormat: '一行输入',
    outputFormat: '输出一行 <video src="' + origin + '/external-video.mp4"></video>', lowConfidence: ['outputFormat'], missing: ['constraints'],
    samples: [{ input: 'A', expected: 'B', expectedSource: 'inferred' }, { input: 'x', expected: 'y', expectedSource: 'quoted' }],
  });
  await result.waitFor();
  assert.equal(await title.inputValue(), '本机草稿');
  assert.match(await result.textContent(), /AI 低置信.*AI 未提取|AI 未提取.*AI 低置信/);
  assert.match(await result.textContent(), /AI 推测.*待核对.*AI 摘录.*待核对/);
  assert.equal(await result.locator('form,input,video,img').count(), 0);
  await page.screenshot({ path: resolve(evidence, 'intake-ai-review.png') });
  await button('填入可编辑草稿').click();
  assert.equal(await title.inputValue(), '查表');
  assert.equal(await page.getByLabel('输入格式', { exact: true }).inputValue(), '一行输入');
  assert.equal(await page.getByLabel('算法标签', { exact: true }).inputValue(), '哈希表');
  await editor.getByText('原始面经文字', { exact: true }).click();
  assert.equal(await page.getByLabel('AI 文字素材').inputValue(), '精确原文\n**第二行**');
  const firstSample = editor.getByRole('region', { name: '样例 1', exact: true });
  const workingStatement = page.getByRole('region', { name: '题面预览' }).locator('.statement-content');
  assert.equal(await firstSample.getByLabel('核对并采用此期望输出').isChecked(), false);
  await firstSample.getByLabel('输入已核对').check();
  await workingStatement.getByText('AI 推测 · 待人工核对', { exact: true }).waitFor();
  await firstSample.getByLabel('核对并采用此期望输出').check();
  assert.equal(await firstSample.getByLabel('核对并采用此期望输出').isChecked(), true);
  await workingStatement.getByText('AI 推测 · 已人工核对', { exact: true }).waitFor();
  await firstSample.getByLabel('样例 1 期望输出').fill('新值');
  assert.equal(await firstSample.getByLabel('核对并采用此期望输出').isChecked(), false);
  await workingStatement.getByText('AI 推测 · 待人工核对', { exact: true }).waitFor();
  await workingStatement.getByText('粗体保留', { exact: true }).waitFor();
  await workingStatement.getByText('[外部图片：外部图]', { exact: true }).waitFor();
  const safeHtml = await workingStatement.innerHTML();
  assert.equal(await workingStatement.locator('form,input,video,img,script').count(), 0);
  await button('确认并打开工作台').click();
  const published = page.getByRole('article', { name: '正式题面' }).locator('.statement-content');
  await published.waitFor();
  assert.equal(await published.innerHTML(), safeHtml);
  await page.screenshot({ path: resolve(evidence, 'intake-ai-published.png') });
  const saved = await page.evaluate(() => window.fixture.published());
  assert.deepEqual(saved.cases, [{ stdin: 'A' }]);
  assert.equal(saved.intake.sourceText, '精确原文\n**第二行**');
  assert.equal(saved.intake.samples[0].expectedReview.status, 'pending');
  checks.push('文字发送预览、显式应用、原文保留、低置信、输出人工核对和正式题面净化');

  for (const [images, hashes] of [[1, [1]], [3, [1, 3]]]) {
    await reset({ images, text: '' });
    await start();
    if (images === 3) await page.getByLabel('发送截图 2', { exact: true }).uncheck();
    await prepare();
    assert.deepEqual((await getCalls('prepare')).at(-1).imageHashes, hashes.map(number => String(number).repeat(64)));
    assert.equal(await consent.getByRole('img').count(), hashes.length);
    for (const number of hashes) assert.match(await consent.getByAltText('将发送的截图 ' + number).getAttribute('src'), /^algopractice:\/\/app\/intake-images\//);
    assert.equal(await consent.getByLabel('将发送的文字').textContent(), '请提取所选截图中的题目。');
    const id = await send();
    await finish(id, aiSuggestion);
    await button('填入可编辑草稿').click();
    assert.equal(await editor.getByRole('list', { name: '调整截图顺序' }).getByRole('img').count(), images);
  }
  checks.push('单图和多图选择按草稿顺序发送，保留全部本机截图');
  await reset({ images: 2, duplicateImages: true, text: '' }); await start();
  await page.getByLabel('发送截图 1', { exact: true }).uncheck();
  await prepare();
  assert.deepEqual((await getCalls('prepare')).at(-1).imageHashes, ['1'.repeat(64)]);
  assert.equal(await consent.getByAltText('将发送的截图 1').count(), 0);
  assert.equal(await consent.getByAltText('将发送的截图 2').count(), 1);
  checks.push('恢复草稿中的重复截图按槽位单独选择和预览');

  for (const [vision, message] of [['text-only', '该模型只接收文字'], ['unknown', '视觉能力未知']]) {
    await reset({ images: 1, vision, model: 'fixture-' + vision });
    await start(); await prepare();
    assert.equal(await button('发送并提取').isDisabled(), true);
    assert.match(await consent.textContent(), new RegExp(message));
    const before = (await getCalls('run')).length;
    await button('只提取文字').click();
    await consent.waitFor();
    assert.equal(await consent.getByRole('img').count(), 0);
    assert.equal(await consent.getByLabel('将发送的文字').textContent(), '原始聊天文字。');
    assert.equal(await button('发送并提取').isEnabled(), true);
    assert.equal((await getCalls('run')).length, before);
  }
  await reset({ hasKey: false, images: 1 });
  await start(); await prepare();
  assert.equal(await button('发送并提取').isDisabled(), true);
  await consent.getByText(/当前接口没有 API Key/).waitFor();
  await button('去 AI 设置').click();
  await button('重新打开速录').click();
  assert.equal(await title.inputValue(), '本机草稿');
  await button('确认并打开工作台').click();
  await page.getByRole('article', { name: '正式题面' }).waitFor();
  checks.push('非视觉和未知模型回退文字，无 Key 时可去设置或离线发布');

  for (const reason of ['响应格式不符合要求，请重试。', 'AI 请求超时。', '模型拒绝图片输入。']) {
    await reset({ images: 1 });
    await start(); await prepare();
    const id = await send();
    await page.evaluate(({ id, reason }) => window.fixture.fail(id, reason), { id, reason });
    await page.getByRole('alert').getByText(new RegExp(reason)).waitFor();
    assert.equal(await title.inputValue(), '本机草稿');
    assert.equal(await page.getByLabel('题面正文', { exact: true }).inputValue(), '原始聊天文字。');
    assert.equal(await editor.getByRole('list', { name: '调整截图顺序' }).getByRole('img').count(), 1);
    assert.equal(await button('只提取文字').isEnabled(), true);
  }
  checks.push('非法响应、超时和图片拒绝保留原文及图片');

  await reset(); await start(); await prepare();
  const cancelledId = await send();
  await button('取消提取').click();
  await cancelled(cancelledId);
  await start(); await prepare();
  const editedId = await send();
  await title.fill('后来编辑的标题');
  await cancelled(editedId);
  await page.getByText('草稿已变更，请重新核对发送内容。').waitFor();
  await prepare();
  const currentId = await send();
  await finish(editedId, aiSuggestion);
  await finish(cancelledId, aiSuggestion);
  assert.equal(await result.count(), 0);
  assert.equal(await title.inputValue(), '后来编辑的标题');
  await finish(currentId, { ...aiSuggestion, title: '当前请求结果' });
  await result.getByText('当前请求结果', { exact: true }).waitFor();
  assert.equal(await title.inputValue(), '后来编辑的标题');
  await button('关闭 AI 提取').click();
  assert.equal(await title.inputValue(), '后来编辑的标题');
  checks.push('重复请求、取消及字段编辑均拒绝迟到结果');

  await reset({ images: 2, delayPrepare: true }); await start();
  await button('核对发送内容').click();
  await page.getByText('正在准备发送预览…').waitFor();
  await page.waitForFunction(() => window.fixture.calls.filter(call => call[0] === 'prepare').at(-1)[1].imageHashes.length === 2);
  const stagedId = (await getCalls('prepare')).at(-1).requestId;
  await button('移除截图 1').click();
  await cancelled(stagedId);
  await page.evaluate(() => window.fixture.finishPrepare());
  assert.equal(await consent.count(), 0);
  assert.equal(await editor.getByRole('list', { name: '调整截图顺序' }).getByRole('img').count(), 1);

  await reset(); await start(); await prepare();
  const oldId = await send();
  await button('暂存并关闭').click();
  await button('重新打开速录').click();
  await cancelled(oldId);
  await finish(oldId, aiSuggestion);
  await title.waitFor();
  assert.equal(await title.inputValue(), '本机草稿');
  assert.equal(await result.count(), 0);
  checks.push('准备中换图及发送后关闭重开丢弃失效响应');

  await page.waitForTimeout(100);
  assert.equal(remoteHits, 0);
  assert.deepEqual(errors, []);
  const report = { date: new Date().toISOString(), checks, passed: checks.length, remoteHits, rendererErrors: errors, scope: 'Chromium renderer fixture; AI transport and native image protocol are stubbed' };
  await writeFile(resolve(evidence, 'intake-ai-ui.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}
