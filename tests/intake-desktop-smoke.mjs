import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { crc32, deflateSync } from 'node:zlib';
import { _electron as electron } from 'playwright';
import { defaultStressConfig } from '../src/shared/stress.ts';
import { defaultInterviewRules } from '../src/shared/interview.ts';

const root=resolve(import.meta.dirname,'..'), require=createRequire(import.meta.url);
const evidence=resolve(process.env.ALGOPRACTICE_INTAKE_EVIDENCE || join(root,'.local/stage3'));
const directory=await realpath(await mkdtemp(join(tmpdir(),'题炼-离线面经验收-')));
const data=join(directory,'original'), fresh=join(directory,'restored'), backup=join(directory,'intake.algobak');
const notes=[], rendererErrors=[];
await mkdir(evidence,{recursive:true});
const packagedApp=process.env.ALGOPRACTICE_INTAKE_APP || process.env.ALGOPRACTICE_PACKAGED_APP;
const executable=packagedApp || require('electron');
const systemNetworkBlock=process.platform==='darwin';
const wrapper=join(directory,'offline-electron'), policy=join(directory,'offline.sb');
if(systemNetworkBlock) {
  await writeFile(policy,'(version 1)\n(allow default)\n(deny network-outbound (remote ip "*:*"))\n(allow network-outbound (remote ip "localhost:*"))\n');
  await writeFile(wrapper,'#!/bin/sh\nexec /usr/bin/sandbox-exec -f "$INTAKE_TEST_POLICY" "$INTAKE_TEST_ELECTRON" "$@"\n',{mode:0o700});
}
function png(w,h,color) {
  const chunk=(name,data)=>{const t=Buffer.from(name), n=Buffer.alloc(4), c=Buffer.alloc(4);n.writeUInt32BE(data.length);c.writeUInt32BE(crc32(Buffer.concat([t,data])));return Buffer.concat([n,t,data,c]);};
  const raw=Buffer.alloc((w*3+1)*h);
  for(let y=0;y<h;y++) for(let x=0;x<w;x++) {const i=y*(w*3+1)+1+x*3;raw[i]=color;raw[i+1]=Math.floor(y/40)%255;raw[i+2]=x%47;}
  const hdr=Buffer.alloc(13);hdr.writeUInt32BE(w);hdr.writeUInt32BE(h,4);hdr[8]=8;hdr[9]=2;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',hdr),chunk('IDAT',deflateSync(raw)),chunk('IEND',Buffer.alloc(0))]);
}
const pictures=[png(256,3200,40),png(256,3400,80),png(256,3600,120)];
let app, page;
const pass=(name,details)=>{notes.push({name,details});console.log('PASS',name);};
const invoke=(m,...args)=>page.evaluate(([name,values])=>window.algo[name](...values),[m,args]);
const dialog=()=>page.getByRole('dialog').filter({has:page.getByRole('heading',{name:/面经速录|编辑题面/})});
const nav=()=>page.getByRole('navigation',{name:'主导航'});
const library=()=>nav().getByRole('button',{name:'题库',exact:true}).click();
const count=async dir=>{const db=new DatabaseSync(join(dir,'practice.sqlite'),{readOnly:true});try{return Number(db.prepare("SELECT count(*) AS n FROM library_problem_heads WHERE problem_id LIKE 'custom-%'").get().n);}finally{db.close();}};
async function until(f,label,ms=12000) {const end=Date.now()+ms; do{if(await f()) return;await delay(50);}while(Date.now()<end);throw new Error('等待超时 '+label);}
async function boot(dir) {
  const env={...process.env,INTAKE_TEST_ELECTRON:executable,INTAKE_TEST_POLICY:policy,ALGOPRACTICE_DATA_DIR:dir,ALGOPRACTICE_DISABLE_AUTO_UPDATE:'1'};
  delete env.ELECTRON_RUN_AS_NODE;
  const args=systemNetworkBlock?['--no-sandbox']:[];
  if(!packagedApp)args.push(root);
  app=await electron.launch({executablePath:systemNetworkBlock?wrapper:executable,args,cwd:root,env,timeout:60000});
  assert.equal(await app.evaluate(({app})=>app.isPackaged),Boolean(packagedApp));
  page=await app.firstWindow();page.setDefaultTimeout(10000);page.on('pageerror',e=>rendererErrors.push(e.message));await nav().waitFor();
  await app.evaluate(({BrowserWindow,app})=>{const w=BrowserWindow.getAllWindows()[0];w.setSize(1450,960);app.focus({steal:true});w.focus();});
  assert.equal((await invoke('environment')).dataDirectory,dir);
}
async function close(){if(app){await app.close();app=undefined;}}
async function transfer(target,kind,bytes=[],markdown='') {
  return target.evaluate((element,{kind,bytes,markdown})=>{
    const dt=new DataTransfer();
    for(const [i,s] of bytes.entries())dt.items.add(new File([Uint8Array.fromBase64(s)],'capture-'+i+'.png',{type:'image/png'}));
    if(markdown){dt.setData('text/plain',markdown);dt.setData('text/markdown',markdown);}
    const e=kind==='drop'?new DragEvent('drop',{dataTransfer:dt,bubbles:true,cancelable:true}):new ClipboardEvent('paste',{clipboardData:dt,bubbles:true,cancelable:true});
    element.dispatchEvent(e);return e.defaultPrevented;
  },{kind,bytes:bytes.map(b=>b.toString('base64')),markdown});
}
async function addSample(input,expected){
  await dialog().getByRole('button',{name:'添加样例'}).click();
  const samples=dialog().locator('.intake-sample');const n=await samples.count();
  await samples.last().getByLabel('样例 '+n+' 输入',{exact:true}).fill(input);
  if(expected!==undefined) await samples.last().getByLabel('样例 '+n+' 期望输出',{exact:true}).fill(expected);
}
async function savedDraft(){
  await dialog().getByText('草稿已保存到本机',{exact:true}).waitFor();
  return invoke('beginIntake');
}
async function confirm(draft){
  await dialog().getByRole('button',{name:'确认并打开工作台'}).click();
  await dialog().waitFor({state:'detached'});
  await page.getByRole('button',{name:'对拍',exact:true}).waitFor();
  const result=await invoke('confirmIntake',draft.id,draft.revision);
  assert.equal(result.id,draft.problemId);
  return result;
}
async function screenshotReady(locator,n) {
  await until(async()=>await locator.count()===n,'预览包含 '+n+' 张图片');
  for(let index=0;index<n;index++) {
    const image=locator.nth(index);
    await image.scrollIntoViewIfNeeded();
    await until(()=>image.evaluate(img=>img.complete&&img.naturalHeight>0),'第 '+(index+1)+' 张图片解码');
  }
}
const sha=b=>createHash('sha256').update(b).digest('hex');
let verified=false;
try {
  await boot(data);
  if(systemNetworkBlock) {
    const netProof=await app.evaluate(async()=>{
      const {connect}=process.getBuiltinModule('net');
      return new Promise(resolve=>{const socket=connect(443,'192.0.2.1');socket.on('error',e=>resolve(e.code));socket.setTimeout(1500,()=>{socket.destroy();resolve('TIMEOUT');});});
    });
    assert.ok(['EPERM','EACCES'].includes(netProof),netProof);
    pass('系统拒绝外网连接',{netProof});
  }
  await library();
  const entry=page.getByRole('button',{name:'面经速录',exact:true});
  const initial=await count(data);
  const search=page.locator('input[type="search"],input[placeholder*="搜索"]').first();
  await search.focus();assert.equal(await transfer(search,'paste',[],'输入框内'),false);assert.equal(await dialog().count(),0);
  const markdown='## 聊天原题\n给定一个整数，输出它的两倍。';
  await entry.focus();assert.equal(await transfer(entry,'paste',[],markdown),true);
  await dialog().getByLabel('题面正文',{exact:true}).waitFor();
  assert.equal(await dialog().getByLabel('题面正文',{exact:true}).inputValue(),markdown);
  await dialog().getByRole('button',{name:'放弃草稿'}).click();
  await dialog().getByRole('button',{name:'删除草稿',exact:true}).click();
  await dialog().waitFor({state:'detached'});
  assert.equal(await count(data),initial);
  pass('搜索框保留原生粘贴，题库接收 Markdown，取消未建题');
  await entry.focus();assert.equal(await transfer(entry,'paste',[],markdown),true);
  await dialog().getByLabel('标题',{exact:true}).fill('离线验收 · 整数翻倍');
  await dialog().getByLabel('来源标签').fill('同学聊天');
  await dialog().getByRole('combobox',{name:/^难度/}).selectOption('中等');
  await dialog().getByLabel('算法标签').fill('数学，面经');
  await dialog().getByRole('combobox',{name:/^题单/}).selectOption('new');
  await dialog().getByLabel('新题单名称').fill('离线面经验收');
  await addSample('3','6');await addSample('5',undefined);
  await dialog().getByRole('region',{name:'题面预览'}).getByRole('heading',{name:'聊天原题'}).waitFor();
  const textDraft=await savedDraft(), problem=await confirm(textDraft);
  assert.equal(await count(data),initial+1);assert.equal(problem.content.source,'custom_interview');
  const code='import sys\nprint(int(sys.stdin.read())*2)\n';
  await invoke('saveDraft',problem.id,'python',code,'practice',{answerFormat:'acm'});
  const ar=await invoke('run',problem.id,'python',code,'practice',randomUUID(),problem.version,{answerFormat:'acm'});
  assert.deepEqual(ar.result.caseResults.map(c=>c.status),['passed','completed']);
  assert.equal(ar.result.status,'passed');assert.equal((await invoke('intakeRunEvidence',ar.id)).expectedPassed,1);
  await assert.rejects(invoke('problemReviewDetail',problem.id),/复习计划不存在/);
  await invoke('assessIntakeSamples',ar.id,randomUUID(),3);
  pass('文本预览与重复确认；真实 Python 混合样例通过 1 组，明确自评后进入 FSRS',{id:problem.id,version:problem.version,statuses:ar.result.caseResults.map(c=>c.status)});
  await library();await entry.click();
  const pane=dialog().getByRole('region',{name:'录入题目'});
  await dialog().getByLabel('标题',{exact:true}).fill('离线验收 · 单图无期望');
  await transfer(pane,'paste',[pictures[0]]);
  await screenshotReady(dialog().getByRole('region',{name:'题面预览'}).locator('img'),1);
  await addSample('12',undefined);
  const manualDraft=await savedDraft(),manual=await confirm(manualDraft);
  const echo='print(input())\n';
  await invoke('saveDraft',manual.id,'python',echo,'practice',{answerFormat:'acm'});
  const mr=await invoke('run',manual.id,'python',echo,'practice',randomUUID(),manual.version,{answerFormat:'acm'});
  assert.equal(mr.result.status,'completed');assert.equal((await invoke('intakeRunEvidence',mr.id)).kind,'manual');
  const before=(await invoke('learningStatistics')).solvedProblems;
  await invoke('markIntakeSolved',mr.id);await invoke('markIntakeSolved',mr.id);
  assert.equal((await invoke('learningStatistics')).solvedProblems,before+1);
  pass('单图粘贴，无期望运行后手动确认，重复标记只计一次',{id:manual.id});
  await library();
  await transfer(entry,'drop',pictures);
  await dialog().getByLabel('标题',{exact:true}).fill('离线验收 · 三张长图');
  await screenshotReady(dialog().getByRole('region',{name:'题面预览'}).locator('img'),3);
  await dialog().getByRole('button',{name:'上移截图 3'}).click();
  await addSample('7','7');
  const threeDraft=await savedDraft();
  const heights=threeDraft.fields.images.map(i=>i.height);assert.deepEqual(heights,[3200,3600,3400]);
  await dialog().getByRole('button',{name:'暂存并关闭'}).click();
  await close();await boot(data);await library();await page.getByRole('button',{name:'面经速录',exact:true}).click();
  assert.equal(await dialog().getByLabel('标题',{exact:true}).inputValue(),'离线验收 · 三张长图');
  await screenshotReady(dialog().getByRole('region',{name:'题面预览'}).locator('img'),3);
  const three=await confirm(threeDraft);
  await screenshotReady(page.locator('.statement-content img:visible'),3);
  pass('三张长图拖入、调整顺序、保存草稿、重启、正式题面显示',{heights});
  const snapshots=three.content.intake.images;
  const stressConfig={...defaultStressConfig(),oracleCode:'print(0)\n',oracleLanguage:'python'};
  await invoke('saveStressConfig',{problemId:three.id,answerFormat:'acm',expectedRevision:0,config:stressConfig});
  const req={runId:randomUUID(),kind:'generate',scopeId:'practice',problemId:three.id,problemVersion:three.version,answerFormat:'acm',candidateLanguage:'python',candidateCode:'print(1)\n',config:stressConfig};
  const previous=await invoke('startStress',req);assert.equal(previous.status,'counterexample',previous.message);
  await page.getByRole('button',{name:'编辑题面 / 样例',exact:true}).click();
  await dialog().getByLabel('题面正文',{exact:true}).fill('修订后只保留两张图。');
  await dialog().getByRole('button',{name:'移除截图 2'}).click();
  await dialog().getByRole('button',{name:'保存新版本'}).click();await dialog().waitFor({state:'detached'});
  const latest=(await invoke('workspace',three.id,'python','fresh-scope','acm')).problem;
  assert.notEqual(three.version,latest.version);assert.equal(latest.content.intake.images.length,2);
  assert.equal((await invoke('workspace',three.id,'python','practice','acm')).problem.version,three.version);
  const list=(await invoke('libraryIndex')).lists.find(l=>l.title==='离线面经验收');
  assert.ok(list.items.some(i=>i.problemId===problem.id));
  const preview=await invoke('previewInterview',{...defaultInterviewRules,listId:list.id,tags:['数学'],excludeRecentDays:0,seed:'stage3'});
  assert.deepEqual(preview.pool.selectedIds,[problem.id]);
  const interview=await invoke('startInterview',preview.id,randomUUID());
  await assert.rejects(invoke('beginIntake'),/严格/);await assert.rejects(invoke('submissionHistory',{problemId:problem.id,language:'python'}),/严格/);
  await assert.rejects(invoke('aiRequests',ar.attemptId),/严格/);
  await invoke('finishInterview',interview.session.id);
  pass('新版题面保留旧练习和对拍；指定题单、难度、标签抽题与严格面试限制',{old:three.version,latest:latest.version,list:list.id});
  const nativeDialog=()=>app.evaluate(({dialog},file)=>{
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]});
    dialog.showSaveDialog=async()=>({canceled:false,filePath:file});
  },backup);
  await nativeDialog();await until(async()=>!(await invoke('backups')).busy,'备份空闲');
  assert.ok(await invoke('createBackup'));
  await close();await boot(fresh);await nativeDialog();
  const restore=await invoke('previewRestore');assert.ok(restore);
  await invoke('restoreBackup',restore.id).catch(e=>{if(!/context was destroyed|navigation/i.test(String(e))) throw e;});
  await until(async()=>{try{return (await invoke('problemPage',{query:latest.content.title,limit:100})).items.some(p=>p.id===three.id);}catch{return false;}},'恢复后可见题目');
  const restored=(await invoke('workspace',three.id,'python','fresh-scope','acm')).problem;
  assert.deepEqual(restored.content.intake.images,latest.content.intake.images);
  for(const img of snapshots) assert.equal(sha(await readFile(join(fresh,'assets/problems',three.id,img.hash+'.png'))),img.hash);
  const replay=await invoke('startStress',{...req,runId:randomUUID(),kind:'original',counterexampleId:previous.runId});
  assert.equal(replay.status,'counterexample');assert.deepEqual(replay.counterexample.input,previous.counterexample.input);
  await library();await page.getByRole('button',{name:latest.content.title,exact:true}).click();
  await until(async()=>{const imgs=page.locator('.statement-content img:visible');return (await imgs.count())>0 && await imgs.evaluateAll(xs=>xs.every(x=>x.complete&&x.naturalHeight>0));},'恢复后打开正式题面');
  pass('全新目录恢复完整备份，按顺序核对新旧版本图片与逐文件 SHA-256，重放真实反例',{hashes:snapshots.map(i=>i.hash),input:replay.counterexample.input});
  assert.deepEqual(rendererErrors,[]);verified=true;
} catch (error) {
  console.error(error.stack);
  if(page && !page.isClosed())console.error((await page.locator('body').innerText().catch(()=>'' )).slice(-2600));
  process.exitCode=1;
} finally {
  await close();
  await writeFile(join(evidence,'desktop.json'),JSON.stringify({passed:verified,platform:process.platform,packaged:Boolean(packagedApp),systemNetworkBlock,assertions:notes,rendererErrors,profile:directory},null,2));
  if(verified)await rm(directory,{recursive:true,force:true});
}
