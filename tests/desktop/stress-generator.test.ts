import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { parseStressScriptArguments, prepareStressGenerator, probeStressNode } from '../../src/desktop/stress-generator.ts';
import { defaultRuntimePath } from '../../src/runner/runtime-paths.ts';
import type { Adapter, ValueType } from '../../src/runner/types.ts';
import { validateValue } from '../../src/runner/values.ts';
import {
  createStressTemplateGenerator, defaultStressTemplate, previewStressTemplate, shrinkStressTemplate, stressGeneratorSupportReason,
  validateStressGenerator, type StressGenerator, type StressTemplate,
} from '../../src/shared/stress-generator.ts';
import { defaultStressConfig, stressArrays, type StressSnapshot } from '../../src/shared/stress.ts';

const integerArray: ValueType = { array: 'int' };
const matrix: ValueType = { array: integerArray };
const newSignal = () => new AbortController().signal;
const adapterFor = (params: ValueType[]): Adapter => ({ method: 'solve', returns: 'int', params });
const configFor = (template: StressTemplate) => ({ ...defaultStressConfig(), generator: { kind: 'template', template } satisfies StressGenerator });

function scriptSnapshot(generator: StressGenerator, adapter?: Adapter): StressSnapshot {
  return {
    problemId: 'test', problemVersion: 'v1', answerFormat: adapter ? 'function' : 'acm', adapter,
    candidateLanguage: 'go', candidateCode: '', config: { ...defaultStressConfig(), seed: 4294967295, generator },
  };
}

async function prepare(t: TestContext, generator: StressGenerator, adapter?: Adapter, resolvePython?: () => Promise<string>) {
  const prepared = await prepareStressGenerator({ snapshot: scriptSnapshot(generator, adapter), signal: newSignal(), resolvePython });
  t.after(() => prepared.dispose());
  return prepared;
}

const templates = [
  [defaultStressTemplate('array'), [integerArray]],
  [defaultStressTemplate('matrix'), [matrix]],
  [defaultStressTemplate('string'), ['string']],
  [defaultStressTemplate('tree'), ['treenode']],
  [defaultStressTemplate('directedGraph'), ['int', matrix]],
  [{ ...defaultStressTemplate('undirectedGraph'), representation: 'adjacency', vertexBase: 1 }, ['int', matrix]],
] satisfies [StressTemplate, ValueType[]][];

test('六类模板和首轮预览按种子重现，函数式参数与 ACM 序列化来自同一模型', () => {
  for (const [template, params] of templates) {
    const config = configFor(template), adapter = adapterFor(params);
    const fn = createStressTemplateGenerator(config, 'function'), acm = createStressTemplateGenerator(config, 'acm');
    assert.deepEqual(fn(1), previewStressTemplate(config, 'function', adapter));
    assert.deepEqual(acm(1), previewStressTemplate(config, 'acm'));
    for (let round = 1; round <= config.rounds; round++) {
      const structured = fn(round), standard = acm(round);
      assert.deepEqual(structured.model, standard.model);
      const args = structured.input.args;
      assert.ok(args && args.length === params.length);
      args.forEach((value, index) => validateValue(value, params[index]));
      const stdin = standard.input.stdin;
      assert.ok(typeof stdin === 'string');
      const { model } = structured;
      if (model.kind === 'directedGraph' || model.kind === 'undirectedGraph') {
        assert.equal(new Set(model.edges.map(String)).size, model.edges.length);
        assert.ok(model.edges.every(([from, to]) => from >= 0 && to >= 0 && from < model.vertexCount && to < model.vertexCount && from !== to));
        assert.equal(stdin.split('\n')[0], `${model.vertexCount} ${model.edges.length}`);
      }
      assert.deepEqual(fn(round), structured);
    }
  }
});

test('旧数组配置保留种子序列，同时允许从两元素缩到一元素', () => {
  const config = { ...defaultStressConfig(), minLength: 2, maxLength: 2, minValue: -2, maxValue: -1 };
  const generate = createStressTemplateGenerator(config, 'acm'), legacy = stressArrays(config);
  assert.deepEqual(generate(1), { input: { stdin: '2\n-2 -1\n' }, model: { kind: 'array', values: [-2, -1] } });
  for (let round = 1; round <= config.rounds; round++) assert.deepEqual(generate(round).model, { kind: 'array', values: legacy() });
  const choices = [...shrinkStressTemplate(config, 'acm', { kind: 'array', values: [-2, -1] })];
  assert.deepEqual(choices[0], { input: { stdin: '1\n-1\n' }, model: { kind: 'array', values: [-1] } });
});

test('冲突约束就地报错，校验生成器草稿与函数签名', () => {
  for (const [template, reason] of [
    [{ ...defaultStressTemplate('array'), minValue: -5, maxValue: -1, allowNegative: false }, /非负/],
    [{ ...defaultStressTemplate('array'), minValue: 0, maxValue: 0, order: 'unique' }, /不重复/],
    [{ ...defaultStressTemplate('matrix'), maxRows: 100, maxColumns: 100 }, /4096/],
    [{ ...defaultStressTemplate('string'), alphabet: 'aab' }, /字符/],
    [{ ...defaultStressTemplate('undirectedGraph'), minEdges: 2 }, /最小顶点数/],
  ] as const) assert.throws(() => validateStressGenerator({ kind: 'template', template }), reason);
  const generator = configFor(defaultStressTemplate('directedGraph')).generator;
  assert.match(stressGeneratorSupportReason(generator, 'function', adapterFor([matrix, 'int'])) ?? '', /依次/);
  const draft = validateStressGenerator({ kind: 'script', language: 'node', nodePath: ' ', code: '' });
  assert.deepEqual(draft, { kind: 'script', language: 'node', nodePath: '', code: '' });
  assert.match(stressGeneratorSupportReason(draft, 'acm') ?? '', /绝对路径/);
});

test('裁剪候选严格变小、去重并保持数组、字符串、矩阵、树和图协议', () => {
  const array = configFor({ ...defaultStressTemplate('array'), minSize: 2, order: 'equal', minValue: 3 });
  const equal = [...shrinkStressTemplate(array, 'function', { kind: 'array', values: [6, 6, 6] })];
  assert.deepEqual(equal[0].input, { args: [[6, 6]] });
  assert.ok(equal.some(candidate => JSON.stringify(candidate.input) === '{"args":[[3,3,3]]}'));
  assert.ok(equal.every(({ model }) => model.kind === 'array' && model.values.length >= 2 && model.values.every(value => value === model.values[0] && value >= 3)));
  assert.equal(new Set(equal.map(choice => JSON.stringify(choice.input))).size, equal.length);

  const string = configFor({ ...defaultStressTemplate('string'), minSize: 3, order: 'ascending' });
  assert.deepEqual([...shrinkStressTemplate(string, 'acm', { kind: 'string', value: 'abcdef' })][0].input, { stdin: '3\ndef\n' });
  const rectangular = configFor(defaultStressTemplate('matrix'));
  for (const { model, input } of shrinkStressTemplate(rectangular, 'acm', { kind: 'matrix', values: [[3, 4], [5, 6]] })) {
    assert.ok(model.kind === 'matrix');
    assert.ok(model.values.every(row => row.length === model.values[0].length));
    assert.equal(input.stdin?.split('\n')[0], `${model.values.length} ${model.values[0].length}`);
  }
  const tree = configFor(defaultStressTemplate('tree'));
  // Removing a left leaf drops its two internal null children and preserves the right subtree.
  const branches = [...shrinkStressTemplate(tree, 'function', { kind: 'tree', values: [4, 3, 2, null, null, 1] })];
  assert.ok(branches.some(choice => JSON.stringify(choice.input) === '{"args":[[4,null,2,1]]}'));
  for (const { input } of branches) validateValue(input.args?.[0], 'treenode');
  const graph = configFor({ ...defaultStressTemplate('undirectedGraph'), minEdges: 1, representation: 'adjacency', vertexBase: 1 });
  const graphInputs = [...shrinkStressTemplate(graph, 'acm', { kind: 'undirectedGraph', vertexCount: 4, edges: [[0, 1], [1, 2], [2, 3]] })];
  assert.ok(graphInputs.some(({ input }) => input.stdin === '2 1\n1 2\n1 1\n'));
  for (const { model, input } of graphInputs) {
    assert.ok(model.kind === 'undirectedGraph');
    assert.ok(model.vertexCount + model.edges.length < 7 && model.edges.length >= 1);
    assert.equal(input.stdin?.split('\n')[0], `${model.vertexCount} ${model.edges.length}`);
    for (const [from, to] of model.edges) assert.ok(from >= 0 && from < to && to < model.vertexCount);
  }
});

test('脚本参数严格按签名验证，保留十进制精度和有效的空参数数组', () => {
  assert.deepEqual(parseStressScriptArguments('[9223372036854775807,[-123456789012345678901234567890,"0"],"x",[1,null,2],-2147483648,1.25]',
    adapterFor(['int64', { array: 'bigint' }, 'string', 'treenode', 'int', 'float'])),
  ['9223372036854775807', ['-123456789012345678901234567890', '0'], 'x', [1, null, 2], -2147483648, 1.25]);
  assert.deepEqual(parseStressScriptArguments(' []\n', adapterFor([])), []);
  assert.throws(() => parseStressScriptArguments('', adapterFor([])), /未输出/);
  assert.throws(() => parseStressScriptArguments('debug\n[]', adapterFor([])), /有效的 JSON/);
  assert.throws(() => parseStressScriptArguments('[1,2]', adapterFor(['int'])), /需要 1 个/);
  assert.throws(() => parseStressScriptArguments('[9223372036854775808]', adapterFor(['int64'])), /第 1 个参数/);
  assert.throws(() => parseStressScriptArguments('[9007199254740993]', adapterFor(['string'])), /第 1 个参数/);
  assert.throws(() => parseStressScriptArguments('[' + ' '.repeat(65536) + ']', adapterFor([])), /64 KiB/);
});

test('本机 Node 经过显式探测，argv 和工作目录按轮设置，错误路径仍允许表单运行', async t => {
  assert.equal(await probeStressNode(process.execPath, newSignal()), process.versions.node);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'algopractice-node-probe-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const unavailable = { kind: 'script', language: 'node', code: '', nodePath: path.join(dir, 'missing-node') } satisfies StressGenerator;
  await assert.rejects(prepareStressGenerator({ snapshot: scriptSnapshot(unavailable), signal: newSignal() }), /无法找到/);
  await assert.rejects(probeStressNode('node', newSignal()), /绝对路径/);
  const form = await prepare(t, { kind: 'template', template: defaultStressTemplate('array') });
  assert.equal(typeof (await form.next(1, newSignal())).input.stdin, 'string');
  const node = await prepare(t, {
    kind: 'script', language: 'node', nodePath: process.execPath,
    code: `const fs = require('node:fs');
fs.writeFileSync('first-write', '', { flag: 'wx' });
console.log(JSON.stringify([process.argv[2], Number(process.argv[3]), (2n ** 90n).toString()]));`,
  }, adapterFor(['int64', 'int', 'bigint']));
  assert.deepEqual(await node.next(2, newSignal()), { input: { args: ['4294967295', 2, '1237940039285380274899124224'] } });
  assert.deepEqual(await node.next(5, newSignal()), { input: { args: ['4294967295', 5, '1237940039285380274899124224'] } });
  const empty = await prepare(t, { kind: 'script', language: 'node', nodePath: process.execPath, code: '' });
  assert.deepEqual(await empty.next(1, newSignal()), { input: { stdin: '' } });
  const noisy = await prepare(t, { kind: 'script', language: 'node', nodePath: process.execPath,
    code: `process.stdout.write('é'.repeat(32769))` });
  await assert.rejects(noisy.next(1, newSignal()), /输出超过字节上限/);
});

const python = process.env.ALGOPRACTICE_STRESS_GENERATOR_TEST_PYTHON ?? defaultRuntimePath('python');
const hasPython = await access(python).then(() => true, () => false);
test('真实 Python 脚本从 argv 读取种子和轮次，原始整数无需手工转字符串', { skip: !hasPython && '未找到用于对拍测试的 Python 运行时' }, async t => {
  const script = await prepare(t, { kind: 'script', language: 'python', code: `import json, sys
print(json.dumps([int(sys.argv[1]), int(sys.argv[2]), -(2**63), 2**90]))` }, adapterFor(['int64', 'int', 'int64', 'bigint']), async () => python);
  assert.deepEqual(await script.next(7, newSignal()), { input: { args: ['4294967295', 7, '-9223372036854775808', '1237940039285380274899124224'] } });
});

test('取消活跃 Node 脚本后结束进程并清理独立工作目录', async t => {
  const markers = await mkdtemp(path.join(os.tmpdir(), 'algopractice-generator-stop-test-'));
  t.after(() => rm(markers, { recursive: true, force: true }));
  const started = path.join(markers, 'started.json');
  const snapshot = scriptSnapshot({ kind: 'script', language: 'node', nodePath: process.execPath,
    code: `const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(started)}, JSON.stringify({ pid: process.pid, cwd: process.cwd() }));
setInterval(() => {}, 1000);` });
  snapshot.config.timeoutMs = 10000;
  const controller = new AbortController();
  const tool = await prepareStressGenerator({ snapshot, signal: controller.signal });
  t.after(() => tool.dispose());
  const running = tool.next(1, newSignal());
  const cancelled = assert.rejects(running, { name: 'AbortError' });
  let marker: { pid: number; cwd: string } | undefined;
  try {
    const deadline = performance.now() + 5000;
    while (!marker && performance.now() < deadline) {
      try { marker = JSON.parse(await readFile(started, 'utf8')); }
      catch { await delay(10); }
    }
    assert.ok(marker, '脚本未写入已启动标记');
  } finally { controller.abort(); }
  await cancelled;
  await tool.dispose();
  assert.throws(() => process.kill(marker.pid, 0), { code: 'ESRCH' });
  await assert.rejects(access(path.dirname(marker.cwd)), { code: 'ENOENT' });
});

test('生成脚本执行超时单独报错', async t => {
  const snapshot = scriptSnapshot({ kind: 'script', language: 'node', nodePath: process.execPath, code: 'setInterval(() => {}, 500);' });
  snapshot.config.timeoutMs = 100;
  const generator = await prepareStressGenerator({ snapshot, signal: newSignal() });
  t.after(() => generator.dispose());
  await assert.rejects(generator.next(1, newSignal()), /生成脚本超时/);
});
