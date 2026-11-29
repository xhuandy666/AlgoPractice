import { useCallback, useDeferredValue, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { DesktopBridge } from '../shared/bridge';
import type { IntakeExtraction } from '../shared/authoring-ai';
import { ACM_CASE_LIMIT } from '../shared/answer-format';
import { MAX_PROBLEM_IMAGE_BYTES, MAX_PROBLEM_IMAGE_SET_PIXELS } from '../shared/intake-image-limits';
import {
  applyIntakeExtraction, intakeImageUrl, previewIntake, validateIntakeFields, type IntakeDraft, type IntakeFields, type IntakeImage,
} from '../shared/interview-intake';
import type { LibraryProblem, StudyList } from '../shared/library';
import { difficultyLabel } from '../shared/presentation';
import { editsFrozen, registerPendingSave, useEditsFrozen } from './pending-saves';
import { errorText, Icon, Statement } from './ui';
import { IntakeAiExtraction, IntakeAiFieldNote, intakeAiFieldLabels } from './IntakeAiExtraction';
import './interview-intake.css';

export type IntakeStart = { problemId?: string; text?: string; files?: File[] };
type Signature = IntakeFields['signature'];
type Sample = IntakeFields['samples'][number];

const EMPTY_SAMPLE: Sample = { input: '', hasInput: false, expected: '', hasExpected: false };
const MAX_IMAGES = 3;
const IMAGE_INPUT_ACCEPT = 'image/png,image/jpeg,image/webp';
const DIFFICULTIES = ['未标注', '简单', '中等', '困难'];

export function intakePasteIsEditable(target: EventTarget | null) {
  return target instanceof Element && Boolean(target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), .monaco-editor, [role="textbox"]'));
}

export function intakePasteContent(data: DataTransfer): IntakeStart {
  const files = Array.from(data.items).flatMap(item => {
    const file = item.kind === 'file' && item.type.startsWith('image/') ? item.getAsFile() : null;
    return file ? [file] : [];
  });
  return { text: data.getData('text/markdown') || data.getData('text/plain'), files: files.length ? files : Array.from(data.files).filter(file => file.type.startsWith('image/')) };
}

function combineText(before: string, after: string) {
  if (!after.trim() || before === after) return before;
  return before.trim() ? `${before}\n\n${after}` : after;
}

export function IntakeDialog({ api, start, lists, onClose, onSaved, onSimilar, onAiSettings }: {
  api: DesktopBridge;
  start: IntakeStart;
  lists: StudyList[];
  onClose: () => void;
  onSaved: (problem: LibraryProblem, draft: IntakeDraft) => void;
  onSimilar: (id: string) => void;
  onAiSettings?: () => void;
}) {
  const heading = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const titleInput = useRef<HTMLInputElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const replacing = useRef<number | undefined>(undefined);
  const current = useRef<IntakeDraft | null>(null);
  const savedFields = useRef<IntakeFields | null>(null);
  const inFlight = useRef<Promise<void> | null>(null);
  const job = useRef<Promise<void> | null>(null);
  const initialized = useRef<Promise<IntakeDraft> | null>(null);
  const initializedAssets = useRef(false);
  const ended = useRef(false);
  const mounted = useRef(false);
  const [draft, setDraft] = useState<IntakeDraft | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [saveState, setSaveState] = useState('');
  const [saveError, setSaveError] = useState('');
  const [actionError, setActionError] = useState('');
  const [discarding, setDiscarding] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [tagText, setTagText] = useState('');
  const [similar, setSimilar] = useState<{ id: string; title: string }[]>([]);
  const frozen = useEditsFrozen();

  const fields = draft?.fields;
  const deferredFields = useDeferredValue(fields) ?? fields;
  const preview = useMemo(() => deferredFields && draft && previewIntake(deferredFields, draft.problemId), [deferredFields, draft?.problemId]);

  const persist = useCallback(async () => {
    while (!ended.current) {
      if (inFlight.current) { await inFlight.current; continue; }
      const snapshot = current.current;
      if (!snapshot || savedFields.current === snapshot.fields) return;
      if (mounted.current) setSaveState('正在保存草稿…');
      const operation = api.saveIntake(snapshot).catch(async error => {
        const canonical = validateIntakeFields(snapshot.fields);
        const readback = await api.beginIntake(start.problemId).catch(() => undefined);
        if (readback?.id === snapshot.id && readback.revision === snapshot.revision + 1
          && JSON.stringify(readback.fields) === JSON.stringify(canonical)) return readback;
        throw error;
      }).then(saved => {
        savedFields.current = snapshot.fields;
        if (current.current) {
          current.current = { ...saved, fields: current.current.fields };
          if (mounted.current) {
            setDraft(current.current); setSaveError('');
            setSaveState(savedFields.current === current.current.fields ? '草稿已保存到本机' : '有未保存的修改');
          }
        }
      }).catch(error => {
        if (mounted.current) { setSaveState('草稿保存失败'); setSaveError(errorText(error)); }
        throw error;
      });
      inFlight.current = operation;
      try { await operation; } finally { if (inFlight.current === operation) inFlight.current = null; }
    }
  }, [api, start.problemId]);

  function update(transform: (value: IntakeFields) => IntakeFields) {
    if (!current.current || ended.current) return;
    current.current = { ...current.current, fields: transform(current.current.fields) };
    setDraft(current.current);
    setSaveState('有未保存的修改');
  }
  function edit(patch: Partial<IntakeFields>) {
    if (job.current || editsFrozen()) return;
    update(value => {
      if (!value.aiReview) return { ...value, ...patch };
      const { aiReview, ...rest } = value;
      const lowConfidence = aiReview.lowConfidence.filter(field => !Object.hasOwn(patch, field));
      const missing = aiReview.missing.filter(field => !Object.hasOwn(patch, field));
      return { ...rest, ...patch, ...((lowConfidence.length || missing.length) && { aiReview: { lowConfidence, missing } }) };
    });
  }

  const isAiCurrent = useCallback((snapshot: IntakeFields) => (
    mounted.current && !ended.current && !job.current && !editsFrozen() && current.current?.fields === snapshot
  ), []);
  async function captureForAi(snapshot: IntakeFields) {
    if (!isAiCurrent(snapshot)) return null;
    await persist();
    return isAiCurrent(snapshot) ? current.current : null;
  }
  function applyExtraction(snapshot: IntakeFields, extraction: IntakeExtraction) {
    if (!isAiCurrent(snapshot)) return false;
    const fields = applyIntakeExtraction(snapshot, extraction);
    update(() => fields);
    setTagText(fields.tags.join('，'));
    return true;
  }

  function act(action: () => Promise<void>, after?: () => void) {
    if (job.current || editsFrozen()) return;
    setBusy(true);
    setActionError('');
    // Defer starting until this operation is visible to the close/maintenance save barrier.
    const operation = Promise.resolve().then(action);
    job.current = operation;
    void operation.then(() => after?.()).catch(error => {
      if (mounted.current) setActionError(errorText(error));
    }).finally(() => {
      if (job.current === operation) job.current = null;
      if (mounted.current) setBusy(false);
    });
  }

  async function addImages(files: File[], replaceIndex?: number) {
    const limit = replaceIndex === undefined ? MAX_IMAGES - (current.current?.fields.images.length ?? 0) : 1;
    const errors: string[] = files.length > limit ? [`最多保留 ${MAX_IMAGES} 张截图，请先移除一张或选择替换。`] : [];
    for (const file of files.slice(0, Math.max(0, limit))) {
      if (!current.current) break;
      try {
        if (file.size > MAX_PROBLEM_IMAGE_BYTES) throw new Error('单张截图最多 8 MiB，请缩小后替换。');
        const image = await api.stageIntakeImage(current.current.id, new Uint8Array(await file.arrayBuffer()));
        insertImage(image, replaceIndex);
      } catch (error) {
        errors.push(`${file.name || '截图'} · ${errorText(error)}`);
      }
    }
    await persist();
    if (errors.length) throw new Error(errors.join('；'));
  }

  function insertImage(image: IntakeImage, replaceIndex?: number) {
    const images = current.current?.fields.images ?? [];
    const existing = images.findIndex(item => item.hash === image.hash);
    if (replaceIndex !== undefined && existing === replaceIndex) return;
    if (existing !== -1) throw new Error(`截图已作为第 ${existing + 1} 张附图添加。`);
    if (replaceIndex === undefined && images.length >= MAX_IMAGES) throw new Error('已添加 3 张截图，请先移除一张。');
    const next = replaceIndex === undefined ? [...images, image] : images.map((item, index) => index === replaceIndex ? image : item);
    if (next.reduce((pixels, item) => pixels + item.width * item.height, 0) > MAX_PROBLEM_IMAGE_SET_PIXELS) throw new Error('截图总像素过大，请缩小或替换图片。');
    update(value => ({ ...value, images: next }));
  }

  useEffect(() => {
    mounted.current = true;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const element = dialog.current;
    element?.showModal();
    const unregister = registerPendingSave('面经速录草稿', async () => {
      await job.current?.catch(() => {});
      await persist();
    });
    return () => { mounted.current = false; unregister(); element?.close(); previous?.focus({ preventScroll: true }); };
  }, [persist]);

  useEffect(() => {
    let active = true;
    initialized.current ??= api.beginIntake(start.problemId);
    void initialized.current.then(value => {
      if (!active) return;
      current.current = value; savedFields.current = value.fields;
      setDraft(value); setTagText(value.fields.tags.join('，')); setLoading(false);
      setSaveState(value.revision ? '已恢复本机草稿' : '草稿自动保存到本机');
      const text = start.text;
      if (text) update(fields => fields.sourceText === undefined
        ? { ...fields, markdown: combineText(fields.markdown, text) }
        : { ...fields, sourceText: combineText(fields.sourceText, text) });
      if (!initializedAssets.current && start.files?.length) {
        initializedAssets.current = true;
        const files = start.files;
        act(async () => addImages(files));
      }
    }).catch(error => {
      if (active) { setActionError(errorText(error)); setLoading(false); }
    });
    return () => { active = false; };
  }, [api, start]);

  useEffect(() => {
    if (loading || busy) return;
    const active = document.activeElement;
    if (active === dialog.current || active === closeButton.current || !dialog.current?.contains(active)) titleInput.current?.focus();
  }, [loading, busy]);

  useEffect(() => {
    if (!fields || savedFields.current === fields || ended.current) return;
    const timer = setTimeout(() => { void persist().catch(() => {}); }, 350);
    return () => clearTimeout(timer);
  }, [fields, persist]);

  const title = fields?.title.trim() ?? '';
  const keywords = fields?.tags.join('\n') ?? '';
  const problemId = draft?.baseVersion ? draft.problemId : undefined;
  useEffect(() => {
    let active = true;
    setSimilar([]);
    if (!title && !keywords) return;
    const timer = setTimeout(() => {
      void api.similarIntake(title, keywords ? keywords.split('\n') : [], problemId).then(rows => { if (active) setSimilar(rows); }).catch(() => {});
    }, 350);
    return () => { active = false; clearTimeout(timer); };
  }, [api, title, keywords, problemId]);

  const disabled = Boolean(!fields || loading || busy || frozen || discarding);
  function close() { act(persist, onClose); }
  function confirm() {
    act(async () => {
      await persist();
      const latest = current.current;
      if (!latest || !previewIntake(latest.fields, latest.problemId).canConfirm) return;
      const problem = await api.confirmIntake(latest.id, latest.revision);
      ended.current = true;
      onSaved(problem, latest);
    });
  }
  function discard() {
    act(async () => {
      const latest = current.current;
      if (!latest) return;
      await inFlight.current?.catch(() => {});
      if (!current.current) return;
      await api.discardIntake(latest.id, current.current.revision);
      ended.current = true;
    }, onClose);
  }
  function openSimilar(id: string) { act(persist, () => onSimilar(id)); }
  function pickFiles(index?: number) {
    if (!picker.current) return;
    replacing.current = index;
    picker.current.multiple = index === undefined;
    picker.current.click();
  }
  function pasteImage() {
    act(async () => {
      const latest = current.current;
      if (!latest) return;
      const image = await api.pasteIntakeImage(latest.id);
      if (!image) throw new Error('剪贴板中没有图片。');
      insertImage(image);
      await persist();
    });
  }
  function moveImage(index: number, to: number) {
    if (!fields) return;
    const images = [...fields.images];
    const image = images.splice(index, 1)[0];
    if (!image) return;
    images.splice(to, 0, image);
    edit({ images });
  }
  function editSignature(patch: Partial<Signature>) {
    if (!fields) return;
    edit({ signature: { ...fields.signature, ...patch } });
  }
  function editSample(index: number, patch: Partial<Sample>) {
    if (!fields) return;
    edit({ samples: fields.samples.map((sample, position) => {
      if (position !== index) return sample;
      const resetReview = sample.expectedReview && (Object.hasOwn(patch, 'input') || Object.hasOwn(patch, 'expected'));
      return {
        ...sample, ...patch,
        ...(resetReview && sample.expectedReview && { hasExpected: false, expectedReview: { ...sample.expectedReview, status: 'pending' } }),
      };
    }) });
  }

  return <dialog ref={dialog} className="intake-dialog" aria-labelledby={heading}
    onCancel={event => { event.preventDefault(); if (discarding) setDiscarding(false); else close(); }}
    onPaste={event => {
      if (disabled || intakePasteIsEditable(event.target)) return;
      const { text, files } = intakePasteContent(event.clipboardData);
      if (!text && !files?.length) return;
      event.preventDefault();
      if (text) edit(fields?.sourceText === undefined ? { markdown: combineText(fields?.markdown ?? '', text) }
        : { sourceText: combineText(fields.sourceText, text) });
      if (files?.length) act(() => addImages(files));
    }}
    onDragOver={event => {
      if (!event.dataTransfer.types.includes('Files')) return;
      event.preventDefault(); if (!disabled) setDragging(true);
    }}
    onDragLeave={event => {
      if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragging(false);
    }}
    onDrop={event => {
      if (!event.dataTransfer.types.includes('Files')) return;
      event.preventDefault(); event.stopPropagation(); setDragging(false);
      const files = Array.from(event.dataTransfer.files);
      if (!disabled && files.length) act(() => addImages(files));
    }}>
    <header className="intake-header">
      <span className="intake-heading-icon"><Icon name="note" size={24} /></span>
      <div><h2 id={heading}>{start.problemId ? '编辑题面 / 样例' : '面经速录'}</h2>
        <p>{start.problemId ? '确认后保存新的题面版本，旧练习仍可查看原版。' : '粘贴原文或拖入截图，补齐题目和样例后直接开练。'}</p></div>
      <button ref={closeButton} type="button" className="text-button intake-close" aria-label="关闭面经速录" disabled={busy || frozen || discarding} onClick={close}>×</button>
    </header>

    {fields && draft ? <div className="intake-columns">
      <section className="intake-editor" aria-label="录入题目">
        <fieldset disabled={disabled} className="intake-fields">
          <section className="intake-section">
            <h3>题目信息</h3>
            <div className="intake-ai-field"><label>标题<input ref={titleInput} value={fields.title} maxLength={200} onChange={event => edit({ title: event.target.value })} /></label><IntakeAiFieldNote review={fields.aiReview} field="title" /></div>
            <div className="intake-field-row">
              <label>来源标签<input value={fields.sourceLabel} placeholder="例如，聊天记录或个人回忆" maxLength={500} onChange={event => edit({ sourceLabel: event.target.value })} /></label>
              <label>导入日期<input type="date" value={fields.importDate} onChange={event => edit({ importDate: event.target.value })} /></label>
            </div>
            <div className="intake-field-row">
              <div className="intake-ai-field"><label>难度<select value={fields.difficulty} onChange={event => edit({ difficulty: event.target.value })}>
                {!DIFFICULTIES.includes(fields.difficulty) && <option>{fields.difficulty}</option>}
                {DIFFICULTIES.map(value => <option key={value}>{value}</option>)}
              </select></label><IntakeAiFieldNote review={fields.aiReview} field="difficulty" /></div>
              <div className="intake-ai-field"><label>算法标签<input value={tagText} maxLength={300} placeholder="用逗号分隔，如 数组，双指针" onChange={event => {
                const text = event.target.value; setTagText(text); edit({ tags: [...new Set(text.split(/[,，、]/).map(tag => tag.trim()).filter(Boolean))] });
              }} /></label><IntakeAiFieldNote review={fields.aiReview} field="tags" /></div>
            </div>
            {similar.length > 0 && <aside className="intake-similar">
              <strong>题库里有相似题</strong><p>打开原题或继续录入当前变体。</p>
              <ul>{similar.map(problem => <li key={problem.id}><button className="text-button" type="button" onClick={() => openSimilar(problem.id)}>{problem.title}</button></li>)}</ul>
            </aside>}
          </section>

          <section className="intake-section">
            <h3>题面和截图</h3>
            <div className="intake-ai-field"><label>题面正文<textarea value={fields.markdown} rows={6} maxLength={262144} aria-label="题面正文" placeholder="粘贴聊天原文或 Markdown" onChange={event => edit({ markdown: event.target.value })} /></label><IntakeAiFieldNote review={fields.aiReview} field="markdown" /></div>
            {fields.sourceText !== undefined && <details className="intake-source-text"><summary>原始面经文字</summary>
              <label>AI 文字素材<textarea aria-label="AI 文字素材" value={fields.sourceText} rows={4} maxLength={262144} placeholder="粘贴用于提取的原文" onChange={event => edit({ sourceText: event.target.value })} /></label>
            </details>}
            <div className="intake-ai-field"><label>数据范围与约束<textarea value={fields.constraints} rows={2} maxLength={16384} placeholder="每行一条，待核对时可先留空" onChange={event => edit({ constraints: event.target.value })} /></label><IntakeAiFieldNote review={fields.aiReview} field="constraints" /></div>
            <div className="intake-field-row">
              <div className="intake-ai-field"><label>输入格式<textarea aria-label="输入格式" value={fields.inputFormat ?? ''} rows={2} maxLength={16384} onChange={event => edit({ inputFormat: event.target.value })} /></label><IntakeAiFieldNote review={fields.aiReview} field="inputFormat" /></div>
              <div className="intake-ai-field"><label>输出格式<textarea aria-label="输出格式" value={fields.outputFormat ?? ''} rows={2} maxLength={16384} onChange={event => edit({ outputFormat: event.target.value })} /></label><IntakeAiFieldNote review={fields.aiReview} field="outputFormat" /></div>
            </div>
            <div className="intake-drop-zone" data-dragging={dragging}>
              <div><strong>题面截图 · {fields.images.length} / {MAX_IMAGES}</strong><p>拖入图片，或从剪贴板取图。</p></div>
              <button type="button" className="button" disabled={fields.images.length >= MAX_IMAGES} onClick={pasteImage}>从剪贴板取图</button>
              <button type="button" className="text-button" disabled={fields.images.length >= MAX_IMAGES} onClick={() => pickFiles()}>选择图片</button>
              <input ref={picker} className="sr-only" type="file" tabIndex={-1} aria-label="选择截图文件" accept={IMAGE_INPUT_ACCEPT} multiple hidden onChange={event => {
                const files = Array.from(event.target.files ?? []);
                const index = replacing.current;
                event.target.value = ''; replacing.current = undefined;
                if (files.length) act(() => addImages(files, index));
              }} />
            </div>
            {fields.images.length > 0 && <ol className="intake-image-list" aria-label="调整截图顺序">{fields.images.map((image, index) => <li key={image.hash + '-' + index}>
              <img src={intakeImageUrl(draft.problemId, image.hash, draft.id)} alt={`截图缩略图 ${index + 1}`} />
              <div><strong>截图 {index + 1}</strong><small>{image.width} × {image.height}</small></div>
              <div className="intake-image-actions">
                <button type="button" className="text-button" aria-label={`上移截图 ${index + 1}`} disabled={index === 0} onClick={() => moveImage(index, index - 1)}>↑</button>
                <button type="button" className="text-button" aria-label={`下移截图 ${index + 1}`} disabled={index === fields.images.length - 1} onClick={() => moveImage(index, index + 1)}>↓</button>
                <button type="button" className="text-button" aria-label={`替换截图 ${index + 1}`} onClick={() => pickFiles(index)}>替换</button>
                <button type="button" className="text-button" aria-label={`移除截图 ${index + 1}`} onClick={() => edit({ images: fields.images.filter((_, position) => position !== index) })}>移除</button>
              </div>
            </li>)}</ol>}
            <IntakeAiExtraction api={api} draft={draft} disabled={disabled} isCurrent={isAiCurrent} capture={captureForAi} onApply={applyExtraction}
              onSettings={onAiSettings ? () => act(persist, onAiSettings) : undefined} />
          </section>

          <section className="intake-section">
            <h3>答题与样例</h3>
            <div className="intake-ai-field"><label>默认模式<select value={fields.mode} onChange={event => edit({ mode: event.target.value === 'function' ? 'function' : 'acm' })}>
              <option value="acm">ACM · 标准输入输出</option><option value="function">函数式 · 按签名传参</option>
            </select></label><IntakeAiFieldNote review={fields.aiReview} field="mode" /></div>
            {fields.mode === 'function' && <div className="intake-signature">
              <div className="intake-field-row">
                <label>函数名<input value={fields.signature.method} maxLength={80} placeholder="例如 sumArray" onChange={event => editSignature({ method: event.target.value, confirmed: false })} /></label>
                <label>参数类型<input value={fields.signature.params} maxLength={1200} placeholder="例如 int[], string（无参数可留空）" onChange={event => editSignature({ params: event.target.value, confirmed: false })} /></label>
              </div>
              <div className="intake-field-row">
                <label>返回类型<input value={fields.signature.returns} maxLength={100} placeholder="例如 int 或 void" onChange={event => editSignature({ returns: event.target.value, confirmed: false })} /></label>
                <label>观测方式<input value={fields.signature.observation} maxLength={16} placeholder="return 或从 1 起的参数编号" onChange={event => editSignature({ observation: event.target.value, confirmed: false })} /></label>
              </div>
              <label className="intake-check"><input type="checkbox" checked={fields.signature.confirmed} onChange={event => editSignature({ confirmed: event.target.checked })} />我已核对签名与观测方式</label>
            </div>}
            <IntakeAiFieldNote review={fields.aiReview} field="samples" />
            {fields.samples.map((sample, index) => <section className="intake-sample" key={index} aria-label={`样例 ${index + 1}`}>
              <div className="intake-sample-heading"><h4>样例 {index + 1}</h4><button type="button" className="text-button" aria-label={`移除样例 ${index + 1}`} onClick={() => edit({ samples: fields.samples.filter((_, position) => position !== index) })}>移除</button></div>
              <label>输入<textarea aria-label={`样例 ${index + 1} 输入`} rows={2} value={sample.input} placeholder={fields.mode === 'function' ? '用 JSON 数组填写全部参数，例如 [[1,2],3]' : '标准输入，可多行'} onChange={event => editSample(index, { input: event.target.value, hasInput: true })} /></label>
              <label className="intake-check"><input type="checkbox" checked={sample.hasInput} onChange={event => editSample(index, { hasInput: event.target.checked })} />输入已核对</label>
              <label>期望输出<textarea aria-label={`样例 ${index + 1} 期望输出`} rows={2} value={sample.expected} placeholder={fields.mode === 'function' ? '填写 JSON 值，如 3 或 ""' : '留空时可勾选下方，表示期望为空字符串'} onChange={event => editSample(index, { expected: event.target.value, hasExpected: true })} /></label>
              {sample.expectedReview && <p className="intake-ai-note">{sample.expectedReview.origin === 'inferred' ? 'AI 推测' : 'AI 摘录'} · {sample.expectedReview.status === 'confirmed' ? '已人工核对' : '待人工核对'}</p>}
              <label className="intake-check"><input type="checkbox" checked={sample.hasExpected} onChange={event => {
                const hasExpected = event.target.checked;
                editSample(index, { hasExpected, ...(sample.expectedReview && { expectedReview: { ...sample.expectedReview, status: hasExpected ? 'confirmed' : 'pending' } }) });
              }} />{sample.expectedReview ? '核对并采用此期望输出' : '有期望输出'}</label>
            </section>)}
            <button type="button" className="button" disabled={fields.samples.length >= ACM_CASE_LIMIT} onClick={() => edit({ samples: [...fields.samples, { ...EMPTY_SAMPLE }] })}>添加样例</button>
          </section>

          <section className="intake-section">
            <h3>加入题单</h3>
            <label>题单<select value={fields.list.kind === 'existing' ? `list:${fields.list.id}` : fields.list.kind} onChange={event => {
              const value = event.target.value;
              edit({ list: value === 'none' ? { kind: 'none' } : value === 'new' ? { kind: 'new', title: '' } : { kind: 'existing', id: value.slice(5) } });
            }}>
              <option value="none">不添加题单</option>{lists.map(list => <option key={list.id} value={`list:${list.id}`}>{list.title}</option>)}<option value="new">新建题单</option>
            </select></label>
            {fields.list.kind === 'new' && <label>新题单名称<input value={fields.list.title} maxLength={200} onChange={event => edit({ list: { kind: 'new', title: event.target.value } })} /></label>}
          </section>
        </fieldset>
      </section>
      <section className="intake-preview" aria-label="题面预览">
        <header className="intake-preview-heading"><h3>题面预览</h3><span><Icon name="note" size={15} />面经导入</span></header>
        {preview && <div className="intake-preview-body">
          <h2>{title || '未命名题目'}</h2>
          <div className="statement-meta"><span>{difficultyLabel(fields.difficulty)}</span><span>{fields.mode === 'function' ? '函数式' : 'ACM'}</span>
            {fields.sourceLabel.trim() && <span>来源标签 · {fields.sourceLabel.trim()}</span>}{fields.importDate && <span>{fields.importDate}</span>}
          </div>
          {[...preview.issues, ...preview.sampleIssues].length > 0 && <aside className="intake-issues"><strong>需要补充或核对</strong><ul>
            {[...preview.issues, ...preview.sampleIssues].map((issue, index) => <li key={index}>{issue}</li>)}
          </ul></aside>}
          {fields.aiReview && (fields.aiReview.lowConfidence.length > 0 || fields.aiReview.missing.length > 0) && <aside className="intake-issues" aria-label="AI 字段核对">
            {fields.aiReview.lowConfidence.length > 0 && <p>AI 低置信 · {fields.aiReview.lowConfidence.map(field => intakeAiFieldLabels[field]).join('、')}</p>}
            {fields.aiReview.missing.length > 0 && <p>AI 未提取 · {fields.aiReview.missing.map(field => intakeAiFieldLabels[field]).join('、')}</p>}
          </aside>}
          <Statement content={preview.content} draftId={draft.id} />
        </div>}
      </section>
    </div> : <p className="intake-loading" role="status">{loading ? '正在打开本机草稿…' : '草稿暂时无法打开。'}</p>}

    <footer className="intake-footer">
      <div className="intake-status"><span role="status">{saveState}</span>{(actionError || saveError) && <p role="alert" className="error-text">{actionError || saveError}</p>}</div>
      {discarding ? <div className="intake-footer-actions"><span>要删除这份未确认的草稿吗？</span><button type="button" className="button" disabled={busy || frozen} onClick={() => setDiscarding(false)}>继续编辑</button><button type="button" className="button" disabled={busy || frozen} onClick={discard}>删除草稿</button></div>
        : <div className="intake-footer-actions">{fields && <button type="button" className="text-button" disabled={disabled} onClick={() => setDiscarding(true)}>放弃草稿</button>}<button type="button" className="button" disabled={busy || frozen} onClick={close}>{fields ? '暂存并关闭' : '关闭'}</button>
          <button type="button" className="button primary" disabled={disabled || !preview?.canConfirm} onClick={confirm}>{start.problemId ? '保存新版本' : '确认并打开工作台'}</button></div>}
    </footer>
  </dialog>;
}
