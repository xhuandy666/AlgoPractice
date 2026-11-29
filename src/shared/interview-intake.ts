import { INTAKE_EXTRACT_FIELDS } from './authoring-ai.ts';
export { INTAKE_EXTRACT_FIELDS } from './authoring-ai.ts';
import type { Adapter, RunResult, TestCase, ValueType } from '../runner/types.ts';
import { containsValueType, observedType, supportsAdapter } from '../runner/values.ts';
import { ACM_STARTERS, ACM_CASE_LIMIT, ACM_TEST_BYTES_LIMIT, validateAcmTestConfig, type AnswerFormat } from './answer-format.ts';
import { parseLosslessJSON } from '../source/json.ts';
import { parseSelfTestInput } from './self-test.ts';
import { LANGUAGES, type Language } from './languages.ts';
import type { ProblemContent } from './library.ts';
import { assertProblemImageDimensions, assertProblemImageSetPixels, MAX_PROBLEM_IMAGE_BYTES, MAX_PROBLEM_IMAGE_SIDE } from './intake-image-limits.ts';
import type { ExtractField, IntakeExtraction } from './authoring-ai.ts';

export interface IntakeImage { hash: string; width: number; height: number; bytes: number }
export interface IntakeSignature { method: string; params: string; returns: string; observation: string; confirmed: boolean }
export interface IntakeSample {
  input: string; hasInput: boolean; expected: string; hasExpected: boolean;
  expectedReview?: { origin: 'quoted' | 'inferred'; status: 'pending' | 'confirmed' };
}
export interface IntakeAiReview { lowConfidence: ExtractField[]; missing: ExtractField[] }
type IntakeExtractionDetails = { sourceText?: string; inputFormat?: string; outputFormat?: string; aiReview?: IntakeAiReview };
export type IntakeList = { kind: 'none' } | { kind: 'existing'; id: string } | { kind: 'new'; title: string };
export interface IntakeFields extends IntakeExtractionDetails {
  title: string; sourceLabel: string; importDate: string; difficulty: string; tags: string[];
  markdown: string; constraints: string; mode: AnswerFormat; signature: IntakeSignature;
  samples: IntakeSample[]; images: IntakeImage[]; list: IntakeList;
}
export interface IntakeContentDetails extends IntakeExtractionDetails {
  sourceLabel: string; importDate: string; images: IntakeImage[]; signature: IntakeSignature; samples: IntakeSample[];
}
export interface IntakeDraft { id: string; problemId: string; baseVersion: string | null; revision: number; fields: IntakeFields }
export type IntakeRunEvidence = {kind:'samples';expectedPassed:number} | {kind:'manual';casesCompleted:number};

export function intakeImageUrl(problemId: string, hash: string, draftId?: string) {
  return 'algopractice://app/intake-images/' + encodeURIComponent(problemId) + '/' + encodeURIComponent(hash) + '.png'
    + (draftId ? '?draft=' + encodeURIComponent(draftId) : '');
}
function extractionDetails(value: IntakeExtractionDetails | undefined): IntakeExtractionDetails {
  return {
    ...(value?.sourceText !== undefined && { sourceText: value.sourceText }),
    ...(value?.inputFormat !== undefined && { inputFormat: value.inputFormat }),
    ...(value?.outputFormat !== undefined && { outputFormat: value.outputFormat }),
    ...(value?.aiReview && { aiReview: structuredClone(value.aiReview) }),
  };
}
export function createIntakeFields(content?: ProblemContent): IntakeFields {
  const now = new Date();
  const today = [now.getFullYear(), String(now.getMonth()+1).padStart(2,'0'), String(now.getDate()).padStart(2,'0')].join('-');
  return {
    title: content?.title ?? '', sourceLabel: content?.intake?.sourceLabel ?? '', importDate: content?.intake?.importDate ?? today,
    difficulty: content?.difficulty ?? '未标注', tags: [...(content?.tags ?? [])], markdown: content?.description ?? '',
    constraints: content?.constraints.join('\n') ?? '', mode:content?.mode ?? 'acm',
    signature: structuredClone(content?.intake?.signature ?? { method:'solve', params:'', returns:'', observation:'return', confirmed:false }),
    samples: structuredClone(content?.intake?.samples ?? []), images: structuredClone(content?.intake?.images ?? []), list:{kind:'none'},
    ...extractionDetails(content?.intake),
  };
}
const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
function str(v: unknown, limit: number) {
  if (typeof v !== 'string' || v.length > limit) throw new Error('面经字段类型或长度无效。');
  return v;
}
function flag(v: unknown) {
  if (typeof v !== 'boolean') throw new Error('面经确认标记无效。');
  return v;
}
function size(v: unknown, max: number) {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1 || v > max) throw new Error('截图尺寸或大小无效。');
  return v;
}
function reviewFields(value: unknown): ExtractField[] {
  if (!Array.isArray(value) || value.length > INTAKE_EXTRACT_FIELDS.length) throw new Error('AI 提取核对标记无效。');
  const fields = INTAKE_EXTRACT_FIELDS.filter(field => value.includes(field));
  if (fields.length !== value.length) throw new Error('AI 提取核对标记无效。');
  return fields;
}
function expectedReview(value: unknown): IntakeSample['expectedReview'] {
  if (value === undefined) return undefined;
  if (!record(value)) throw new Error('AI 样例核对标记无效。');
  const { origin, status } = value;
  if ((origin !== 'quoted' && origin !== 'inferred') || (status !== 'pending' && status !== 'confirmed')) throw new Error('AI 样例核对标记无效。');
  return { origin, status };
}
/** Accept unfinished user input for autosave. Publishing applies the content rules separately. */
export function validateIntakeFields(v: unknown): IntakeFields {
  if (!record(v) || !record(v.signature) || !record(v.list) || !Array.isArray(v.tags) || v.tags.length > 50
      || !Array.isArray(v.images) || v.images.length > 3 || !Array.isArray(v.samples) || v.samples.length > ACM_CASE_LIMIT
      || (v.mode !== 'acm' && v.mode !== 'function')) throw new Error('面经草稿结构无效，最多 3 张截图、50 组样例。');
  const sig=v.signature, target=v.list;
  let list: IntakeList;
  switch(target.kind) {
    case 'none': list={kind:'none'}; break;
    case 'existing': list={kind:'existing',id:str(target.id,512)}; break;
    case 'new': list={kind:'new',title:str(target.title,200)}; break;
    default: throw new Error('请选择有效的题单。');
  }
  const images = v.images.map((image:unknown) => {
    if (!record(image) || typeof image.hash !== 'string' || !/^[a-f0-9]{64}$/.test(image.hash)) throw new Error('截图标识无效。');
    const width = size(image.width, MAX_PROBLEM_IMAGE_SIDE), height = size(image.height, MAX_PROBLEM_IMAGE_SIDE);
    assertProblemImageDimensions(width, height);
    return {hash:image.hash,width,height,bytes:size(image.bytes,MAX_PROBLEM_IMAGE_BYTES)};
  });
  assertProblemImageSetPixels(images);
  const samples = v.samples.map((sample:unknown): IntakeSample => {
    if (!record(sample)) throw new Error('样例无效。');
    const hasExpected = flag(sample.hasExpected);
    const review = expectedReview(sample.expectedReview);
    return {
      input: str(sample.input, ACM_TEST_BYTES_LIMIT), hasInput: flag(sample.hasInput), expected: str(sample.expected, ACM_TEST_BYTES_LIMIT),
      hasExpected: hasExpected && review?.status !== 'pending',
      ...(review && { expectedReview: review }),
    };
  });
  const encoder = new TextEncoder();
  if (samples.reduce((sum,s)=>sum+encoder.encode(s.input).length+encoder.encode(s.expected).length,0)>ACM_TEST_BYTES_LIMIT)
    throw new Error('样例输入与期望输出合计最多 1 MiB。');
  const { aiReview } = v;
  if (aiReview !== undefined && !record(aiReview)) throw new Error('AI 提取核对标记无效。');
  return {title:str(v.title,200),sourceLabel:str(v.sourceLabel,500),importDate:str(v.importDate,10),difficulty:str(v.difficulty,32),
    tags:v.tags.map(tag=>str(tag,64)),markdown:str(v.markdown,262144),constraints:str(v.constraints,16384),mode:v.mode,list,images,samples,
    signature:{method:str(sig.method,80),params:str(sig.params,1200),returns:str(sig.returns,100),observation:str(sig.observation,16),confirmed:flag(sig.confirmed)},
    ...(v.sourceText !== undefined && { sourceText: str(v.sourceText, 262144) }),
    ...(v.inputFormat !== undefined && { inputFormat: str(v.inputFormat, 16384) }),
    ...(v.outputFormat !== undefined && { outputFormat: str(v.outputFormat, 16384) }),
    ...(aiReview && { aiReview: { lowConfidence: reviewFields(aiReview.lowConfidence), missing: reviewFields(aiReview.missing) } }),
  };
}

export function applyIntakeExtraction(fields: IntakeFields, extraction: IntakeExtraction): IntakeFields {
  const { samples, lowConfidence, missing, ...suggested } = extraction;
  const newSamples: IntakeSample[] = (samples ?? []).map(sample => ({
    input: sample.input ?? '', hasInput: false, expected: sample.expected ?? '', hasExpected: false,
    ...(sample.expected !== undefined && sample.expectedSource !== 'missing' && {
      expectedReview: { origin: sample.expectedSource, status: 'pending' },
    }),
  }));
  if (fields.samples.length + newSamples.length > ACM_CASE_LIMIT) throw new Error('合并后的样例超过 50 组，请先移除多余的本机样例。');
  const changingMode = suggested.mode !== undefined && suggested.mode !== fields.mode;
  const originalSamples = changingMode ? fields.samples.map(sample => {
    if (!sample.expectedReview) return sample;
    return { ...sample, hasExpected: false, expectedReview: { origin: sample.expectedReview.origin, status: 'pending' } satisfies IntakeSample['expectedReview'] };
  }) : fields.samples;
  return validateIntakeFields({
    ...fields, ...suggested, samples: [...originalSamples, ...newSamples],
    ...(changingMode && { signature: { ...fields.signature, confirmed: false } }),
    ...(fields.sourceText === undefined && suggested.markdown !== undefined && suggested.markdown !== fields.markdown
      && { sourceText: fields.markdown }),
    aiReview: { lowConfidence, missing },
  });
}
const typeNames = ['int','int64','bigint','float','boolean','string','char','listnode','treenode'] as const;
function valueType(s: string): ValueType {
  const text = s.trim();
  const match = /^([a-z0-9]+)((?:\[\]){0,8})$/.exec(text);
  const base = typeNames.find(type=>type===match?.[1]);
  if (!match || !base) throw new Error('请输入支持的签名类型，如 int、string 或 int[]。');
  let result: ValueType = base;
  for (let i=0;i<match[2].length;i+=2) result={array:result};
  return result;
}
// One confirmed name is used verbatim in every language's own driver. Go predeclared names are also
// used by the generated main package, and Java's inherited Object methods have fixed signatures.
const reservedMethods = new Set((
  'False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield ' +
  'abstract boolean byte case catch char const default do double enum extends final float goto implements instanceof int interface long native new package private protected public short static strictfp super switch synchronized this throw throws transient void volatile _ true false null record sealed permits var ' +
  'alignas alignof and_eq asm auto bitand bitor bool char8_t char16_t char32_t compl concept consteval constexpr constinit const_cast co_await co_return co_yield decltype delete dynamic_cast explicit export extern friend inline mutable namespace noexcept not_eq nullptr operator or_eq register reinterpret_cast requires signed sizeof static_assert static_cast struct template thread_local typedef typeid typename union unsigned using virtual wchar_t xor xor_eq ' +
  'chan defer fallthrough func go map range select type uint uintptr string rune error complex64 complex128 float32 float64 int8 int16 int32 int64 uint8 uint16 uint32 uint64 any comparable iota nil append cap clear close complex copy imag len make max min panic print println real recover ' +
  'self main init Solution getClass hashCode equals clone toString notify notifyAll wait finalize'
).trim().split(/\s+/));
function intakeAdapter(signature: IntakeSignature): Adapter {
  if (!signature.confirmed) throw new Error('函数签名待确认；确认前仅保存题面。');
  const method=signature.method.trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(method) || reservedMethods.has(method) || method.startsWith('__'))
    throw new Error('函数名必须是可用于四种语言的标识符。');
  const params = signature.params.trim() ? signature.params.split(/[,，]/).map(valueType) : [];
  if (params.length > 20) throw new Error('函数签名最多支持 20 个参数。');
  const returns = signature.returns.trim()==='void' ? 'void' : valueType(signature.returns);
  const adapter:Adapter={method,params,returns};
  if (signature.observation !== 'return') {
    const index=Number(signature.observation)-1;
    if (!/^[1-9]\d*$/.test(signature.observation) || index >= params.length || typeof params[index]==='string')
      throw new Error('请确认要观察的数组参数编号，从 1 开始。');
    adapter.inPlaceArg=index;
  }
  if (returns==='void' && adapter.inPlaceArg===undefined) throw new Error('void 函数须选择要观察的原地数组参数。');
  return adapter;
}
const typeSpelling = {
  java:{int:'int',int64:'long',bigint:'java.math.BigInteger',float:'double',boolean:'boolean',string:'String',char:'char',listnode:'ListNode',treenode:'TreeNode'},
  go:{int:'int',int64:'int64',bigint:'*big.Int',float:'float64',boolean:'bool',string:'string',char:'byte',listnode:'*ListNode',treenode:'*TreeNode'},
  cpp:{int:'int',int64:'long long',bigint:'',float:'double',boolean:'bool',string:'std::string',char:'char',listnode:'ListNode*',treenode:'TreeNode*'}
};
function spelling(language: keyof typeof typeSpelling, type: ValueType | 'void'): string {
  if (type==='void') return language==='go' ? '' : 'void';
  if (typeof type==='string') return typeSpelling[language][type];
  const inner=spelling(language,'array' in type ? type.array : type.list);
  if (language==='go') return '[]'+inner;
  return language==='java' ? inner+'[]' : 'std::vector<'+inner+'>';
}
function starter(language: Language, adapter: Adapter): string {
  const names=adapter.params.map((_,i)=>'arg'+(i+1));
  if (language==='python') return 'class Solution:\n    def '+adapter.method+'('+['self',...names].join(', ')+'):\n        raise NotImplementedError()\n';
  const params=adapter.params.map((type,i)=>{
    const name=names[i], declared=spelling(language,type);
    if (language==='go') return name+' '+declared;
    return declared+(language==='cpp' && typeof type !== 'string' ? '& ' : ' ')+name;
  }).join(', ');
  const ret=spelling(language,adapter.returns);
  if (language==='go') {
    const needsBigInt=[...adapter.params,adapter.returns].some(type=>containsValueType(type,'bigint'));
    return (needsBigInt ? 'import "math/big"\n\n' : '')+'func '+adapter.method+'('+params+') '+ret+' {\n    panic("TODO")\n}\n';
  }
  if (language==='java') return 'class Solution {\n    public '+ret+' '+adapter.method+'('+params+') {\n        throw new UnsupportedOperationException();\n    }\n}\n';
  return 'class Solution {\npublic:\n    '+ret+' '+adapter.method+'('+params+') {\n        throw "TODO";\n    }\n};\n';
}
export function previewIntake(fields: IntakeFields, problemId: string) {
  const issues:string[]=[], sampleIssues:string[]=[], blockers:string[]=[];
  const {mode,images,signature,samples}=fields;
  let adapter:Adapter|undefined;
  if (mode==='function') {
    try { adapter=intakeAdapter(signature); } catch (error) { issues.push(error instanceof Error ? error.message : '函数签名待核对。'); }
  }
  if (!fields.title.trim()) blockers.push('请补充题目标题。');
  if (!fields.markdown.trim() && !images.length) blockers.push('请录入题面文字或至少一张截图。');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fields.importDate) || !Number.isFinite(Date.parse(fields.importDate))
      || new Date(fields.importDate).toISOString().slice(0,10)!==fields.importDate) blockers.push('请填写有效的导入日期。');
  if (fields.list.kind==='new' && !fields.list.title.trim()) blockers.push('请填写新题单名称。');
  if (!fields.constraints.trim()) issues.push('数据范围待补充。');
  const cases:TestCase[]=[];
  for (const [i,s] of samples.entries()) {
    const label='样例 '+(i+1)+'：';
    const reviewPending = s.expectedReview?.status === 'pending';
    const hasExpected = s.hasExpected && !reviewPending;
    if (reviewPending) sampleIssues.push(label + (s.expectedReview?.origin === 'inferred' ? 'AI 推测' : 'AI 摘录') + '的期望输出待人工核对。');
    if (!s.hasInput) { sampleIssues.push(label+(s.input ? '输入待核对' : '输入待补充')+'，本组尚未参与运行。'); continue; }
    if (!reviewPending && !hasExpected) sampleIssues.push(label+'缺少期望输出，本组只展示运行结果。');
    if (mode==='acm') cases.push({stdin:s.input,...(hasExpected && {expected:s.expected})});
    else if (adapter) {
      try {
        const input=parseLosslessJSON(s.input);
        if (!Array.isArray(input) || input.length !== adapter.params.length) throw new Error('输入须为包含全部参数的 JSON 数组，参数数目须与签名一致。');
        const args=parseSelfTestInput(input.map(value=>JSON.stringify(value)).join('\n'),adapter);
        const expected=hasExpected ? parseSelfTestInput(s.expected,{method:'expected',params:[observedType(adapter)],returns:'int'})[0] : undefined;
        cases.push({args,...(hasExpected && {expected})});
      } catch(error) { const message=label+(error instanceof Error?error.message:'格式无效'); sampleIssues.push(message);blockers.push(message); }
    } else sampleIssues.push(label+'待确认函数签名后校验。');
  }
  if (mode==='acm' && cases.length) {
    try { validateAcmTestConfig({version:1,compare:'normalized',cases}); } catch(error) { blockers.push(error instanceof Error?error.message:'样例无效'); }
  }
  if (!cases.length) issues.push('尚无可执行的题面样例。');
  const templates:ProblemContent['starter']=mode==='acm'?{...ACM_STARTERS}:{};
  if (adapter) for (const language of LANGUAGES) if (supportsAdapter(language,adapter)) templates[language]=starter(language,adapter);
  const content:ProblemContent={id:problemId,source:'custom_interview',title:fields.title.trim(),description:fields.markdown,descriptionFormat:'markdown',
    mode,difficulty:fields.difficulty,tags:[...new Set(fields.tags.map(tag=>tag.trim()).filter(Boolean))],
    constraints:fields.constraints.split(/\r?\n/).map(s=>s.trim()).filter(Boolean),cases,starter:templates,...(adapter && {adapter}),
    intake:{sourceLabel:fields.sourceLabel.trim(),importDate:fields.importDate,images,signature,samples,...extractionDetails(fields)},
    ...(mode==='function'&&!adapter ? {supportReason:'函数签名尚待确认，可先阅读题面或使用 ACM。'} : {})};
  return {content,issues:[...blockers,...issues],sampleIssues,canConfirm:blockers.length===0};
}
/** Only unchanged local interview samples qualify; supplementary/self/stress runs have separate evidence. */
export function intakeSamplePassCount(content: ProblemContent, result:{status:string;caseResults:readonly {index:number;status:string}[]}) {
  if (content.source!=='custom_interview' || !['passed','completed'].includes(result.status) || result.caseResults.length!==content.cases.length) return 0;
  let passed=0;
  for (const [i,s] of content.cases.entries()) {
    const row=result.caseResults[i], expected=Object.hasOwn(s,'expected');
    if (row.index!==i || row.status!==(expected?'passed':'completed')) return 0;
    if (expected) passed++;
  }
  return passed;
}
export function classifyIntakeRun(content:ProblemContent, format:AnswerFormat, unmodified:boolean, result:RunResult) {
  return result.status==='completed' && unmodified && format===content.mode && intakeSamplePassCount(content,result)>0 ? {...result,status:'passed' as const} : result;
}
