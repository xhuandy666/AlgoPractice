import { useEffect, useMemo, useRef, useState } from 'react';
import type { ProblemAdapter } from '../runner/types';
import type { AnswerFormat } from '../shared/answer-format';
import type { DesktopBridge } from '../shared/bridge';
import { STRESS_LIMITS, stressSupportReason, type StressConfig } from '../shared/stress';
import { defaultStressTemplate, previewStressTemplate, validateStressGenerator, type StressGenerator, type StressTemplate } from '../shared/stress-generator';
import { Editor } from './Editor';
import { errorText, formatValue } from './ui';

export const stressTemplateLabels = {
  array: '整数数组', matrix: '二维矩阵', string: '字符串', tree: '二叉树', directedGraph: '有向图', undirectedGraph: '无向图',
} satisfies Record<StressTemplate['kind'], string>;

export function stressGeneratorLabel(generator: StressGenerator | undefined) {
  return generator?.kind === 'script' ? `${generator.language === 'python' ? 'Python' : 'Node'} 脚本`
    : `${stressTemplateLabels[generator?.template.kind ?? 'array']}模板`;
}

export function defaultGenerator(config: StressConfig): StressGenerator {
  return config.generator ?? { kind: 'template', template: { ...defaultStressTemplate('array'), minSize: config.minLength, maxSize: config.maxLength,
    minValue: config.minValue, maxValue: config.maxValue } };
}

export function generatorIssue(generator: StressGenerator | undefined, format: AnswerFormat, adapter: ProblemAdapter | undefined) {
  try {
    if (generator) validateStressGenerator(generator);
    if (generator?.kind === 'script' && generator.language === 'node' && !generator.nodePath.trim()) return '请选择本机 Node 可执行文件。';
    if (generator?.kind === 'script' && format === 'function' && !generator.code.trim()) return '函数式生成器须输出 JSON 参数列表，请填写数据生成脚本。';
    return stressSupportReason(adapter, format, generator);
  } catch (error) { return errorText(error); }
}

export function StressNumber({ label, value, min, max, onChange, step = 1 }: {
  label: string; value: number; min: number; max?: number; onChange: (value: number) => void; step?: number | 'any';
}) {
  const invalid = !Number.isFinite(value) || value < min || (max !== undefined && value > max) || (step === 1 && !Number.isInteger(value));
  return <label className="stress-number"><span>{label}</span>
    <input aria-label={label} type="number" min={min} max={max} step={step} value={Number.isFinite(value) ? value : ''} aria-invalid={invalid || undefined}
      onChange={event => onChange(event.currentTarget.valueAsNumber)} />
  </label>;
}

function TemplateFields({ value, onChange }: { value: StressTemplate; onChange: (value: StressTemplate) => void }) {
  const size = (minSize: number, maxSize: number, label: string, onSize: (min: number, max: number) => void) => <>
    <StressNumber label={`最小${label}`} value={minSize} min={0} max={STRESS_LIMITS.maxLength} onChange={min => onSize(min, maxSize)} />
    <StressNumber label={`最大${label}`} value={maxSize} min={0} max={STRESS_LIMITS.maxLength} onChange={max => onSize(minSize, max)} />
  </>;
  if (value.kind === 'directedGraph' || value.kind === 'undirectedGraph') return <>
    {size(value.minSize, value.maxSize, '顶点数', (minSize, maxSize) => onChange({ ...value, minSize, maxSize }))}
    <StressNumber label="最小边数" value={value.minEdges} min={0} max={512} onChange={minEdges => onChange({ ...value, minEdges })} />
    <StressNumber label="最大边数" value={value.maxEdges} min={0} max={512} onChange={maxEdges => onChange({ ...value, maxEdges })} />
    <label><span>图输入结构</span><select value={value.representation} onChange={event => {
      const representation = event.currentTarget.value;
      if (representation === 'edges' || representation === 'adjacency') onChange({ ...value, representation });
    }}><option value="edges">边表</option><option value="adjacency">邻接表</option></select></label>
    <label><span>顶点起始编号</span><select value={value.vertexBase} onChange={event => onChange({ ...value, vertexBase: event.currentTarget.value === '1' ? 1 : 0 })}>
      <option value={0}>从 0 开始</option><option value={1}>从 1 开始</option>
    </select></label>
  </>;
  const order = <label><span>{value.kind === 'string' ? '字符约束' : '元素约束'}</span><select value={value.order} onChange={event => {
    const order = event.currentTarget.value;
    if (order === 'any' || order === 'unique' || order === 'equal' || order === 'ascending') onChange({ ...value, order });
  }}><option value="any">允许重复</option><option value="unique">互不重复</option><option value="equal">全相等</option><option value="ascending">严格升序</option></select></label>;
  if (value.kind === 'string') return <>
    {size(value.minSize, value.maxSize, '长度', (minSize, maxSize) => onChange({ ...value, minSize, maxSize }))}
    <label><span>候选字符</span><input value={value.alphabet} spellCheck={false} onChange={event => onChange({ ...value, alphabet: event.currentTarget.value })} /></label>{order}
  </>;
  return <>
    {value.kind === 'matrix' ? <>
      <StressNumber label="最少行数" value={value.minRows} min={1} max={STRESS_LIMITS.maxLength} onChange={minRows => onChange({ ...value, minRows })} />
      <StressNumber label="最多行数" value={value.maxRows} min={1} max={STRESS_LIMITS.maxLength} onChange={maxRows => onChange({ ...value, maxRows })} />
      <StressNumber label="最少列数" value={value.minColumns} min={1} max={STRESS_LIMITS.maxLength} onChange={minColumns => onChange({ ...value, minColumns })} />
      <StressNumber label="最多列数" value={value.maxColumns} min={1} max={STRESS_LIMITS.maxLength} onChange={maxColumns => onChange({ ...value, maxColumns })} />
    </> : size(value.minSize, value.maxSize, value.kind === 'tree' ? '非空节点数' : '长度', (minSize, maxSize) => onChange({ ...value, minSize, maxSize }))}
    <StressNumber label="最小整数" value={value.minValue} min={-STRESS_LIMITS.maxAbsValue} max={STRESS_LIMITS.maxAbsValue} onChange={minValue => onChange({ ...value, minValue })} />
    <StressNumber label="最大整数" value={value.maxValue} min={-STRESS_LIMITS.maxAbsValue} max={STRESS_LIMITS.maxAbsValue} onChange={maxValue => onChange({ ...value, maxValue })} />
    <label className="stress-checkbox"><input type="checkbox" checked={value.allowNegative} onChange={event => onChange({ ...value, allowNegative: event.currentTarget.checked })} /><span>允许负数</span></label>
    {order}
  </>;
}

function scriptExample(language: 'python' | 'node', format: AnswerFormat) {
  if (language === 'python') return format === 'acm'
    ? 'import sys\n\nseed, round_number = map(int, sys.argv[1:3])\nprint((seed + round_number) % 19 - 9)\n'
    : 'import json\nimport sys\n\nseed, round_number = map(int, sys.argv[1:3])\nprint(json.dumps([[(seed + round_number) % 19 - 9]]))\n';
  return format === 'acm'
    ? 'const [seed, roundNumber] = process.argv.slice(2).map(Number);\nconsole.log((seed + roundNumber) % 19 - 9);\n'
    : 'const [seed, roundNumber] = process.argv.slice(2).map(Number);\nconsole.log(JSON.stringify([[(seed + roundNumber) % 19 - 9]]));\n';
}

function inputDescription(template: StressTemplate, answerFormat: AnswerFormat) {
  const graph = template.kind === 'directedGraph' || template.kind === 'undirectedGraph' ? template : null;
  if (answerFormat === 'function') return graph
    ? `参数依次为顶点数和${graph.representation === 'edges' ? '边表' : '邻接表'}，顶点从 ${graph.vertexBase} 编号。`
    : '预览按函数参数顺序显示完整的 JSON 参数列表。';
  if (graph) return `首行为顶点数和边数，顶点从 ${graph.vertexBase} 编号。${graph.representation === 'edges' ? '其后每条边一行，写起点和终点。' : '其后每个顶点一行，先写度数，再写邻居编号。'}`;
  if (template.kind === 'matrix') return '首行为行数和列数，其后每行一组矩阵元素。';
  if (template.kind === 'tree') return '首行为层序槽位数，第二行为层序值，缺位写 null。';
  if (template.kind === 'string') return '首行为字符数，第二行为字符串。';
  return '首行为数组长度，第二行为以空格分隔的整数。';
}

export function StressGeneratorSettings({ api, config, generator, answerFormat, adapter, issue, hidePreview, disabled, aiDisabled, onChange, onGenerateScript }: {
  api: DesktopBridge; config: StressConfig; generator: StressGenerator | undefined; answerFormat: AnswerFormat; adapter?: ProblemAdapter;
  issue: string | null; hidePreview: boolean; disabled: boolean; aiDisabled: boolean;
  onChange: (generator: StressGenerator) => void; onGenerateScript: (language: 'python' | 'node', nodePath: string) => void;
}) {
  const [nodeError, setNodeError] = useState('');
  const [picking, setPicking] = useState(false);
  const value = useMemo(() => generator ?? defaultGenerator(config), [config, generator]);
  const currentValue = useRef(value);
  const [drafts] = useState(() => new Map<string, StressGenerator>());
  const mode = value.kind === 'template' ? value.template.kind : value.language;
  useEffect(() => { currentValue.current = value; drafts.set(mode, value); }, [drafts, mode, value]);
  function pick(next: string) {
    drafts.set(mode, value);
    const previous = drafts.get(next);
    if (previous) { onChange(previous); return; }
    if (next === 'python') onChange({ kind: 'script', language: next, code: scriptExample(next, answerFormat) });
    else if (next === 'node') onChange({ kind: 'script', language: next, code: scriptExample(next, answerFormat), nodePath: '' });
    else {
      const templateKind = Object.keys(stressTemplateLabels).find((kind): kind is StressTemplate['kind'] => kind === next && Object.hasOwn(stressTemplateLabels, kind));
      if (templateKind) onChange({ kind: 'template', template: defaultStressTemplate(templateKind) });
    }
  }
  let preview: string | undefined;
  let previewError = '';
  if (value.kind === 'template' && !issue && !hidePreview) {
    try {
      const { input } = previewStressTemplate({ ...config, generator }, answerFormat, adapter);
      preview = typeof input.stdin === 'string' ? input.stdin : formatValue(input.args);
    } catch (error) { previewError = errorText(error); }
  }
  async function selectNode() {
    if (value.kind !== 'script' || value.language !== 'node' || disabled || picking) return;
    setPicking(true); setNodeError('');
    try {
      const nodePath = await api.selectStressNode();
      if (nodePath && currentValue.current === value) onChange({ ...value, nodePath });
    } catch (error) { setNodeError(errorText(error)); }
    finally { setPicking(false); }
  }
  return <>
    <fieldset className="stress-settings" disabled={disabled || picking}>
      <label><span>数据生成器</span><select value={mode} onChange={event => { setNodeError(''); pick(event.currentTarget.value); }}>
        <optgroup label="表单模板">{Object.entries(stressTemplateLabels).map(([kind, label]) => <option key={kind} value={kind}>{label}</option>)}</optgroup>
        <optgroup label="脚本"><option value="python">Python 脚本</option><option value="node">Node 脚本</option></optgroup>
      </select></label>
      {value.kind === 'template' && <TemplateFields value={value.template} onChange={template => onChange({ kind: 'template', template })} />}
    </fieldset>
    <button type="button" className="button stress-ai-generator" disabled={disabled || aiDisabled || picking} onClick={() => {
      const node = mode === 'node' ? value : drafts.get('node');
      onGenerateScript(mode === 'node' ? 'node' : 'python', node?.kind === 'script' && node.language === 'node' ? node.nodePath : '');
    }}>按题面生成数据脚本</button>
    {value.kind === 'script' ? <div className="stress-script">
      <p className="stress-note">{value.language === 'python' ? '用 sys.argv[1:3]' : '用 process.argv.slice(2, 4)'} 读取种子和轮次（从 1 开始）。{answerFormat === 'acm'
        ? '每轮向 stdout 写一组原样传入的标准输入，可以为空。'
        : '每轮向 stdout 写一个按签名顺序排列的 JSON 参数列表，宽整数可用十进制字符串。'} 脚本反例支持原样复测。</p>
      {value.language === 'node' && <div className="stress-node">
        <button type="button" className="button" disabled={disabled || picking} onClick={() => { void selectNode(); }}>{picking ? '正在选择…' : '选择本机 Node 可执行文件'}</button>
        <output aria-label="已选择的 Node 可执行文件">{value.nodePath || '尚未选择 Node'}</output>
        {nodeError && <p role="alert" className="error-text">{nodeError}</p>}
      </div>}
      <div className="stress-editor"><Editor code={value.code} language={value.language === 'node' ? 'javascript' : 'python'} readOnly={disabled || picking}
        label="数据生成脚本代码" onChange={code => onChange({ ...value, code })} /></div>
    </div> : <>
      <p className="stress-note">{inputDescription(value.template, answerFormat)}</p>
      {preview !== undefined && <div className="stress-template-preview"><h4>首轮实际输入预览</h4>
        <pre aria-label="首轮实际输入预览">{preview || '（空输入）'}</pre>
      </div>}
    </>}
    {(issue || previewError) && <p className="error-text" role="alert">{issue || previewError}</p>}
  </>;
}
