import { useEffect, useId, useRef, useState } from 'react';
import type { AuthoringAiPreview, AuthoringRequest } from '../shared/authoring-ai';
import type { DesktopBridge } from '../shared/bridge';
import { languageLabel } from '../shared/languages';
import { editsFrozen } from './pending-saves';
import { errorText } from './ui';

type ScriptLanguage = 'python' | 'node';
export type StressAiRequest =
  | Omit<Extract<AuthoringRequest, { kind: 'reference' }>, 'requestId'>
  | Omit<Extract<AuthoringRequest, { kind: 'generator' }>, 'requestId'>
  | Omit<Extract<AuthoringRequest, { kind: 'diagnose' }>, 'requestId'>;

type DialogState =
  | { kind: 'preparing' }
  | { kind: 'ready' | 'running'; preview: AuthoringAiPreview }
  | { kind: 'failed'; message: string }
  | { kind: 'code'; code: string }
  | { kind: 'diagnosis'; text: string };

const titles = { reference: '生成小规模参考解', generator: '按题面生成数据脚本', diagnose: '发送反例诊断' } satisfies Record<StressAiRequest['kind'], string>;
const scriptLabel = (language: ScriptLanguage) => language === 'node' ? 'Node' : 'Python';

export function StressAiDialog({ api, request, blocked, targetChanged, versionNotice, onClose, onApply }: {
  api: DesktopBridge;
  request: StressAiRequest;
  blocked: boolean;
  targetChanged: boolean;
  versionNotice?: string;
  onClose: () => void;
  onApply: (code: string, language: ScriptLanguage) => boolean;
}) {
  const heading = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const active = useRef<{ id: string; sending: boolean } | null>(null);
  const [scriptLanguage, setScriptLanguage] = useState<ScriptLanguage>(request.kind === 'generator' ? request.language : 'python');
  const [state, setState] = useState<DialogState>({ kind: 'preparing' });
  const [retry, setRetry] = useState(0);
  const [applyError, setApplyError] = useState('');
  const target = request.kind === 'reference' ? `${languageLabel(request.language)} 参考解编辑器` : `${scriptLabel(scriptLanguage)} 数据生成脚本编辑器`;

  useEffect(() => {
    const element = dialog.current;
    const opener = document.activeElement;
    element?.showModal();
    return () => {
      element?.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    const id = crypto.randomUUID();
    const input: AuthoringRequest = request.kind === 'generator'
      ? { ...request, requestId: id, language: scriptLanguage }
      : { ...request, requestId: id };
    active.current = { id, sending: false };
    setState({ kind: 'preparing' });
    void api.prepareAuthoringAi(input).then(preview => {
      if (active.current?.id !== id) { void api.cancelAuthoringAi(id).catch(() => {}); return; }
      if (preview.requestId !== id || preview.kind !== request.kind) throw new Error('发送预览已失效，请重新查看。');
      setState({ kind: 'ready', preview });
    }).catch(error => {
      if (active.current?.id === id) setState({ kind: 'failed', message: errorText(error) });
    });
    return () => {
      if (active.current?.id === id) {
        active.current = null;
        void api.cancelAuthoringAi(id).catch(() => {});
      }
    };
  }, [api, request, retry, scriptLanguage]);

  async function send() {
    const pending = active.current;
    if (state.kind !== 'ready' || !state.preview.hasKey || !state.preview.provider || state.preview.unavailable
      || !pending || pending.id !== state.preview.requestId || pending.sending || blocked || targetChanged || editsFrozen()) return;
    pending.sending = true;
    setState({ kind: 'running', preview: state.preview });
    try {
      const result = await api.runAuthoringAi(pending.id);
      if (active.current !== pending) return;
      if (result.requestId !== pending.id || result.kind !== request.kind) throw new Error('AI 返回的结果与本次请求不匹配。');
      setState(result.kind === 'diagnose' ? { kind: 'diagnosis', text: result.diagnosis } : { kind: 'code', code: result.code });
    } catch (error) {
      if (active.current === pending) setState({ kind: 'failed', message: errorText(error) });
    } finally {
      if (active.current === pending) active.current = null;
    }
  }

  function apply() {
    if (state.kind !== 'code' || !state.code.trim() || blocked || targetChanged || editsFrozen()) return;
    try {
      if (onApply(state.code, scriptLanguage)) onClose();
      else setApplyError('编辑器状态已变化。可复制此草稿，再按需合并。');
    } catch (error) { setApplyError(errorText(error)); }
  }

  const preview = state.kind === 'ready' || state.kind === 'running' ? state.preview : null;
  const unavailable = preview?.unavailable || (preview && (!preview.provider || !preview.hasKey) ? '请在学习设置中配置 AI 提供商和 API Key。' : null);
  const isResult = state.kind === 'code' || state.kind === 'diagnosis';
  return <dialog ref={dialog} className="stress-fill-dialog stress-ai-dialog" aria-labelledby={heading}
    onCancel={event => { event.preventDefault(); onClose(); }}>
    <div className="stress-ai-content">
      <h3 id={heading}>{titles[request.kind]}</h3>
      {request.kind === 'generator' && !isResult && <label className="stress-ai-field">脚本语言
        <select value={scriptLanguage} disabled={state.kind === 'running'} onChange={event => {
          const language = event.currentTarget.value;
          if ((language === 'python' || language === 'node') && language !== scriptLanguage) {
            setState({ kind: 'preparing' });
            setScriptLanguage(language);
          }
        }}><option value="python">Python</option><option value="node">Node</option></select>
      </label>}
      {request.kind !== 'diagnose' && <p className="stress-note">应用到 {target}。应用后由你启动对拍。</p>}
      {versionNotice && <p className="stress-stale" role="status">{versionNotice}</p>}
      {targetChanged && <p className="stress-stale" role="status">编辑器已有新修改。可复制预览中的代码，再按需合并。</p>}
      {state.kind === 'preparing' && <p className="stress-note" role="status">正在准备发送预览…</p>}
      {preview && <>
        {preview.provider && <dl className="stress-snapshot-meta">
          <dt>AI 模型</dt><dd>{preview.provider.model}</dd>
          <dt>发送地址</dt><dd>{preview.provider.endpoint}</dd>
        </dl>}
        <div className="stress-ai-field"><strong>将发送的内容</strong><pre aria-label="将发送的内容">{preview.text}</pre></div>
      </>}
      {unavailable && <p className="error-text" role="alert">{unavailable}</p>}
      {state.kind === 'running' && <p className="stress-note" role="status">正在等待 AI 回复…</p>}
      {state.kind === 'failed' && <p className="error-text" role="alert">{state.message}</p>}
      {state.kind === 'code' && <label className="stress-ai-field">AI 代码预览
        <textarea rows={12} spellCheck={false} value={state.code} onChange={event => {
          setApplyError(''); setState({ kind: 'code', code: event.currentTarget.value });
        }} />
      </label>}
      {state.kind === 'diagnosis' && <div className="stress-ai-field"><strong>AI 诊断</strong><pre aria-label="AI 诊断">{state.text}</pre></div>}
      {applyError && <p className="error-text" role="alert">{applyError}</p>}
      <div className="button-row">
        {state.kind === 'ready' && <button type="button" className="button primary" disabled={blocked || targetChanged || Boolean(unavailable)} onClick={() => { void send(); }}>确认发送</button>}
        {state.kind === 'failed' && <button type="button" className="button" disabled={blocked || targetChanged} onClick={() => setRetry(value => value + 1)}>重新查看发送内容</button>}
        {state.kind === 'code' && <button type="button" className="button primary" disabled={blocked || targetChanged || !state.code.trim()} onClick={apply}>应用到{target}</button>}
        <button type="button" className="button" onClick={onClose}>{state.kind === 'running' ? '取消请求' : isResult ? '关闭' : '取消'}</button>
      </div>
    </div>
  </dialog>;
}
