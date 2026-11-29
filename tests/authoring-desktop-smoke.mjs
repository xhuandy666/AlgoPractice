import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { _electron as electron } from 'playwright';
import { defaultStressConfig } from '../src/shared/stress.ts';

const root=resolve(import.meta.dirname,'..'),require=createRequire(import.meta.url);
const evidence=resolve(process.env.ALGOPRACTICE_AI_EVIDENCE||join(root,'.local/stage4'));
const packagedApp=process.env.ALGOPRACTICE_AI_APP||process.env.ALGOPRACTICE_PACKAGED_APP;
const temp=await realpath(await mkdtemp(join(tmpdir(),'tilian-authoring-smoke-'))),data=join(temp,'data'),fresh=join(temp,'fresh'),archive=join(temp,'snapshot.algobak');
await mkdir(evidence,{recursive:true});
const fixtureToken='local-'+randomUUID(),calls=[],marks=[],errors=[];
const oracle='import sys\nvalues=list(map(int,sys.stdin.read().split()))[1:]\nprint(max(sum(values[i:j]) for i in range(len(values)) for j in range(i+1,len(values)+1)))\n';
const bug='print(0)\n', gen='import sys\nseed,round_no=map(int,sys.argv[1:3])\nprint(2)\nprint(-2,-1)\n';
const samples=[{input:'2\n-2 -1\n',expected:'-1',expectedSource:'inferred'},{input:'3\n2 -5 4\n',expectedSource:'missing'}];
const extract={title:'负数子数组 · 面经验收',mode:'acm',markdown:'## 最大连续子数组和\n输入长度和非空整数数组，输出最大连续子数组和。',difficulty:'中等',
  constraints:'数组非空。',inputFormat:'首行为数组长度，次行为元素。',outputFormat:'输出最大和。',tags:['数组'],samples,lowConfidence:['difficulty'],missing:[]};
const server=createServer(async(req,res)=>{
  if(req.method!=='POST'||req.url!=='/v1/chat/completions'||req.headers.authorization!=='Bearer '+fixtureToken){res.writeHead(403);res.end();return;}
  const body=[];for await(const chunk of req)body.push(chunk);
  const json=JSON.parse(Buffer.concat(body)), system=json.messages[0].content;
  const kind=system.includes('提取题面草稿')?'extract':system.includes('独立参考解')?'reference':system.includes('生成脚本')?'generator':'diagnose';
  const answer=kind==='extract'?extract:kind==='diagnose'?{diagnosis:'待测程序把初始最大值固定为 0，因此全负输入产生偏差。'}:{code:kind==='reference'?oracle:gen};
  calls.push({kind,model:json.model});
  res.writeHead(200,{'content-type':'application/json'});
  res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{role:'assistant',content:JSON.stringify(answer)}}],model:json.model}));
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const config={id:'smoke-authoring',baseUrl:'http://127.0.0.1:'+server.address().port+'/v1',model:'synthetic-multimodal',compatibility:'openai-compatible',vision:'supported',maxOutputTokens:2000,jsonMode:true,includeUsage:false,temperature:0,timeoutMs:12000};
let app,page,application,passed=false;
const invoke=(m,...params)=>page.evaluate(([name,p])=>window.algo[name](...p),[m,params]);
const btn=(name,where=page)=>where.getByRole('button',{name,exact:true});
const wait=async(fn,label,timeout=15000)=>{const until=Date.now()+timeout;do{if(await fn())return;await delay(35);}while(Date.now()<until);throw new Error('等待超时 '+label);};
const mark=(name,details)=>{marks.push({name,details});console.log('PASS',name);};
async function boot(profile) {
  const env={...process.env,ALGOPRACTICE_DATA_DIR:profile,ALGOPRACTICE_DISABLE_AUTO_UPDATE:'1'};delete env.ELECTRON_RUN_AS_NODE;
  const args=packagedApp?[]:[root];
  if(process.platform==='darwin')args.push('--use-mock-keychain');
  app=await electron.launch({executablePath:packagedApp||require('electron'),args,cwd:root,env,timeout:60000});
  application=await app.evaluate(({app})=>({version:app.getVersion(),packaged:app.isPackaged,platform:process.platform,arch:process.arch}));
  assert.equal(application.packaged,Boolean(packagedApp));
  page=await app.firstWindow();page.setDefaultTimeout(30000);page.on('pageerror',e=>errors.push(e.message));
  await page.getByRole('navigation',{name:'主导航'}).waitFor();assert.equal((await invoke('environment')).dataDirectory,profile);
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(1530,1000));
}
async function close(){if(app){await app.close();app=undefined;}}
async function replaceEditor(code){
  const input=page.locator('.coding-pane > .editor-host .monaco-editor [role=textbox]');
  await input.focus();await page.keyboard.press('ControlOrMeta+A');
  await input.evaluate((el,text)=>{const dt=new DataTransfer();dt.setData('text/plain',text);el.dispatchEvent(new ClipboardEvent('paste',{clipboardData:dt,bubbles:true,cancelable:true}));},code);
}
const counts=async(dir)=>{
  const db=new DatabaseSync(join(dir,'practice.sqlite'),{readOnly:true});const tables={};
  try {for(const t of ['runs','attempts','official_submissions','problem_review_plans','problem_review_events','intake_manual_solves'])tables[t]=db.prepare('SELECT count(*) AS n FROM '+t).get().n;}finally{db.close();}
  const stats=await invoke('learningStatistics'),dash=await invoke('learningDashboard');
  return {...tables,solved:stats.solvedProblems,completed:dash.totals.completedProblems,xp:(await import('../src/renderer/rewards.ts')).rewardProfile(stats,dash.date).xp};
};
try {
  await boot(data);
  await btn('题库',page.getByRole('navigation',{name:'主导航'})).click();await btn('面经速录').click();
  const intake=page.locator('.intake-dialog');
  await intake.getByLabel('题面正文',{exact:true}).fill('聊天原文：全负数组求连续最大和。输入 2 和 -2 -1。输出需要我核对。');
  await btn('AI 提取',intake).click();const form=intake.getByRole('region',{name:'AI 提取'});
  await btn('核对发送内容',form).click();await btn('发送并提取',form).waitFor();assert.ok(await btn('发送并提取',form).isDisabled());assert.equal(calls.length,0);
  await btn('关闭 AI 提取',form).click();
  await invoke('saveAiProvider',config,fixtureToken);
  await btn('AI 提取',intake).click();await btn('核对发送内容',form).click();
  await form.getByText(config.model,{exact:true}).waitFor();assert.equal(calls.length,0);
  await btn('发送并提取',form).click();await btn('填入可编辑草稿',form).waitFor();
  assert.equal(await intake.getByLabel('标题',{exact:true}).inputValue(),'');
  await btn('填入可编辑草稿',form).click();const rawSamples=intake.locator('.intake-sample');
  assert.equal(await rawSamples.count(),2);
  assert.ok(!await rawSamples.first().getByLabel('核对并采用此期望输出').isChecked());
  for(let i=0;i<2;i++) await rawSamples.nth(i).getByLabel('输入已核对').check();
  await rawSamples.first().getByLabel('核对并采用此期望输出').check();
  await intake.getByRole('combobox',{name:/^题单/}).selectOption('new');await intake.getByLabel('新题单名称').fill('AI 面经联调');
  await intake.getByText('草稿已保存到本机',{exact:true}).waitFor();const draft=await invoke('beginIntake');
  assert.equal(draft.fields.sourceText.includes('聊天原文'),true);assert.equal(draft.fields.samples[0].expectedReview.status,'confirmed');
  await btn('确认并打开工作台',intake).click();await intake.waitFor({state:'detached'});await btn('对拍').waitFor();
  const problem=await invoke('confirmIntake',draft.id,draft.revision),scope={problemId:problem.id,problemVersion:problem.version,answerFormat:'acm'};
  const list=(await invoke('libraryIndex')).lists.find(l=>l.title==='AI 面经联调');assert.ok(list.items.some(i=>i.problemId===problem.id));
  mark('无 Key 时保持草稿；预览、人工核对推测期望、确认入题单并打开同题工作台',{...scope,list:list.id,draft:draft.id});
  const setup={...defaultStressConfig(),minLength:2,maxLength:2,minValue:-2,maxValue:-1};
  await invoke('saveStressConfig',{problemId:problem.id,answerFormat:'acm',expectedRevision:0,config:setup});
  await replaceEditor(bug);await btn('对拍').click();const panel=page.getByRole('region',{name:'对拍',exact:true});
  await btn('生成小规模参考解',panel).click();let ai=page.locator('dialog.stress-ai-dialog');
  await btn('确认发送',ai).click();await ai.getByRole('textbox',{name:'AI 代码预览'}).waitFor();
  const applied=oracle+'# 已人工核对\n';await ai.getByRole('textbox',{name:'AI 代码预览'}).fill(applied);
  await ai.getByRole('button',{name:/应用到.*参考解/}).click();await ai.waitFor({state:'detached'});
  await wait(async()=>(await invoke('stressState',problem.id,'acm')).config.config.oracleCode===applied,'参考解草稿保存');
  const before=await counts(data);await btn('开始对拍',panel).click();const original=panel.getByRole('article',{name:'最近反例',exact:true});await original.waitFor();
  await btn('缩小反例',original).click();const reduced=panel.getByRole('article',{name:'最小已验证反例',exact:true});await reduced.waitFor();
  const item=(await invoke('stressState',problem.id,'acm')).counterexample;
  assert.deepEqual(item.values,[-2,-1]);assert.deepEqual(item.reduction.model.values,[-1]);
  await btn('发送反例诊断',reduced).click();ai=page.locator('dialog.stress-ai-dialog');
  const payload=JSON.parse(await ai.getByLabel('将发送的内容').textContent());
  assert.equal(payload.counterexampleId,item.runId);assert.equal(payload.input.stdin,'1\n-1\n');
  assert.equal(payload.candidate.code,bug);assert.equal(payload.reference.code,applied);
  await btn('确认发送',ai).click();await ai.getByLabel('AI 诊断',{exact:true}).waitFor();await btn('关闭',ai).click();
  await btn('填入本地测试',reduced).click();await btn('确认添加个人用例',page.getByRole('dialog',{name:'预览填入本地测试'})).click();
  const personal=page.getByRole('region',{name:'个人调试用例'});await btn('只运行这条用例',personal).click();await personal.getByText('实际输出与参考不一致',{exact:true}).waitFor();
  await replaceEditor(oracle);await btn('只运行这条用例',personal).click();await personal.getByText('实际输出与参考一致',{exact:true}).waitFor();
  const userCase=(await invoke('stressPersonalCases',problem.id,'acm'))[0];
  const after=await counts(data);assert.deepEqual(before,after);
  mark('对拍、缩减、AI 诊断、个人用例修正后单独复跑，统计不变',{...scope,counterexample:item.runId,original:item.values,reduced:item.reduction.input,personalCase:userCase.id,before,after});
  await btn('对拍').click();await panel.locator('details.stress-template summary').click();await btn('按题面生成数据脚本',panel).click();
  ai=page.locator('dialog.stress-ai-dialog');await btn('确认发送',ai).click();await ai.getByRole('textbox',{name:'AI 代码预览'}).waitFor();
  await ai.getByRole('button',{name:/应用到.*脚本/}).click();await ai.waitFor({state:'detached'});
  await wait(async()=>(await invoke('stressState',problem.id,'acm')).config.config.generator?.code===gen,'脚本保存');
  assert.deepEqual(before,await counts(data));
  await btn('开始对拍',panel).click();await panel.getByText('本地对拍一致（参考）',{exact:true}).first().waitFor({timeout:40000});
  const actual=await invoke('run',problem.id,'python',oracle,'practice',randomUUID(),problem.version,{answerFormat:'acm'});
  assert.deepEqual(actual.result.caseResults.map(c=>c.status),['passed','completed']);assert.equal(actual.result.status,'passed');
  const ratingId=randomUUID(),review=await invoke('assessIntakeSamples',actual.id,ratingId,3);
  const again=await invoke('assessIntakeSamples',actual.id,ratingId,3);assert.equal(again.event.id,review.event.id);
  mark('确认应用 AI 脚本并主动运行，混合样例评分同一请求重试只记录一次',{run:actual.id,review:review.event.id,ratingRequest:ratingId});
  const native=()=>app.evaluate(({dialog},file)=>{dialog.showSaveDialog=async()=>({canceled:false,filePath:file});dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]});},archive);
  await native();await wait(async()=>!(await invoke('backups')).busy,'备份可用');assert.ok(await invoke('createBackup'));
  const tar=await readFile(archive);assert.ok(!tar.includes(Buffer.from(fixtureToken)));
  const vaultFiles=(await readdir(join(data,'credentials'))).filter(file=>file.endsWith('.credential'));
  assert.equal(vaultFiles.length,1);
  for (const file of vaultFiles) {
    assert.ok(!tar.includes(Buffer.from(file)));
    assert.ok(!tar.includes(await readFile(join(data,'credentials',file))));
  }
  const digest=createHash('sha256').update(tar).digest('hex');
  await close();await boot(fresh);await native();
  const restoration=await invoke('previewRestore');await invoke('restoreBackup',restoration.id).catch(e=>{if(!/context was destroyed|navigation/i.test(String(e)))throw e;});
  await wait(async()=>{try{return (await invoke('workspace',problem.id,'python','practice','acm')).problem.version===problem.version;}catch{return false;}},'全新目录恢复题目');
  const replay=await invoke('runStressCase',{...scope,runId:randomUUID(),caseId:userCase.id,scopeId:'practice',language:'python',code:oracle});assert.equal(replay.passed,true);
  assert.equal((await invoke('stressState',problem.id,'acm')).counterexample.runId,item.runId);
  assert.ok((await invoke('stressState',problem.id,'acm')).config.config.generator.code===gen);
  const unrelatedKey=await invoke('prepareAuthoringAi',{...scope,kind:'reference',requestId:randomUUID(),language:'python'});assert.equal(unrelatedKey.hasKey,false);
  const reviewed=await invoke('problemReviewDetail',problem.id);assert.ok(JSON.stringify(reviewed).includes(review.event.id));
  mark('新目录恢复并继续运行同一用例，恢复评分和反例；凭据未随备份迁移',{backupSha256:digest,caseId:replay.caseId,review:review.event.id,hasKey:unrelatedKey.hasKey});
  assert.deepEqual(calls.map(c=>c.kind),['extract','reference','diagnose','generator']);assert.deepEqual(errors,[]);
  passed=true;
} catch(error) {
  console.error(String(error.stack??error).replaceAll(fixtureToken,'[redacted]'));
  if(page && !page.isClosed())console.error((await page.locator('body').innerText().catch(()=>'' )).slice(-2000));
  process.exitCode=1;
} finally {
  await close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
  await writeFile(join(evidence,'authoring-workbench.json'),JSON.stringify({passed,application,marks,calls,errors,profile:passed?undefined:temp},null,2));
  if(passed)await rm(temp,{recursive:true,force:true});
}
