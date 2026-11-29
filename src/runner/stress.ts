import { lstat, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AnswerFormat } from '../shared/answer-format.ts';
import { isStressLanguage, STRESS_INPUT_BYTES, STRESS_LIMITS, stressStdin, type StressInput, type StressLanguage, type StressObservation } from '../shared/stress.ts';
import { javaDiagnostics, pythonAcmWrapper, PYTHON_COMPILE_CHECK, readPythonDiagnostic } from './diagnostics.ts';
import { cleanupRunDirectory, EXECUTION_MEMORY_LIMIT_BYTES } from './index.ts';
import { nativeDiagnostics } from './native-diagnostics.ts';
import { nativeFunctionPath, nativeSources } from './native-driver.ts';
import { runProcess, type ProcessResult } from './process.ts';
import { inspectRuntime } from './runtime-inspect.ts';
import { compilerPath } from './runtime-paths.ts';
import { prepareCompilation } from './toolchain-env.ts';
import type { Adapter, ValueType, WireValue } from './types.ts';
import { observedType, supportsAdapter, validateType, validateValue } from './values.ts';
import { JAVA_NODES, javaStressWrapper, pythonStressWrapper } from './wrappers.ts';

const COMPILE_LIMIT_MS = 30_000;
const COMPILE_OUTPUT_BYTES = 128 * 1024;
const EXECUTION_OUTPUT_BYTES = 64 * 1024;

type Program = { language: StressLanguage; code: string } & (
  | { mode: 'function'; adapter: Adapter }
  | { mode: 'acm'; adapter?: never }
);
type RoundInput = { format: 'function'; bytes: Buffer } | { format: 'acm'; stdin: string };
interface Invocation { executable: string; args: string[]; diagnosticFile: boolean }
interface PrepareStressOptions {
  language: StressLanguage;
  code: string;
  answerFormat: AnswerFormat;
  adapter?: Adapter;
  executable: string;
  runtimeRoot?: string;
  signal: AbortSignal;
}

export interface PreparedStressProgram {
  run(input: StressInput | number[], timeoutMs: number, signal: AbortSignal): Promise<StressObservation>;
  dispose(): Promise<void>;
}

function programFrom(options: PrepareStressOptions): Program {
  const { language, code, answerFormat } = options;
  if (!isStressLanguage(language) || (answerFormat !== 'function' && answerFormat !== 'acm')) throw new Error('对拍的语言或答题格式无效。');
  if (typeof code !== 'string' || Buffer.byteLength(code) > 1_048_576) throw new Error('对拍代码最多 1 MiB。');
  if (answerFormat === 'acm') return { language, mode: answerFormat, code };
  const adapter = structuredClone(options.adapter);
  if (!adapter || adapter.kind !== undefined) throw new Error('函数式对拍需要普通函数签名。');
  if (typeof adapter.method !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(adapter.method) || !Array.isArray(adapter.params) || adapter.params.length > 20) {
    throw new Error('函数式对拍需要有效的方法名和参数类型，最多支持 20 个参数。');
  }
  adapter.params.forEach(type => validateType(type));
  if (adapter.returns !== 'void') validateType(adapter.returns);
  if (!supportsAdapter(language, adapter)) throw new Error('C++17 的函数式对拍适配器不支持 bigint。可切换到 ACM，自行选择整数表示方式。');
  const inPlaceArg = adapter.inPlaceArg;
  if (inPlaceArg !== undefined && (!Number.isInteger(inPlaceArg) || inPlaceArg < 0 || inPlaceArg >= adapter.params.length)) {
    throw new Error('原地修改的参数索引无效。');
  }
  const span = adapter.inPlaceRange;
  if (span) {
    const start = span.start ?? 0;
    if (inPlaceArg === undefined || typeof adapter.params[inPlaceArg] === 'string' || !Number.isInteger(start) || start < 0 || start > 0x7fff_ffff ||
      (span.end === 'return' ? adapter.returns !== 'int' : !Number.isInteger(span.end) || span.end < start || span.end > 0x7fff_ffff)) {
      throw new Error('原地修改的观察范围无效。');
    }
  }
  observedType(adapter);
  return { language, mode: answerFormat, code, adapter };
}

async function diagnosticMessage(program: Program, file: string, stderr: string, phase: 'compile' | 'run'): Promise<{ message?: string; code?: string }> {
  if (program.language === 'go' || program.language === 'cpp') return nativeDiagnostics(stderr, phase, program)[0];
  if (program.language === 'java') {
    const diagnostics = javaDiagnostics(stderr, phase, program);
    return diagnostics.find(diagnostic => diagnostic.source === 'user') ?? diagnostics[0];
  }
  try {
    const info = await lstat(file);
    if (info.isFile() && info.size <= 32768) {
      const diagnostic = readPythonDiagnostic(JSON.parse(await readFile(file, 'utf8')), program, phase);
      if (diagnostic) return diagnostic;
    }
  } catch { /* The process may exit without a diagnostic file. */ }
  return { message: stderr || undefined };
}

async function compileProgram(program: Program, directory: string, options: PrepareStressOptions): Promise<Invocation> {
  const { executable, runtimeRoot, signal } = options;
  const inspection = await inspectRuntime(program.language, { root: runtimeRoot, runtimePath: executable, signal });
  signal.throwIfAborted();
  if (inspection.status !== 'ready') throw new Error(`语言环境不可用。${inspection.diagnostics[0]?.message ?? ''}`);
  const processOptions = { cwd: directory, signal, timeoutMs: COMPILE_LIMIT_MS, outputLimitBytes: COMPILE_OUTPUT_BYTES };
  const diagnosticFile = path.join(directory, 'compile-diagnostic.json');
  let compilation: ProcessResult;
  let invocation: Invocation;
  if (program.language === 'python') {
    const source = path.join(directory, program.adapter ? 'solution.py' : 'main.py');
    const entry = path.join(directory, 'wrapper.py');
    await writeFile(source, program.code);
    await writeFile(entry, program.adapter ? pythonStressWrapper(program.adapter) : pythonAcmWrapper(true));
    await writeFile(path.join(directory, 'compile-check.py'), PYTHON_COMPILE_CHECK);
    compilation = await runProcess(executable, ['-I', '-X', 'utf8', 'compile-check.py', source, diagnosticFile, `${source}c`], processOptions);
    invocation = { executable, args: ['-I', '-X', 'utf8', entry], diagnosticFile: true };
  } else if (program.language === 'java') {
    const modeFiles = ['Main.java'];
    if (program.adapter) {
      await writeFile(path.join(directory, 'Main.java'), javaStressWrapper(program.adapter));
      await writeFile(path.join(directory, 'Solution.java'), `import java.util.*;\nimport java.math.*;\n${program.code}`);
      await writeFile(path.join(directory, 'Nodes.java'), JAVA_NODES);
      modeFiles.push('Solution.java', 'Nodes.java');
    } else await writeFile(path.join(directory, 'Main.java'), program.code);
    compilation = await runProcess(inspection.compilerPath ?? compilerPath(executable), ['-XDrawDiagnostics', '-encoding', 'UTF-8', '-proc:none', ...modeFiles], processOptions);
    invocation = { executable, args: ['-Xmx256m', '-cp', directory, 'Main'], diagnosticFile: false };
  } else {
    const native = await nativeSources(directory, program, 'dynamic');
    const profile = await prepareCompilation(program.language, inspection, { cwd: directory, root: runtimeRoot, signal });
    compilation = await runProcess(profile.executable, [...profile.argsPrefix, ...native.compileArgs], { ...processOptions, env: profile.env });
    invocation = { executable: native.binary, args: [], diagnosticFile: false };
  }
  signal.throwIfAborted();
  if (compilation.terminationError) throw new Error(`编译进程清理失败。${compilation.terminationError}`);
  if (compilation.reason === 'timeout') throw new Error('编译超时。');
  if (compilation.reason === 'output_limit') throw new Error('编译输出超过上限。');
  if (compilation.reason === 'spawn_error') throw new Error(`无法启动编译程序。${compilation.stderr.slice(0, 4096)}`);
  if (compilation.reason || compilation.code !== 0) {
    const diagnostic = await diagnosticMessage(program, diagnosticFile, compilation.stderr, 'compile');
    throw new Error(`编译失败。${diagnostic.message?.slice(0, 4096) ?? ''}`);
  }
  return invocation;
}

const emptyObservation = (status: StressObservation['status'], message?: string): StressObservation => ({ status, stdout: '', stderr: '', message });

async function runInDirectory(options: {
  program: Program; invocation: Invocation; directory: string; input: RoundInput; timeoutMs: number; signal: AbortSignal;
}): Promise<StressObservation> {
  const { program, invocation, directory, input, timeoutMs, signal } = options;
  const resultFile = path.join(directory, 'result.json');
  const diagnosticFile = path.join(directory, 'diagnostic.json');
  const args = [...invocation.args];
  if (input.format === 'function') {
    const inputFile = path.join(directory, 'args.bin');
    await writeFile(inputFile, input.bytes, { mode: 0o600 });
    args.push(nativeFunctionPath(program.language, inputFile), nativeFunctionPath(program.language, resultFile), String(EXECUTION_OUTPUT_BYTES));
  }
  if (invocation.diagnosticFile) args.push(diagnosticFile);
  const run = await runProcess(invocation.executable, args,
    { cwd: directory, stdin: input.format === 'acm' ? input.stdin : undefined,
      timeoutMs, outputLimitBytes: EXECUTION_OUTPUT_BYTES, memoryLimitBytes: EXECUTION_MEMORY_LIMIT_BYTES, signal });
  const streams = { stdout: run.stdout, stderr: run.stderr };
  if (run.terminationError) return { ...streams, status: 'internal_error', message: run.terminationError };
  if (run.reason === 'spawn_error') return { ...streams, status: 'environment_error', message: run.stderr || '无法启动运行程序。' };
  if (run.reason === 'memory_limit') return { ...streams, status: 'runtime_error', message: '程序占用的内存超过本地运行上限。' };
  if (run.reason) return { ...streams, status: run.reason };
  if (run.code !== 0) {
    const diagnostic = await diagnosticMessage(program, diagnosticFile, run.stderr, 'run');
    return { ...streams, status: diagnostic.code === 'output_limit' ? 'output_limit' : 'runtime_error', message: diagnostic.message?.slice(0, 4096) ?? '程序异常退出。' };
  }
  if (!program.adapter) return { ...streams, status: 'completed', actual: run.stdout };
  try {
    const info = await lstat(resultFile);
    if (!info.isFile()) throw new Error('缺少有效的函数输出。');
    if (info.size + Buffer.byteLength(run.stdout) + Buffer.byteLength(run.stderr) > EXECUTION_OUTPUT_BYTES) return { ...streams, status: 'output_limit' };
    const actual: unknown = JSON.parse(await readFile(resultFile, 'utf8'));
    validateValue(actual, observedType(program.adapter));
    return { ...streams, status: 'completed', actual };
  } catch (error) {
    const message = error instanceof Error && 'code' in error && error.code === 'ENOENT' ? '程序未返回可观察的函数结果。' : `函数输出无效。${String(error).slice(0, 4096)}`;
    return { ...streams, status: 'runtime_error', message };
  }
}

/** The private argument file follows the prepared signature with big-endian scalars and byte/count prefixes. */
function encodeArguments(args: WireValue[], types: ValueType[]): Buffer {
  const chunks: Buffer[] = [];
  function integer(value: number): void {
    const bytes = Buffer.allocUnsafe(4);
    bytes.writeInt32BE(value);
    chunks.push(bytes);
  }
  function encode(value: WireValue, type: ValueType): void {
    if (Array.isArray(value)) {
      integer(value.length);
      if (typeof type !== 'string') {
        const itemType = 'array' in type ? type.array : type.list;
        for (const item of value) encode(item, itemType);
      } else {
        for (const item of value) {
          if (type === 'treenode') chunks.push(Buffer.from([item === null ? 0 : 1]));
          if (typeof item === 'number') integer(item);
        }
      }
    } else if (value === null) {
      integer(0);
    } else if (typeof value === 'string') {
      const bytes = Buffer.from(value, 'utf8');
      if (bytes.toString('utf8') !== value) throw new Error('字符串参数包含无效的 Unicode 字符。');
      if (type === 'int64') {
        const signed = Buffer.allocUnsafe(8);
        signed.writeBigInt64BE(BigInt(value));
        chunks.push(signed);
      } else {
        if (type !== 'char') integer(bytes.length);
        chunks.push(bytes);
      }
    } else if (typeof value === 'boolean') {
      chunks.push(Buffer.from([value ? 1 : 0]));
    } else if (type === 'float') {
      const bytes = Buffer.allocUnsafe(8);
      bytes.writeDoubleBE(value);
      chunks.push(bytes);
    } else integer(value);
  }
  for (const [index, value] of args.entries()) {
    const type = types[index];
    try { validateValue(value, type); encode(value, type); }
    catch (error) { throw new Error(`参数 ${index + 1} 无效。${String(error)}`); }
  }
  return Buffer.concat(chunks);
}

function roundInput(program: Program, value: StressInput | number[]): RoundInput {
  let input: StressInput;
  if (Array.isArray(value)) {
    validateValue(value, { array: 'int' });
    if (value.length > STRESS_LIMITS.maxLength) throw new Error('数组长度超出限制。');
    input = program.mode === 'function' ? { args: [value] } : { stdin: stressStdin(value) };
  } else input = value;
  if (program.mode === 'acm') {
    if (typeof input?.stdin !== 'string' || input.args !== undefined) throw new Error('ACM 对拍需要原始 stdin。');
    if (Buffer.byteLength(input.stdin) > STRESS_INPUT_BYTES) throw new Error('ACM stdin 最多 64 KiB。');
    return { format: 'acm', stdin: input.stdin };
  }
  if (!Array.isArray(input?.args) || input.stdin !== undefined || input.args.length !== program.adapter.params.length) {
    throw new Error(`函数式对拍需要 ${program.adapter.params.length} 个参数。`);
  }
  if (Buffer.byteLength(JSON.stringify(input.args)) > STRESS_INPUT_BYTES) throw new Error('函数参数 JSON 最多 64 KiB。');
  return { format: 'function', bytes: encodeArguments(input.args, program.adapter.params) };
}

/** Prepares one program. Every round runs the prepared driver in a new process and working directory. */
export async function prepareStressProgram(options: PrepareStressOptions): Promise<PreparedStressProgram> {
  const program = programFrom(options);
  const { signal: sessionSignal } = options;
  sessionSignal.throwIfAborted();
  const directory = await mkdtemp(path.join(os.tmpdir(), 'algopractice-stress-'));
  let invocation: Invocation;
  try { invocation = await compileProgram(program, directory, options); }
  catch (error) {
    await cleanupRunDirectory(directory);
    throw error;
  }
  const lifetime = new AbortController();
  let active: Promise<StressObservation> | undefined;
  let disposal: Promise<void> | undefined;

  async function execute(value: StressInput | number[], timeoutMs: number, signal: AbortSignal): Promise<StressObservation> {
    if (signal.aborted) return emptyObservation('cancelled');
    let input: RoundInput;
    try {
      if (!Number.isInteger(timeoutMs) || timeoutMs < STRESS_LIMITS.minTimeoutMs || timeoutMs > STRESS_LIMITS.maxTimeoutMs) throw new Error('单组限时无效。');
      input = roundInput(program, value);
    } catch (error) { return emptyObservation('invalid_request', String(error)); }
    try {
      const roundDirectory = await mkdtemp(path.join(directory, 'round-'));
      try {
        return await runInDirectory({ program, invocation, directory: roundDirectory, input, timeoutMs, signal });
      } finally { await cleanupRunDirectory(roundDirectory); }
    } catch (error) { return emptyObservation('internal_error', String(error)); }
  }

  return {
    async run(values, timeoutMs, signal) {
      if (disposal) return emptyObservation('cancelled');
      if (active) return emptyObservation('internal_error', '同一个对拍程序已有用例在执行。');
      active = execute(values, timeoutMs, AbortSignal.any([sessionSignal, signal, lifetime.signal]));
      try { return await active; }
      finally { active = undefined; }
    },
    dispose() {
      disposal ??= (async () => {
        lifetime.abort();
        await active;
        await cleanupRunDirectory(directory);
      })();
      return disposal;
    },
  };
}
