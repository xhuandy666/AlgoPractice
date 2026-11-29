import { useCallback, useEffect, useRef, useState } from 'react';
import type { AuthoringAiPreview, ExtractField, IntakeExtraction } from '../shared/authoring-ai';
import type { DesktopBridge } from '../shared/bridge';
import { INTAKE_EXTRACT_FIELDS, intakeImageUrl, type IntakeDraft, type IntakeFields } from '../shared/interview-intake';
import { errorText } from './ui';

export const intakeAiFieldLabels: Record<ExtractField, string> = {
  title: '标题', mode: '默认模式', difficulty: '难度', tags: '算法标签', markdown: '题面正文',
  constraints: '数据范围与约束', inputFormat: '输入格式', outputFormat: '输出格式', samples: '样例',
};
const visionLabels = { supported: '支持视觉', 'text-only': '仅文本', unknown: '视觉能力未知' };
type Request = { id: string; fields: IntakeFields; sent: boolean };
type Stage =
  | { kind: 'closed' | 'select'; message?: string }
  | { kind: 'preparing' }
  | { kind: 'preview' | 'running'; preview: AuthoringAiPreview; slots: number[] }
  | { kind: 'result'; extraction: IntakeExtraction; error?: string }
  | { kind: 'error'; message: string; hadImages: boolean };

function sendBlocker(preview: AuthoringAiPreview) {
  if (!preview.provider) return preview.unavailable ?? '请先在学习设置配置 AI 接口和 API Key。';
  if (!preview.hasKey) return '当前接口没有 API Key，可去设置配置或继续离线录入。';
  if (preview.images.length && preview.provider.vision !== 'supported') {
    return preview.provider.vision === 'text-only' ? '该模型只接收文字。可仅提取文字或去设置更换视觉模型。'
      : '视觉能力未知。可仅提取文字或去设置选择并标记支持视觉的模型。';
  }
  return preview.unavailable;
}

function ExtractionReview({ extraction }: { extraction: IntakeExtraction }) {
  return <>
    <p>选择填入后，下列建议会填入可编辑草稿，提取的样例会追加到现有样例。</p>
    <dl className="intake-ai-result">
      {INTAKE_EXTRACT_FIELDS.map(field => {
        const value = extraction[field];
        if (field === 'samples') return null;
        if (value === undefined && !extraction.missing.includes(field) && !extraction.lowConfidence.includes(field)) return null;
        const text = field === 'mode' ? (value === 'function' ? '函数式' : value === 'acm' ? 'ACM' : '') : Array.isArray(value) ? value.join('，') : value;
        return <div key={field}><dt>{intakeAiFieldLabels[field]} <IntakeAiFieldNote review={extraction} field={field} /></dt>{text && <dd>{text}</dd>}</div>;
      })}
      {(extraction.samples || extraction.missing.includes('samples') || extraction.lowConfidence.includes('samples')) &&
        <div><dt>样例 <IntakeAiFieldNote review={extraction} field="samples" /></dt>
          {extraction.samples?.map((sample, index) => <dd key={index} className="intake-ai-sample-result">
            <strong>样例 {index + 1}</strong>
            <span>输入 {sample.input === undefined ? '待补充' : sample.input === '' ? '（空字符串）' : sample.input}</span>
            {sample.expectedSource === 'missing' || sample.expected === undefined ? <span>期望输出待补充</span> :
              <span><b className="intake-ai-note">{sample.expectedSource === 'inferred' ? 'AI 推测' : 'AI 摘录'} · 待核对</b> {sample.expected || '（空字符串）'}</span>}
          </dd>)}
        </div>}
    </dl>
  </>;
}

export function IntakeAiFieldNote({ review, field }: { review?: Pick<IntakeExtraction, 'missing' | 'lowConfidence'>; field: ExtractField }) {
  const note = review?.missing.includes(field) ? 'AI 未提取' : review?.lowConfidence.includes(field) ? 'AI 低置信 · 请核对' : '';
  return note ? <span className="intake-ai-note">{note}</span> : null;
}

export function IntakeAiExtraction({ api, draft, disabled, isCurrent, capture, onApply, onSettings }: {
  api: DesktopBridge;
  draft: IntakeDraft;
  disabled: boolean;
  isCurrent: (fields: IntakeFields) => boolean;
  capture: (fields: IntakeFields) => Promise<IntakeDraft | null>;
  onApply: (fields: IntakeFields, extraction: IntakeExtraction) => boolean;
  onSettings?: () => void;
}) {
  const { fields } = draft;
  const source = fields.sourceText ?? fields.markdown;
  const [includeText, setIncludeText] = useState(true);
  const [imageSelection, setImageSelection] = useState<{ images: IntakeFields['images']; slots: number[] } | null>(null);
  const [stage, setStage] = useState<Stage>({ kind: 'closed' });
  const active = useRef<Request | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const resultPanel = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const shown = stage.kind !== 'closed';
  const selected = imageSelection?.images === fields.images ? imageSelection.slots : [];
  const hasText = Boolean(source.trim());
  const release = useCallback(() => {
    const request = active.current;
    active.current = null;
    if (request) void api.cancelAuthoringAi(request.id).catch(() => {});
  }, [api]);
  useEffect(() => release, [release]);
  useEffect(() => {
    if (active.current && (disabled || !isCurrent(active.current.fields))) {
      release();
      setStage({ kind: 'select', message: '草稿已变更，请重新核对发送内容。' });
    }
  }, [disabled, fields, isCurrent, release]);
  useEffect(() => {
    if (shown) heading.current?.focus({ preventScroll: true });
  }, [shown]);
  useEffect(() => {
    if (stage.kind === 'result' && document.activeElement === heading.current) resultPanel.current?.scrollIntoView({ block: 'nearest' });
  }, [stage.kind]);

  function open() {
    setIncludeText(hasText);
    setImageSelection({ images: fields.images, slots: fields.images.map((_, index) => index) });
    setStage({ kind: 'select' });
  }
  function close() {
    release();
    setStage({ kind: 'closed' });
    requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
  }
  function select(nextText: boolean, nextSlots: number[]) {
    release();
    setIncludeText(nextText);
    setImageSelection({ images: fields.images, slots: nextSlots });
    setStage({ kind: 'select' });
  }
  function current(request: Request) {
    return active.current === request && isCurrent(request.fields);
  }
  async function prepare(text: boolean, selectedSlots: number[]) {
    if (disabled || !isCurrent(fields) || (!text && !selectedSlots.length)) return;
    const slots = [...selectedSlots].sort((first, second) => first - second);
    const imageHashes = slots.map(slot => fields.images[slot].hash);
    release();
    const request: Request = { id: crypto.randomUUID(), fields, sent: false };
    active.current = request;
    setStage({ kind: 'preparing' });
    try {
      const snapshot = await capture(fields);
      if (!snapshot || !current(request)) return;
      const preview = await api.prepareAuthoringAi({ kind: 'extract', requestId: request.id, draftId: snapshot.id, revision: snapshot.revision, includeText: text, imageHashes });
      if (!current(request)) {
        void api.cancelAuthoringAi(request.id).catch(() => {});
        return;
      }
      if (preview.requestId !== request.id || preview.kind !== 'extract' || preview.images.length !== imageHashes.length
        || preview.images.some((image, index) => image.hash !== imageHashes[index])) throw new Error('发送预览与当前草稿不匹配。');
      setStage({ kind: 'preview', preview, slots });
    } catch (error) {
      if (!current(request)) return;
      release();
      setStage({ kind: 'error', message: errorText(error), hadImages: Boolean(imageHashes.length) });
    }
  }
  async function send(preview: AuthoringAiPreview, slots: number[]) {
    const request = active.current;
    if (!request || !current(request) || request.id !== preview.requestId || request.sent || sendBlocker(preview)) return;
    request.sent = true;
    heading.current?.focus({ preventScroll: true });
    setStage({ kind: 'running', preview, slots });
    try {
      const result = await api.runAuthoringAi(request.id);
      if (!current(request)) return;
      if (result.requestId !== request.id || result.kind !== 'extract') throw new Error('提取结果与当前草稿不匹配。');
      setStage({ kind: 'result', extraction: result.extraction });
    } catch (error) {
      if (!current(request)) return;
      release();
      setStage({ kind: 'error', message: errorText(error), hadImages: Boolean(preview.images.length) });
    }
  }
  function apply(extraction: IntakeExtraction) {
    const request = active.current;
    if (!request || !current(request)) return;
    try {
      if (onApply(request.fields, extraction)) {
        release();
        setStage({ kind: 'closed', message: '已填入可编辑草稿，请核对字段和样例。' });
        requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
      }
    } catch (error) { setStage({ kind: 'result', extraction, error: errorText(error) }); }
  }
  function prepareTextOnly() {
    setIncludeText(true);
    setImageSelection({ images: fields.images, slots: [] });
    void prepare(true, []);
  }

  if (stage.kind === 'closed') return <div className="intake-ai-entry">
    <button ref={trigger} type="button" className="button" disabled={disabled || (!hasText && !fields.images.length)} onClick={open}>AI 提取</button>
    {stage.message && <span role="status">{stage.message}</span>}
  </div>;

  const confirmedScope = stage.kind === 'preview' || stage.kind === 'running' ? stage : null;
  const preview = confirmedScope?.preview;
  const blocker = preview ? sendBlocker(preview) : undefined;
  const canChange = stage.kind === 'select' || stage.kind === 'preview' || stage.kind === 'error';
  const textOnly = hasText && ((stage.kind === 'preview' && blocker && preview?.hasKey && preview.images.length) || (stage.kind === 'error' && stage.hadImages));
  return <section className="intake-ai-panel" aria-label="AI 提取">
    <div className="intake-ai-heading">
      <h4 ref={heading} tabIndex={-1}>AI 提取</h4>
      <button type="button" className="text-button" onClick={close}>{stage.kind === 'running' ? '取消提取' : '关闭 AI 提取'}</button>
    </div>
    {canChange && <div className="intake-ai-options">
      <p>选择交给模型的素材，再核对本次发送内容。</p>
      {hasText && <label className="intake-check"><input type="checkbox" checked={includeText} onChange={event => select(event.target.checked, selected)} />发送面经文字</label>}
      {fields.images.map((image, index) => <label key={image.hash + '-' + index} className="intake-check">
        <input type="checkbox" checked={selected.includes(index)} onChange={event => select(includeText, event.target.checked ? [...selected, index] : selected.filter(slot => slot !== index))} />发送截图 {index + 1}
      </label>)}
      {stage.kind !== 'preview' && <button type="button" className="button" disabled={disabled || (!(includeText && hasText) && !selected.length)} onClick={() => void prepare(includeText && hasText, selected)}>核对发送内容</button>}
    </div>}
    {stage.kind === 'select' && stage.message && <p role="status">{stage.message}</p>}
    {stage.kind === 'preparing' && <p role="status">正在准备发送预览…</p>}
    {preview && confirmedScope && <div className="intake-ai-consent" aria-label="本次发送内容">
      <strong>本次发送内容</strong>
      {preview.provider && <p>模型 <b>{preview.provider.model}</b> · {visionLabels[preview.provider.vision]}<small>{preview.provider.endpoint}</small></p>}
      {preview.text ? <pre aria-label="将发送的文字">{preview.text}</pre> : <p>本次选择了截图素材。</p>}
      {preview.images.length > 0 && <ul aria-label="将发送的本地截图">{preview.images.map((image, index) => {
        const number = confirmedScope.slots[index] + 1;
        return <li key={number}><img src={intakeImageUrl(draft.problemId, image.hash, draft.id)} alt={`将发送的截图 ${number}`} /><span>截图 {number}<small>{image.width} × {image.height}</small></span></li>;
      })}</ul>}
      {blocker && <p role="status" className="intake-ai-note">{blocker}</p>}
      {stage.kind === 'running' ? <p role="status">模型正在提取，仍可继续编辑草稿…</p> :
        <button type="button" className="button primary" disabled={disabled || Boolean(blocker)} onClick={() => void send(preview, confirmedScope.slots)}>发送并提取</button>}
    </div>}
    {stage.kind === 'error' && <p role="alert" className="error-text">{stage.message} 可重新提取，或继续离线录入。</p>}
    {(textOnly || (onSettings && ((stage.kind === 'preview' && blocker) || stage.kind === 'error'))) && <div className="intake-ai-actions">
      {textOnly && <button type="button" className="button" onClick={prepareTextOnly}>只提取文字</button>}
      {onSettings && <button type="button" className="text-button" onClick={onSettings}>去 AI 设置</button>}
    </div>}
    {stage.kind === 'result' && <div ref={resultPanel} className="intake-ai-consent" aria-label="AI 提取结果">
      <strong>核对提取结果</strong>
      <ExtractionReview extraction={stage.extraction} />
      {stage.error && <p role="alert" className="error-text">{stage.error}</p>}
      <button type="button" className="button primary" disabled={disabled} onClick={() => apply(stage.extraction)}>填入可编辑草稿</button>
    </div>}
  </section>;
}
