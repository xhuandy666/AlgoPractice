import { mkdtemp, realpath, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { cleanupRunDirectory, EXECUTION_MEMORY_LIMIT_BYTES } from '../runner/index.ts';
import { runProcess, type ProcessResult } from '../runner/process.ts';
import type { Adapter, ValueType, WireValue } from '../runner/types.ts';
import { validateValue } from '../runner/values.ts';
import { valueTypeLabel } from '../shared/self-test.ts';
import { createStressTemplateGenerator, stressGeneratorSupportReason, type GeneratedStressInput } from '../shared/stress-generator.ts';
import { STRESS_INPUT_BYTES, type StressSnapshot } from '../shared/stress.ts';

const MAX_GENERATOR_OUTPUT_BYTES = 16 * 1024 * 1024;
const NODE_PROBE_MS = 3000;

export interface PreparedStressGenerator {
  next(round: number, signal: AbortSignal): Promise<GeneratedStressInput>;
  dispose(): Promise<void>;
}
interface PrepareStressGeneratorOptions {
  snapshot: StressSnapshot;
  signal: AbortSignal;
  resolvePython?: (signal: AbortSignal) => Promise<string>;
}

function processFailure(result: ProcessResult, label: string, signal: AbortSignal) {
  signal.throwIfAborted();
  if (result.terminationError) throw new Error(`${label}回收失败。${result.terminationError}`);
  if (result.reason === 'timeout') throw new Error(`${label}超时。`);
  if (result.reason === 'output_limit') throw new Error(`${label}输出超过字节上限。`);
  if (result.reason === 'memory_limit') throw new Error(`${label}占用的内存超过本地运行上限。`);
  if (result.reason || result.code !== 0) throw new Error(`${label}执行失败。${result.stderr.trim().slice(0, 800)}`);
}

async function probeNode(nodePath: string, cwd: string, signal: AbortSignal): Promise<{ executable: string; version: string }> {
  if (!path.isAbsolute(nodePath)) throw new Error('请填写本机 Node 可执行文件的绝对路径。');
  const executable = await realpath(nodePath).catch(() => { throw new Error('无法找到选定的 Node 可执行文件。'); });
  if (!(await stat(executable)).isFile()) throw new Error('请选用本机 Node 可执行文件。');
  if (process.platform === 'win32' && /(?:^|[\\/])WindowsApps(?:[\\/]|$)/i.test(executable)) throw new Error('请选择实际安装的 Node 可执行文件路径。');
  const probe = await runProcess(executable, ['-p', 'process.release.name === "node" && !process.versions.electron ? process.versions.node : ""'], {
    cwd, signal, timeoutMs: NODE_PROBE_MS, outputLimitBytes: 4096,
  });
  processFailure(probe, 'Node 探测', signal);
  const version = probe.stdout.trim();
  if (!/^\d+\.\d+\.\d+(?:[-+].*)?$/.test(version)) throw new Error('选定的可执行文件未通过 Node 探测。');
  return { executable, version };
}

export async function probeStressNode(nodePath: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const directory = await mkdtemp(path.join(os.tmpdir(), 'algopractice-stress-generator-'));
  try { return (await probeNode(nodePath, directory, signal)).version; }
  finally { await cleanupRunDirectory(directory); }
}

function scriptValue(value: unknown, type: ValueType): WireValue {
  if (typeof type !== 'string') {
    if (!Array.isArray(value)) throw new Error('需要数组。');
    return value.map(item => scriptValue(item, 'array' in type ? type.array : type.list));
  }
  if ((type === 'listnode' || type === 'treenode') && Array.isArray(value)) {
    const nodes = value.map(item => type === 'treenode' && item === null ? null : scriptValue(item, 'int'));
    validateValue(nodes, type);
    return nodes;
  }
  if (typeof value === 'bigint') {
    if (type === 'int64' || type === 'bigint') value = value.toString();
    else if (type === 'int' || type === 'float') value = Number(value);
  }
  validateValue(value, type);
  return value;
}

/** JSON's original integer token remains available in the main process reviver before it can be rounded. */
export function parseStressScriptArguments(stdout: string, adapter: Adapter): WireValue[] {
  if (Buffer.byteLength(stdout) > STRESS_INPUT_BYTES) throw new Error('脚本生成的参数列表超过 64 KiB。');
  if (!stdout.trim()) throw new Error('脚本未输出 JSON 参数列表，请输出一组参数，例如 [[1,2]]。');
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout, (_key: string, value: unknown, context?: { source?: string }): unknown => {
      const source = context?.source;
      return typeof value === 'number' && source && /^-?(0|[1-9]\d*)$/.test(source) ? BigInt(source) : value;
    });
  } catch { throw new Error('脚本 stdout 必须只包含一个有效的 JSON 参数列表。'); }
  if (!Array.isArray(parsed)) throw new Error('脚本 stdout 必须输出一个 JSON 参数数组。');
  if (parsed.length !== adapter.params.length) throw new Error(`脚本生成了 ${parsed.length} 个参数，当前函数需要 ${adapter.params.length} 个。`);
  const args = parsed.map((value, index) => {
    const type = adapter.params[index];
    try { return scriptValue(value, type); }
    catch { throw new Error(`脚本生成的第 ${index + 1} 个参数类型不符，需要${valueTypeLabel(type)}。`); }
  });
  if (Buffer.byteLength(JSON.stringify(args)) > STRESS_INPUT_BYTES) throw new Error('脚本生成的参数列表超过 64 KiB。');
  return args;
}

/** One script process and working directory per round. Seeds and rounds are passed as decimal argv values. */
export async function prepareStressGenerator({ snapshot, signal, resolvePython }: PrepareStressGeneratorOptions): Promise<PreparedStressGenerator> {
  const { config, answerFormat, adapter } = snapshot;
  const generator = config.generator;
  const unsupported = stressGeneratorSupportReason(generator, answerFormat, adapter);
  if (unsupported) throw new Error(unsupported);
  signal.throwIfAborted();
  if (generator?.kind !== 'script') {
    const generate = createStressTemplateGenerator(config, answerFormat);
    return {
      async next(round, roundSignal) { signal.throwIfAborted(); roundSignal.throwIfAborted(); return generate(round); },
      async dispose() {},
    };
  }

  const directory = await mkdtemp(path.join(os.tmpdir(), 'algopractice-stress-generator-'));
  const python = generator.language === 'python', code = generator.code;
  let executable: string;
  try {
    if (generator.language === 'python') {
      if (!resolvePython) throw new Error('Python 运行环境未就绪，请安装或重新选择 Python。');
      executable = await resolvePython(signal);
    } else executable = (await probeNode(generator.nodePath, directory, signal)).executable;
    signal.throwIfAborted();
  } catch (error) {
    await cleanupRunDirectory(directory);
    throw error;
  }

  const lifetime = new AbortController();
  let active: Promise<GeneratedStressInput> | undefined;
  let disposal: Promise<void> | undefined;
  let consumedBytes = 0;

  async function generate(round: number, roundSignal: AbortSignal): Promise<GeneratedStressInput> {
    if (!Number.isInteger(round) || round < 1 || round > config.rounds) throw new Error('生成轮次无效。');
    roundSignal.throwIfAborted();
    const cwd = await mkdtemp(path.join(directory, 'round-'));
    try {
      const entry = path.join(cwd, python ? 'generate.py' : 'generate.cjs');
      const remaining = MAX_GENERATOR_OUTPUT_BYTES - consumedBytes;
      if (remaining === 0) throw new Error('生成脚本的累计输出达到 16 MiB。');
      await writeFile(entry, code, { encoding: 'utf8' });
      const result = await runProcess(executable, [...(python ? ['-I', '-X', 'utf8'] : []), entry, String(config.seed), String(round)], {
        cwd, signal: roundSignal, timeoutMs: config.timeoutMs, outputLimitBytes: Math.min(remaining, STRESS_INPUT_BYTES), memoryLimitBytes: EXECUTION_MEMORY_LIMIT_BYTES,
      });
      if (result.reason === 'output_limit' && remaining < STRESS_INPUT_BYTES) throw new Error('生成脚本的累计输出超过 16 MiB。');
      processFailure(result, '生成脚本', roundSignal);
      consumedBytes += Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr);
      if (answerFormat === 'acm') return { input: { stdin: result.stdout } };
      if (!adapter) throw new Error('函数式对拍缺少函数签名。');
      return { input: { args: parseStressScriptArguments(result.stdout, adapter) } };
    } finally { await cleanupRunDirectory(cwd); }
  }

  return {
    async next(round, roundSignal) {
      if (disposal) throw new Error('生成器已停止。');
      if (active) throw new Error('生成器已有一轮输入正在生成。');
      active = generate(round, AbortSignal.any([signal, roundSignal, lifetime.signal]));
      try { return await active; }
      finally { active = undefined; }
    },
    dispose() {
      disposal ??= (async () => {
        lifetime.abort();
        await active?.catch(() => undefined);
        await cleanupRunDirectory(directory);
      })();
      return disposal;
    },
  };
}
