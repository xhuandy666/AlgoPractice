import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { arch, platform, release, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { _electron as electron } from 'playwright';
import { PracticeStore } from '../src/storage/practice-store.ts';
import { defaultStressConfig } from '../src/shared/stress.ts';
import { defaultStressTemplate } from '../src/shared/stress-generator.ts';

const root = resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);
const profile = await realpath(await mkdtemp(join(tmpdir(), 'algopractice-shrink-ui-')));
const packagedApp = process.env.ALGOPRACTICE_PACKAGED_APP;
const destination = resolve(process.env.ALGOPRACTICE_STRESS_SHRINK_REPORT ?? join(root, '.local/stage2/shrink-desktop.json'));
const runtimeRoot = resolve(process.env.ALGOPRACTICE_RUNTIME_DIR ?? join(root, '.runtime'));
const samples = 20;
const p95TargetMs = 3000;
const enforceP95 = process.env.ALGOPRACTICE_STRESS_SHRINK_TIMING_REPORT_ONLY !== '1';
const viewport = { width: 760, height: 620, deviceScaleFactor: 1, mobile: false };
const student = 'class Solution:\n    def solve(self, value):\n        return 0 if len(value) >= 4 else 1\n';
const oracle = 'class Solution:\n    def solve(self, value):\n        return 1\n';
const fixtures = [
  { id: 'bench-array', title: '缩减验收 · 数组', type: { array: 'int' }, original: Array(8).fill(0), minimum: Array(4).fill(0),
    template: { ...defaultStressTemplate('array'), minSize: 1, maxSize: 8, minValue: 0, maxValue: 0 } },
  { id: 'bench-string', title: '缩减验收 · 字符串', type: 'string', original: 'aaaaaaaa', minimum: 'aaaa',
    template: { ...defaultStressTemplate('string'), minSize: 1, maxSize: 8, alphabet: 'a' } },
];
const log = { test: 'Electron workbench click to visible reduced counterexample', platform: platform(), arch: arch(), release: release(),
  packaged: Boolean(packagedApp), viewport, samplesPerTemplate: samples, seed: 4, runtimeRoot, percentileMethod: 'nearest rank',
  correctness: 'failed', timing: { p95TargetMs, enforced: enforceP95 }, scenarios: [], rendererErrors: [] };
let app, page, activeSample;
try {
  const store = new PracticeStore(join(profile, 'practice.sqlite'));
  try {
    for (const fixture of fixtures) {
      store.upsertProblem({ id: fixture.id, title: fixture.title, source: 'local', difficulty: '简单', description: '返回整数 1。',
        descriptionFormat: 'plain', constraints: [], tags: [], mode: 'function',
        adapter: { method: 'solve', params: [fixture.type], returns: 'int' }, cases: [{ args: [fixture.minimum], expected: 1 }], starter: { python: student } });
    }
  } finally { store.close(); }
  const env = { ...process.env, ALGOPRACTICE_DATA_DIR: profile, ALGOPRACTICE_RUNTIME_DIR: runtimeRoot, ALGOPRACTICE_DISABLE_AUTO_UPDATE: '1' };
  delete env.ELECTRON_RUN_AS_NODE;
  app = await electron.launch({ executablePath: packagedApp || require('electron'), args: packagedApp ? [] : [root], cwd: root, env, timeout: 60_000 });
  assert.equal(await app.evaluate(({ app }) => app.isPackaged), Boolean(packagedApp));
  page = await app.firstWindow();
  page.on('pageerror', error => log.rendererErrors.push(error.message));
  const cdp = await app.context().newCDPSession(page);
  await cdp.send('Emulation.setDeviceMetricsOverride', viewport);
  const invoke = (name, ...args) => page.evaluate(([name, args]) => window.algo[name](...args), [name, args]);
  await page.getByRole('navigation', { name: '主导航' }).waitFor();
  const environment = await invoke('environment');
  assert.equal(resolve(environment.dataDirectory), profile);
  const reminder = await invoke('reminderState');
  await invoke('saveReminderSettings', { ...reminder.settings, enabled: false });
  log.runtime = await invoke('runtimePreflight', 'python');
  assert.equal(log.runtime.status, 'ready', JSON.stringify(log.runtime));
  const nav = page.getByRole('navigation', { name: '主导航' });
  const start = page.getByRole('button', { name: '开始对拍', exact: true });
  const original = page.getByRole('article', { name: '最近反例', exact: true });
  const reduced = page.getByRole('article', { name: '最小已验证反例', exact: true });
  for (const fixture of fixtures) {
    const config = { ...defaultStressConfig(), oracleCode: oracle, seed: log.seed, generator: { kind: 'template', template: fixture.template } };
    await invoke('saveStressConfig', { problemId: fixture.id, answerFormat: 'function', expectedRevision: 0, config });
    await nav.getByRole('button', { name: '题库', exact: true }).click();
    await page.getByRole('button', { name: fixture.title, exact: true }).click();
    for (const name of ['收起题面', '收起记录']) {
      const button = page.getByRole('button', { name, exact: true });
      if (await button.isVisible()) await button.click();
    }
    await page.getByRole('button', { name: '对拍', exact: true }).click();
    const divider = page.getByRole('separator', { name: '调整测试结果高度', exact: true });
    if (await divider.isVisible()) await divider.press('End');
    const scenario = { template: fixture.template, rawSize: fixture.original.length, reducedSize: fixture.minimum.length, samples: [] };
    log.scenarios.push(scenario);
    let previousId;
    for (let i = 0; i < samples; i++) {
      activeSample = { problemId: fixture.id, index: i + 1, phase: 'generate' };
      await start.click();
      await page.waitForFunction(previous => {
        const terminal = document.querySelector('.stress-terminal[data-status="counterexample"]');
        return terminal?.dataset.runId && terminal.dataset.runId !== previous && !document.querySelector('.stress-progress');
      }, previousId ?? '');
      const raw = (await invoke('stressState', fixture.id, 'function')).counterexample;
      assert.notEqual(raw.runId, previousId);
      assert.deepEqual(raw.input.args[0], fixture.original);
      assert.equal(raw.reduction, undefined);
      assert.equal(raw.candidate.actual, 0);
      assert.equal(raw.oracle.actual, 1);
      Object.assign(activeSample, { phase: 'shrink', runId: raw.runId });
      const shrink = original.getByRole('button', { name: '缩小反例', exact: true });
      await shrink.evaluate(button => {
        const measurement = window.shrinkMeasurement = { clicked: false, renderedMs: null, visibleMs: null, intersectionRatio: null };
        button.addEventListener('click', () => {
          const began = performance.now();
          measurement.clicked = true;
          const panel = button.closest('.stress-panel');
          const reveal = new IntersectionObserver(([entry]) => {
            measurement.intersectionRatio = entry.intersectionRatio;
            if (entry.intersectionRatio < .95) return;
            reveal.disconnect();
            requestAnimationFrame(() => requestAnimationFrame(() => { measurement.visibleMs = performance.now() - began; }));
          }, { threshold: [.95] });
          const observe = new MutationObserver(() => {
            const heading = [...panel.querySelectorAll('.stress-counterexample h3')].find(element => element.textContent === '最小已验证反例');
            if (!heading || panel.querySelector('.stress-progress')) return;
            measurement.renderedMs = performance.now() - began;
            observe.disconnect();
            reveal.observe(heading);
          });
          observe.observe(panel, { childList: true, subtree: true, attributes: true });
        }, { capture: true, once: true });
      });
      await shrink.click();
      await page.waitForFunction(() => window.shrinkMeasurement.visibleMs !== null);
      await reduced.waitFor();
      const measurement = await page.evaluate(() => window.shrinkMeasurement);
      const result = (await invoke('stressState', fixture.id, 'function')).counterexample;
      assert.deepEqual(result.input, raw.input);
      assert.deepEqual(result.reduction.input.args[0], fixture.minimum);
      assert.equal(result.reduction.candidate.actual, 0);
      assert.equal(result.reduction.oracle.actual, 1);
      scenario.samples.push({ visibleMs: Math.round(measurement.visibleMs), renderedMs: Math.round(measurement.renderedMs),
        attempts: result.reduction.attempts, engineMs: result.reduction.elapsedMs,
        input: raw.input, reducedInput: result.reduction.input, candidate: result.reduction.candidate.actual, oracle: result.reduction.oracle.actual,
        reason: result.reduction.reason });
      previousId = raw.runId;
    }
    const ordered = scenario.samples.map(sample => sample.visibleMs).sort((a, b) => a - b);
    scenario.p50Ms = ordered[Math.ceil(ordered.length * .5) - 1];
    scenario.p95Ms = ordered[Math.ceil(ordered.length * .95) - 1];
    scenario.maxMs = ordered.at(-1);
    scenario.p95TargetMet = scenario.p95Ms <= p95TargetMs;
    console.log(`${fixture.template.kind} ${samples} 次验证均通过，P50 ${scenario.p50Ms} ms，P95 ${scenario.p95Ms} ms，最大 ${scenario.maxMs} ms，${scenario.p95TargetMet ? '达到' : '未达到'} P95 目标 ${p95TargetMs} ms`);
  }
  assert.deepEqual(log.rendererErrors, []);
  log.correctness = 'passed';
  if (enforceP95) {
    for (const scenario of log.scenarios) assert.ok(scenario.p95TargetMet, `${scenario.template.kind} P95 ${scenario.p95Ms} ms`);
  }
  log.result = 'passed';
} catch (error) {
  log.result = 'failed'; log.error = error.stack;
  log.failure = { sample: activeSample, screen: await page?.evaluate(async problemId => {
    const pane = document.querySelector('.results-pane');
    const heading = [...document.querySelectorAll('.stress-counterexample h3')].find(element => element.textContent === '最小已验证反例');
    const terminal = document.querySelector('.stress-terminal');
    const state = problemId ? await window.algo.stressState(problemId, 'function').catch(error => ({ error: String(error) })) : undefined;
    return { viewport: { width: innerWidth, height: innerHeight, devicePixelRatio }, measurement: window.shrinkMeasurement,
      pane: pane && { rect: pane.getBoundingClientRect().toJSON(), top: pane.scrollTop, height: pane.clientHeight, contentHeight: pane.scrollHeight },
      heading: heading?.getBoundingClientRect().toJSON(), activeElement: document.activeElement?.outerHTML.slice(0, 240),
      terminal: terminal && { status: terminal.dataset.status, runId: terminal.dataset.runId, text: terminal.textContent },
      progress: document.querySelector('.stress-progress')?.textContent,
      alerts: [...document.querySelectorAll('.stress-panel [role=alert]')].map(element => element.textContent),
      storedRunId: state?.counterexample?.runId, storedReduction: state?.counterexample?.reduction, stateError: state?.error };
  }, activeSample?.problemId).catch(error => ({ error: String(error) })) };
  throw error;
} finally {
  if (app) await app.close();
  await mkdir(dirname(destination), { recursive: true });
  await writeFile(destination, JSON.stringify(log, null, 2) + '\n');
  await rm(profile, { recursive: true, force: true });
  console.log(destination);
}
