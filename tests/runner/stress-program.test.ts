import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { defaultRuntimePath } from '../../src/runner/index.ts';
import { prepareStressProgram } from '../../src/runner/stress.ts';
import type { Adapter } from '../../src/runner/types.ts';
import type { StressLanguage } from '../../src/shared/stress.ts';

const runtimeRoot = process.env.ALGOPRACTICE_STRESS_TEST_ROOT ?? process.env.ALGOPRACTICE_NATIVE_TEST_ROOT;
const python = defaultRuntimePath('python', runtimeRoot);
const go = defaultRuntimePath('go', runtimeRoot);
const exists = (file: string) => access(file).then(() => true, () => false);
const hasRuntimes = await exists(python) && await exists(go);
const skip = hasRuntimes ? false : 'Set ALGOPRACTICE_STRESS_TEST_ROOT to a prepared Python and Go runtime root.';
const skipPosix = skip || process.platform === 'win32';
const solve: Adapter = { method: 'solve', params: [{ array: 'int' }], returns: 'int' };
const CI_EXECUTION_BUDGET_MS = 5000;
const freshSignal = () => new AbortController().signal;

type Preparation = Parameters<typeof prepareStressProgram>[0];
async function prepare(t: TestContext, language: StressLanguage, code: string, options?: Partial<Preparation>) {
  const program = await prepareStressProgram({ language, code, answerFormat: 'function', adapter: solve,
    executable: language === 'python' ? python : go, runtimeRoot, signal: freshSignal(), ...options });
  t.after(() => program.dispose());
  return program;
}

async function temporaryRoot(t: TestContext) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'algopractice-stress-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function shellQuote(value: string): string { return "'" + value.replaceAll("'", "'\"'\"'") + "'"; }

async function markerText(marker: string): Promise<string> {
  const deadline = performance.now() + 10_000;
  do {
    const value = await readFile(marker, 'utf8').catch(() => '');
    if (value.endsWith('\n')) return value.trim();
    await delay(20);
  } while (performance.now() < deadline);
  throw new Error('程序未写入测试标记。');
}

test('显式配置的对拍验收环境同时提供 Python 和 Go', { skip: !runtimeRoot }, () => {
  assert.ok(hasRuntimes, '缺少指定路径下的 Python 或 Go 运行时。');
});

test('两个 Go 函数各编译一次，执行准备后产生的 300 组输入', { skip: skipPosix }, async t => {
  const directory = await temporaryRoot(t);
  const compiler = path.join(directory, 'count-go');
  const log = path.join(directory, 'compiles');
  await writeFile(compiler, `#!/bin/sh
if [ "$1" = "build" ]; then
  for arg in "$@"; do
    if [ "$arg" = "runner.go" ]; then printf '%s\\n' "$PWD" >> ${shellQuote(log)}; fi
  done
fi
exec ${shellQuote(go)} "$@"
`, { mode: 0o700 });
  const code = `import "os"
var calls int
func solve(xs []int) int {
  calls++
  if calls != 1 { panic("stale process") }
  if _, err := os.Stat("prior-round"); !os.IsNotExist(err) { panic("stale working directory") }
  if err := os.WriteFile("prior-round", []byte{}, 0600); err != nil { panic(err) }
  total := 0
  for _, x := range xs { total += x }
  return total
}
`;
  const options = { executable: compiler, runtimeRoot: directory };
  const reference = await prepare(t, 'go', code, options);
  const candidate = await prepare(t, 'go', code, options);
  const compilations = (await readFile(log, 'utf8')).trim().split('\n');
  assert.equal(new Set(compilations).size, 2);
  assert.equal(compilations.length, 2);
  for (let round = 1; round <= 300; round++) {
    const values = [round, -round * 3, 2];
    const expected = { status: 'completed', stdout: '', stderr: '', actual: 2 - round * 2 };
    assert.deepEqual(await reference.run(values, CI_EXECUTION_BUDGET_MS, freshSignal()), expected);
    assert.deepEqual(await candidate.run(values, CI_EXECUTION_BUDGET_MS, freshSignal()), expected);
  }
  assert.deepEqual((await readFile(log, 'utf8')).trim().split('\n'), compilations);
  await Promise.all([reference.dispose(), candidate.dispose()]);
  for (const compilation of compilations) assert.equal(await exists(compilation), false);
});

test('Python 和 Go 在函数式与 ACM 复现负数组反例', { skip }, async t => {
  const pythonFunction = await prepare(t, 'python', `class Solution:
    def solve(self, xs):
        print('debug')
        return max(sum(xs[i:j]) for i in range(len(xs)) for j in range(i+1, len(xs)+1))`);
  const goFunction = await prepare(t, 'go', 'func solve(xs []int) int { return 0 }');
  assert.deepEqual(await pythonFunction.run([-2, -1], CI_EXECUTION_BUDGET_MS, freshSignal()), { status: 'completed', stdout: `debug${os.EOL}`, stderr: '', actual: -1 });
  assert.deepEqual(await goFunction.run([-2, -1], CI_EXECUTION_BUDGET_MS, freshSignal()), { status: 'completed', stdout: '', stderr: '', actual: 0 });

  const pythonAcm = await prepare(t, 'python', `import sys
n = int(input())
xs = list(map(int, input().split()))
assert len(xs) == n and sys.stdin.read() == ''
print(max(sum(xs[i:j]) for i in range(n) for j in range(i+1, n+1)))`, { answerFormat: 'acm' });
  const goAcm = await prepare(t, 'go', `package main
import ("fmt"; "io"; "os")
func main() {
  data, err := io.ReadAll(os.Stdin)
  if err != nil || string(data) != "2\\n-2 -1\\n" { panic("unexpected stdin") }
  fmt.Println(0)
}`, { answerFormat: 'acm' });
  const pythonOutput = `-1${os.EOL}`;
  assert.deepEqual(await pythonAcm.run([-2, -1], CI_EXECUTION_BUDGET_MS, freshSignal()), { status: 'completed', stdout: pythonOutput, stderr: '', actual: pythonOutput });
  assert.deepEqual(await goAcm.run([-2, -1], CI_EXECUTION_BUDGET_MS, freshSignal()), { status: 'completed', stdout: '0\n', stderr: '', actual: '0\n' });
});

test('函数式读取原地修改及返回值决定的有效区间', { skip }, async t => {
  const adapter: Adapter = { ...solve, params: [{ list: 'int' }], inPlaceArg: 0, inPlaceRange: { start: 1, end: 'return' } };
  const py = await prepare(t, 'python', `class Solution:
    def solve(self, xs):
        xs[1], xs[2] = xs[2], xs[1]
        return 3`, { adapter });
  const compiled = await prepare(t, 'go', `func solve(xs []int) int { xs[1], xs[2] = xs[2], xs[1]; return 3 }`, { adapter });
  for (const program of [py, compiled]) {
    const result = await program.run([1, 2, 3, 4], CI_EXECUTION_BUDGET_MS, freshSignal());
    assert.equal(result.status, 'completed', JSON.stringify(result));
    assert.deepEqual(result.actual, [3, 2]);
    assert.equal((await program.run([1], CI_EXECUTION_BUDGET_MS, freshSignal())).status, 'runtime_error');
  }
});

test('每次运行重新计时，限制标准流和结构化结果的合计大小', { skip }, async t => {
  const program = await prepare(t, 'python', `class Solution:
    def solve(self, xs):
        if xs[0] == 0:
            while True: pass
        if xs[0] == 1:
            print('x' * 100000)
        if xs[0] == 2:
            print('x' * 40000)
            return [3] * 20000
        return list(xs)`, { adapter: { ...solve, returns: { array: 'int' } } });
  assert.equal((await program.run([0], 100, freshSignal())).status, 'timeout');
  for (const input of [1, 2]) {
    const large = await program.run([input], CI_EXECUTION_BUDGET_MS, freshSignal());
    assert.equal(large.status, 'output_limit', JSON.stringify({ ...large, stdout: large.stdout.length }));
    assert.ok(Buffer.byteLength(large.stdout) + Buffer.byteLength(large.stderr) <= 65536);
    assert.equal(large.actual, undefined);
  }
  assert.deepEqual((await program.run([3], CI_EXECUTION_BUDGET_MS, freshSignal())).actual, [3]);
  assert.equal((await program.run([0.5], CI_EXECUTION_BUDGET_MS, freshSignal())).status, 'invalid_request');
  await assert.rejects(prepareStressProgram({ language: 'python', executable: python, answerFormat: 'acm', code: 'def invalid(\n', signal: freshSignal() }), /编译失败.*SyntaxError/);
});

test('执行期间取消并清理子进程，已准备程序可继续执行下一组', { skip }, async t => {
  const directory = await temporaryRoot(t);
  const marker = path.join(directory, 'working-directory');
  const survived = path.join(directory, 'survived');
  const childCode = `import time; time.sleep(1); open(${JSON.stringify(survived)}, 'w').close()`;
  const program = await prepare(t, 'python', `import os, subprocess, sys, time
class Solution:
    def solve(self, xs):
        if xs[0] == 0:
            subprocess.Popen([sys.executable, '-I', '-c', ${JSON.stringify(childCode)}])
            with open(${JSON.stringify(marker)},'w',encoding='utf-8') as f: f.write(os.getcwd()+'\\n')
            time.sleep(10)
        return xs[0]`);
  const controller = new AbortController();
  const pending = program.run([0], CI_EXECUTION_BUDGET_MS, controller.signal);
  const work = await markerText(marker);
  controller.abort();
  assert.equal((await pending).status, 'cancelled');
  assert.equal(await exists(work), false);
  assert.equal((await program.run([12], CI_EXECUTION_BUDGET_MS, freshSignal())).actual, 12);
  await program.dispose();
  assert.equal(await exists(path.dirname(work)), false);
  assert.equal((await program.run([12], CI_EXECUTION_BUDGET_MS, freshSignal())).status, 'cancelled');
  await delay(1050);
  assert.equal(await exists(survived), false);
});

test('准备期间取消并等待编译进程退出，清理未完成的程序目录', { skip: skipPosix }, async t => {
  const directory = await temporaryRoot(t);
  const executable = path.join(directory, 'sleep-python');
  const marker = path.join(directory, 'compile-directory');
  await writeFile(executable, `#!/bin/sh
if [ "$4" = "compile-check.py" ]; then
  printf '%s\\n' "$PWD" >> ${shellQuote(marker)}
  exec /bin/sleep 30
fi
exec ${shellQuote(python)} "$@"
`, { mode: 0o700 });
  const controller = new AbortController();
  const pending = prepareStressProgram({ language: 'python', code: 'print(1)', answerFormat: 'acm', executable, signal: controller.signal });
  const cancelled = assert.rejects(pending, { name: 'AbortError' });
  try {
    const work = await markerText(marker);
    controller.abort();
    await cancelled;
    assert.equal(await exists(work), false);
  } finally { controller.abort(); }
});
