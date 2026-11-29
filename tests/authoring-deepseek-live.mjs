// Opt-in Mac acceptance. Read the dedicated DeepSeek test key from stdin, never from arguments or a project file.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { _electron as electron } from 'playwright';
import { defaultStressConfig } from '../src/shared/stress.ts';

const root=resolve(import.meta.dirname,'..'),require=createRequire(import.meta.url);
const out=resolve(process.env.ALGOPRACTICE_AI_EVIDENCE || join(root,'.local/stage4'));
await mkdir(out,{recursive:true});
const profile=await mkdtemp(join(tmpdir(),'tilian-deepseek-synthetic-'));
const provider={id:'deepseek-stage4-live',baseUrl:'https://api.deepseek.com',model:'deepseek-flash',compatibility:'deepseek',
  vision:'supported',includeUsage:true,jsonMode:true,temperature:0,maxOutputTokens:2600,timeoutMs:100000};
const result={platform:process.platform,arch:process.arch,provider:'DeepSeek',model:provider.model,
  date:new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date()),cases:[]};
const secret=[];for await(const chunk of process.stdin)secret.push(chunk);
let key=Buffer.concat(secret).toString('utf8').trim();secret.forEach(b=>b.fill(0));
if(!key)throw new Error('Supply a dedicated live test credential on stdin.');
let app,page;
const invoke=(method,...args)=>page.evaluate(([m,params])=>window.algo[m](...params),[method,args]);
const image=lines=>page.evaluate(lines=>{
  const c=document.createElement('canvas');c.width=1300;c.height=95+lines.length*66;
  const g=c.getContext('2d');g.fillStyle='white';g.fillRect(0,0,c.width,c.height);
  g.fillStyle='#111';g.font='34px Arial';lines.forEach((line,i)=>g.fillText(line,38,63+66*i));
  return c.toDataURL('image/png').split(',')[1];
},lines);
async function expectAnswer(t,req,check,details={}){
  const preview=await invoke('prepareAuthoringAi',req);
  assert.equal(preview.provider?.model,provider.model);assert.ok(preview.hasKey&&!preview.unavailable,preview.unavailable);
  const started=Date.now(),answer=await invoke('runAuthoringAi',req.requestId);
  assert.equal(answer.kind,req.kind);
  check(answer);
  result.cases.push({case:t,requestId:req.requestId,kind:req.kind,elapsedMs:Date.now()-started,previewImages:preview.images.map(i=>i.hash),
    previewTextHash:createHash('sha256').update(preview.text).digest('hex'),...details,
    output:answer.extraction??(answer.code?{length:answer.code.length,sha256:createHash('sha256').update(answer.code).digest('hex')}:answer.diagnosis)});
  console.log('PASS',t);
  return answer;
}
try {
  const env={...process.env,ALGOPRACTICE_DISABLE_AUTO_UPDATE:'1',ALGOPRACTICE_DATA_DIR:profile};
  delete env.ELECTRON_RUN_AS_NODE;delete env.DEBUG;delete env.PWDEBUG;
  app=await electron.launch({executablePath:process.env.ALGOPRACTICE_AI_APP || require('electron'),args:process.env.ALGOPRACTICE_AI_APP?[]:[root],cwd:root,env});
  page=await app.firstWindow();await page.getByRole('navigation',{name:'主导航'}).waitFor();
  assert.equal((await invoke('environment')).dataDirectory,profile);
  // The normal settings bridge stores encrypted credentials only in this temporary profile.
  await invoke('saveAiProvider',provider,key);key='';
  const cards=[
    ['文本', '题目：双灯计数。采用 ACM 标准输入输出。每行两个整数，输出二者之和。样例输入：17 25。样例输出：42。',[],[[17,25,42]]],
    ['单张截图','',[['Problem: Harbor Beacon','Read two integers and print their sum. ACM format.','Sample input: 47 12','Sample output: 59']],[[47,12,59]]],
    ['两张截图','',[['Problem: Orchard Counter','Read two integers and print their sum. ACM format.','Sample 1 input: 11 26','Sample 1 output: 37'],
      ['Orchard Counter - continued','Sample 2 input: 74 16','Sample 2 output: 90']],[[11,26,37],[74,16,90]]],
  ];
  let problem;
  for(const [label,source,slides,expected] of cards) {
    const draft=await invoke('beginIntake');
    draft.fields.markdown=source;draft.fields.images=[];
    for(const lines of slides){const bytes=await image(lines);const meta=await page.evaluate(async({id,bytes})=>window.algo.stageIntakeImage(id,Uint8Array.fromBase64(bytes)),{id:draft.id,bytes});draft.fields.images.push(meta);}
    const saved=await invoke('saveIntake',draft);
    const answer=await expectAnswer(label,{requestId:randomUUID(),kind:'extract',draftId:saved.id,revision:saved.revision,includeText:!!source,imageHashes:saved.fields.images.map(i=>i.hash)},answer=>{
      assert.ok(answer.extraction.title && answer.extraction.samples?.length);
      for(const [a,b,sum] of expected)assert.ok(answer.extraction.samples.some(s=>
        (s.input??'').match(/-?\d+/g)?.join(',')===[a,b].join(',') && s.expected?.trim()===String(sum)), '合成样例需从原文或相应截图中读出');
    },{syntheticSamples:expected});
    const untouched=await invoke('beginIntake');assert.deepEqual(untouched,saved);
    if(label==='文本'){
      saved.fields.title=answer.extraction.title;saved.fields.markdown=answer.extraction.markdown||saved.fields.markdown;saved.fields.mode='acm';
      saved.fields.samples=answer.extraction.samples.map(s=>({input:s.input,expected:s.expected,hasInput:true,hasExpected:true}));
      const checked=await invoke('saveIntake',saved);problem=await invoke('confirmIntake',checked.id,checked.revision);
    }else await invoke('discardIntake',saved.id,saved.revision);
  }
  const scope={problemId:problem.id,problemVersion:problem.version,answerFormat:'acm'};
  for(const [kind,language] of [['reference','python'],['generator','python']]) {
    await expectAnswer(kind,{...scope,kind,language,requestId:randomUUID()},a=>assert.ok(a.code.trim().length>10));
  }
  // Run only hand-written synthetic programs. Generated programs remain unexecuted proposals.
  const stress=await invoke('startStress',{...scope,runId:randomUUID(),kind:'generate',scopeId:'practice',candidateLanguage:'python',candidateCode:'print(0)\n',
    config:{...defaultStressConfig(),oracleCode:'print(1)\n',timeoutMs:3000}});
  assert.equal(stress.status,'counterexample',stress.message);
  await expectAnswer('诊断冻结的反例',{...scope,kind:'diagnose',counterexampleId:stress.runId,useReduced:false,requestId:randomUUID()},a=>assert.ok(a.diagnosis.trim().length>10));
  result.passed=true;
} catch(error){
  // Do not print provider request objects or log credentials.
  result.passed=false;result.error=String(error.message??error).replace(/sk-[\w-]+/g,'[redacted]').slice(0,600);
  console.error(result.error);process.exitCode=1;
} finally {
  key='';
  if(page)await invoke('clearAiKey').catch(()=>{});
  if(app)await app.close();
  await rm(profile,{recursive:true,force:true});
  await writeFile(join(out,'deepseek-live.json'),JSON.stringify(result,null,2)+'\n',{mode:0o600});
}
