import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { EOL, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { _electron as electron } from 'playwright';
import { PracticeStore } from '../src/storage/practice-store.ts';
import { defaultStressConfig, stressArrays } from '../src/shared/stress.ts';
import { rewardProfile } from '../src/renderer/rewards.ts';

const root = resolve(import.meta.dirname, '..'), require = createRequire(import.meta.url);
const directory = await realpath(await mkdtemp(join(tmpdir(), '题炼-第一阶段对拍-')));
const packagedApp = process.env.ALGOPRACTICE_PACKAGED_APP;
const data = join(directory, 'data'), database = join(data, 'practice.sqlite');
const id = 'stress-max-subarray', title = '最大连续子数组和 · 对拍验收';
const brute = 'class Solution:\n    def maxSubArray(self, nums):\n        return max(sum(nums[i:j]) for i in range(len(nums)) for j in range(i+1,len(nums)+1))\n';
const bug = 'class Solution:\n    def maxSubArray(self, nums):\n        best = curr = 0\n        for x in nums:\n            curr = max(x, curr + x)\n            best = max(best, curr)\n        return best\n';
const goodGo = 'func maxSubArray(nums []int) int { best, curr := nums[0], 0; for _, x := range nums { curr = max(x, curr+x); best = max(best,curr) }; return best }';
const acmBrute = 'input()\na=list(map(int,input().split()))\nprint(max(sum(a[i:j]) for i in range(len(a)) for j in range(i+1,len(a)+1)))\n';
const cfg = { ...defaultStressConfig(), oracleCode: brute, minLength: 2, maxLength: 2, minValue: -2, maxValue: -1 };
const env = { ...process.env, ALGOPRACTICE_DATA_DIR: data, ALGOPRACTICE_DISABLE_AUTO_UPDATE: '1',
  ALGOPRACTICE_RUNTIME_DIR: resolve(process.env.ALGOPRACTICE_RUNTIME_DIR || join(root, '.runtime')) };
delete env.ELECTRON_RUN_AS_NODE;
await mkdir(data);
const fixture = new PracticeStore(database);
let version;
try {
  fixture.upsertProblem({ id, title, source: 'local', difficulty: '中等', tags: ['数组'], description: '求非空整数数组的最大连续子数组和。',
    descriptionFormat: 'plain', constraints: [], mode: 'function', adapter: { method: 'maxSubArray', params: [{ array: 'int' }], returns: 'int' },
    cases: [{ args: [[-2,-1]], expected: -1 }], starter: { python: bug, go: goodGo } });
  version = fixture.getProblem(id).version;
  const past = fixture.startAttempt({ problemId:id, problemVersion:version, language:'python', draftScopeId:'history-fixture', answerFormat:'function' });
  fixture.saveRun({id:'history-oracle', attemptId:past.id, code:brute, testSuiteVersion:'fixture', adapterVersion:'fixture', runtimeVersion:'python',
    status:'passed', expectedOutputSource:'native-samples', result:{status:'passed',caseResults:[]}});
  fixture.saveDraft({problemId:id,language:'python',scopeId:past.draftScopeId,answerFormat:'function',code:brute});
  fixture.finishAttempt(past.id);
} finally { fixture.close(); }
const report = { assertions: [], rendererErrors: [], platform: process.platform, packaged: Boolean(packagedApp), directory };
const pass = (name, details = true) => { report.assertions.push({ name, details }); console.log('PASS', name); };
let app, page;
const invoke = (name, ...args) => page.evaluate(([key, values]) => window.algo[key](...values), [name, args]);
const request = (overrides = {}) => ({ runId: randomUUID(), kind: 'generate', problemId: id, scopeId: 'practice', answerFormat: 'function',
  candidateLanguage: 'python', candidateCode: bug, problemVersion: version, config: cfg, ...overrides });
async function waitFor(check, label, timeout = 25000) {
  const until = Date.now() + timeout;
  do { if (await check()) return; await delay(25); } while (Date.now() < until);
  throw new Error('等待超时：' + label);
}
async function boot() {
  app = await electron.launch({ executablePath: packagedApp || require('electron'), args: packagedApp ? [] : [root], cwd: root, env, timeout: 60_000 });
  assert.equal(await app.evaluate(({ app }) => app.isPackaged), Boolean(packagedApp));
  page = await app.firstWindow(); page.on('pageerror', error => report.rendererErrors.push(error.message));
  await page.getByRole('navigation', { name: '主导航' }).waitFor();
  assert.equal(resolve((await invoke('environment')).dataDirectory), data);
  const reminder = await invoke('reminderState'); await invoke('saveReminderSettings', { ...reminder.settings, enabled: false });
}
async function quit() {
  const session = app, child = session.process(), close = session.waitForEvent('close', { timeout: 20000 });
  await session.evaluate(({ app }) => app.quit()).catch(() => {}); await close;
  await waitFor(() => child.exitCode !== null || child.signalCode, '应用退出'); app = null; assert.equal(child.exitCode, 0);
}
async function learning() {
  const db = new DatabaseSync(database, { readOnly: true }); const counts = {};
  try {
    for (const table of ['attempts','runs','official_submissions','problem_review_plans','problem_review_events','review_daily_ac_opportunities'])
      counts[table] = db.prepare('SELECT count(*) AS n FROM '+table).get().n;
  } finally { db.close(); }
  const stats = await invoke('learningStatistics'), dashboard = await invoke('learningDashboard');
  return { ...counts, solved: stats.solvedProblems, completed: dashboard.totals.completedProblems, xp: rewardProfile(stats, dashboard.date).xp };
}
async function pending(input) {
  await page.evaluate(arg => { window.smokeStress = window.algo.startStress(arg); }, input);
}
async function slow(marker, answerFormat='function') {
  const path = join(directory, marker);
  const code = 'import os,time\nclass Solution:\n    def maxSubArray(self, nums):\n        with open(' + JSON.stringify(path)
    + ', "w") as file: file.write(str(os.getpid()))\n        time.sleep(15)\n        return 0\n';
  const sleepCode = answerFormat === 'acm' ? 'import os,time\nwith open('+JSON.stringify(path)+', "w") as f: f.write(str(os.getpid()))\ntime.sleep(15)\nprint(0)' : code;
  const input = request({ answerFormat, candidateCode: sleepCode, config: { ...cfg, timeoutMs: 10000, oracleCode: answerFormat === 'acm' ? acmBrute : brute } });
  await pending(input);
  let pid;
  await waitFor(async () => { pid = Number(await readFile(path, 'utf8').catch(() => '')); return pid > 0; }, '待测进程开始');
  return { pid, input };
}
function gone(pid) { try { process.kill(pid, 0); return false; } catch (error) { if (error.code === 'ESRCH') return true; throw error; } }
async function replaceEditor(container, content) {
  const input = page.locator(container+' .monaco-editor [role=textbox]');
  await input.focus(); await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
  await input.evaluate((element, text) => {
    const data = new DataTransfer(); data.setData('text/plain', text);
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, content);
}
async function checkPersonalFlow(format, original, fix, bad) {
  const before = await learning();
  const key = { problemId: id, answerFormat: format };
  const prior = await invoke('stressState', id, format);
  const inputText = format === 'acm' ? '1\n-1\n' : '[-1]';
  await original.getByRole('button', { name: '缩小反例' }).click();
  const reduced = page.getByRole('article', { name: '最小已验证反例' });
  await reduced.waitFor();
  const { counterexample } = await invoke('stressState', id, format);
  assert.deepEqual(counterexample.values, [-2, -1]);
  assert.deepEqual(counterexample.reduction.model.values, [-1]);
  assert.equal(counterexample.runId, prior.counterexample.runId);
  const { candidate, oracle } = counterexample.reduction;
  assert.equal(String(candidate.actual).trim(), '0');
  assert.equal(String(oracle.actual).trim(), '-1');
  await app.evaluate(({ clipboard }) => { clipboard.writeText = text => { globalThis.copiedCounterexample = text; }; });
  await reduced.getByRole('button', { name: '复制反例' }).click();
  await waitFor(async () => (await app.evaluate(() => globalThis.copiedCounterexample))?.includes(inputText), '复制所选最小反例');
  await reduced.getByRole('button', { name: '填入本地测试' }).click();
  const preview = page.getByRole('dialog', { name: '预览填入本地测试' });
  assert.ok((await preview.innerText()).includes(inputText.trim()));
  await preview.getByRole('button', { name: '确认添加个人用例' }).click();
  const personal = page.getByRole('region', { name: '个人调试用例' });
  await personal.waitFor();
  assert.equal(await personal.getByLabel('个人用例输入').inputValue(), inputText);
  assert.equal((await personal.getByLabel('个人用例参考输出').innerText()).trim(), '-1');
  assert.match(await personal.innerText(), /本地参考解编辑器/);
  if (format === 'acm') await replaceEditor('.coding-pane > .editor-host', bad);
  const runOne = personal.getByRole('button', { name: '只运行这条用例' });
  await runOne.click();
  await personal.getByText('实际输出与参考不一致', { exact: true }).waitFor();
  await replaceEditor('.coding-pane > .editor-host', fix);
  await runOne.click();
  await personal.getByText('实际输出与参考一致', { exact: true }).waitFor();
  const cases = await invoke('stressPersonalCases', key.problemId, key.answerFormat);
  assert.equal(cases.length, 1);
  assert.equal(cases[0].sourceRunId, counterexample.runId);
  assert.deepEqual(await learning(), before);
  pass(format + ' 真实工作台缩减、复制、预览、回填、修正后单条复跑，学习记录不变', {
    original:counterexample.values, reduced:counterexample.reduction.input, candidate:candidate.actual, oracle:oracle.actual,
    attempts:counterexample.reduction.attempts, before, caseId:cases[0].id,
  });
  await selectTab();
}
const selectTab = () => page.getByRole('button', { name: '对拍', exact: true }).click();
const startButton = () => page.getByRole('button', { name: '开始对拍', exact: true });
const key = { problemId: id, answerFormat: 'function' };
try {
  await boot();
  const before = await learning();
  await invoke('saveStressConfig', { ...key, expectedRevision: 0, config: cfg });
  const fn = await invoke('startStress', request());
  assert.equal(fn.status,'counterexample',fn.message); assert.deepEqual(fn.counterexample.values,[-2,-1]);
  assert.equal(fn.counterexample.candidate.actual,0); assert.equal(fn.counterexample.oracle.actual,-1);
  const acm = await invoke('startStress', request({ answerFormat:'acm', candidateLanguage:'go', candidateCode:'package main\nimport "fmt"\nfunc main(){fmt.Println(0)}',
    config:{ ...cfg, oracleCode:acmBrute, timeoutMs:5000 } }));
  assert.equal(acm.status,'counterexample',acm.message); assert.deepEqual(acm.counterexample.values,[-2,-1]);
  assert.equal(acm.counterexample.candidate.actual,'0\n'); assert.equal(acm.counterexample.oracle.actual,`-1${EOL}`);
  pass('函数式和 ACM 真实执行同一数组，输出 0 与 -1', { function: fn.counterexample.values, acm: acm.counterexample.oracle.actual });

  const replay = async (which, item, opts = {}) => invoke('startStress',request({ answerFormat:item.snapshot.answerFormat, kind:which, counterexampleId:item.runId, ...opts }));
  for (const item of [fn.counterexample,acm.counterexample]) {
    const original = await replay('original',item); assert.equal(original.status,'counterexample',original.message);
    assert.deepEqual(original.counterexample.values,item.values); assert.deepEqual(original.counterexample.oracle.actual,item.oracle.actual);
    const fixed = await replay('current',item,{candidateCode:item.snapshot.config.oracleCode,config:item.snapshot.config});
    assert.equal(fixed.status,'consistent',fixed.message);
  }
  assert.equal((await invoke('stressState',id,'function')).counterexample.runId,fn.runId);
  pass('两种格式分别重放冻结代码和当前修正代码，已保存反例保持原始输入和代码');

  const many = { ...defaultStressConfig(), oracleCode:brute, rounds:300, timeoutMs:5000 };
  const full = await invoke('startStress',request({ candidateCode:goodGo,candidateLanguage:'go',config:many }));
  assert.equal(full.status,'consistent',full.message); assert.equal(full.compared,300);
  const next = stressArrays(many), firstSeven = Array.from({length:7},()=>next()); const bad = firstSeven[6];
  assert.ok(!firstSeven.slice(0,6).some(a=>JSON.stringify(a)===JSON.stringify(bad)));
  const seventh = await invoke('startStress',request({candidateCode:brute.replace('return max(', 'return int(nums == '+JSON.stringify(bad)+') + max('), config:many}));
  assert.equal(seventh.counterexample?.round,7,seventh.message); assert.equal(seventh.compared,7); assert.deepEqual(seventh.counterexample.values,bad);
  pass('跨语言连续 300 轮，固定第 7 轮出现差异并终止', { compared:full.compared, seventh:bad });

  const prep = request({candidateLanguage:'go',candidateCode:goodGo,config:many});
  const interrupted = await page.evaluate(async input => {
    let when; const off=window.algo.onStressProgress(event=>{ if(event.runId===input.runId && !when){when=event.phase;void window.algo.stopStress(input.runId);} });
    try { return { result:await window.algo.startStress(input), when }; } finally {off();}
  },prep);
  assert.equal(interrupted.when,'preparing'); assert.equal(interrupted.result.status,'cancelled');
  const running = await slow('stop.pid'); await invoke('stopStress','stale-id'); assert.ok(!gone(running.pid));
  await assert.rejects(invoke('startStress',request()),/停止|等待|运行/);
  await invoke('stopStress',running.input.runId);
  assert.equal((await page.evaluate(()=>window.smokeStress)).status,'cancelled'); await waitFor(()=>gone(running.pid),'取消后进程退出');
  const acmStop = await slow('acm-stop.pid','acm'); await invoke('stopStress',acmStop.input.runId);
  assert.equal((await page.evaluate(()=>window.smokeStress)).status,'cancelled'); await waitFor(()=>gone(acmStop.pid),'ACM 取消后进程退出');
  const again = await invoke('startStress',request()); assert.equal(again.status,'counterexample',again.message);
  assert.deepEqual(await learning(),before);
  pass('准备中停止、执行中停止、旧停止请求隔离、立即再开，学习与官方记录前后相等',before);

  const backupPath=join(directory,'验证用备份.algobak');
  await app.evaluate(({dialog}, file) => {
    dialog.showSaveDialog=async()=>({canceled:false,filePath:file});
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]});
  },backupPath);
  await waitFor(async()=>!(await invoke('backups')).busy,'可备份');
  assert.ok(await invoke('createBackup'));
  const preview=await invoke('previewRestore'); assert.ok(preview);
  await invoke('saveStressConfig',{...key,expectedRevision:1,config:{...cfg,seed:555}});
  const restoring=await slow('restore.pid');
  const reload=page.waitForEvent('load',{timeout:30000});
  const restored=invoke('restoreBackup',preview.id).catch(error=>{if(!String(error).includes('Execution context was destroyed'))throw error;});
  await reload; await restored; await waitFor(()=>gone(restoring.pid),'恢复前终止运行');
  await page.getByRole('navigation',{name:'主导航'}).waitFor();
  assert.deepEqual((await invoke('stressState',id,'function')).config.config,cfg);
  assert.deepEqual(await learning(),before);
  pass('运行中真实恢复隔离备份，已知子 PID 被回收，新库恢复旧配置和反例');

  const closing=await slow('quit.pid'); await quit(); assert.ok(gone(closing.pid)); await boot();
  const after=await invoke('stressState',id,'function'); assert.deepEqual(after.config.config,cfg); assert.equal(after.counterexample.runId,again.runId);
  assert.equal((await invoke('stressState',id,'acm')).counterexample.runId,acm.runId);
  pass('运行中正常退出后重开，子进程结束，两种格式各自恢复上次反例');

  await page.getByRole('navigation',{name:'主导航'}).getByRole('button',{name:'题库',exact:true}).click();
  await page.getByRole('button',{name:title,exact:true}).click(); await selectTab();
  await startButton().click();
  await page.waitForFunction(oldId=>window.algo.stressState('stress-max-subarray','function').then(x=>x.counterexample?.runId!==oldId),again.runId);
  const latest=page.locator('.stress-counterexample').filter({has:page.getByRole('heading',{name:'最近反例'})});
  await page.locator('.stress-terminal[data-status="counterexample"]').waitFor();
  await latest.getByText('第 1 轮 · 输出不同').waitFor();
  if(process.env.ALGOPRACTICE_STRESS_SCREENSHOT) {
    await page.getByRole('separator',{name:'调整测试结果高度',exact:true}).press('End');
    await latest.locator('.stress-counterexample-values').scrollIntoViewIfNeeded();
    await page.screenshot({path:process.env.ALGOPRACTICE_STRESS_SCREENSHOT});
  }
  await latest.getByRole('button',{name:'重放原运行'}).click();
  await page.getByRole('heading',{name:'本次重放反例'}).waitFor();
  await checkPersonalFlow('function', latest, brute, bug);
  await replaceEditor('.coding-pane > .editor-host', bug);
  const slowOracle=brute.replace('return max(', 'import time; time.sleep(0.65)\n        return max(');
  await replaceEditor('.stress-editor:has-text("参考解")',slowOracle);
  await waitFor(async()=> (await invoke('stressState',id,'function')).config.config.oracleCode===slowOracle, '参考解编辑已保存');
  const oldId=(await invoke('stressState',id,'function')).counterexample.runId;
  await startButton().click();
  await page.getByRole('button',{name:'立即停止',exact:true}).waitFor();
  await replaceEditor('.coding-pane > .editor-host',brute);
  await waitFor(async()=> (await invoke('stressState',id,'function')).counterexample.runId!==oldId,'编辑中仍按旧代码完成对拍');
  const edited=await invoke('stressState',id,'function');
  assert.equal(edited.counterexample.snapshot.candidateCode,bug); assert.equal(edited.counterexample.snapshot.config.oracleCode,slowOracle);
  await latest.locator('.stress-stale').waitFor();
  await latest.getByRole('button',{name:'用当前代码复测'}).click();
  await page.getByText('本地对拍一致（参考）',{exact:true}).first().waitFor();
  pass('运行中在主 Monaco 编辑器修复代码，旧结果注明先前版本，当前代码复测一致');
  const beforeHistory = await learning();
  await page.getByRole('button',{name:'从本题历史导入'}).click();
  const historyPicker = page.getByRole('region',{name:'导入历史参考解'});
  await historyPicker.getByRole('button',{name:/本地运行/}).click();
  await historyPicker.getByRole('heading',{name:'参考解导入预览'}).waitFor();
  assert.equal(await historyPicker.getByLabel('待导入参考代码').textContent(), brute);
  const hash = await historyPicker.locator('code').textContent();
  assert.match(hash, /^[a-f0-9]{64}$/);
  await historyPicker.getByRole('button',{name:'确认导入参考解'}).click();
  await replaceEditor('.coding-pane > .editor-host',bug);
  const last = (await invoke('stressState',id,'function')).counterexample.runId;
  await startButton().click();
  await waitFor(async()=> (await invoke('stressState',id,'function')).counterexample.runId !== last,'使用导入的参考解');
  const imported = (await invoke('stressState',id,'function')).counterexample;
  assert.deepEqual(imported.snapshot.config.oracleSource,{ source:'local',id:'history-oracle',codeHash:hash,problemVersion:version });
  assert.deepEqual(await learning(), beforeHistory);
  pass('同题同格式的真实历史经预览和确认导入，反例保留来源、语言、题目版本和代码摘要', imported.snapshot.config.oracleSource);
  await page.getByRole('combobox',{name:'答题格式',exact:true}).selectOption('acm'); await selectTab();
  await latest.getByRole('heading',{name:'标准输入'}).waitFor();
  assert.match(await latest.innerText(),/0/);
  pass('真实工作台点击开始、重放、切格式，展示当前格式的记录');
  await checkPersonalFlow('acm', latest, acmBrute, 'print(0)\n');
  await page.locator('details.stress-template summary').click();
  await page.getByRole('spinbutton',{name:'随机种子'}).fill('82');
  await quit(); await boot();
  const closedCfg=await invoke('stressState',id,'acm'); assert.equal(closedCfg.config.config.seed,82);
  assert.equal((await invoke('stressState',id,'function')).config.config.seed,cfg.seed);
  pass('配置编辑后立即正常退出，保存屏障恢复最后种子并保持格式隔离');
  assert.deepEqual(report.rendererErrors,[]); report.result='passed';
} catch(error) { report.result='failed'; report.error=error.stack; throw error; }
finally {
  try { if(app) await quit(); } finally {
    const dest=resolve(process.env.ALGOPRACTICE_STRESS_REPORT || join(directory,'report.json'));
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest,JSON.stringify(report,null,2)+'\n');
    console.log('Report',dest);
    if(report.result==='passed' && process.env.ALGOPRACTICE_STRESS_REPORT) await rm(directory,{recursive:true,force:true});
  }
}
