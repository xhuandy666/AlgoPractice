import type { Adapter, ProblemAdapter, RunStatus, WireValue } from '../runner/types.ts';
import type { AcmCompare, AnswerFormat } from './answer-format.ts';

import { isLanguage, type Language } from './languages.ts';
import { stressGeneratorSupportReason, validateStressGenerator, type StressGenerator, type StressTemplateModel } from './stress-generator.ts';

export type StressLanguage = Language;
export type StressInput = { args: WireValue[]; stdin?: never } | { stdin: string; args?: never };
export const STRESS_INPUT_BYTES = 64 * 1024;
export type StressComparison = { kind: 'exact' | 'normalized' | 'unordered-lines' }
  | { kind: 'float-tokens'; absoluteTolerance: number; relativeTolerance: number };
export interface StressOracleSource { source: 'local' | 'official'; id: string; codeHash: string; problemVersion: string }
export interface StressReduction {
  input: StressInput; model: StressTemplateModel; oracle: StressObservation; candidate: StressObservation;
  attempts: number; elapsedMs: number; reason: string;
}
export interface StressPersonalCase extends StressKey {
  id: string; problemVersion: string; input: StressInput; expected: WireValue; sourceRunId: string; useReduced: boolean;
  timeoutMs?: number; oracleLanguage: Language; oracleSource?: StressOracleSource; adapter?: Adapter; acmCompare?: AcmCompare; comparison?: StressComparison;
}
export interface StressFill extends StressKey { sourceRunId: string; useReduced: boolean; scopeId: string; language: Language; problemVersion: string }
export interface StressCaseRun extends StressKey { caseId: string; runId: string; scopeId: string; problemVersion: string; language: Language; code: string }
export interface StressCaseResult { runId: string; caseId: string; passed: boolean | null; observation: StressObservation; expected: WireValue }

export interface StressConfig {
  oracleLanguage: StressLanguage;
  oracleCode: string;
  generator?: StressGenerator;
  comparison?: StressComparison;
  oracleSource?: StressOracleSource;
  templateVersion: 1;
  seed: number;
  minLength: number;
  maxLength: number;
  minValue: number;
  maxValue: number;
  rounds: 50 | 100 | 300;
  timeoutMs: number;
}
export interface StressKey { problemId: string; answerFormat: AnswerFormat }
export interface StressSnapshot extends StressKey {
  problemVersion: string;
  candidateLanguage: StressLanguage;
  candidateCode: string;
  config: StressConfig;
  adapter?: Adapter;
  acmCompare?: AcmCompare;
}
export interface StressObservation {
  status: RunStatus;
  actual?: WireValue;
  stdout: string;
  stderr: string;
  message?: string;
}
export interface StressCounterexample {
  runId: string;
  snapshot: StressSnapshot;
  round: number;
  values: number[]; // Version 1 array input. New records additionally carry the exact wire input.
  input?: StressInput;
  model?: StressTemplateModel;
  reduction?: StressReduction;
  kind: 'different' | 'runtime_error' | 'timeout';
  oracle: StressObservation;
  candidate: StressObservation;
}
export interface SavedStressConfig { revision: number; config: StressConfig }
export interface SaveStressConfigInput extends StressKey { expectedRevision: number; config: StressConfig }
export interface StressState { config: SavedStressConfig | null; counterexample: StressCounterexample | null }
export interface StressStart extends StressKey {
  runId: string;
  scopeId: string;
  problemVersion: string;
  candidateLanguage: StressLanguage;
  candidateCode: string;
  config: StressConfig;
  kind: 'generate' | 'original' | 'current' | 'shrink';
  useReduced?: boolean;
  counterexampleId?: string;
  acmCompare?: AcmCompare;
}
export interface StressProgress extends StressKey {
  runId: string;
  phase: 'preparing' | 'generating' | 'comparing' | 'shrinking';
  compared: number;
  total: number;
}
export interface StressResult extends StressKey {
  runId: string;
  status: 'consistent' | 'counterexample' | 'cancelled' | 'failed';
  snapshot: StressSnapshot;
  compared: number;
  total: number;
  message: string;
  counterexample?: StressCounterexample;
  reduction?: StressReduction;
}

export const STRESS_LIMITS = { maxLength: 128, maxAbsValue: 1_000_000, minTimeoutMs: 100, maxTimeoutMs: 10_000, maxSeed: 0xffff_ffff } as const;
export function defaultStressConfig(): StressConfig {
  return { oracleLanguage: 'python', oracleCode: '', templateVersion: 1, seed: 1,
    minLength: 1, maxLength: 8, minValue: -9, maxValue: 9, rounds: 50, timeoutMs: 1000 };
}

export function isStressLanguage(value: unknown): value is StressLanguage { return isLanguage(value); }
export function stressSupportReason(adapter: ProblemAdapter | undefined, format: AnswerFormat, generator?: StressGenerator): string | null {
  if (generator) return stressGeneratorSupportReason(generator, format, adapter);
  if (format === 'acm') return null;
  const param = adapter?.kind !== 'design' && adapter?.params.length === 1 ? adapter.params[0] : undefined;
  if (param && typeof param === 'object' && ('array' in param ? param.array : param.list) === 'int') return null;
  return '当前函数式对拍支持一个整数数组参数的普通函数。其他签名可切换到 ACM，使用长度和数组两行输入。';
}

function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}
export function validateStressConfig(value: unknown): StressConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('对拍配置无效。');
  const v = value as Partial<StressConfig>;
  if (!isStressLanguage(v.oracleLanguage) || typeof v.oracleCode !== 'string' || new TextEncoder().encode(v.oracleCode).length > 1_048_576)
    throw new Error('请使用已支持的四种语言，参考解最多 1 MiB。');
  if (v.templateVersion !== 1 || !integer(v.seed, 0, STRESS_LIMITS.maxSeed)) throw new Error('数组模板版本或随机种子无效。');
  if (!integer(v.minLength, 1, STRESS_LIMITS.maxLength) || !integer(v.maxLength, v.minLength, STRESS_LIMITS.maxLength))
    throw new Error('数组长度范围须在 1 到 128 内，下限不能超过上限。');
  if (!integer(v.minValue, -STRESS_LIMITS.maxAbsValue, STRESS_LIMITS.maxAbsValue) || !integer(v.maxValue, v.minValue, STRESS_LIMITS.maxAbsValue))
    throw new Error('数组值域须在 -1000000 到 1000000 内，下限不能超过上限。');
  if (v.rounds !== 50 && v.rounds !== 100 && v.rounds !== 300) throw new Error('轮次须为 50、100 或 300。');
  if (!integer(v.timeoutMs, STRESS_LIMITS.minTimeoutMs, STRESS_LIMITS.maxTimeoutMs)) throw new Error('单组限时须为 100 到 10000 毫秒。');
  const generator = v.generator === undefined ? undefined : validateStressGenerator(v.generator);
  const comparison = v.comparison === undefined ? undefined : validateStressComparison(v.comparison);
  const source = v.oracleSource;
  if (source !== undefined && (!source || !['local','official'].includes(source.source) || ![source.id, source.problemVersion].every(x => typeof x === 'string' && x.length > 0 && x.length <= 512)
    || typeof source.codeHash !== 'string' || !/^[a-f0-9]{64}$/.test(source.codeHash))) throw new Error('参考解的历史来源无效。');
  return { ...(generator && { generator }), ...(comparison && { comparison }), ...(source && { oracleSource: { source: source.source, id: source.id, codeHash: source.codeHash, problemVersion: source.problemVersion } }),
    oracleLanguage: v.oracleLanguage, oracleCode: v.oracleCode, templateVersion: v.templateVersion, seed: v.seed,
    minLength: v.minLength, maxLength: v.maxLength, minValue: v.minValue, maxValue: v.maxValue, rounds: v.rounds, timeoutMs: v.timeoutMs };
}
export function stressStdin(values: readonly number[]): string { return `${values.length}\n${values.join(' ')}\n`; }

/** The template version fixes both the PRNG (Mulberry32) and the draw order: length, then elements. */
export function stressArrays(config: StressConfig): () => number[] {
  let seed = config.seed;
  const draw = (min: number, max: number) => {
    seed = (seed + 0x6D2B79F5) >>> 0;
    let n = Math.imul(seed ^ seed >>> 15, 1 | seed);
    n ^= n + Math.imul(n ^ n >>> 7, 61 | n);
    return min + Math.floor(((n ^ n >>> 14) >>> 0) / 0x100000000 * (max - min + 1));
  };
  return () => Array.from({ length: draw(config.minLength, config.maxLength) }, () => draw(config.minValue, config.maxValue));
}

export function validateStressComparison(rule: StressComparison): StressComparison {
  if (rule?.kind === 'exact' || rule?.kind === 'normalized' || rule?.kind === 'unordered-lines') return { kind: rule.kind };
  if (rule?.kind !== 'float-tokens' || !Number.isFinite(rule.relativeTolerance) || rule.relativeTolerance < 0 || rule.relativeTolerance > 1 ||
    !Number.isFinite(rule.absoluteTolerance) || rule.absoluteTolerance < 0) throw new Error('数值比对需要非负的有限容差，相对容差最大为 1。');
  return { kind: rule.kind, absoluteTolerance: rule.absoluteTolerance, relativeTolerance: rule.relativeTolerance };
}

/** Version 1 stored just the integers; reconstruct precisely its two-line or single-argument input. */
export function getStressInput(item: StressCounterexample): StressInput {
  return item.input ?? (item.snapshot.answerFormat === 'acm' ? { stdin: stressStdin(item.values) } : { args: [item.values] });
}
