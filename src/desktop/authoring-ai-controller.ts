import type { AuthoringAiPreview, AuthoringAiResult, AuthoringRequest } from '../shared/authoring-ai.ts';
import { assertAnswerFormat, resolvePracticeSpec } from '../shared/answer-format.ts';
import type { IntakeImage } from '../shared/interview-intake.ts';
import { isLanguage } from '../shared/languages.ts';
import { getStressInput, defaultStressConfig } from '../shared/stress.ts';
import { previewStressTemplate } from '../shared/stress-generator.ts';
import { supportsAdapter } from '../runner/values.ts';
import type { PracticeStore } from '../storage/practice-store.ts';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
function id(value:unknown) {
  if (typeof value!=='string' || !value || value.length>512 || value.includes('\0')) throw new Error('请求标识无效。');
  return value;
}
function requestId(value:unknown) {
  if (typeof value!=='string' || !uuid.test(value)) throw new Error('AI 请求标识无效，请重新预览。');
  return value;
}
function parseRequest(value:unknown):AuthoringRequest {
  if (!value || typeof value!=='object' || !('kind' in value) || !('requestId' in value)) throw new Error('AI 操作无效。');
  const key=requestId(value.requestId);
  if (value.kind==='extract') {
    if (!('revision' in value) || typeof value.revision!=='number' || !Number.isSafeInteger(value.revision) || value.revision<0
        || !('draftId' in value) || !('includeText' in value) || typeof value.includeText!=='boolean'
        || !('imageHashes' in value) || !Array.isArray(value.imageHashes) || value.imageHashes.length>3
        || !value.imageHashes.every((hash: unknown)=>typeof hash==='string' && /^[a-f0-9]{64}$/.test(hash))) throw new Error('提取素材选择无效。');
    return {kind:'extract',requestId:key,draftId:requestId(value.draftId),revision:value.revision,includeText:value.includeText,imageHashes:[...value.imageHashes]};
  }
  if (!('problemId' in value) || !('problemVersion' in value) || !('answerFormat' in value)) throw new Error('请在当前题目中重新预览。');
  assertAnswerFormat(value.answerFormat);
  const scope={requestId:key,problemId:id(value.problemId),problemVersion:id(value.problemVersion),answerFormat:value.answerFormat};
  if (value.kind==='reference' && 'language' in value && isLanguage(value.language)) return {...scope,kind:'reference',language:value.language};
  if (value.kind==='generator' && 'language' in value && (value.language==='python' || value.language==='node')) return {...scope,kind:'generator',language:value.language};
  if (value.kind==='diagnose' && 'counterexampleId' in value && 'useReduced' in value && typeof value.useReduced==='boolean') {
    return {...scope,kind:'diagnose',counterexampleId:id(value.counterexampleId),useReduced:value.useReduced};
  }
  throw new Error('请选择受支持的 AI 操作和语言。');
}
type Materials = {text:string; images:IntakeImage[]};
export function authoringMaterials(db:PracticeStore, req:AuthoringRequest):Materials {
  if (req.kind==='extract') {
    const draft=db.getIntakeDraft(req.draftId);
    if (!draft || draft.revision!==req.revision) throw new Error('速录草稿已变化，请重新预览。');
    const available=[...draft.fields.images];
    const images=req.imageHashes.map(hash=>{
      const pos=available.findIndex(i=>i.hash===hash);
      if (pos<0) throw new Error('所选图片不在当前草稿中。');
      return available.splice(pos,1)[0];
    });
    const source=draft.fields.sourceText ?? draft.fields.markdown;
    if (!(req.includeText && source.trim()) && !images.length) throw new Error('请先选择要发送的原文或截图。');
    return {text:req.includeText ? source : '请提取所选截图中的题目。',images};
  }
  const problem=db.getProblem(req.problemId,req.problemVersion);
  if (!problem) throw new Error('无法找到该版本的题面。');
  if (req.kind==='diagnose') {
    const item=db.getStressCounterexampleById(req.problemId,req.answerFormat,req.counterexampleId);
    if (!item || item.snapshot.problemVersion!==req.problemVersion) throw new Error('此反例已变化，请重新选择。');
    const {snapshot}=item, reduced=req.useReduced ? item.reduction : undefined;
    if (req.useReduced && !reduced) throw new Error('此反例尚未保存缩减结果。');
    return {images:[],text:JSON.stringify({title:problem.content.title,problemVersion:problem.version,answerFormat:req.answerFormat,
      method:snapshot.adapter, compare:snapshot.config.comparison ?? snapshot.adapter?.compare ?? snapshot.acmCompare ?? 'exact',
      counterexampleId:item.runId, selectedInput:reduced?'reduced':'original',round:item.round,kind:item.kind,
      input:reduced?.input ?? getStressInput(item),candidate:{language:snapshot.candidateLanguage,code:snapshot.candidateCode,observation:reduced?.candidate ?? item.candidate},
      reference:{language:snapshot.config.oracleLanguage,code:snapshot.config.oracleCode,observation:reduced?.oracle ?? item.oracle}},null,2)};
  }
  const spec=resolvePracticeSpec(problem.content,problem.version,req.answerFormat);
  const content=spec.content;
  if (req.answerFormat==='function' && (!content.adapter || content.adapter.kind==='design')) throw new Error('此题需要普通函数签名，或可切换到 ACM。');
  if (req.kind==='reference' && content.adapter && !supportsAdapter(req.language,content.adapter)) throw new Error('所选参考解语言不支持此函数签名。');
  const cfg=db.getStressState(req.problemId,req.answerFormat,req.problemVersion).config?.config ?? defaultStressConfig();
  // Show the actual template serialization; never include local executable paths or an unrelated editor's code.
  let templateExample;
  if (cfg.generator?.kind!=='script') {
    try { templateExample=previewStressTemplate(cfg,req.answerFormat,content.adapter).input; } catch { /* New scripts may target a different signature. */ }
  }
  const io=req.answerFormat==='function'?'stdout 为一个 JSON 参数列表；int64/bigint 保留十进制精度。':'stdout 原样作为 stdin，包括末尾换行。';
  return {images:[],text:JSON.stringify({title:content.title,statement:content.description,constraints:content.constraints,
    problemVersion:problem.version,answerFormat:req.answerFormat,language:req.language,
    signature:content.adapter,samples:content.cases,templateExample,
    ...(req.kind==='reference' ? {starter:content.starter[req.language],purpose:'小规模输入的正确参考解，优先可核对的朴素算法。'}
      : {generatorProtocol:(req.language==='node'?'Node CommonJS：参数 process.argv[2] 为种子，process.argv[3] 为从 1 开始的轮次。':'Python：参数 sys.argv[1] 为种子，sys.argv[2] 为从 1 开始的轮次。')+io+' 只生成小规模合法输入，使用种子与轮次确保可复现。'})},null,2)};
}

type Service = {
  prepare(input:{requestId:string;kind:AuthoringRequest['kind'];text:string;images:{image:IntakeImage;bytes:Uint8Array}[]}):Promise<AuthoringAiPreview>;
  execute(id:string):Promise<AuthoringAiResult>;
  cancel(id:string):unknown;
};
type Entry = {req:AuthoringRequest;store:PracticeStore;stamp:number;expires:number;state:'preparing'|'ready'|'running';materials?:Materials};
export function registerAuthoringAi(options:{
  handle:(channel:string,callback:(...args:unknown[])=>unknown)=>void;store:()=>PracticeStore;service:()=>Service;
  epoch:()=>number; allowed:()=>boolean;
  readImage:(draftId:string,problemId:string,hash:string)=>Promise<Uint8Array>;
}) {
  const entries=new Map<string,Entry>();
  function cancel(key:string) { entries.delete(key); options.service().cancel(key); }
  const clear=()=>{for(const key of entries.keys()) cancel(key);};
  function current(entry:Entry) {
    if (entries.get(entry.req.requestId)!==entry || options.store()!==entry.store || !options.allowed() || options.epoch()!==entry.stamp)
      throw new Error('页面或工作区已变化，本次请求已取消。');
    const value=authoringMaterials(entry.store,entry.req);
    if (entry.materials && (entry.materials.text!==value.text || JSON.stringify(entry.materials.images)!==JSON.stringify(value.images)))
      throw new Error('待发送内容已变化，请重新预览。');
    return value;
  }
  options.handle('authoring:prepare',async raw=>{
    const req=parseRequest(raw);
    if (!options.allowed()) throw new Error('请在普通练习或题库速录中使用 AI 辅助。');
    for(const [key,entry] of entries) if(entry.state!=='running' && entry.expires<Date.now()) cancel(key);
    if(entries.has(req.requestId) || entries.size>=8) throw new Error('请先关闭已有 AI 预览。');
    const entry:Entry={req,store:options.store(),stamp:options.epoch(),state:'preparing',expires:Date.now()+5*60_000};
    entries.set(req.requestId,entry);
    try {
      const material=current(entry);entry.materials=material;
      const images=[];
      if(req.kind==='extract' && material.images.length) {
        const draft=entry.store.getIntakeDraft(req.draftId)!;
        for(const image of material.images) {
          const bytes=await options.readImage(req.draftId,draft.problemId,image.hash);
          current(entry);images.push({image,bytes});
        }
      }
      const preview=await options.service().prepare({requestId:req.requestId,kind:req.kind,text:material.text,images});
      current(entry);
      if (preview.unavailable) cancel(req.requestId); else entry.state='ready';
      return preview;
    } catch(error) { if(entries.get(req.requestId)===entry) cancel(req.requestId); throw error; }
  });
  options.handle('authoring:run',async value=>{
    const key=requestId(value),entry=entries.get(key);
    if (!entry || entry.state!=='ready') throw new Error('请先预览并确认当前请求。');
    entry.state='running';
    try {
      if(entry.expires<Date.now()) throw new Error('发送预览已过期，请重新核对。');
      current(entry);
      const result=await options.service().execute(key);
      current(entry);return result;
    } finally { if(entries.get(key)===entry) cancel(key); }
  });
  options.handle('authoring:cancel',value=>cancel(requestId(value)));
  return clear;
}
