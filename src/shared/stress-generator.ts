import type { ProblemAdapter, ValueType } from '../runner/types.ts';
import { validateValue } from '../runner/values.ts';
import type { AnswerFormat } from './answer-format.ts';
import { STRESS_INPUT_BYTES, stressArrays, stressStdin, type StressConfig, type StressInput } from './stress.ts';

type SizeRange = { minSize: number; maxSize: number };
export type StressValueOrder = 'any' | 'unique' | 'equal' | 'ascending';
type NumericValues = { minValue: number; maxValue: number; allowNegative: boolean; order: StressValueOrder };
type MatrixSize = { minRows: number; maxRows: number; minColumns: number; maxColumns: number };
type GraphOptions = SizeRange & { minEdges: number; maxEdges: number; representation: 'edges' | 'adjacency'; vertexBase: 0 | 1 };
export type StressTemplate =
  | ({ kind: 'array' } & SizeRange & NumericValues)
  | ({ kind: 'matrix' } & MatrixSize & NumericValues)
  | ({ kind: 'string'; alphabet: string; order: StressValueOrder } & SizeRange)
  | ({ kind: 'tree' } & SizeRange & NumericValues)
  | ({ kind: 'directedGraph' } & GraphOptions)
  | ({ kind: 'undirectedGraph' } & GraphOptions);
export type StressGenerator =
  | { kind: 'template'; template: StressTemplate }
  | { kind: 'script'; language: 'python'; code: string }
  | { kind: 'script'; language: 'node'; code: string; nodePath: string };

type Edge = [number, number];
type GraphModel = { kind: 'directedGraph' | 'undirectedGraph'; vertexCount: number; edges: Edge[] };
export type StressTemplateModel =
  | { kind: 'array'; values: number[] }
  | { kind: 'matrix'; values: number[][] }
  | { kind: 'string'; value: string }
  | { kind: 'tree'; values: (number | null)[] }
  | GraphModel;
export type StressTemplateInput = { input: StressInput; model: StressTemplateModel };
export type GeneratedStressInput = { input: StressInput; model?: StressTemplateModel };

type TemplateByKind = { [Kind in StressTemplate['kind']]: Extract<StressTemplate, { kind: Kind }> };
const MAX_SIZE = 128;
const MAX_CELLS = 4096;
const MAX_EDGES = 512;
const MAX_ABS_VALUE = 1_000_000;
const sizeDefaults = { minSize: 1, maxSize: 8 };
const numericDefaults: NumericValues = { minValue: -9, maxValue: 9, allowNegative: true, order: 'any' };
const graphDefaults: GraphOptions = { minSize: 2, maxSize: 8, minEdges: 0, maxEdges: 8, representation: 'edges', vertexBase: 0 };
const defaults: TemplateByKind = {
  array: { kind: 'array', ...sizeDefaults, ...numericDefaults },
  matrix: { kind: 'matrix', minRows: 1, maxRows: 5, minColumns: 1, maxColumns: 5, ...numericDefaults },
  string: { kind: 'string', ...sizeDefaults, alphabet: 'abcdefghijklmnopqrstuvwxyz', order: 'any' },
  tree: { kind: 'tree', ...sizeDefaults, ...numericDefaults },
  directedGraph: { kind: 'directedGraph', ...graphDefaults },
  undirectedGraph: { kind: 'undirectedGraph', ...graphDefaults },
};
export function defaultStressTemplate<Kind extends StressTemplate['kind']>(kind: Kind): TemplateByKind[Kind] {
  return { ...defaults[kind] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}
function valueOrder(value: unknown): StressValueOrder {
  if (value === 'any' || value === 'unique' || value === 'equal' || value === 'ascending') return value;
  throw new Error('请选择有效的值序约束。');
}
function sizeRange(value: Record<string, unknown>): SizeRange {
  const { minSize, maxSize } = value;
  if (!integer(minSize, 0, MAX_SIZE) || !integer(maxSize, minSize, MAX_SIZE)) throw new Error('规模上下限须在 0 到 128 内，且下限不能超过上限。');
  return { minSize, maxSize };
}
function requireEnoughDistinct(order: StressValueOrder, available: number, needed: number) {
  if ((order === 'unique' || order === 'ascending') && available < needed) throw new Error(`当前值域仅有 ${available} 种值，无法为最大规模 ${needed} 生成不重复的值。`);
}
function numericValues(value: Record<string, unknown>, maxCount: number): NumericValues {
  const { minValue, maxValue, allowNegative } = value;
  if (!integer(minValue, -MAX_ABS_VALUE, MAX_ABS_VALUE) || !integer(maxValue, minValue, MAX_ABS_VALUE)) throw new Error('整数值域须在 -1000000 到 1000000 内，且下限不能超过上限。');
  if (typeof allowNegative !== 'boolean') throw new Error('请选择是否允许负数。');
  if (!allowNegative && maxValue < 0) throw new Error('禁止负数时，值域中至少须有一个非负整数。');
  const order = valueOrder(value.order);
  requireEnoughDistinct(order, maxValue - (allowNegative ? minValue : Math.max(0, minValue)) + 1, maxCount);
  return { minValue, maxValue, allowNegative, order };
}
function edgeCapacity(vertices: number, kind: GraphModel['kind']): number {
  const pairs = vertices * (vertices - 1);
  return kind === 'directedGraph' ? pairs : pairs / 2;
}
function validateTemplate(value: unknown): StressTemplate {
  if (!isRecord(value)) throw new Error('生成模板无效。');
  const { kind } = value;
  switch (kind) {
    case 'array':
    case 'tree': {
      const size = sizeRange(value);
      return { kind, ...size, ...numericValues(value, size.maxSize) };
    }
    case 'matrix': {
      const { minRows, maxRows, minColumns, maxColumns } = value;
      if (!integer(minRows, 1, MAX_SIZE) || !integer(maxRows, minRows, MAX_SIZE) || !integer(minColumns, 1, MAX_SIZE) || !integer(maxColumns, minColumns, MAX_SIZE)) throw new Error('矩阵行数和列数须在 1 到 128 内，且下限不能超过上限。');
      if (maxRows * maxColumns > MAX_CELLS) throw new Error('矩阵的最大行数与最大列数相乘须在 4096 格以内。');
      return { kind, minRows, maxRows, minColumns, maxColumns, ...numericValues(value, maxRows * maxColumns) };
    }
    case 'string': {
      const { alphabet } = value;
      if (typeof alphabet !== 'string' || !/^[!-~]{1,94}$/.test(alphabet) || new Set(alphabet).size !== alphabet.length) throw new Error('字符集须为 1 到 94 个不同的可打印 ASCII 字符，且不含空格。');
      const size = sizeRange(value), order = valueOrder(value.order);
      requireEnoughDistinct(order, alphabet.length, size.maxSize);
      return { kind, alphabet, order, ...size };
    }
    case 'directedGraph':
    case 'undirectedGraph': {
      const size = sizeRange(value);
      const { minEdges, maxEdges, representation, vertexBase } = value;
      if (!integer(minEdges, 0, MAX_EDGES) || !integer(maxEdges, minEdges, MAX_EDGES)) throw new Error('边数上下限须在 0 到 512 内，且下限不能超过上限。');
      if (minEdges > edgeCapacity(size.minSize, kind)) throw new Error('最小顶点数无法容纳设置的最少边数，请增加最小顶点数或减少最少边数。');
      if (maxEdges > edgeCapacity(size.maxSize, kind)) throw new Error('最大顶点数无法容纳设置的最多边数，请增加最大顶点数或减少最多边数。');
      if ((representation !== 'edges' && representation !== 'adjacency') || (vertexBase !== 0 && vertexBase !== 1)) throw new Error('请选择图表示和顶点起始编号。');
      return { kind, ...size, minEdges, maxEdges, representation, vertexBase };
    }
    default: throw new Error('生成模板类型无效。');
  }
}
export function validateStressGenerator(value: unknown): StressGenerator {
  if (!isRecord(value)) throw new Error('生成器配置无效。');
  if (value.kind === 'template') return { kind: 'template', template: validateTemplate(value.template) };
  if (value.kind !== 'script' || (value.language !== 'python' && value.language !== 'node')) throw new Error('生成脚本必须使用 Python 或 Node。');
  if (typeof value.code !== 'string' || new TextEncoder().encode(value.code).length > 1_048_576) throw new Error('生成脚本最多 1 MiB。');
  if (value.language === 'python') return { kind: 'script', language: 'python', code: value.code };
  if (typeof value.nodePath !== 'string' || value.nodePath.length > 4096 || value.nodePath.includes('\0')) throw new Error('Node 可执行文件路径无效。');
  return { kind: 'script', language: 'node', code: value.code, nodePath: value.nodePath.trim() };
}

function sameType(expected: ValueType, actual: ValueType | undefined): boolean {
  if (typeof expected === 'string' || !actual || typeof actual !== 'object') return actual === expected;
  return sameType('array' in expected ? expected.array : expected.list, 'array' in actual ? actual.array : actual.list);
}
const integerArray: ValueType = { array: 'int' };
const integerMatrix: ValueType = { array: integerArray };
export function stressGeneratorSupportReason(generator: StressGenerator | undefined, format: AnswerFormat, adapter?: ProblemAdapter): string | null {
  if (generator?.kind === 'script' && generator.language === 'node' && !generator.nodePath.trim()) return '请填写本机 Node 可执行文件的绝对路径。';
  if (format === 'acm') return null;
  if (!adapter || adapter.kind === 'design') return '函数式对拍需要普通函数签名。';
  if (generator?.kind === 'script') return null;
  const kind = generator?.template.kind ?? 'array';
  const expected: Record<StressTemplate['kind'], { types: ValueType[]; label: string }> = {
    array: { types: [integerArray], label: '一个整数数组参数' },
    matrix: { types: [integerMatrix], label: '一个二维整数数组参数' },
    string: { types: ['string'], label: '一个字符串参数' },
    tree: { types: ['treenode'], label: '一个二叉树参数' },
    directedGraph: { types: ['int', integerMatrix], label: '两个参数，依次为整数顶点数和二维整数数组' },
    undirectedGraph: { types: ['int', integerMatrix], label: '两个参数，依次为整数顶点数和二维整数数组' },
  };
  const { types, label } = expected[kind];
  return adapter.params.length === types.length && types.every((type, index) => sameType(type, adapter.params[index]))
    ? null : `当前模板需要${label}。请选匹配的模板或改用脚本生成。`;
}

type Draw = (min: number, max: number) => number;
function roundDraw(seed: number, round: number): Draw {
  let state = (seed + Math.imul(round - 1, 0x9E3779B9)) >>> 0;
  return (min, max) => {
    state = (state + 0x6D2B79F5) >>> 0;
    let bits = Math.imul(state ^ state >>> 15, 1 | state);
    bits ^= bits + Math.imul(bits ^ bits >>> 7, 61 | bits);
    return min + Math.floor(((bits ^ bits >>> 14) >>> 0) / 0x100000000 * (max - min + 1));
  };
}
/** Samples without replacement using a sparse Fisher–Yates shuffle, even for a wide integer range. */
function uniqueValues(length: number, min: number, max: number, draw: Draw): number[] {
  const swapped = new Map<number, number>();
  return Array.from({ length }, (_, index) => {
    const start = min + index, chosen = draw(start, max);
    const value = swapped.get(chosen) ?? chosen;
    swapped.set(chosen, swapped.get(start) ?? start);
    return value;
  });
}
function orderedValues(length: number, min: number, max: number, order: StressValueOrder, draw: Draw): number[] {
  if (length === 0) return [];
  if (order === 'equal') return Array<number>(length).fill(draw(min, max));
  if (order === 'any') return Array.from({ length }, () => draw(min, max));
  const values = uniqueValues(length, min, max, draw);
  return order === 'ascending' ? values.sort((a, b) => a - b) : values;
}
function lowerBound(template: NumericValues): number {
  return template.allowNegative ? template.minValue : Math.max(template.minValue, 0);
}
function numericSample(template: NumericValues, length: number, draw: Draw): number[] {
  return orderedValues(length, lowerBound(template), template.maxValue, template.order, draw);
}

type TreeNode = { value: number; left: number | null; right: number | null };
function treeSlots(nodes: TreeNode[], removed = new Set<number>()): (number | null)[] {
  if (nodes.length === 0) return [];
  const queue: (number | null)[] = [0], slots: (number | null)[] = [];
  for (const index of queue) {
    const node = index === null || removed.has(index) ? undefined : nodes[index];
    slots.push(node?.value ?? null);
    if (node) queue.push(node.left, node.right);
  }
  while (slots.at(-1) === null) slots.pop();
  return slots;
}
function treeNodes(slots: (number | null)[]): TreeNode[] {
  const root = slots[0];
  if (root === null || root === undefined) return [];
  const nodes: TreeNode[] = [{ value: root, left: null, right: null }];
  const addNode = (value: number | null | undefined) => {
    if (value === null || value === undefined) return null;
    nodes.push({ value, left: null, right: null });
    return nodes.length - 1;
  };
  let slot = 1;
  for (const node of nodes) {
    node.left = addNode(slots[slot++]);
    node.right = addNode(slots[slot++]);
  }
  return nodes;
}
function generateTree(template: TemplateByKind['tree'], length: number, draw: Draw): StressTemplateModel {
  if (length === 0) return { kind: 'tree', values: [] };
  const nodes: TreeNode[] = [{ value: 0, left: null, right: null }];
  const open: { parent: number; side: 'left' | 'right' }[] = [{ parent: 0, side: 'left' }, { parent: 0, side: 'right' }];
  for (let index = 1; index < length; index++) {
    const [{ parent, side }] = open.splice(draw(0, open.length - 1), 1);
    nodes[parent][side] = index;
    nodes.push({ value: 0, left: null, right: null });
    open.push({ parent: index, side: 'left' }, { parent: index, side: 'right' });
  }
  const values = numericSample(template, length, draw);
  let index = 0;
  return { kind: 'tree', values: treeSlots(nodes).map(value => value === null ? null : values[index++]) };
}
function generateGraph(template: TemplateByKind['directedGraph'] | TemplateByKind['undirectedGraph'], vertexCount: number, draw: Draw): GraphModel {
  const available: Edge[] = [];
  for (let from = 0; from < vertexCount; from++) {
    for (let to = template.kind === 'directedGraph' ? 0 : from + 1; to < vertexCount; to++) {
      if (from !== to) available.push([from, to]);
    }
  }
  const count = draw(template.minEdges, Math.min(template.maxEdges, available.length));
  const edges = uniqueValues(count, 0, available.length - 1, draw).sort((a, b) => a - b).map(index => available[index]);
  return { kind: template.kind, vertexCount, edges };
}
function generateModel(template: StressTemplate, draw: Draw): StressTemplateModel {
  if (template.kind === 'matrix') {
    const rows = draw(template.minRows, template.maxRows), columns = draw(template.minColumns, template.maxColumns);
    const samples = numericSample(template, rows * columns, draw);
    return { kind: 'matrix', values: Array.from({ length: rows }, (_, index) => samples.slice(index * columns, (index + 1) * columns)) };
  }
  const size = draw(template.minSize, template.maxSize);
  switch (template.kind) {
    case 'array': return { kind: 'array', values: numericSample(template, size, draw) };
    case 'string': {
      const alphabet = [...template.alphabet].sort();
      const value = orderedValues(size, 0, alphabet.length - 1, template.order, draw).map(index => alphabet[index]).join('');
      return { kind: 'string', value };
    }
    case 'tree': return generateTree(template, size, draw);
    case 'directedGraph':
    case 'undirectedGraph': return generateGraph(template, size, draw);
  }
}

function graphRows(model: GraphModel, options: GraphOptions): number[][] {
  if (options.representation === 'edges') return model.edges.map(([from, to]) => [from + options.vertexBase, to + options.vertexBase]);
  const neighbors = Array.from({ length: model.vertexCount }, () => new Array<number>());
  for (const [from, to] of model.edges) {
    neighbors[from].push(to + options.vertexBase);
    if (model.kind === 'undirectedGraph') neighbors[to].push(from + options.vertexBase);
  }
  return neighbors.map(row => row.sort((a, b) => a - b));
}
function serializeModel(model: StressTemplateModel, template: StressTemplate, format: AnswerFormat): StressInput {
  if (format === 'function') {
    if (model.kind === 'string') return { args: [model.value] };
    if ('values' in model) return { args: [model.values] };
    if (template.kind === 'directedGraph' || template.kind === 'undirectedGraph') return { args: [model.vertexCount, graphRows(model, template)] };
  } else {
    switch (model.kind) {
      case 'array': return { stdin: stressStdin(model.values) };
      case 'matrix': return { stdin: `${model.values.length} ${model.values[0].length}\n${model.values.map(row => row.join(' ')).join('\n')}\n` };
      case 'string': return { stdin: `${model.value.length}\n${model.value}\n` };
      case 'tree': return { stdin: `${model.values.length}\n${model.values.map(value => value === null ? 'null' : value).join(' ')}\n` };
      case 'directedGraph':
      case 'undirectedGraph':
        if (template.kind === 'directedGraph' || template.kind === 'undirectedGraph') {
          const rows = graphRows(model, template).map(row => (template.representation === 'adjacency' ? [row.length, ...row] : row).join(' '));
          return { stdin: [`${model.vertexCount} ${model.edges.length}`, ...rows, ''].join('\n') };
        }
    }
  }
  throw new Error('生成模型与表单模板不匹配。');
}

function legacyArrayTemplate(config: StressConfig, shrink = false): TemplateByKind['array'] {
  return { kind: 'array', minSize: shrink ? 1 : config.minLength, maxSize: config.maxLength,
    minValue: shrink ? -MAX_ABS_VALUE : config.minValue, maxValue: shrink ? MAX_ABS_VALUE : config.maxValue, allowNegative: true, order: 'any' };
}
function checkedTemplateInput(model: StressTemplateModel, template: StressTemplate, format: AnswerFormat): StressTemplateInput {
  const input = serializeModel(model, template, format);
  const content = typeof input.stdin === 'string' ? input.stdin : JSON.stringify(input.args);
  if (new TextEncoder().encode(content).length > STRESS_INPUT_BYTES) throw new Error('表单生成的单组输入超过 64 KiB。');
  return { input, model };
}
/** Round 1 is also used by the preview. Version-1 array configurations keep their original draw sequence. */
export function createStressTemplateGenerator(config: StressConfig, format: AnswerFormat): (round: number) => StressTemplateInput {
  if (config.generator?.kind === 'script') throw new Error('脚本生成器不能作为表单预览。');
  const template = config.generator?.template ?? legacyArrayTemplate(config);
  let drawLegacy = stressArrays(config), nextRound = 1;
  return round => {
    if (!integer(round, 1, config.rounds)) throw new Error('生成轮次无效。');
    if (config.generator) return checkedTemplateInput(generateModel(template, roundDraw(config.seed, round)), template, format);
    if (round < nextRound) {
      drawLegacy = stressArrays(config);
      nextRound = 1;
    }
    for (; nextRound < round; nextRound++) drawLegacy();
    nextRound++;
    return checkedTemplateInput({ kind: 'array', values: drawLegacy() }, template, format);
  };
}
export function previewStressTemplate(config: StressConfig, format: AnswerFormat, adapter?: ProblemAdapter): StressTemplateInput {
  const generator = config.generator ? validateStressGenerator(config.generator) : undefined;
  const reason = stressGeneratorSupportReason(generator, format, adapter);
  if (reason) throw new Error(reason);
  return createStressTemplateGenerator({ ...config, generator }, format)(1);
}

function ordered<T extends number | string>(values: readonly T[], order: StressValueOrder): boolean {
  if (order === 'any') return true;
  if (order === 'equal') return values.every(value => value === values[0]);
  if (order === 'unique') return new Set(values).size === values.length;
  return values.every((value, index) => index === 0 || values[index - 1] < value);
}
function legalNumbers(values: number[], template: NumericValues): boolean {
  return values.every(value => integer(value, lowerBound(template), template.maxValue)) && ordered(values, template.order);
}
function legalModel(model: StressTemplateModel, template: StressTemplate): boolean {
  switch (model.kind) {
    case 'array': return template.kind === 'array' && integer(model.values.length, template.minSize, template.maxSize) && legalNumbers(model.values, template);
    case 'matrix': {
      if (template.kind !== 'matrix' || !integer(model.values.length, template.minRows, template.maxRows)) return false;
      const columns = model.values[0].length;
      return integer(columns, template.minColumns, template.maxColumns) && model.values.every(row => row.length === columns) && legalNumbers(model.values.flat(), template);
    }
    case 'string': {
      if (template.kind !== 'string' || !integer(model.value.length, template.minSize, template.maxSize)) return false;
      const chars = [...model.value];
      return chars.every(char => template.alphabet.includes(char)) && ordered(chars, template.order);
    }
    case 'tree': {
      if (template.kind !== 'tree') return false;
      const values = model.values.filter(value => value !== null);
      if (!integer(values.length, template.minSize, template.maxSize) || !legalNumbers(values, template)) return false;
      try { validateValue(model.values, 'treenode'); } catch { return false; }
      return model.values.at(-1) !== null;
    }
    case 'directedGraph':
    case 'undirectedGraph': {
      if (template.kind !== model.kind || !integer(model.vertexCount, template.minSize, template.maxSize) || !integer(model.edges.length, template.minEdges, template.maxEdges)) return false;
      const seen = new Set<string>();
      for (const [from, to] of model.edges) {
        const key = `${from},${to}`;
        if (!integer(from, 0, model.vertexCount - 1) || !integer(to, 0, model.vertexCount - 1) || from === to ||
          (model.kind === 'undirectedGraph' && from > to) || seen.has(key)) return false;
        seen.add(key);
      }
      return true;
    }
  }
}

/** Tries the largest block first, then remaining aligned blocks and the tail at each size. */
function* deletedSegments<T>(items: T[], minimum: number): Iterable<T[]> {
  for (let length = items.length - minimum; length > 0; length = length === 1 ? 0 : Math.ceil(length / 2)) {
    const tail = items.length - length;
    for (let start = 0; start <= tail; start += length) yield [...items.slice(0, start), ...items.slice(start + length)];
    if (tail % length !== 0) yield items.slice(0, tail);
  }
}
function* smallerValues(values: number[], template: NumericValues): Iterable<number[]> {
  const target = Math.min(template.maxValue, Math.max(lowerBound(template), 0));
  for (let index = 0; index < values.length; index++) {
    const value = values[index];
    if (value === target) continue;
    let replacement = target;
    while (replacement !== value) {
      const candidate = template.order === 'equal' ? Array<number>(values.length).fill(replacement) : [...values];
      candidate[index] = replacement;
      if (legalNumbers(candidate, template)) yield candidate;
      const remaining = value - replacement;
      replacement += Math.sign(remaining) * Math.ceil(Math.abs(remaining) / 2);
    }
    if (template.order === 'equal') return;
  }
}
function* smallerModels(model: StressTemplateModel, template: StressTemplate): Iterable<StressTemplateModel> {
  switch (model.kind) {
    case 'array':
      if (template.kind === 'array') {
        for (const values of deletedSegments(model.values, template.minSize)) yield { kind: 'array', values };
        for (const values of smallerValues(model.values, template)) yield { kind: 'array', values };
      }
      break;
    case 'matrix':
      if (template.kind === 'matrix') {
        for (const values of deletedSegments(model.values, template.minRows)) yield { kind: 'matrix', values };
        const columns = model.values[0].length;
        for (const kept of deletedSegments(Array.from({ length: columns }, (_, index) => index), template.minColumns)) {
          yield { kind: 'matrix', values: model.values.map(row => kept.map(index => row[index])) };
        }
        for (const values of smallerValues(model.values.flat(), template)) {
          yield { kind: 'matrix', values: model.values.map((_, index) => values.slice(index * columns, (index + 1) * columns)) };
        }
      }
      break;
    case 'string':
      if (template.kind === 'string') for (const chars of deletedSegments([...model.value], template.minSize)) yield { kind: 'string', value: chars.join('') };
      break;
    case 'tree':
      if (template.kind === 'tree') {
        const nodes = treeNodes(model.values);
        const leaves = nodes.flatMap((node, index) => node.left === null && node.right === null ? [index] : []);
        const removable = Math.min(leaves.length, nodes.length - template.minSize);
        for (const kept of deletedSegments(leaves, leaves.length - removable)) {
          const remaining = new Set(kept);
          yield { kind: 'tree', values: treeSlots(nodes, new Set(leaves.filter(index => !remaining.has(index)))) };
        }
        for (const values of smallerValues(nodes.map(node => node.value), template)) {
          yield { kind: 'tree', values: treeSlots(nodes.map((node, index) => ({ ...node, value: values[index] }))) };
        }
      }
      break;
    case 'directedGraph':
    case 'undirectedGraph':
      if (template.kind === model.kind) {
        for (const edges of deletedSegments(model.edges, template.minEdges)) yield { ...model, edges };
        const vertices = Array.from({ length: model.vertexCount }, (_, index) => index);
        for (const kept of deletedSegments(vertices, template.minSize)) {
          const indexByVertex = new Map(kept.map((vertex, index) => [vertex, index]));
          const edges: Edge[] = [];
          for (const [from, to] of model.edges) {
            const source = indexByVertex.get(from), target = indexByVertex.get(to);
            if (source !== undefined && target !== undefined) edges.push([source, target]);
          }
          yield { kind: model.kind, vertexCount: kept.length, edges };
        }
      }
  }
}

/** Every candidate keeps the form constraints and carries its own serialization for exact replay. */
export function* shrinkStressTemplate(config: StressConfig, format: AnswerFormat, model: StressTemplateModel): Iterable<StressTemplateInput> {
  if (config.generator?.kind === 'script') return;
  const template = config.generator?.template ?? legacyArrayTemplate(config, true);
  if (!legalModel(model, template)) return;
  const seen = new Set<string>();
  for (const candidate of smallerModels(model, template)) {
    if (!legalModel(candidate, template)) continue;
    const key = JSON.stringify(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    yield checkedTemplateInput(candidate, template, format);
  }
}
