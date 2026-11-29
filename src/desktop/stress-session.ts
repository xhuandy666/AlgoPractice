import { compareStressAnswer } from './stress-compare.ts';
import { createStressTemplateGenerator, shrinkStressTemplate, type GeneratedStressInput } from '../shared/stress-generator.ts';
import type { PreparedStressProgram } from '../runner/stress.ts';
import { getStressInput, stressStdin, type StressCounterexample, type StressInput, type StressReduction, type StressLanguage, type StressObservation, type StressProgress, type StressResult, type StressSnapshot } from '../shared/stress.ts';


export type PrepareStressSide = (language: StressLanguage, code: string, signal: AbortSignal) => Promise<PreparedStressProgram>;
const SESSION_MS = 5 * 60_000;
const SESSION_OUTPUT_BYTES = 16 * 1024 * 1024;

function outputBytes(observation: StressObservation, format: StressSnapshot['answerFormat']) {
  // ACM's actual is stdout itself. Count the wire payload only once.
  return Buffer.byteLength(observation.stdout) + Buffer.byteLength(observation.stderr)
    + (format === 'function' && observation.actual !== undefined ? Buffer.byteLength(JSON.stringify(observation.actual)) : 0);
}

function sideFailure(observation: StressObservation) {
  const labels: Partial<Record<StressObservation['status'], string>> = {
    timeout: '单组执行超时', runtime_error: '程序运行异常', output_limit: '单组输出超过上限',
    internal_error: '运行器未能完成执行或回收', invalid_request: '输入或执行参数无效', environment_error: '环境不可用',
    compile_error: '编译失败', cancelled: '执行被中止', completed: '缺少结构化结果'
  };
  const detail = (observation.message || observation.stderr).trim().slice(0, 800);
  return new Error([labels[observation.status] || observation.status, detail].filter(Boolean).join(' · '));
}

type Pair = { oracle: StressObservation; candidate: StressObservation; kind?: StressCounterexample['kind'] };
class InvalidStressSample extends Error {}
type Evaluate = (input: StressInput, signal: AbortSignal) => Promise<Pair>;
type Source = { next(round: number, signal: AbortSignal): Promise<GeneratedStressInput>; dispose(): Promise<void> };
type Replay = Pick<StressCounterexample, 'values' | 'round' | 'input' | 'model'>;
type StressSessionOptions = {
  shrink?: StressCounterexample;
  createGenerator?: (signal: AbortSignal) => Promise<Source>;
};
const SHRINK_ATTEMPTS = 128;
const SHRINK_MS = 3000;

/** The original and the last twice-reproduced smaller input remain separate even when stopped. */
async function shrink(snapshot: StressSnapshot, original: StressCounterexample,
  evaluate: Evaluate, signal: AbortSignal,
  report: (attempts: number) => void, save: (best: StressReduction) => void) {
  const prior = original.reduction;
  const model = prior?.model ?? original.model ?? (!snapshot.config.generator ? { kind:'array' as const, values:original.values } : undefined);
  if (!model) throw new Error('脚本未声明结构约束，可复制、重放或回填原始输入。');
  const started = performance.now();
  const deadline = AbortSignal.timeout(SHRINK_MS);
  const active = AbortSignal.any([signal, deadline]);
  let current = { input: prior?.input ?? getStressInput(original), model };
  let best = prior, attempts = 0;
  const note = (reason: string) => {
    if (best) save({ ...best, attempts, elapsedMs: Math.round(performance.now() - started), reason });
  };
  const check = (input: StressInput) => {
    active.throwIfAborted();
    report(++attempts);
    return evaluate(input, active);
  };
  const stable = (a: Pair, b: Pair) => a.kind === b.kind
    && JSON.stringify(a.oracle.actual) === JSON.stringify(b.oracle.actual)
    && JSON.stringify(a.candidate.actual) === JSON.stringify(b.candidate.actual);
  const budgetMessage = '已达到缩减预算，保留最后验证的输入。';
  try {
    const first = await check(current.input);
    if (first.kind !== original.kind || !stable(first, await check(current.input))) {
      throw new Error('保存的输入未稳定复现原故障，保留原记录。');
    }
    best = { ...current, oracle:first.oracle, candidate:first.candidate, attempts, elapsedMs:0, reason:'' };
    note('已复核起始输入。');
    const seen = new Set([JSON.stringify(current.input)]);
    for (;;) {
      let improved = false;
      for (const proposal of shrinkStressTemplate(snapshot.config, snapshot.answerFormat, current.model)) {
        active.throwIfAborted();
        const key = JSON.stringify(proposal.input);
        if (seen.has(key)) continue;
        if (attempts + 2 > SHRINK_ATTEMPTS || performance.now() - started >= SHRINK_MS) { note(budgetMessage); return; }
        seen.add(key);
        let first: Pair;
        try {
          first = await check(proposal.input);
          if (first.kind !== original.kind) continue;
          if (!stable(first, await check(proposal.input))) { note('重复执行结果波动，保留最后验证的输入。'); return; }
        } catch (error) {
          if (error instanceof InvalidStressSample) continue;
          throw error;
        }
        current = proposal;
        best = { ...proposal, oracle:first.oracle, candidate:first.candidate, attempts, elapsedMs:0, reason:'' };
        note('已保留更小且稳定复现的输入。');
        improved = true;
        break;
      }
      if (!improved) { note('当前裁剪规则内未找到仍复现同类故障的更小输入。'); return; }
    }
  } catch (error) {
    if (!signal.aborted && deadline.aborted) {
      if (best) { note(budgetMessage); return; }
      throw new Error('已达到缩减预算，起始输入尚未完成复核，原始反例已保留。');
    }
    note(signal.aborted ? '已停止，保留最后验证的输入。' : '缩减中断，保留最后验证的输入。');
    throw error;
  }
}

export async function runStressSession(snapshot: StressSnapshot, runId: string, replay: Replay | null,
  cancelled: AbortSignal, prepare: PrepareStressSide, progress: (value: StressProgress) => void, options: StressSessionOptions = {}): Promise<StressResult> {
  const { config, problemId, answerFormat } = snapshot;
  const total = options.shrink ? SHRINK_ATTEMPTS : replay ? 1 : config.rounds;
  const result: StressResult = { runId, problemId, answerFormat, snapshot, total, compared: 0, status:'failed', message:'' };
  const deadline = AbortSignal.timeout(SESSION_MS), signal = AbortSignal.any([cancelled, deadline]);
  const resources: { dispose(): Promise<void> }[] = [];
  let step = '准备参考解', consumedBytes = 0, lastProgress = 0;
  const emit = (phase: StressProgress['phase']) => {
    progress({ runId, problemId, answerFormat, phase, compared:result.compared, total });
    lastProgress = performance.now();
  };
  try {
    emit('preparing');
    signal.throwIfAborted();
    let generator: Source | undefined;
    if (!options.shrink && !replay) {
      step = '准备生成器';
      if (options.createGenerator) { generator = await options.createGenerator(signal); resources.push(generator); }
      else {
        const generate = createStressTemplateGenerator(config, answerFormat);
        generator = { next:async round=>generate(round), dispose:async()=>{} };
      }
    }
    signal.throwIfAborted();
    step = '准备参考解';
    const oracle = await prepare(config.oracleLanguage, config.oracleCode, signal); resources.push(oracle);
    signal.throwIfAborted();
    step = '准备待测解';
    const candidate = await prepare(snapshot.candidateLanguage, snapshot.candidateCode, signal); resources.push(candidate);
    signal.throwIfAborted();
    const evaluate: Evaluate = async (input, active) => {
      step = '运行参考解';
      const reference = await oracle.run(input, config.timeoutMs, active);
      active.throwIfAborted();
      if (reference.status !== 'completed' || reference.actual === undefined) {
        const failure = sideFailure(reference);
        if (['runtime_error', 'timeout', 'invalid_request'].includes(reference.status)) throw new InvalidStressSample(failure.message);
        throw failure;
      }
      step = '运行待测解';
      const observed = await candidate.run(input, config.timeoutMs, active);
      active.throwIfAborted();
      step = '检查任务输出';
      consumedBytes += outputBytes(reference, answerFormat) + outputBytes(observed, answerFormat);
      if (consumedBytes > SESSION_OUTPUT_BYTES) throw new Error('对拍累计输出超过 16 MiB。');
      step = '比对结果';
      let kind: Pair['kind'];
      if (observed.status === 'completed' && observed.actual !== undefined) {
        try {
          if (!compareStressAnswer({ ...snapshot, comparison:config.comparison }, observed.actual, reference.actual)) kind = 'different';
        } catch (error) { throw new InvalidStressSample(error instanceof Error ? error.message : String(error)); }
      } else if (observed.status === 'timeout' || observed.status === 'runtime_error') kind = observed.status;
      else throw sideFailure(observed);
      return { oracle:reference, candidate:observed, kind };
    };
    if (options.shrink) {
      step = '验证缩减输入';
      emit('shrinking');
      await shrink(snapshot, options.shrink, evaluate, signal, n => {
        result.compared = n; if (n % 5 === 0 || performance.now()-lastProgress >= 100) emit('shrinking');
      }, best => { result.reduction = best; });
      result.status = 'counterexample'; result.message = result.reduction!.reason;
    } else {
      emit('comparing');
      for (let index=1; index<=total; index++) {
        step = '生成输入';
        if (config.generator?.kind === 'script' && !replay && (index === 1 || performance.now()-lastProgress >= 100)) emit('generating');
        const sample = replay ? { input:replay.input ?? (answerFormat === 'function' ? {args:[replay.values]} : {stdin:stressStdin(replay.values)}), model:replay.model }
          : await generator!.next(index, signal);
        signal.throwIfAborted();
        const pair = await evaluate(sample.input, signal);
        result.compared=index;
        if (pair.kind) {
          result.status = 'counterexample';
          result.counterexample = { runId, snapshot, values:sample.model?.kind === 'array' ? sample.model.values : replay?.values ?? [],
            input:sample.input, model:sample.model, kind:pair.kind, round:replay?.round ?? index, oracle:pair.oracle, candidate:pair.candidate };
          result.message = pair.kind === 'different' ? '两方输出不同。' : pair.kind === 'timeout' ? '待测解执行超时。' : '待测解运行异常。';
          break;
        }
        if (index % 5 === 0 || performance.now()-lastProgress >= 100) emit('comparing');
      }
      if (!result.counterexample) { result.status='consistent'; result.message='本地对拍一致（参考）'; }
    }
  } catch (error) {
    result.status = 'failed'; result.message = `${step}失败：${(error instanceof Error ? error.message : String(error)).slice(0, 1000)}`;
  } finally {
    const cleaned = await Promise.allSettled(resources.map(resource => resource.dispose()));
    if (cleaned.some(item => item.status === 'rejected')) {
      result.status='failed'; delete result.counterexample; result.message='对拍工作目录或进程清理失败。';
    } else if (signal.aborted) {
      delete result.counterexample; result.status = cancelled.aborted ? 'cancelled' : 'failed';
      result.message = cancelled.aborted ? '对拍已停止。' : '对拍达到 5 分钟总时限。';
    }
  }
  return result;
}
