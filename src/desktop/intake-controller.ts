import { clipboard } from 'electron';
import { previewIntake, validateIntakeFields, type IntakeDraft, type IntakeImage } from '../shared/interview-intake.ts';
import type { PracticeStore } from '../storage/practice-store.ts';
import type { ProblemAssetService } from './problem-assets.ts';
import { MAX_PROBLEM_IMAGE_BYTES, inspectImage } from './problem-image-format.ts';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function draftKey(value:unknown): string {
  if (typeof value!=='string' || !uuid.test(value)) throw new Error('速录草稿标识无效。');
  return value;
}
function text(value:unknown, max=512) {
  if (typeof value!=='string' || value.length > max) throw new Error('速录字段无效。');
  return value;
}
function revision(value:unknown) {
  if (typeof value!=='number' || !Number.isSafeInteger(value) || value<0) throw new Error('草稿修订号无效。');
  return value;
}
export async function intakeImageBytes(assets: ProblemAssetService, store: PracticeStore, problemId:string, hash:string, draftId?:string) {
  if (draftId) {
    if (store.getIntakeDraft(draftKey(draftId))?.problemId!==problemId) throw new Error('找不到该图片的草稿。');
    try { return await assets.readDraft(draftId,hash); }
    catch (error) { if (!store.hasIntakeProblemImage(problemId,hash)) throw error; }
  } else if (!store.hasIntakeProblemImage(problemId,hash)) throw new Error('找不到题面图片。');
  return assets.readProblem(problemId,hash);
}
export function registerIntake(
  handle:(channel:string, handler:(...args:unknown[])=>unknown)=>void,
  db:()=>PracticeStore, assets:ProblemAssetService, changed:()=>void,
) {
  function current(id:unknown) {
    const result=db().getIntakeDraft(draftKey(id));
    if (!result) throw new Error('草稿已关闭或已确认。');
    return result;
  }
  async function checkImage(draft:IntakeDraft, image:IntakeImage) {
    const bytes=await intakeImageBytes(assets,db(),draft.problemId,image.hash,draft.id);
    const actual=inspectImage(bytes);
    if (bytes.length!==image.bytes || actual.width!==image.width || actual.height!==image.height) throw new Error('图片内容与预览不符，请重新添加。');
  }
  handle('intake:begin', id=>db().beginIntake(id===undefined ? undefined : text(id)));
  handle('intake:save', async value=>{
    if (!value || typeof value!=='object' || !('id' in value) || !('fields' in value) || !('revision' in value)) throw new Error('草稿内容无效。');
    const draft=current(value.id), fields=validateIntakeFields(value.fields);
    for (const image of fields.images) {
      if (!draft.fields.images.some(old=>old.hash===image.hash && old.width===image.width && old.height===image.height && old.bytes===image.bytes)) await checkImage(draft,image);
    }
    return db().saveIntake({...draft, revision:revision(value.revision),fields});
  });
  handle('intake:discard', (id, rev)=>db().discardIntake(draftKey(id),revision(rev)));
  handle('intake:stage-image', async (id, bytes)=>{
    const draft=current(id);
    if (!(bytes instanceof Uint8Array)) throw new Error('请选择图片文件。');
    return assets.stage(draft.id,bytes);
  });
  handle('intake:paste-image', async id=>{
    const draft=current(id);
    // The pinned Electron exposes ClipboardItem. Fetch only the image payload selected by this user action.
    for (const item of await clipboard.read()) {
      const type=['image/png','image/webp','image/jpeg'].find(mime=>item.types.includes(mime));
      if (!type) continue;
      const image=await item.getType(type);
      if (!('arrayBuffer' in image)) throw new Error('剪贴板中的图片不可读取。');
      if (image.size > MAX_PROBLEM_IMAGE_BYTES) throw new Error('剪贴板单张截图不能超过 8 MiB，请缩小后再试。');
      return assets.stage(draft.id,new Uint8Array(await image.arrayBuffer()));
    }
    return null;
  });
  handle('intake:similar', (title, keywords, exclude)=>{
    if (!Array.isArray(keywords) || keywords.length>50) throw new Error('搜索关键词过多。');
    return db().similarIntake(text(title,200),keywords.map(word=>text(word,128)),exclude===undefined ? undefined : text(exclude));
  });
  handle('intake:confirm', async (draftId, rev)=>{
    const id=draftKey(draftId), expected=revision(rev);
    const previous=db().getIntakeConfirmation(id,expected);
    if (previous) return previous;
    const draft=current(id);
    if (draft.revision!==expected) throw new Error('草稿已变更，请重新核对预览。');
    const preview=previewIntake(draft.fields,draft.problemId);
    if (!preview.canConfirm) throw new Error(preview.issues.join(' '));
    await assets.publish(id,draft.problemId,draft.fields.images);
    const saved=db().confirmIntake(id,expected,preview.content);
    changed(); return saved;
  });
  handle('intake:run-evidence', id=>db().intakeRunEvidence(text(id)));
  handle('intake:mark-solved', id=>{db().markIntakeSolved(text(id)); changed();});
  handle('intake:assess', (id,key,rating)=>{
    if (rating!==1 && rating!==2 && rating!==3 && rating!==4) throw new Error('请选择一个自评等级。');
    const result=db().assessIntakeSamples(text(id),text(key),rating);
    changed(); return result;
  });
}
