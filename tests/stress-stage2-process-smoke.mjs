import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { access, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { arch, platform, release, tmpdir } from 'node:os';
import { delimiter, dirname, join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { _electron as electron } from 'playwright';
import { defaultRuntimePath } from '../src/runner/runtime-paths.ts';
import { defaultStressConfig } from '../src/shared/stress.ts';
import { PracticeStore } from '../src/storage/practice-store.ts';

// Stub the file dialog response so the selected executable is still probed by the packaged application.
const root = resolve(import.meta.dirname, '..');
const windows = process.platform === 'win32';
const executable = resolve(process.env.ALGOPRACTICE_STAGE2_APP ?? process.env.ALGOPRACTICE_PACKAGED_APP ?? join(root, windows
  ? 'release/win-unpacked/题炼.exe' : '.local/stage2/packaged/mac-arm64/题炼.app/Contents/MacOS/题炼'));
const runtimeRoot = resolve(process.env.ALGOPRACTICE_RUNTIME_DIR ?? join(root, '.runtime'));
const reportPath = resolve(process.env.ALGOPRACTICE_STAGE2_REPORT ?? join(root, '.local/stage2/packaged-process-report.json'));
const pythonPath = defaultRuntimePath('python', runtimeRoot);
await access(executable);
await access(pythonPath);
await mkdir(dirname(reportPath), { recursive: true });
const directory = await realpath(await mkdtemp(join(tmpdir(), 'algopractice-stage2-package-')));
const data = join(directory, 'isolated-user-data'), programTmp = join(directory, 'runtime-tmp');
await mkdir(data);
await mkdir(programTmp);
const appPath = windows ? join(dirname(executable), 'resources', 'app.asar') : join(dirname(executable), '..', 'Resources', 'app.asar');
const windowsSystemDirectory = windows ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32') : undefined;
const pathWithoutNode = windows ? [windowsSystemDirectory, process.env.SystemRoot].filter(Boolean).join(delimiter) : '/usr/bin:/bin:/usr/sbin:/sbin';
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(PATH|TMPDIR|TMP|TEMP|ELECTRON_RUN_AS_NODE)$/i.test(key)));
Object.assign(env, { PATH: pathWithoutNode, TMPDIR: programTmp, TMP: programTmp, TEMP: programTmp, ALGOPRACTICE_DATA_DIR: data,
  ALGOPRACTICE_RUNTIME_DIR: runtimeRoot, ALGOPRACTICE_DISABLE_AUTO_UPDATE: '1' });
const nodeVersion = process.versions.node;
const report = { startedAt: new Date().toISOString(), platform: platform(), arch: arch(), osRelease: release(), executable, directory, runtimeRoot, nodeVersion,
  macOS: process.platform === 'darwin' ? execFileSync('/usr/bin/sw_vers', ['-productVersion'], { encoding: 'utf8' }).trim() : undefined,
  pythonVersion: execFileSync(pythonPath, ['--version'], { encoding: 'utf8' }).trim(),
  appAsarSha256: createHash('sha256').update(await readFile(appPath)).digest('hex'), pathWithoutNode,
  processContainment: windows ? 'Windows Job Object' : 'POSIX process group',
  assertions: [], rendererErrors: [] };
const pass = (name, details) => { report.assertions.push({ name, details }); console.log('PASS', name, JSON.stringify(details)); };
const id = 'stage2-packaged-process', oracleCode = 'class Solution:\n    def solve(self, values):\n        return max(values)\n';
const wrongCode = 'class Solution:\n    def solve(self, values):\n        return 0\n';
const cfg = { ...defaultStressConfig(), oracleCode, minLength: 2, maxLength: 2, minValue: -2, maxValue: -1, timeoutMs: 10_000 };
const fixture = new PracticeStore(join(data, 'practice.sqlite'));
let problemVersion;
try {
  fixture.upsertProblem({ id, title: '阶段二打包验收', source: 'local', difficulty: '简单', tags: [], description: '返回数组的最大值。',
    descriptionFormat: 'plain', constraints: [], mode: 'function', adapter: { method: 'solve', params: [{ array: 'int' }], returns: 'int' },
    cases: [{ args: [[-2, -1]], expected: -1 }], starter: { python: wrongCode } });
  problemVersion = fixture.getProblem(id).version;
} finally { fixture.close(); }
function request(overrides = {}) {
  return { runId: randomUUID(), kind: 'generate', problemId: id, scopeId: 'practice', answerFormat: 'function', candidateLanguage: 'python',
    candidateCode: wrongCode, problemVersion, config: cfg, ...overrides };
}
let app, page;
const invoke = (name, ...args) => page.evaluate(([key, values]) => window.algo[key](...values), [name, args]);
async function until(check, label, timeout = 9000) {
  const deadline = performance.now() + timeout;
  do {
    const value = await check();
    if (value) return value;
    await delay(20);
  } while (performance.now() < deadline);
  throw new Error(`Timed out waiting for ${label}`);
}
function gone(pid) {
  try { process.kill(pid, 0); return false; }
  catch (error) { if (error.code === 'ESRCH') return true; throw error; }
}
async function runDirectories() { return (await readdir(programTmp)).filter(name => name.startsWith('algopractice-stress-')); }
async function selectNode(file) {
  await app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }); }, file);
  return invoke('selectStressNode');
}
async function failureInput(input, expected, fromOracle) {
  const result = await invoke('startStress', input);
  assert.equal(result.status, 'counterexample', result.message);
  assert.deepEqual(result.counterexample.input, expected);
  assert.equal(result.counterexample.oracle.actual, fromOracle);
  assert.equal(result.counterexample.candidate.actual, 0);
  assert.deepEqual(await runDirectories(), []);
  return result.counterexample;
}
const node = code => ({ kind: 'script', language: 'node', nodePath: process.execPath, code });
const python = code => ({ kind: 'script', language: 'python', code });
const requestWithGenerator = generator => request({ config: { ...cfg, generator } });
const markerPath = stage => join(directory, `${stage}.json`);
function blockingNode(marker) {
  return `const { spawn } = require('node:child_process');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: process.platform === 'win32' });
require('node:fs').writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ parent: process.pid, child: child.pid, cwd: process.cwd() }));
setInterval(() => {}, 1000);`;
}
function blockingPython(marker, condition) {
  return `import json, os, subprocess, sys, time
class Solution:
    def solve(self, values):
        if ${condition}:
            child = subprocess.Popen([sys.executable, '-I', '-c', 'import time; time.sleep(60)'],
                creationflags=getattr(subprocess, 'DETACHED_PROCESS', 0))
            with open(${JSON.stringify(marker)}, 'w', encoding='utf-8') as handle:
                json.dump({'parent': os.getpid(), 'child': child.pid, 'cwd': os.getcwd()}, handle)
            time.sleep(60)
        return 0
`;
}
async function cancel(input, stage) {
  await page.evaluate(value => {
    window.stage2Progress = [];
    const unlisten = window.algo.onStressProgress(event => {
      if (event.runId === value.runId) window.stage2Progress.push(event.phase);
    });
    window.stage2Pending = window.algo.startStress(value).finally(unlisten);
  }, input);
  const marker = await until(async () => {
    try { return JSON.parse(await readFile(markerPath(stage), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return false; throw error; }
  }, `${stage} child PID marker`);
  assert.ok(marker.parent > 0 && marker.child > 0 && !gone(marker.parent) && !gone(marker.child));
  assert.match(relative(programTmp, marker.cwd), /^algopractice-stress-/);
  assert.ok((await runDirectories()).length > 0);
  const pgid = windows ? undefined : Number(execFileSync('/bin/ps', ['-p', String(marker.parent), '-o', 'pgid='], { encoding: 'utf8' }).trim());
  if (!windows) assert.equal(pgid, marker.parent);
  const stoppedAt = performance.now();
  await invoke('stopStress', input.runId);
  const { result, progress } = await page.evaluate(async () => ({ result: await window.stage2Pending, progress: window.stage2Progress }));
  assert.equal(result.status, 'cancelled', result.message);
  const phase = { generation: 'generating', execution: 'comparing', shrinking: 'shrinking' }[stage];
  assert.ok(progress.includes(phase), `${stage} never emitted ${phase}`);
  await until(() => gone(marker.parent) && gone(marker.child) && (windows || gone(-pgid)), `${stage} process tree exits`);
  await assert.rejects(access(marker.cwd), { code: 'ENOENT' });
  assert.deepEqual(await runDirectories(), []);
  pass(`${stage} cancellation removes the process tree and all run directories`, { ...marker, pgid, progress, result: result.status,
    stopToCleanupMs: Math.round(performance.now() - stoppedAt), retained: result.reduction?.input ?? null });
  return result;
}
async function quit() {
  if (!app) return;
  const owned = app, child = owned.process(), close = owned.waitForEvent('close', { timeout: 20000 });
  await owned.evaluate(({ app }) => app.quit()).catch(() => {});
  await close;
  await until(() => child.exitCode !== null || child.signalCode, 'packaged Electron exits');
  app = undefined;
  assert.equal(child.exitCode, 0);
  report.electronExitCode = child.exitCode;
}
try {
  app = await electron.launch({ executablePath: executable, env, cwd: directory, timeout: 60_000 });
  page = await app.firstWindow();
  page.on('pageerror', error => report.rendererErrors.push(error.message));
  await page.getByRole('navigation', { name: '主导航' }).waitFor();
  const metadata = await app.evaluate(({ app }) => {
    const path = app.getAppPath();
    const build = JSON.parse(process.getBuiltinModule('fs').readFileSync(`${path}/dist/build-info.json`, 'utf8'));
    return { packaged: app.isPackaged, path, electron: process.versions.electron, pathEnv: process.env.PATH, sourceHash: build.sourceHash };
  });
  assert.equal(metadata.packaged, true);
  assert.equal(resolve(metadata.path), resolve(appPath));
  assert.equal(metadata.pathEnv, pathWithoutNode);
  assert.equal(resolve((await invoke('environment')).dataDirectory), data);
  const [findNode, findNodeArgs] = windows
    ? [join(windowsSystemDirectory, 'where.exe'), ['node.exe']]
    : ['/bin/sh', ['-c', 'command -v node']];
  assert.throws(() => execFileSync(findNode, findNodeArgs, { cwd: directory, env, stdio: 'pipe' }), { status: 1 });
  report.electron = metadata.electron;
  report.sourceHash = metadata.sourceHash;
  const remainder = await invoke('reminderState');
  await invoke('saveReminderSettings', { ...remainder.settings, enabled: false });

  const nodeCode = `console.log(JSON.stringify([[Number(process.argv[2]), Number(process.argv[3])]]));`;
  await assert.rejects(invoke('startStress', requestWithGenerator({ ...node(nodeCode), nodePath: '' })), /本机 Node|选择.*Node/);
  await assert.rejects(invoke('startStress', requestWithGenerator(node(nodeCode))), /先在本机选择 Node/);
  await assert.rejects(selectNode(join(directory, 'missing-node')), /无法找到选定的 Node/);
  await assert.rejects(selectNode(windows ? pythonPath : '/usr/bin/true'), /Node 探测(?:执行失败)?/);
  const fallbackScript = await failureInput(request({ config: { ...cfg, seed: 31, generator: python(`import json, sys
print(json.dumps([[int(sys.argv[1]), int(sys.argv[2])]]))`) } }), { args: [[31, 1]] }, 31);
  const fallbackForm = await failureInput(request(), { args: [[-2, -1]] }, -1);
  pass('fresh packaged profile without Node on PATH rejects Node and runs Python and the array form', { script: fallbackScript.input, form: fallbackForm.input });

  assert.equal(await selectNode(process.execPath), process.execPath);
  const selected = await failureInput(request({ config: { ...cfg, seed: 77, generator: node(nodeCode) } }), { args: [[77, 1]] }, 77);
  const empty = await invoke('startStress', request({ answerFormat: 'acm', candidateCode: 'print(0)',
    config: { ...cfg, oracleCode: 'import sys\nassert sys.stdin.read() == ""\nsys.stdout.buffer.write(b"1\\n")', generator: node('') } }));
  assert.equal(empty.status, 'counterexample', empty.message);
  assert.deepEqual(empty.counterexample.input, { stdin: '' });
  assert.equal(empty.counterexample.oracle.actual, '1\n');
  pass('selecting an actual Node executable by absolute path runs real stages and allows empty ACM stdin', { selected: selected.input, acm: empty.counterexample.input });

  await cancel(requestWithGenerator(node(blockingNode(markerPath('generation')))), 'generation');
  await cancel(request({ candidateCode: blockingPython(markerPath('execution'), 'True') }), 'execution');
  const original = await failureInput(request({ candidateCode: blockingPython(markerPath('shrinking'), 'len(values) == 1') }), { args: [[-2, -1]] }, -1);
  await cancel(request({ kind: 'shrink', counterexampleId: original.runId }), 'shrinking');
  const after = await invoke('stressState', id, 'function');
  assert.deepEqual(after.counterexample.input, original.input);
  assert.equal(after.counterexample.runId, original.runId);
  await failureInput(request(), { args: [[-2, -1]] }, -1);
  assert.deepEqual(report.rendererErrors, []);
  await quit();
  report.result = 'passed';
} catch (error) {
  report.result = 'failed';
  report.error = error.stack;
  throw error;
} finally {
  try { await quit(); }
  finally {
    report.endedAt = new Date().toISOString();
    await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n');
    console.log('REPORT', reportPath);
    if (report.result === 'passed') await rm(directory, { recursive: true, force: true });
  }
}
