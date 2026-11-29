import type { WireValue } from '../runner/types.ts';
import { compare, normalizeOutput, normalizeTyped, observedType } from '../runner/values.ts';
import type { StressSnapshot } from '../shared/stress.ts';

type Rule = Pick<StressSnapshot, 'answerFormat' | 'adapter' | 'acmCompare'> & { comparison?: StressSnapshot['config']['comparison'] };
const numberToken = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
function tokens(text: string, side: string) {
  const words = text.trim() ? text.trim().split(/\s+/u) : [];
  return words.map((word, index) => {
    const n = Number(word);
    if (!numberToken.test(word) || !Number.isFinite(n)) throw new Error(`${side}输出的第 ${index + 1} 项不是有限数值。`);
    return n;
  });
}
function sortedLines(s: string) {
  if (!s.length) return [];
  const text=s.replace(/\r\n/g,'\n');
  return (text.endsWith('\n') ? text.slice(0,-1) : text).split('\n').sort();
}
export function compareStressAnswer(rule: Rule, actual: WireValue, expected: WireValue) {
  if (rule.answerFormat === 'function') {
    const adapter = rule.adapter;
    if (!adapter) throw new Error('缺少本次运行的函数签名。');
    const type = observedType(adapter);
    return compare(normalizeTyped(actual, type), normalizeTyped(expected, type), adapter.compare);
  }
  if (typeof actual !== 'string' || typeof expected !== 'string') throw new Error('ACM 输出格式无效。');
  if (rule.comparison?.kind === 'float-tokens') {
    const { absoluteTolerance, relativeTolerance } = rule.comparison;
    const ref = tokens(expected, '参考'), got = tokens(actual, '待测');
    return ref.length === got.length && ref.every((n,i) => Math.abs(n-got[i]) <= Math.max(absoluteTolerance, relativeTolerance * Math.max(Math.abs(n), Math.abs(got[i]))));
  }
  if (rule.comparison?.kind === 'unordered-lines') {
    const a=sortedLines(actual), b=sortedLines(expected);
    return a.length===b.length && a.every((line,i)=>line===b[i]);
  }
  return (rule.comparison?.kind ?? rule.acmCompare) === 'exact' ? actual === expected : normalizeOutput(actual) === normalizeOutput(expected);
}
