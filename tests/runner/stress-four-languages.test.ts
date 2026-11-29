import assert from 'node:assert/strict';
import { access, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { runCode } from '../../src/runner/index.ts';
import { prepareStressProgram } from '../../src/runner/stress.ts';
import { inspectRuntime } from '../../src/runner/runtime-inspect.ts';
import { defaultRuntimePath } from '../../src/runner/runtime-paths.ts';
import type { Adapter } from '../../src/runner/types.ts';
import { compare } from '../../src/runner/values.ts';
import { STRESS_INPUT_BYTES, type StressLanguage } from '../../src/shared/stress.ts';

const languages = ['python', 'java', 'go', 'cpp'] satisfies StressLanguage[];
const runtimeRoot = process.env.ALGOPRACTICE_STRESS_TEST_ROOT ?? process.env.ALGOPRACTICE_NATIVE_TEST_ROOT;
const ready = (await Promise.all(languages.map(language => access(defaultRuntimePath(language, runtimeRoot)).then(() => true, () => false)))).every(Boolean);
const skip = ready ? false : 'Set ALGOPRACTICE_STRESS_TEST_ROOT to a prepared four-language runtime root.';
const timeout = 5000;
const signal = () => new AbortController().signal;

async function prepare(t: TestContext, language: StressLanguage, code: string, adapter?: Adapter) {
  const started = performance.now();
  const program = await prepareStressProgram({ language, code, adapter, answerFormat: adapter ? 'function' : 'acm',
    executable: defaultRuntimePath(language, runtimeRoot), runtimeRoot, signal: signal() });
  t.after(() => program.dispose());
  return { program, prepareMs: performance.now() - started };
}

const sum: Adapter = { method: 'solve', params: [{ array: 'int' }, 'string', 'int64'], returns: 'int64' };
const echoFunctions: Record<StressLanguage, string> = {
  python: `class Solution:
    def solve(self, values, label, base):
        if label != '算法\\0🌱\\n': raise ValueError(repr(label))
        return base + sum(values)`,
  java: `class Solution {
    long solve(int[] values, String label, long base) {
        if (!label.equals("算法\\0🌱\\n")) throw new IllegalArgumentException(label);
        for (int value : values) base += value;
        return base;
    }
}`,
  go: `func solve(values []int, label string, base int64) int64 {
    if label != "算法\\x00🌱\\n" { panic(label) }
    for _, value := range values { base += int64(value) }
    return base
}`,
  cpp: `class Solution {
public:
    long long solve(const vector<int>& values, const string& label, long long base) {
        if (label != string("算法\\0🌱\\n", 12)) throw invalid_argument(label);
        for (int value : values) base += value;
        return base;
    }
};`,
};
const acmEcho: Record<StressLanguage, string> = {
  python: 'import sys; sys.stdout.buffer.write(sys.stdin.buffer.read())',
  java: 'class Main { public static void main(String[] args) throws Exception { System.in.transferTo(System.out); } }',
  go: 'package main\nimport ("io"; "os")\nfunc main() { if _, err := io.Copy(os.Stdout, os.Stdin); err != nil { panic(err) } }',
  cpp: `#include <iostream>
#ifdef _WIN32
#include <cstdio>
#include <fcntl.h>
#include <io.h>
#endif
int main() {
#ifdef _WIN32
  _setmode(_fileno(stdin), _O_BINARY);
  _setmode(_fileno(stdout), _O_BINARY);
#endif
  char byte;
  while (std::cin.get(byte)) std::cout.put(byte);
}`,
};

test('显式配置的阶段二 Runner 提供四种实际语言环境', { skip: !runtimeRoot }, () => assert.ok(ready));

test('四语言有方向的 16 对各自在函数式和 ACM 执行准备后才生成的输入', { skip }, async t => {
  const versions = await Promise.all(languages.map(language => inspectRuntime(language, { root: runtimeRoot })));
  t.diagnostic(`${process.platform}-${process.arch} ${versions.map(env => env.runtimeVersion).join(' / ')}`);
  for (const mode of ['function', 'acm']) {
    const prepared = new Map<StressLanguage, { candidate: Awaited<ReturnType<typeof prepare>>; oracle: Awaited<ReturnType<typeof prepare>> }>();
    const code = mode === 'function' ? echoFunctions : acmEcho;
    for (const language of languages) {
      const adapter = mode === 'function' ? sum : undefined;
      const candidate = await prepare(t, language, code[language], adapter);
      const oracle = await prepare(t, language, `\n${code[language]}`, adapter);
      prepared.set(language, { candidate, oracle });
      t.diagnostic(`${mode}/${language} candidatePrepareMs=${candidate.prepareMs.toFixed(1)} oraclePrepareMs=${oracle.prepareMs.toFixed(1)}`);
    }
    const seed = 3457;
    const values = [-seed, -seed, seed * 3];
    const int64 = '9007199254740993';
    const stdin = `${values.length}\n  ${values.join('\t')} 世界`;
    const cases = mode === 'function'
      ? [{ input: { args: [values, '算法\0🌱\n', int64] }, expected: (BigInt(int64) + BigInt(seed)).toString() },
        { input: { args: [[], '算法\0🌱\n', '-9223372036854775808'] }, expected: '-9223372036854775808' }]
      : [{ input: { stdin }, expected: stdin }, { input: { stdin: '' }, expected: '' }];
    for (const [candidateLanguage, { candidate }] of prepared) {
      for (const [oracleLanguage, { oracle }] of prepared) {
        await t.test(`${mode} ${candidateLanguage} → ${oracleLanguage}`, async () => {
          for (const { input, expected } of cases) {
            const reference = await oracle.program.run(input, timeout, signal());
            const actual = await candidate.program.run(input, timeout, signal());
            assert.equal(reference.status, 'completed', JSON.stringify(reference));
            assert.equal(actual.status, 'completed', JSON.stringify(actual));
            assert.equal(reference.actual, expected);
            assert.equal(actual.actual, reference.actual);
          }
        });
      }
    }
    await Promise.all([...prepared.values()].flatMap(pair => [pair.candidate.program.dispose(), pair.oracle.program.dispose()]));
  }
});

const structured: Adapter = { method: 'solve', params: [{ array: { list: 'float' } }, { list: { array: 'boolean' } }, 'char', 'listnode', 'treenode'], returns: 'treenode' };
const structuredCode: Record<StressLanguage, string> = {
  python: `class Solution:
    def solve(self, matrix, flags, char, nodes, tree):
        assert matrix[0][1] < matrix[0][0] and flags[0][0] and not flags[0][1] and char == '!' and nodes.next.val == -3
        return tree`,
  java: `class Solution {
    TreeNode solve(List<Double>[] matrix, List<boolean[]> flags, char ch, ListNode nodes, TreeNode tree) {
        if (!(matrix[0].get(1) < matrix[0].get(0) && flags.get(0)[0] && !flags.get(0)[1] && ch == '!' && nodes.next.val == -3)) throw new IllegalArgumentException();
        return tree;
    }
}`,
  go: `func solve(matrix [][]float64, flags [][]bool, ch byte, nodes *ListNode, tree *TreeNode) *TreeNode {
    if !(matrix[0][1] < matrix[0][0] && flags[0][0] && !flags[0][1] && ch == '!' && nodes.Next.Val == -3) { panic("unexpected data") }
    return tree
}`,
  cpp: `class Solution {
public:
    TreeNode* solve(const vector<vector<double>>& matrix, const vector<vector<bool>>& flags, char ch, ListNode* nodes, TreeNode* tree) {
        if (!(matrix[0][1] < matrix[0][0] && flags[0][0] && !flags[0][1] && ch == '!' && nodes->next->val == -3)) throw invalid_argument("unexpected data");
        return tree;
    }
};`,
};

test('四语言支持二维集合、浮点、布尔、字符、链表、树并拒绝非法输入', { skip }, async t => {
  for (const language of languages) await t.test(language, async t => {
    const { program } = await prepare(t, language, structuredCode[language], structured);
    const args = [[[1, Number.MIN_VALUE], []], [[true, false]], '!', [7, -3], [-1, null, 5, -7]];
    const actual = await program.run({ args }, timeout, signal());
    assert.equal(actual.status, 'completed', JSON.stringify(actual));
    assert.deepEqual(actual.actual, [-1, null, 5, -7]);
    assert.deepEqual((await program.run({ args: [...args.slice(0, 4), null] }, timeout, signal())).actual, []);
    assert.match((await program.run({ args: [...args.slice(0, 4), [1, null, null, 8]] }, timeout, signal())).message ?? '', /参数 5.*Unreachable/);
    assert.equal((await program.run({ args: [...args.slice(0, 2), '?'.repeat(STRESS_INPUT_BYTES), ...args.slice(3)] }, timeout, signal())).status, 'invalid_request');
    assert.equal((await program.run({ args: args.slice(0, 4) }, timeout, signal())).status, 'invalid_request');
  });
});

const mutate: Adapter = { method: 'solve', params: ['int', { list: 'int' }], returns: 'int', inPlaceArg: 1, inPlaceRange: { start: 1, end: 'return' } };
const mutations: Record<StressLanguage, string> = {
  python: 'class Solution:\n    def solve(self, value, items):\n        items[1] = value\n        return 3',
  java: 'class Solution { int solve(int value, List<Integer> items) { items.set(1, value); return 3; } }',
  go: 'func solve(value int, items []int) int { items[1] = value; return 3 }',
  cpp: 'class Solution { public: int solve(int value, vector<int>& items) { items.at(1) = value; return 3; } };',
};

test('四语言观察第二个实参的原地修改和返回值决定的有效区间', { skip }, async t => {
  for (const language of languages) await t.test(language, async t => {
    const { program } = await prepare(t, language, mutations[language], mutate);
    const result = await program.run({ args: [-3, [0, 1, -3, 3]] }, timeout, signal());
    assert.equal(result.status, 'completed', JSON.stringify(result));
    assert.deepEqual(result.actual, [-3, -3]);
    assert.equal((await program.run({ args: [-3, [1, 2]] }, timeout, signal())).status, 'runtime_error');
  });
});

test('任意精度整数在三个支持的语言往返，C++17 在准备前说明限制', { skip }, async t => {
  const adapter: Adapter = { method: 'solve', params: [{ array: 'bigint' }], returns: 'bigint' };
  const value = '-' + '9876543210'.repeat(500);
  for (const [language, code] of [
    ['python', 'class Solution:\n    def solve(self, numbers):\n        return numbers[0]'],
    ['java', 'class Solution { BigInteger solve(BigInteger[] numbers) { return numbers[0]; } }'],
    ['go', 'import "math/big"\nfunc solve(numbers []*big.Int) *big.Int { return numbers[0] }'],
  ] satisfies [StressLanguage, string][]) await t.test(language, async t => {
    const { program } = await prepare(t, language, code, adapter);
    const actual = await program.run({ args: [[value]] }, timeout, signal());
    assert.equal(actual.status, 'completed', JSON.stringify(actual));
    assert.equal(actual.actual, value);
  });
  await assert.rejects(prepare(t, 'cpp', '', adapter), /C\+\+17.*不支持 bigint.*ACM/);
});

test('四语言无参函数产出可按现有容差规则比较的浮点值', { skip }, async t => {
  const adapter: Adapter = { method: 'solve', params: [], returns: 'float', compare: { kind: 'float', absoluteTolerance: 1e-12, relativeTolerance: 0 } };
  const sources: Record<StressLanguage, string> = {
    python: 'class Solution:\n    def solve(self): return .1 + .2',
    java: 'class Solution { double solve() { return .3; } }',
    go: 'func solve() float64 { return .3 }',
    cpp: 'class Solution { public: double solve() { return .1 + .2; } };',
  };
  for (const language of languages) await t.test(language, async t => {
    const { program } = await prepare(t, language, sources[language], adapter);
    const result = await program.run({ args: [] }, timeout, signal());
    assert.equal(result.status, 'completed', JSON.stringify(result));
    assert.ok(result.actual !== undefined && compare(result.actual, .3, adapter.compare));
  });
});

test('四语言限制函数输出字节数，并继续执行后续合法输入', { skip }, async t => {
  const adapter: Adapter = { method: 'solve', params: ['int'], returns: 'string' };
  const sources: Record<StressLanguage, string> = {
    python: 'class Solution:\n    def solve(self, n):\n        if n == 15000: print("x" * 40000)\n        return "大" * n',
    java: 'class Solution { String solve(int n) { if (n == 15000) System.out.print("x".repeat(40000)); return "大".repeat(n); } }',
    go: 'import ("fmt"; "strings")\nfunc solve(n int) string { if n == 15000 { fmt.Print(strings.Repeat("x", 40000)) }; return strings.Repeat("大", n) }',
    cpp: 'class Solution { public: string solve(int n) { if (n == 15000) cout << string(40000,\'x\'); string s; for (int i = 0; i < n; ++i) s += "大"; return s; } };',
  };
  for (const language of languages) await t.test(language, async t => {
    const { program } = await prepare(t, language, sources[language], adapter);
    for (const n of [30_000, 15_000]) {
      const oversized = await program.run({ args: [n] }, timeout, signal());
      assert.equal(oversized.status, 'output_limit', JSON.stringify({ ...oversized, stdout: oversized.stdout.length }));
      assert.equal(oversized.actual, undefined);
    }
    assert.equal((await program.run({ args: [2] }, timeout, signal())).actual, '大大');
  });
});

test('Windows C++ 函数式运行与对拍在 Unicode 临时路径读写参数和结果', {
  skip: process.platform === 'win32' ? skip : 'Requires Windows.',
}, async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'algopractice-题炼-🌱-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  t.mock.method(os, 'tmpdir', () => directory);
  const adapter: Adapter = { method: 'solve', params: ['int'], returns: 'int' };
  const code = `#include <filesystem>
class Solution {
public:
  int solve(int value) {
    std::filesystem::current_path("..");
    return value + 1;
  }
};`;
  const { program } = await prepare(t, 'cpp', code, adapter);
  const result = await program.run({ args: [41] }, timeout, signal());
  assert.equal(result.status, 'completed', JSON.stringify(result));
  assert.equal(result.actual, 42);
  const practice = await runCode({
    language: 'cpp', mode: 'function', code, adapter,
    cases: [{ args: [41], expected: 42 }],
  }, { runtimeRoot });
  assert.equal(practice.status, 'passed', JSON.stringify(practice));
});
