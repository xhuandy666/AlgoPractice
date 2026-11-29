import assert from 'node:assert/strict';
import test from 'node:test';
import { createIntakeFields, previewIntake, validateIntakeFields } from '../../src/shared/interview-intake.ts';
const id='custom-00000000-0000-4000-8000-000000000000';
function fields() { return {...createIntakeFields(),title:'数组',markdown:'**返回**第一个元素。'}; }

test('offline ACM intake preserves raw Markdown and distinguishes blank stdin and expected output',()=>{
  const original={...fields(),samples:[{hasInput:true,input:'',hasExpected:true,expected:''},{hasInput:true,input:'3',hasExpected:false,expected:''},{hasInput:false,input:'',hasExpected:false,expected:''}]};
  const preview=previewIntake(validateIntakeFields(original),id);
  assert.ok(preview.canConfirm);
  assert.deepEqual(preview.content.cases,[{stdin:'',expected:''},{stdin:'3'}]);
  assert.equal(preview.content.description,original.markdown);
  assert.deepEqual(createIntakeFields(preview.content).samples,original.samples);
  assert.equal(Object.keys(preview.content.starter).length,4);
  assert.match(preview.sampleIssues.join(' '),/输入待补充/);
});
test('incomplete function statement can be saved; confirmed signatures validate arity, result and exact large integers',()=>{
  const f={...fields(),mode:'function' as const,samples:[{input:'[[9223372036854775807],1]',hasInput:true,expected:'9223372036854775807',hasExpected:true}]};
  const incomplete=previewIntake(f,id);
  assert.ok(incomplete.canConfirm); assert.equal(incomplete.content.adapter,undefined);
  const sig={method:'first',params:'int64[], int',returns:'int64',observation:'return',confirmed:true};
  const ready=previewIntake({...f,signature:sig},id);
  assert.ok(ready.canConfirm);assert.deepEqual(ready.content.cases,[{args:[['9223372036854775807'],1],expected:'9223372036854775807'}]);
  const bad=previewIntake({...f,signature:sig,samples:[{...f.samples[0],input:'[]'}]},id);
  assert.equal(bad.canConfirm,false);assert.match(bad.sampleIssues.join(' '),/参数数目/);
  for (const method of ['await','delete','map']) {
    const reserved=previewIntake({...f,signature:{...sig,method}},id);
    assert.equal(reserved.content.adapter,undefined);assert.match(reserved.issues.join(' '),/函数名/);
  }
  const big=previewIntake({...f,signature:{...sig,params:'bigint[], int',returns:'bigint'}},id);
  assert.deepEqual(Object.keys(big.content.starter).sort(),['go','java','python']);
});
test('blank or impossible dates and invalid image identifiers cannot reach a confirmed statement',()=>{
  assert.equal(previewIntake({...fields(),importDate:'2026-02-30'},id).canConfirm,false);
  assert.equal(previewIntake({...fields(),title:''},id).canConfirm,false);
  assert.throws(()=>validateIntakeFields({...fields(),images:[{hash:'invalid',width:1,height:1,bytes:70}]}));
});
