import type { AcmCompare, AnswerFormat } from '../shared/answer-format';
import { formatSelfTestInput } from '../shared/self-test';
import type { StressInput, StressSnapshot, StressPersonalCase } from '../shared/stress';
import type { WireValue } from '../runner/types';

export function stressComparisonLabel({ answerFormat, adapter, comparison, acmCompare }: {
  answerFormat: AnswerFormat;
  adapter?: StressSnapshot['adapter'];
  comparison?: StressPersonalCase['comparison'];
  acmCompare?: AcmCompare;
}): string {
  if (answerFormat === 'acm') {
    const kind = comparison?.kind ?? acmCompare;
    if (kind === 'exact') return '严格比较文本';
    if (kind === 'unordered-lines') return '无序行（比较行内容、行数及重复次数）';
    if (comparison?.kind === 'float-tokens') return `按空白拆分数值（比较数量和对应位置，绝对容差 ${comparison.absoluteTolerance}，相对容差 ${comparison.relativeTolerance}）`;
    return '忽略行尾空白';
  }
  const compare = adapter?.compare;
  if (compare?.kind === 'float') return `浮点容差（绝对 ${compare.absoluteTolerance ?? 1e-9}，相对 ${compare.relativeTolerance ?? 1e-9}）`;
  if (compare?.kind === 'multiset') return '无序多重集（保留重复次数）';
  return '精确比较';
}

export function stressInputText(input: StressInput): string {
  return typeof input.stdin === 'string' ? input.stdin : formatSelfTestInput(input.args);
}

export function stressValueText(value: WireValue | undefined, answerFormat: AnswerFormat): string {
  if (value === undefined) return '—';
  return answerFormat === 'acm' && typeof value === 'string' ? value : JSON.stringify(value);
}
