import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { resolvePracticeSpec } from '../src/shared/answer-format.ts';
import { defaultStressConfig } from '../src/shared/stress.ts';
import { previewStressTemplate } from '../src/shared/stress-generator.ts';

const root = resolve(import.meta.dirname, '..'), url = 'http://localhost:34692/';
const renderer = process.env.ALGOPRACTICE_TEST_RENDERER_DIR ?? join(root, 'dist/renderer');
const startCode = 'class Solution:\n    def solve(self, nums):\n        return 0\n';
const fixedCode = 'class Solution:\n    def solve(self, nums):\n        return -1\n';
const javaOracle = 'class Solution { int solve(int[] nums) { return -1; } }';
const content = (id, title) => ({ id, title, source: 'local', difficulty: '简单', tags: [],
  descriptionFormat: 'plain', description: '返回正确的答案。', constraints: [], mode: 'function',
  adapter: { method: 'solve', params: [{ array: 'int' }], returns: 'int' }, cases: [{ args: [[1]], expected: 1 }],
  starter: { python: startCode, java: javaOracle, go: 'func solve(a []int) int { return 0 }', cpp: 'class Solution {};' } });
const problems = [content('array-total', '负数诊断题'), content('other', '另一道诊断题')];
const withCustomCases = { version: 1, compare: 'exact', cases: [{ stdin: '0\n', expected: '0\n' }, { stdin: '1\n3\n', expected: '3\n' }] };
const version = id => `${id}-v1`;
const config = { ...defaultStressConfig(), oracleCode: 'class Solution:\n    def solve(self, nums): return -1', minLength: 2, maxLength: 2, minValue: -2, maxValue: -1 };
const workspaces = Object.fromEntries(problems.map(problem => [problem.id, {
  function: resolvePracticeSpec(problem, version(problem.id), 'function'),
  acm: resolvePracticeSpec(problem, version(problem.id), 'acm', withCustomCases),
}]));
const at = '2026-11-29T12:00:00Z', codeHash = 'a'.repeat(64);
const history = { id: 'h-local-java', source: 'local', attemptId: 'h-attempt', problemId: problems[0].id,
  problemVersion: version(problems[0].id), language: 'java', createdAt: at, finishedAt: at, codeHash,
  status: 'passed', verdict: null, remark: '', remarkRevision: 0, answerFormat: 'function', specVersion: 'native-v1', code: javaOracle };
const steps = [];
const pass = message => { steps.push(message); console.log('PASS', message); };
let browser, page;
const errors = [];
try {
  browser = await chromium.launch({ headless: true, ...(process.env.ALGOPRACTICE_TEST_BROWSER ? { channel: process.env.ALGOPRACTICE_TEST_BROWSER } : {}) });
  page = await browser.newPage({ viewport: { width: 1510, height: 980 } });
  page.setDefaultTimeout(8000);
  const problemsWithMeta = problems.map(p => ({ id: p.id, content: p, version: version(p.id), capability: { canRun: true, label: '可运行' },
    capabilities: { statement: true, adapter: true, python: true, java: true, go: true, cpp: true, cases: 1, expected: true },
    attempted: false, solved: false }));
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  await page.route('**/*', route => {
    const request = new URL(route.request().url());
    if (request.origin !== new URL(url).origin) return route.abort();
    const path = request.pathname === '/' ? 'index.html' : request.pathname.slice(1);
    return route.fulfill({ path: join(renderer, path) });
  });
  await page.addInitScript(({ problems, workspaces, config, history, withCustomCases }) => {
    const pageOf = (items, offset = 0, limit = 30) => ({ items: items.slice(offset, offset + limit), total: items.length, offset, limit, hasMore: offset + limit < items.length });
    const calls = [], states = {}, drafts = {}, personals = {}, progress = new Set();
    const key = (id, format) => id + ':' + format;
    const rows = (id, format) => personals[key(id, format)] ??= [];
    const observation = actual => ({ status: 'completed', actual, stdout: '', stderr: '' });
    const state = (id, format) => states[key(id, format)] ??= { config: { revision: 1, config }, counterexample: null };
    const draftKey = (id, language, scope, format) => [id, language, scope, format].join(':');
    const listen = () => () => {};
    const preparedAi = new Map(), pendingAi = new Map();
    let pendingShrink;
    window.stressFixture = { calls, states, personals, drafts, holdShrink: true, nodePath: null, aiMode: 'success',
      replyAi: id => { pendingAi.get(id)?.(); pendingAi.delete(id); },
      replyShrink: () => { pendingShrink(false); pendingShrink = null; } };
    window.algo = {
      environment: async () => ({ application: 'test' }), libraryIndex: async () => ({ problems, totalProblems: problems.length, lists: [], jobs: [] }),
      problemPage: async filter => pageOf(problems.filter(p => (!filter.ids || filter.ids.includes(p.id)) && (!filter.search || p.content.title.includes(filter.search))),
        filter.offset, filter.limit),
      workspace: async (id, language, scope, format = 'function') => {
        const p = problems.find(problem => problem.id === id);
        if (!p) throw new Error('Unknown fixture problem ' + id);
        return { problem: p, latestVersion: p.version, draft: drafts[draftKey(id, language, scope, format)] ??
          (format === 'acm' ? { code: 'print(0)', revision: 0, testConfig: withCustomCases } : null),
        spec: workspaces[id][format], attempt: null, history: [] };
      },
      saveDraft: async (id, language, code, scope, options) => {
        calls.push(['saveDraft', id, language, code, scope, options]);
        const k = draftKey(id, language, scope, options.answerFormat);
        return drafts[k] = { code, revision: (drafts[k]?.revision ?? 0) + 1, testConfig: options.testConfig };
      },
      startPractice: async () => {}, onClosing: listen, onMaintenance: listen, onMaintenanceEnd: listen, onLibraryChanged: listen,
      onNavigate: listen, onAiEvent: listen, onOfficialEvent: listen, onRunEvent: listen, onRuntimeProgress: listen,
      interviewState: async () => ({ active: null, history: [], datasets: [] }), onInterviewEvent: listen,
      reviewPlan: async () => ({ items: [], total: 0 }), reviewSession: async () => null,
      topicInsights: async language => ({ language, topics: [] }),
      learningDashboard: async () => ({ date: '2026-11-29', dailyPracticeGoal: 3, days: [], totals: { completedProblems: 0, activeDays: 0 } }),
      learningStatistics: async () => ({ days: [], solvedProblems: 0, officialSolvedProblems: 0, reviewedItems: 0, activeMs: 0, passedRuns: 0, runs: 0 }),
      learningSettings: async () => ({ timeZone: 'Asia/Shanghai' }),
      submissionHistory: async filter => {
        calls.push(['history', filter]);
        const unrelated = { ...history, id: 'wrong-problem', problemId: 'other' }, wrongFormat = { ...history, id: 'wrong-format', answerFormat: 'acm' };
        return pageOf(filter.language === 'java' ? [unrelated, wrongFormat, history] : [], filter.offset, filter.limit);
      },
      submissionHistoryDetail: async (source, id) => { calls.push(['historyDetail', source, id]); return history; },
      selectStressNode: async () => { calls.push(['chooseNode']); return window.stressFixture.nodePath; },
      copyCode: async text => { calls.push(['copy', text]); },
      prepareAuthoringAi: async request => {
        calls.push(['prepareAi', request]);
        preparedAi.set(request.requestId, request);
        let body = { problem: problems.find(problem => problem.id === request.problemId).content, request };
        if (request.kind === 'diagnose') {
          const saved = state(request.problemId, request.answerFormat).counterexample;
          if (request.counterexampleId !== saved.runId || request.problemVersion !== saved.snapshot.problemVersion) throw new Error('Fixture stale counterexample');
          const example = request.useReduced ? saved.reduction : saved;
          body = { ...body, input: example.input, candidate: example.candidate, oracle: example.oracle, snapshot: saved.snapshot };
        }
        return { requestId: request.requestId, kind: request.kind, provider: { id: 'fixture', model: 'stress-test-model', endpoint: 'http://127.0.0.1/fixture', vision: 'text-only' },
          hasKey: window.stressFixture.aiMode !== 'no-key', images: [], text: JSON.stringify(body) };
      },
      runAuthoringAi: async requestId => {
        calls.push(['runAi', requestId]);
        const { kind, language } = preparedAi.get(requestId);
        if (window.stressFixture.aiMode === 'timeout') throw new Error('AI 服务响应超时');
        const result = kind === 'diagnose' ? { kind, requestId, diagnosis: '负数数组必须至少选择一个元素。' }
          : { kind, requestId, code: kind === 'reference' ? `// generated ${language} reference` : `// generated ${language} script` };
        if (window.stressFixture.aiMode === 'hold') return new Promise(resolve => pendingAi.set(requestId, () => resolve(result)));
        return result;
      },
      cancelAuthoringAi: async requestId => { calls.push(['cancelAi', requestId]); preparedAi.delete(requestId); },
      stressState: async (id, format) => structuredClone(state(id, format)),
      saveStressConfig: async input => {
        calls.push(['saveStressConfig', input]);
        const s = state(input.problemId, input.answerFormat);
        if (input.expectedRevision !== s.config.revision) throw new Error('Fixture stale revision');
        s.config = { revision: s.config.revision + 1, config: input.config };
        return structuredClone(s.config);
      },
      onStressProgress: cb => { progress.add(cb); return () => progress.delete(cb); },
      startStress: async input => {
        calls.push(['startStress', input]);
        const { problemId, answerFormat, runId, problemVersion, candidateCode, candidateLanguage, config } = input;
        const s = state(problemId, answerFormat);
        if (input.kind === 'shrink') return new Promise(resolve => {
          const event = { problemId, answerFormat, runId, phase: 'shrinking', compared: 4, total: 128 };
          for (const cb of progress) cb(event);
          const reduction = { input: { args: [[-1]] }, model: { kind: 'array', values: [-1] },
            oracle: observation(-1), candidate: { ...observation(0), stderr: 'reduced fixture stderr' }, attempts: 4, elapsedMs: 35, reason: '已验证同类故障' };
          const finish = cancelled => {
            s.counterexample.reduction = reduction;
            resolve({ ...event, status: cancelled ? 'cancelled' : 'counterexample', message: cancelled ? '已停止，保留最后验证的输入。' : reduction.reason, snapshot: s.counterexample.snapshot, reduction });
          };
          if (window.stressFixture.holdShrink) pendingShrink = finish; else finish(false);
        });
        const acm = answerFormat === 'acm';
        const snapshot = { problemId, answerFormat, problemVersion, candidateCode, candidateLanguage, config,
          acmCompare: input.acmCompare, adapter: workspaces[problemId][answerFormat].content.adapter };
        const example = { runId, snapshot, round: 1, kind: 'different', values: [-2, -1],
          input: acm ? { stdin: '2\n-2 -1\n' } : { args: [[-2, -1]] }, model: { kind: 'array', values: [-2, -1] },
          oracle: observation(acm ? '-1\n' : -1), candidate: { ...observation(acm ? '0\n' : 0), stderr: 'original fixture stderr' } };
        s.counterexample = example;
        return { runId, problemId, answerFormat, status: 'counterexample', snapshot, compared: 1, total: config.rounds, message: '对拍发现输出差异', counterexample: example };
      },
      stopStress: async runId => { calls.push(['stopStress', runId]); pendingShrink?.(true); pendingShrink = null; },
      stressPersonalCases: async (id, format) => structuredClone(rows(id, format)),
      fillStressCase: async input => {
        calls.push(['fill', input]);
        const { problemId, answerFormat, useReduced, sourceRunId, problemVersion } = input;
        if (rows(problemId, answerFormat).length + 2 >= 50) throw new Error('ACM 用例已达 50 组，请先删除已有用例。');
        const saved = state(problemId, answerFormat).counterexample;
        const example = useReduced ? saved.reduction : saved;
        const entry = { id: `case-${answerFormat}-${rows(problemId, answerFormat).length + 1}`,
          problemId, answerFormat, problemVersion, sourceRunId, useReduced, expected: example.oracle.actual, input: example.input,
          oracleLanguage: saved.snapshot.config.oracleLanguage, oracleSource: saved.snapshot.config.oracleSource,
          comparison: saved.snapshot.config.comparison, acmCompare: saved.snapshot.acmCompare, adapter: saved.snapshot.adapter };
        rows(problemId, answerFormat).push(entry); return structuredClone(entry);
      },
      runStressCase: async input => {
        calls.push(['personalRun', input]);
        const item = rows(input.problemId, input.answerFormat).find(row => row.id === input.caseId);
        const passed = input.code.includes('return -1');
        return { runId: input.runId, caseId: item.id, passed, observation: observation(passed ? item.expected : 0), expected: item.expected };
      },
      deleteStressCase: async id => {
        calls.push(['delete', id]);
        for (const key of Object.keys(personals)) personals[key] = personals[key].filter(item => item.id !== id);
      },
      run: async (...args) => { calls.push(['ordinaryRun', ...args]); throw new Error('Unexpected ordinary practice run'); },
      officialSubmit: async (...args) => { calls.push(['officialSubmit', ...args]); throw new Error('Unexpected official submission'); },
    };
  }, { problems: problemsWithMeta, workspaces, config, history, withCustomCases });
  await page.goto(url);
  const nav = page.getByRole('navigation', { name: '主导航' });
  const tab = name => page.getByRole('group', { name: '判题来源' }).getByRole('button', { name, exact: true });
  const acm = page.getByRole('combobox', { name: '答题格式', exact: true });
  const start = page.getByRole('button', { name: '开始对拍', exact: true });
  const original = page.getByRole('article', { name: '最近反例', exact: true });
  const reduced = page.getByRole('article', { name: '最小已验证反例', exact: true });
  const popup = page.getByRole('dialog', { name: '预览填入本地测试' });
  const details = page.locator('details.stress-template');
  const generator = page.getByRole('combobox', { name: '数据生成器', exact: true });
  const getCalls = name => page.evaluate(name => window.stressFixture.calls.filter(call => call[0] === name), name);
  async function open(title) {
    await nav.getByRole('button', { name: '题库', exact: true }).click();
    await page.getByRole('button', { name: title, exact: true }).click();
    await tab('对拍').waitFor();
  }
  async function paste(container, code) {
    const input = page.locator(container + ' .monaco-editor [role=textbox]');
    await input.focus();
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
    await input.evaluate((element, value) => {
      const data = new DataTransfer(); data.setData('text/plain', value);
      element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    }, code);
  }

  await open(problems[0].title);
  for (const name of ['收起题面', '收起记录']) {
    const button = page.getByRole('button', { name, exact: true });
    if (await button.isVisible()) await button.click();
  }
  await tab('对拍').click();
  await page.getByRole('region', { name: '对拍', exact: true })
    .getByText('用相同的输入逐组运行你的代码和参考解，找出第一个结果不同的用例。', { exact: true }).waitFor();
  assert.deepEqual(await page.getByRole('combobox', { name: '参考解语言', exact: true }).locator('option').evaluateAll(options => options.map(x => x.value)),
    ['python', 'java', 'go', 'cpp']);
  await page.getByRole('button', { name: '从本题历史导入', exact: true }).click();
  const picker = page.getByRole('region', { name: '导入历史参考解' });
  await picker.getByRole('combobox', { name: '历史记录语言', exact: true }).selectOption('java');
  await picker.getByRole('button', { name: /本地运行/ }).click();
  const oldCode = page.locator('[aria-label="待导入参考代码"]');
  await oldCode.waitFor();
  assert.equal(await oldCode.textContent(), javaOracle);
  assert.match(await picker.innerText(), /本地运行/);
  assert.match(await picker.innerText(), new RegExp(codeHash));
  assert.equal(await page.getByRole('combobox', { name: '参考解语言' }).inputValue(), 'python');
  assert.equal(await picker.getByRole('button', { name: /本地运行/ }).count(), 1);
  await picker.getByRole('button', { name: '确认导入参考解' }).click();
  assert.equal(await page.getByRole('combobox', { name: '参考解语言' }).inputValue(), 'java');
  await page.locator('.stress-editor[aria-label="参考解"] .view-lines').getByText(/class\s+Solution/).waitFor();
  const historyCalls = await getCalls('history');
  assert.ok(historyCalls.some(([, f]) => f.problemId === problems[0].id && f.answerFormat === 'function' && f.language === 'java'));
  assert.equal(await page.getByRole('combobox', { name: '编程语言', exact: true }).inputValue(), 'python');
  pass('四语言独立设置；只展示同题同格式历史，确认前预览来源、代码版本与代码');

  await start.click();
  await original.waitFor();
  assert.match(await original.innerText(), /\[-2,-1\]/);
  await original.getByRole('button', { name: '缩小反例', exact: true }).click();
  await page.getByRole('button', { name: '立即停止', exact: true }).click();
  await reduced.waitFor();
  assert.match(await reduced.innerText(), /\[-1\]/);
  assert.match(await original.innerText(), /\[-2,-1\]/);
  await reduced.getByRole('button', { name: '复制反例', exact: true }).click();
  assert.match((await getCalls('copy')).at(-1)[1], /最小已验证反例[\s\S]*\[-1\]/);
  await reduced.getByRole('button', { name: '填入本地测试' }).click();
  await popup.waitFor();
  assert.match(await popup.innerText(), /每行一个参数[\s\S]*\[-1\][\s\S]*精确比较/);
  await popup.getByRole('button', { name: '取消', exact: true }).click();
  assert.equal((await getCalls('fill')).length, 0);
  await reduced.getByRole('button', { name: '填入本地测试' }).click();
  await popup.getByRole('button', { name: '确认添加个人用例' }).click();
  await page.getByLabel('个人用例输入', { exact: true }).waitFor();
  assert.equal(await page.getByLabel('个人用例输入').inputValue(), '[-1]');
  assert.equal(await page.getByLabel('个人用例参考输出').textContent(), '-1');
  assert.match(await page.getByRole('region', { name: '个人调试用例', exact: true }).innerText(), /Java · 本地运行 · aaaaaaaaaaaa/);
  await page.getByRole('button', { name: '只运行这条用例' }).click();
  await page.getByText('实际输出与参考不一致', { exact: true }).waitFor();
  await paste('.coding-pane > .editor-host', fixedCode);
  await page.getByRole('button', { name: '只运行这条用例' }).click();
  await page.getByText('实际输出与参考一致', { exact: true }).waitFor();
  const caseRuns = await getCalls('personalRun');
  assert.deepEqual(caseRuns.map(([, r]) => [r.caseId, r.code]), [['case-function-1', startCode], ['case-function-1', fixedCode]]);
  assert.equal((await getCalls('ordinaryRun')).length, 0);
  assert.equal((await getCalls('officialSubmit')).length, 0);
  pass('停止缩减保留已验证输入；复制与回填预览；单条运行改错后与参考一致');

  await acm.selectOption('acm');
  await tab('对拍').click();
  if (!(await details.evaluate(element => element.open))) await details.locator('summary').click();
  assert.deepEqual(await generator.locator('option').evaluateAll(options => options.map(x => x.value)),
    ['array', 'matrix', 'string', 'tree', 'directedGraph', 'undirectedGraph', 'python', 'node']);
  for (const kind of ['matrix', 'tree', 'directedGraph', 'undirectedGraph', 'string', 'array']) {
    await generator.selectOption(kind);
    const pre = page.getByLabel('首轮实际输入预览', { exact: true });
    await pre.waitFor();
    assert.match(await pre.textContent(), /^\d/);
  }
  await generator.selectOption('directedGraph');
  await page.getByRole('combobox', { name: '图输入结构', exact: true }).selectOption('adjacency');
  await page.getByRole('combobox', { name: '顶点起始编号', exact: true }).selectOption('1');
  await page.getByText(/首行为顶点数和边数，顶点从 1 编号/).waitFor();
  await page.getByRole('spinbutton', { name: '最小边数', exact: true }).fill('20');
  await page.getByRole('alert').filter({ hasText: '边数上下限' }).waitFor();
  assert.equal(await start.isDisabled(), true);
  await page.getByRole('spinbutton', { name: '最小边数', exact: true }).fill('0');
  await page.waitForFunction(() => !document.querySelector('.stress-main-actions button').disabled);
  assert.equal(await page.getByRole('alert').filter({ hasText: '边数上下限' }).count(), 0);
  await page.waitForFunction(() => window.stressFixture.states['array-total:acm'].config.config.generator?.template?.representation === 'adjacency');
  const graphConfig = await page.evaluate(() => window.stressFixture.states['array-total:acm'].config.config);
  assert.equal(await page.getByLabel('首轮实际输入预览').textContent(), previewStressTemplate(graphConfig, 'acm').input.stdin);
  pass('六类表单生成器，显示 ACM 首轮实际序列化结果并阻止冲突约束运行');

  await generator.selectOption('python');
  await paste('.stress-script .editor-host', 'pass\n');
  assert.equal(await start.isEnabled(), true);
  await generator.selectOption('node');
  const choose = page.getByRole('button', { name: '选择本机 Node 可执行文件' });
  await choose.click();
  assert.equal(await start.isDisabled(), true);
  await page.evaluate(() => { window.stressFixture.nodePath = '/fixture/bin/node'; });
  await choose.click();
  await page.getByText('/fixture/bin/node', { exact: true }).waitFor();
  await paste('.stress-script .editor-host', 'process.stdout.write("test output");\n');
  await page.getByRole('combobox', { name: '对拍输出比较', exact: true }).selectOption('float-tokens');
  await page.getByRole('spinbutton', { name: '绝对容差', exact: true }).fill('0.001');
  await page.getByRole('spinbutton', { name: '相对容差', exact: true }).fill('0.01');
  await start.click();
  await original.waitFor();
  const [, nodeRun] = (await getCalls('startStress')).at(-1);
  assert.deepEqual(nodeRun.config.generator, { kind: 'script', language: 'node', nodePath: '/fixture/bin/node', code: 'process.stdout.write("test output");\n' });
  assert.deepEqual(nodeRun.config.comparison, { kind: 'float-tokens', absoluteTolerance: 0.001, relativeTolerance: 0.01 });
  assert.equal(await original.getByRole('button', { name: '缩小反例', exact: true }).isDisabled(), true);
  await original.getByRole('button', { name: '填入本地测试' }).click();
  await popup.getByText(/按空白拆分数值/).waitFor();
  await popup.getByRole('button', { name: '确认添加个人用例' }).click();
  await page.getByLabel('个人用例输入').waitFor();
  assert.equal(await page.getByLabel('个人用例输入').inputValue(), '2\n-2 -1\n');
  assert.match(await page.getByRole('region', { name: '个人调试用例' }).innerText(), /绝对容差 0.001，相对容差 0.01/);
  const acmInput = page.getByRole('region', { name: '标准输入与测试' });
  await acmInput.getByRole('button', { name: '用例 2', exact: true }).click();
  assert.equal(await acmInput.getByLabel('标准输入 stdin').inputValue(), '1\n3\n');
  assert.equal(await acmInput.getByLabel('期望输出 stdout').inputValue(), '3\n');
  assert.equal(await acmInput.getByLabel('输出比较规则', { exact: true }).inputValue(), 'exact');
  pass('Python/Node Monaco、显式 Node、容差比较和回填同一 ACM 编辑器；原生用例与原比较保留');

  await page.evaluate(() => {
    const rows = window.stressFixture.personals['array-total:acm'];
    for (let n = 1; n < 48; n++) rows.push({ ...structuredClone(rows[0]), id: 'capacity-fixture-' + n });
  });
  await open(problems[1].title);
  await tab('对拍').click();
  await page.getByRole('combobox', { name: '参考解语言' }).waitFor();
  assert.equal(await original.count(), 0);
  await tab('本地运行').click();
  assert.equal(await page.getByRole('button', { name: '个人用例 1', exact: true }).count(), 0);
  await open(problems[0].title);
  await acm.selectOption('acm');
  await tab('本地运行').click();
  await page.getByText('50 / 50 组用例', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: '新增用例', exact: true }).isDisabled(), true);
  await page.getByRole('button', { name: '个人用例 48', exact: true }).click();
  await page.getByRole('button', { name: '删除个人用例', exact: true }).click();
  await page.getByText('49 / 50 组用例', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: '新增用例', exact: true }).isEnabled(), true);
  await acm.selectOption('function');
  await tab('对拍').click();
  await reduced.waitFor();
  assert.match(await reduced.innerText(), /\[-1\]/);
  await tab('本地运行').click();
  await page.getByRole('button', { name: '个人用例 1', exact: true }).waitFor();
  pass('ACM 50 组容量与删除；切题和切格式回读原有个人用例、配置与最小反例');

  await tab('对拍').click();
  const referenceAction = page.getByRole('button', { name: '生成小规模参考解', exact: true });
  const generatorAction = page.getByRole('button', { name: '按题面生成数据脚本', exact: true });
  const aiDialog = name => page.getByRole('dialog', { name, exact: true });
  const referenceDialog = aiDialog('生成小规模参考解'), scriptDialog = aiDialog('按题面生成数据脚本'), diagnosisDialog = aiDialog('发送反例诊断');
  const consent = dialog => dialog.getByRole('button', { name: '确认发送', exact: true });
  const sentContent = dialog => dialog.getByLabel('将发送的内容', { exact: true });
  const aiCode = dialog => dialog.getByRole('textbox', { name: 'AI 代码预览' });
  const oracleLanguage = page.getByRole('combobox', { name: '参考解语言', exact: true });
  const runCount = (await getCalls('startStress')).length;

  await referenceAction.click();
  await referenceDialog.getByText('stress-test-model', { exact: true }).waitFor();
  assert.equal(JSON.parse(await sentContent(referenceDialog).textContent()).request.language, 'java');
  assert.equal((await getCalls('runAi')).length, 0);
  await consent(referenceDialog).click();
  await aiCode(referenceDialog).waitFor();
  assert.equal(await aiCode(referenceDialog).inputValue(), '// generated java reference');
  assert.equal(await page.evaluate(() => window.stressFixture.states['array-total:function'].config.config.oracleCode), javaOracle);
  const reviewedReference = 'class Solution { int solve(int[] nums) { return -7; } }';
  await aiCode(referenceDialog).fill(reviewedReference);
  await referenceDialog.getByRole('button', { name: '应用到Java 参考解编辑器', exact: true }).click();
  await page.waitForFunction(code => window.stressFixture.states['array-total:function'].config.config.oracleCode === code, reviewedReference);
  assert.equal(await oracleLanguage.inputValue(), 'java');
  assert.equal(await page.evaluate(() => window.stressFixture.states['array-total:function'].config.config.oracleSource), undefined);
  assert.equal((await getCalls('startStress')).length, runCount);
  pass('参考解发送前确认模型和正文；可编辑预览显式应用到 Java 参考解，不启动对拍');

  if (!(await details.evaluate(element => element.open))) await details.locator('summary').click();
  await generator.selectOption('node');
  await page.getByRole('button', { name: '选择本机 Node 可执行文件', exact: true }).click();
  await page.getByLabel('已选择的 Node 可执行文件').getByText('/fixture/bin/node', { exact: true }).waitFor();
  await generator.selectOption('array');
  await generatorAction.click();
  const scriptLanguage = scriptDialog.getByRole('combobox', { name: '脚本语言', exact: true });
  await scriptLanguage.selectOption('node');
  await consent(scriptDialog).waitFor();
  assert.equal(JSON.parse(await sentContent(scriptDialog).textContent()).request.language, 'node');
  await consent(scriptDialog).click();
  const reviewedNode = 'console.log(JSON.stringify([[-2]]));';
  await aiCode(scriptDialog).fill(reviewedNode);
  await scriptDialog.getByRole('button', { name: '应用到Node 数据生成脚本编辑器', exact: true }).click();
  await page.waitForFunction(code => window.stressFixture.states['array-total:function'].config.config.generator?.code === code, reviewedNode);
  assert.deepEqual(await page.evaluate(() => window.stressFixture.states['array-total:function'].config.config.generator),
    { kind: 'script', language: 'node', nodePath: '/fixture/bin/node', code: reviewedNode });
  await generatorAction.click();
  await scriptLanguage.selectOption('python');
  await consent(scriptDialog).waitFor();
  assert.equal(JSON.parse(await sentContent(scriptDialog).textContent()).request.language, 'python');
  await consent(scriptDialog).click();
  const reviewedPython = 'import json\nprint(json.dumps([[-3]]))';
  await aiCode(scriptDialog).fill(reviewedPython);
  await scriptDialog.getByRole('button', { name: '应用到Python 数据生成脚本编辑器', exact: true }).click();
  await page.waitForFunction(code => window.stressFixture.states['array-total:function'].config.config.generator?.code === code, reviewedPython);
  assert.equal(await generator.inputValue(), 'python');
  assert.equal((await getCalls('startStress')).length, runCount);
  pass('Python 和 Node 数据脚本分别预览并应用；保留已选 Node 路径，不执行生成脚本');

  for (const [card, useReduced, values] of [[original, false, [-2, -1]], [reduced, true, [-1]]]) {
    await card.getByRole('button', { name: '发送反例诊断', exact: true }).click();
    await diagnosisDialog.getByText(/当前代码与反例快照不同/).waitFor();
    await sentContent(diagnosisDialog).waitFor();
    const payload = JSON.parse(await sentContent(diagnosisDialog).textContent());
    assert.equal(payload.request.useReduced, useReduced);
    assert.deepEqual(payload.input.args, [values]);
    assert.equal(payload.candidate.actual, 0);
    assert.equal(payload.candidate.stderr, `${useReduced ? 'reduced' : 'original'} fixture stderr`);
    assert.equal(payload.oracle.actual, -1);
    assert.equal(payload.snapshot.candidateCode, startCode);
    assert.equal(payload.snapshot.config.oracleCode, javaOracle);
    await consent(diagnosisDialog).click();
    assert.match(await diagnosisDialog.getByLabel('AI 诊断', { exact: true }).textContent(), /至少选择一个元素/);
    await diagnosisDialog.getByRole('button', { name: '关闭', exact: true }).click();
  }
  pass('原始与缩减反例分别确认诊断，当前代码改变时仍预览并发送保存的输入、代码和结果');

  await page.evaluate(() => { window.stressFixture.aiMode = 'no-key'; });
  const requestsBeforeFailure = (await getCalls('runAi')).length;
  await referenceAction.click();
  await referenceDialog.getByRole('alert').filter({ hasText: 'API Key' }).waitFor();
  assert.equal(await consent(referenceDialog).isDisabled(), true);
  await referenceDialog.getByRole('button', { name: '取消', exact: true }).click();
  assert.equal((await getCalls('runAi')).length, requestsBeforeFailure);
  await page.evaluate(() => { window.stressFixture.aiMode = 'timeout'; });
  await referenceAction.click();
  await consent(referenceDialog).click();
  await referenceDialog.getByRole('alert').filter({ hasText: '超时' }).waitFor();
  await referenceDialog.getByRole('button', { name: '取消', exact: true }).click();

  await page.evaluate(() => { window.stressFixture.aiMode = 'hold'; });
  await referenceAction.click();
  await consent(referenceDialog).click();
  await referenceDialog.getByText('正在等待 AI 回复…', { exact: true }).waitFor();
  const held = (await getCalls('runAi')).at(-1)[1];
  await referenceDialog.getByRole('button', { name: '取消请求', exact: true }).click();
  await page.waitForFunction(id => window.stressFixture.calls.some(([kind, request]) => kind === 'cancelAi' && request === id), held);
  await referenceAction.click();
  await sentContent(referenceDialog).waitFor();
  await page.evaluate(id => window.stressFixture.replyAi(id), held);
  assert.equal(await aiCode(referenceDialog).count(), 0);
  await referenceDialog.getByRole('button', { name: '取消', exact: true }).click();
  assert.equal(await page.evaluate(() => window.stressFixture.states['array-total:function'].config.config.oracleCode), reviewedReference);
  assert.equal(await original.isVisible(), true);
  assert.equal(await reduced.isVisible(), true);
  pass('无 Key、超时与取消迟到请求保留草稿、生成器和两类反例');

  await referenceAction.click();
  await consent(referenceDialog).click();
  await referenceDialog.getByText('正在等待 AI 回复…', { exact: true }).waitFor();
  const racing = (await getCalls('runAi')).at(-1)[1];
  await oracleLanguage.evaluate(element => {
    element.value = 'go';
    element.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await page.evaluate(id => window.stressFixture.replyAi(id), racing);
  await aiCode(referenceDialog).waitFor();
  await referenceDialog.getByText(/编辑器已有新修改/).waitFor();
  assert.equal(await referenceDialog.getByRole('button', { name: '应用到Java 参考解编辑器', exact: true }).isDisabled(), true);
  await referenceDialog.getByRole('button', { name: '关闭', exact: true }).click();
  await page.waitForFunction(() => window.stressFixture.states['array-total:function'].config.config.oracleLanguage === 'go');
  assert.equal(await page.evaluate(() => window.stressFixture.states['array-total:function'].config.config.oracleCode), reviewedReference);
  assert.equal((await getCalls('startStress')).length, runCount);
  pass('请求期间目标草稿发生新编辑时保留可复制的 AI 预览并阻止覆盖');

  if (!(await details.evaluate(element => element.open))) await details.locator('summary').click();
  await generator.selectOption('array');
  await start.click();
  await reduced.waitFor({ state: 'detached' });
  await original.getByRole('button', { name: '缩小反例', exact: true }).click();
  await page.getByRole('button', { name: '立即停止', exact: true }).waitFor();
  const editor = page.locator('.coding-pane > .editor-host .monaco-editor [role=textbox]');
  await paste('.coding-pane > .editor-host', fixedCode + '# 缩减期间继续编辑\n');
  const resultPane = page.getByRole('region', { name: '测试结果', exact: true });
  const scrollBefore = await resultPane.evaluate(pane => { pane.scrollTop = 0; return pane.scrollTop; });
  assert.equal(await editor.evaluate(element => element === document.activeElement), true);
  await page.evaluate(() => window.stressFixture.replyShrink());
  await reduced.waitFor();
  assert.equal(await editor.evaluate(element => element === document.activeElement), true);
  assert.equal(await resultPane.evaluate(pane => pane.scrollTop), scrollBefore);
  pass('缩减完成时保留正在编辑的焦点和结果窗格滚动位置');

  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ result: 'passed', checks: steps.length }));
} catch (error) {
  process.exitCode = 1;
  console.error(error); console.log(JSON.stringify({ result: 'failed', steps, errors, page: await page?.locator('body').innerText().catch(() => undefined) }));
} finally { if (browser) await browser.close(); }
