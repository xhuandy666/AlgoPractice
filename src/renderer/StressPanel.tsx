import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type Ref } from 'react';
import type { Language, ProblemAdapter } from '../runner/types';
import type { DesktopBridge } from '../shared/bridge';
import { LANGUAGES, languageLabel } from '../shared/languages';
import { getStressInput, isStressLanguage, STRESS_LIMITS, validateStressComparison, validateStressConfig,
  type StressComparison, type StressConfig, type StressCounterexample, type StressInput, type StressObservation, type StressSnapshot, type StressStart } from '../shared/stress';
import { validateStressGenerator, type StressGenerator } from '../shared/stress-generator';
import { StressAiDialog, type StressAiRequest } from './StressAiDialog';
import { Editor } from './Editor';
import { generatorIssue, StressGeneratorSettings, stressGeneratorLabel, StressNumber } from './StressGeneratorSettings';
import { StressOracleHistory } from './StressOracleHistory';
import { stressComparisonLabel, stressInputText, stressValueText } from './stress-display';
import { errorText, Icon, statusText } from './ui';
import type { useStressTest } from './useStressTest';
import './stress-panel.css';

type StressControls = ReturnType<typeof useStressTest>;
type StressContext = Omit<StressSnapshot, 'candidateLanguage' | 'config' | 'adapter'> & {
  candidateLanguage: Language;
  adapter?: ProblemAdapter;
  scopeId: string;
};
type NumberSetting = 'seed' | 'timeoutMs';
type AiIntent = { ownerVersion: string; ownerScope: string } & (
  | { kind: 'reference'; oracle: Pick<StressConfig, 'oracleCode' | 'oracleLanguage' | 'oracleSource'> }
  | { kind: 'generator'; generator: StressConfig['generator']; revision: number; language: 'python' | 'node'; nodePath: string }
  | { kind: 'diagnose'; item: StressCounterexample; useReduced: boolean }
);
const failureText = { different: '输出不同', runtime_error: '待测解运行异常', timeout: '待测解超时' } satisfies Record<StressCounterexample['kind'], string>;
const runLabel = { generate: '本次对拍', original: '重放原运行', current: '用当前代码复测', shrink: '缩小反例' } satisfies Record<StressStart['kind'], string>;

function matchesOracle(config: StressConfig, original: Pick<StressConfig, 'oracleCode' | 'oracleLanguage' | 'oracleSource'>) {
  return config.oracleLanguage === original.oracleLanguage && config.oracleCode === original.oracleCode && config.oracleSource === original.oracleSource;
}

function diagnosisNotice(snapshot: StressSnapshot, context: StressContext, config: StressConfig, useReduced: boolean) {
  const example = useReduced ? '最小已验证反例' : '原始反例';
  const codeChanged = snapshot.candidateCode !== context.candidateCode || snapshot.candidateLanguage !== context.candidateLanguage
    || snapshot.config.oracleCode !== config.oracleCode || snapshot.config.oracleLanguage !== config.oracleLanguage;
  return codeChanged
    ? `当前代码与反例快照不同。诊断使用${example}保留的两份代码。`
    : `诊断使用${example}保存的输入、结果和两份代码。`;
}

function snapshotStale(snapshot: StressSnapshot, context: StressContext, config: StressConfig) {
  const saved = snapshot.config;
  return snapshot.problemVersion !== context.problemVersion || snapshot.candidateLanguage !== context.candidateLanguage || snapshot.candidateCode !== context.candidateCode
    || (snapshot.answerFormat === 'acm' && !saved.comparison && !config.comparison && snapshot.acmCompare !== context.acmCompare)
    || saved.oracleLanguage !== config.oracleLanguage || saved.oracleCode !== config.oracleCode || saved.seed !== config.seed
    || saved.rounds !== config.rounds || saved.timeoutMs !== config.timeoutMs || saved.templateVersion !== config.templateVersion
    || saved.minLength !== config.minLength || saved.maxLength !== config.maxLength || saved.minValue !== config.minValue || saved.maxValue !== config.maxValue
    || JSON.stringify(saved.generator) !== JSON.stringify(config.generator) || JSON.stringify(saved.comparison) !== JSON.stringify(config.comparison);
}

function SnapshotDetails({ snapshot }: { snapshot: StressSnapshot }) {
  const { config } = snapshot;
  return <details className="stress-snapshot">
    <summary>查看运行快照</summary>
    <dl className="stress-snapshot-meta">
      <dt>题目版本</dt><dd>{snapshot.problemVersion}</dd>
      <dt>运行格式</dt><dd>{snapshot.answerFormat === 'acm' ? 'ACM · 标准输入输出' : `函数式 · ${snapshot.adapter?.method ?? ''}`}</dd>
      <dt>输入设置</dt><dd>{stressGeneratorLabel(config.generator)} · 种子 {config.seed} · {config.rounds} 轮</dd>
      <dt>比较规则</dt><dd>{stressComparisonLabel({ ...snapshot, comparison: config.comparison })}</dd>
      <dt>单组限时</dt><dd>每方 {config.timeoutMs} ms</dd>
      {config.oracleSource && <><dt>参考解来源</dt><dd>{config.oracleSource.source === 'official' ? '力扣提交' : '本地运行'} · {config.oracleSource.codeHash}</dd></>}
    </dl>
    <div className="stress-snapshot-code">
      <details><summary>待测代码 · {languageLabel(snapshot.candidateLanguage)}</summary><pre>{snapshot.candidateCode}</pre></details>
      <details><summary>参考解 · {languageLabel(config.oracleLanguage)}</summary><pre>{config.oracleCode}</pre></details>
      {config.generator?.kind === 'script' && <details><summary>生成脚本</summary><pre>{config.generator.code}</pre></details>}
    </div>
  </details>;
}

function Observation({ label, observation, format }: { label: string; observation: StressObservation; format: StressSnapshot['answerFormat'] }) {
  const debugOut = format === 'function' && observation.stdout;
  return <div>
    <h4>{label}</h4>
    <pre>{observation.actual === undefined ? statusText[observation.status] : stressValueText(observation.actual, format) || '（空输出）'}</pre>
    {observation.message && <p className="stress-observation-note">{observation.message}</p>}
    {(debugOut || observation.stderr) && <details>
      <summary>调试输出</summary>
      {debugOut && <pre aria-label="标准输出">{debugOut}</pre>}
      {observation.stderr && <pre aria-label="标准错误">{observation.stderr}</pre>}
    </details>}
  </div>;
}

type ExampleView = { input: StressInput; candidate: StressObservation; oracle: StressObservation };

function Counterexample({ title, item, view, stale, actions, original, children, headingRef }: {
  title: string; item: StressCounterexample; view: ExampleView; stale: boolean;
  actions?: React.ReactNode; children?: React.ReactNode; original?: boolean; headingRef?: Ref<HTMLHeadingElement>;
}) {
  const titleId = useId();
  const format = item.snapshot.answerFormat;
  return <article className="stress-counterexample" aria-labelledby={titleId}>
    <header><h3 id={titleId} ref={headingRef}>{title}</h3><span>第 {item.round} 轮 · {failureText[item.kind]}</span></header>
    {original && <p className="stress-note">原始反例</p>}
    {stale && <p className="stress-stale">此反例使用先前的题面、代码或配置。</p>}
    <div className="stress-counterexample-values">
      <div><h4>{format === 'acm' ? '标准输入' : '函数参数'}</h4><pre>{stressInputText(view.input) || (format === 'acm' ? '（空输入）' : '（无参数）')}</pre></div>
      <Observation label="待测输出" observation={view.candidate} format={format} />
      <Observation label="参考输出" observation={view.oracle} format={format} />
    </div>
    {children}
    {actions}
    <SnapshotDetails snapshot={item.snapshot} />
  </article>;
}

function FillPreview({ item, view, useReduced, currentVersion, onClose, onFill }: {
  item: StressCounterexample; view: ExampleView; useReduced: boolean; currentVersion: string; onClose: () => void; onFill: () => Promise<void>;
}) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { snapshot } = item;
  const staleProblem = snapshot.problemVersion !== currentVersion;
  useEffect(() => {
    const element = dialog.current;
    const opener = document.activeElement;
    element?.showModal();
    return () => { element?.close(); if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true }); };
  }, []);
  async function fill() {
    if (busy || staleProblem) return;
    setError(''); setBusy(true);
    try { await onFill(); onClose(); }
    catch (error) { setError(errorText(error)); setBusy(false); }
  }
  return <dialog ref={dialog} className="stress-fill-dialog" aria-labelledby={id} onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
    <h3 id={id}>预览填入本地测试</h3>
    <p className="stress-note">将{useReduced ? '最小已验证反例' : '原始反例'}追加为个人调试用例。</p>
    <dl className="stress-snapshot-meta">
      <dt>{snapshot.answerFormat === 'acm' ? '标准输入' : '输入（每行一个参数）'}</dt><dd><pre>{stressInputText(view.input) || (snapshot.answerFormat === 'acm' ? '（空输入）' : '（无参数）')}</pre></dd>
      <dt>参考输出</dt><dd><pre>{stressValueText(view.oracle.actual, snapshot.answerFormat) || '（空输出）'}</pre></dd>
      <dt>比较方式</dt><dd>{stressComparisonLabel({ ...snapshot, comparison: snapshot.config.comparison })}</dd>
      <dt>来源</dt><dd>{languageLabel(snapshot.config.oracleLanguage)} 参考解 · 题目版本 {snapshot.problemVersion}
        {snapshot.config.oracleSource && <> · 代码版本 {snapshot.config.oracleSource.codeHash.slice(0, 12)}</>}</dd>
    </dl>
    {staleProblem && <p className="error-text" role="alert">此反例来自先前的题目版本，可在对应版本的练习中回填。</p>}
    {error && <p className="error-text" role="alert">{error}</p>}
    <div className="button-row">
      <button type="button" className="button primary" disabled={busy || staleProblem || view.oracle.actual === undefined} onClick={() => { void fill(); }}>
        {busy ? '正在添加…' : '确认添加个人用例'}
      </button>
      <button type="button" className="button" disabled={busy} onClick={onClose}>取消</button>
    </div>
  </dialog>;
}

function acmRule(value: string): StressComparison | undefined {
  if (value === 'exact' || value === 'normalized' || value === 'unordered-lines') return { kind: value };
  if (value === 'float-tokens') return { kind: value, absoluteTolerance: 1e-9, relativeTolerance: 1e-9 };
  return undefined;
}

export function StressPanel({ api, context, controls, editingLocked, blocked, canStart, onFill }: {
  api: DesktopBridge; context: StressContext; controls: StressControls; editingLocked: boolean; blocked: boolean;
  canStart: () => boolean; onFill: (item: StressCounterexample, useReduced: boolean) => Promise<void>;
}) {
  const [invalid, setInvalid] = useState<Partial<Record<NumberSetting, number>>>({});
  const [generatorDraft, setGeneratorDraft] = useState<StressGenerator>();
  const generatorRevision = useRef(0);
  const [comparisonDraft, setComparisonDraft] = useState<Extract<StressComparison, { kind: 'float-tokens' }>>();
  const [preview, setPreview] = useState<{ item: StressCounterexample; view: ExampleView; useReduced: boolean } | null>(null);
  const [aiIntent, setAiIntent] = useState<AiIntent | null>(null);
  const [error, setError] = useState('');
  const [notification, setNotification] = useState('');
  const reducedHeading = useRef<HTMLHeadingElement>(null);
  const revealReduction = useRef<{ runId: string; context: StressContext; trigger: HTMLButtonElement } | null>(null);
  const { activeTask, currentTask, currentFinish, currentLoad, counterexample, stopError } = controls;
  const { problemId, problemVersion, answerFormat, scopeId, candidateCode, candidateLanguage } = context;
  const aiRequest = useMemo<StressAiRequest | null>(() => {
    if (!aiIntent || aiIntent.ownerVersion !== problemVersion || aiIntent.ownerScope !== scopeId) return null;
    const scope = { problemId, problemVersion, answerFormat };
    if (aiIntent.kind === 'diagnose') return { ...scope, problemVersion: aiIntent.item.snapshot.problemVersion,
      kind: 'diagnose', counterexampleId: aiIntent.item.runId, useReduced: aiIntent.useReduced };
    if (aiIntent.kind === 'reference') return { ...scope, kind: 'reference', language: aiIntent.oracle.oracleLanguage };
    return { ...scope, kind: 'generator', language: aiIntent.language };
  }, [aiIntent, problemId, problemVersion, answerFormat, scopeId]);
  useEffect(() => { setAiIntent(null); }, [problemVersion, scopeId]);
  useEffect(() => { if (currentLoad?.kind !== 'ready') setAiIntent(null); }, [currentLoad?.kind]);
  useLayoutEffect(() => {
    const pending = revealReduction.current;
    if (!pending) return;
    if (pending.context.problemVersion !== problemVersion || pending.context.scopeId !== scopeId
      || pending.context.candidateCode !== candidateCode || pending.context.candidateLanguage !== candidateLanguage) {
      revealReduction.current = null;
      return;
    }
    if (currentTask || !currentFinish) return;
    revealReduction.current = null;
    if (currentFinish.kind !== 'result' || currentFinish.result.runId !== pending.runId
      || currentFinish.result.status !== 'counterexample' || !currentFinish.result.reduction) return;
    const active = document.activeElement;
    if (active === pending.trigger || active === document.body) reducedHeading.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [currentTask, currentFinish, problemVersion, scopeId, candidateCode, candidateLanguage]);
  if (!currentLoad || currentLoad.kind === 'loading') return <p className="stress-note" role="status">正在读取对拍配置…</p>;
  if (currentLoad.kind === 'failed') return <div className="stress-unavailable" role="alert"><p>{currentLoad.message}</p><button type="button" className="button" onClick={controls.retryRead}>重新读取</button></div>;
  const config = currentLoad.config;
  const generator = generatorDraft ?? config.generator;
  const scriptOrTemplateIssue = generatorIssue(generator, context.answerFormat, context.adapter);
  const comparison = context.answerFormat === 'acm' ? comparisonDraft ?? config.comparison : undefined;
  const comparisonText = stressComparisonLabel({ answerFormat: context.answerFormat, comparison, acmCompare: context.acmCompare,
    adapter: context.adapter?.kind === 'design' ? undefined : context.adapter });
  const configInvalid = Object.values(invalid).some(value => value !== undefined);
  const actionLocked = Boolean(activeTask) || blocked;
  const missingCode = !context.candidateCode.trim() ? '请在主编辑器填写待测代码。' : !config.oracleCode.trim() ? '填写参考解后开始对拍。' : null;
  const unsupported = context.answerFormat === 'function' && (!context.adapter || context.adapter.kind === 'design')
    ? '函数式对拍适用于普通函数题。此题可以使用 ACM 格式运行自定义输入。' : null;
  const aiBlocked = actionLocked || editingLocked;
  const aiOwner = { ownerVersion: problemVersion, ownerScope: scopeId };
  const aiTargetChanged = aiIntent?.kind === 'reference' ? !matchesOracle(config, aiIntent.oracle)
    : aiIntent?.kind === 'generator' ? aiIntent.generator !== config.generator || aiIntent.revision !== generatorRevision.current
      : aiIntent?.kind === 'diagnose' ? aiIntent.item !== counterexample : false;
  const canGenerate = !actionLocked && !unsupported && !configInvalid && !missingCode && !scriptOrTemplateIssue && !generatorDraft && !comparisonDraft;
  const canUseCurrent = !actionLocked && !unsupported && !missingCode && !comparisonDraft;
  const canShrink = counterexample && (counterexample.snapshot.config.generator?.kind !== 'script');

  function start(kind: StressStart['kind'], useReduced = false, trigger?: HTMLButtonElement) {
    if (actionLocked || !canStart()) return;
    if (kind === 'generate' ? !canGenerate : !counterexample) return;
    if (kind === 'current' && !canUseCurrent) return;
    try {
      const { problemId, problemVersion, answerFormat, scopeId, acmCompare } = context;
      const original = kind === 'original' || kind === 'shrink' ? counterexample?.snapshot : undefined;
      const candidateLanguage = original?.candidateLanguage ?? context.candidateLanguage;
      if (!isStressLanguage(candidateLanguage)) return;
      const candidateCode = original?.candidateCode ?? context.candidateCode;
      const runConfig = original?.config ?? validateStressConfig(config);
      const adapter = context.adapter?.kind === 'design' ? undefined : context.adapter;
      const snapshot: StressSnapshot = original ?? { problemId, problemVersion, answerFormat, candidateLanguage, candidateCode, config: runConfig, adapter, acmCompare };
      const runId = crypto.randomUUID();
      if (kind === 'shrink' && trigger) revealReduction.current = { runId, context, trigger };
      setError(''); setNotification('');
      void controls.start({ problemId, problemVersion, answerFormat, scopeId, candidateLanguage, candidateCode, config: runConfig, acmCompare,
        runId, kind, ...(kind !== 'generate' && counterexample ? { counterexampleId: counterexample.runId, useReduced } : {}) }, snapshot, counterexample ?? undefined);
    } catch (error) { setError(errorText(error)); }
  }

  const edit = (patch: Partial<StressConfig>) => { setError(''); controls.edit(patch); };

  function editGenerator(next: StressGenerator) {
    generatorRevision.current += 1;
    try { edit({ generator: validateStressGenerator(next) }); setGeneratorDraft(undefined); }
    catch { setGeneratorDraft(next); }
  }

  function applyAiCode(code: string, language: 'python' | 'node') {
    if (!aiIntent || !aiRequest || aiBlocked || !canStart() || aiTargetChanged) return false;
    if (aiIntent.kind === 'reference') {
      const patch = { oracleCode: code, oracleSource: undefined };
      validateStressConfig({ ...config, ...patch });
      if (!controls.edit(patch, current => matchesOracle(current, aiIntent.oracle))) return false;
      setError('');
      setNotification('已更新参考解草稿');
      return true;
    }
    if (aiIntent.kind !== 'generator' || aiIntent.revision !== generatorRevision.current) return false;
    const generator = validateStressGenerator(language === 'node'
      ? { kind: 'script', language, code, nodePath: aiIntent.nodePath }
      : { kind: 'script', language, code });
    if (!controls.edit({ generator }, current => current.generator === aiIntent.generator)) return false;
    generatorRevision.current += 1;
    setGeneratorDraft(undefined);
    setError('');
    setNotification('已更新数据生成脚本草稿');
    return true;
  }
  function editComparison(next: StressComparison | undefined) {
    setComparisonDraft(undefined);
    try { edit({ comparison: next && validateStressComparison(next) }); }
    catch { if (next?.kind === 'float-tokens') setComparisonDraft(next); }
  }
  function numberField(key: NumberSetting, label: string, min: number, max: number) {
    return <StressNumber label={label} value={invalid[key] ?? config[key]} min={min} max={max} onChange={value => {
      const valid = Number.isInteger(value) && value >= min && value <= max;
      setInvalid(current => ({ ...current, [key]: valid ? undefined : value }));
      if (valid) edit({ [key]: value });
    }} />;
  }

  async function copy(item: StressCounterexample, view: ExampleView, useReduced: boolean) {
    const { snapshot } = item;
    const format = snapshot.answerFormat;
    const string = [useReduced ? '最小已验证反例' : '原始反例', failureText[item.kind],
      '', format === 'acm' ? '标准输入' : '函数参数（每行一个）', stressInputText(view.input),
      '', '待测输出', view.candidate.actual === undefined ? statusText[view.candidate.status] : stressValueText(view.candidate.actual, format),
      ...(view.candidate.message ? [view.candidate.message] : []),
      '', '参考输出', stressValueText(view.oracle.actual, format),
      '', stressComparisonLabel({ ...snapshot, comparison: snapshot.config.comparison }),
      `参考解：${languageLabel(snapshot.config.oracleLanguage)} · 题目版本 ${snapshot.problemVersion}`,
      ...(snapshot.config.oracleSource ? [`参考代码版本：${snapshot.config.oracleSource.codeHash}`] : [])].join('\n');
    try { await api.copyCode(string); setError(''); setNotification(useReduced ? '已复制最小已验证反例' : '已复制原始反例'); }
    catch (error) { setNotification(''); setError(`复制失败：${errorText(error)}`); }
  }

  function actions(item: StressCounterexample, view: ExampleView, useReduced: boolean) {
    return <div className="stress-replay-actions">
      {!useReduced && <button type="button" className="button" disabled={actionLocked || !canShrink} onClick={event => start('shrink', false, event.currentTarget)}
        title={canShrink ? undefined : '当前脚本反例没有结构契约，支持原样重放'}>缩小反例</button>}
      <button type="button" className="button" onClick={() => { void copy(item, view, useReduced); }}>复制反例</button>
      <button type="button" className="button" disabled={actionLocked} onClick={() => setPreview({ item, view, useReduced })}>填入本地测试</button>
      <button type="button" className="button" disabled={actionLocked} onClick={() => start('original', useReduced)}
        title="使用保存的两份代码和比较规则重放所选输入">重放原运行</button>
      <button type="button" className="button" disabled={!canUseCurrent} onClick={() => start('current', useReduced)}
        title="使用当前两份代码复测所选输入">用当前代码复测</button>
      <button type="button" className="button" disabled={aiBlocked} onClick={() => setAiIntent({ ...aiOwner, kind: 'diagnose', item, useReduced })}>发送反例诊断</button>
    </div>;
  }

  const snapshot = currentTask?.snapshot ?? (currentFinish?.kind === 'result' ? currentFinish.result.snapshot : null);
  const result = currentFinish?.kind === 'result' ? currentFinish.result : null;
  const replayCounterexample = result && currentFinish?.kind === 'result' && ['original', 'current'].includes(currentFinish.runKind) ? result.counterexample : undefined;
  const original = counterexample ? { input: getStressInput(counterexample), candidate: counterexample.candidate, oracle: counterexample.oracle } : null;
  const compared = currentTask?.progress;
  const phaseLabel = compared?.phase === 'preparing' ? '正在准备程序' : compared?.phase === 'generating' ? '正在生成输入' : currentTask ? runLabel[currentTask.kind] : '';
  return <section className="stress-panel" aria-label="对拍">
    <p className="stress-note">用相同的输入逐组运行你的代码和参考解，找出第一个结果不同的用例。</p>
    <div className="stress-main-actions">
      <button type="button" className={currentTask ? 'button stress-stop' : 'button primary'} disabled={currentTask ? currentTask.stopping : !canGenerate}
        onClick={() => { if (currentTask) void controls.stop(); else start('generate'); }}>
        <Icon name={currentTask ? 'stop' : 'play'} size={16} />{currentTask ? currentTask.stopping ? '正在停止…' : '立即停止' : '开始对拍'}
      </button>
      <span>{context.answerFormat === 'acm' ? 'ACM' : '函数式'} · {comparisonText}</span>
      <span className="stress-save-state" role="status">{currentLoad.save === 'saving' ? '正在保存配置…' : currentLoad.save === 'failed' ? '配置保存失败' : ''}</span>
    </div>
    {unsupported && <p className="stress-note">{unsupported}</p>}
    {!unsupported && missingCode && !currentTask && <p className="stress-note">{missingCode}</p>}
    {error && <p className="error-text" role="alert">{error}</p>}
    {notification && <p className="stress-note" role="status">{notification}</p>}
    {currentLoad.save === 'failed' && <div className="stress-unavailable" role="alert"><p>{currentLoad.message}</p><button type="button" className="button" onClick={() => { void controls.flush().catch(() => {}); }}>重试保存</button></div>}
    {currentTask && compared && <div className="stress-progress">
      <div><strong>{currentTask.stopping ? '正在回收运行进程' : phaseLabel}</strong><span>已比较 {compared.compared} / {compared.total}</span></div>
      <progress aria-label="对拍进度" value={compared.compared} max={compared.total} />
      {stopError && <p className="error-text" role="alert">{stopError}</p>}
    </div>}
    {currentFinish?.kind === 'failed' && <p className="error-text" role="alert">{currentFinish.message}</p>}
    {result && currentFinish?.kind === 'result' && <div className="stress-terminal" data-status={result.status} data-run-id={result.runId} role="status">
      <strong>{result.message}</strong><span>{runLabel[currentFinish.runKind]} · 已比较 {result.compared} / {result.total}</span>
    </div>}
    {snapshot && (currentTask || !result?.counterexample) && <div className="stress-current-snapshot">
      {snapshotStale(snapshot, context, config) && <p className="stress-stale">本次运行仍使用开始时的题面、代码和配置。</p>}
      <SnapshotDetails snapshot={snapshot} />
    </div>}
    {replayCounterexample && <Counterexample title="本次重放反例" item={replayCounterexample}
      view={{ input: getStressInput(replayCounterexample), candidate: replayCounterexample.candidate, oracle: replayCounterexample.oracle }}
      stale={snapshotStale(replayCounterexample.snapshot, context, config)} />}
    {counterexample && original && <div className="stress-counterexamples">
      <Counterexample title="最近反例" item={counterexample} view={original} original stale={snapshotStale(counterexample.snapshot, context, config)}
        actions={actions(counterexample, original, false)}>
        {!canShrink && <p className="stress-note">此脚本生成的输入可以原样重放。</p>}
      </Counterexample>
      {counterexample.reduction && <Counterexample title="最小已验证反例" item={counterexample} view={counterexample.reduction} headingRef={reducedHeading}
        stale={snapshotStale(counterexample.snapshot, context, config)} actions={actions(counterexample, counterexample.reduction, true)}>
        <p className="stress-note">检查 {counterexample.reduction.attempts} 次 · {Math.round(counterexample.reduction.elapsedMs)} ms · {counterexample.reduction.reason}</p>
      </Counterexample>}
    </div>}
    <details className="stress-template">
      <summary><strong>生成与比对设置 · {stressGeneratorLabel(generator)}</strong><span>种子 {config.seed} · {config.rounds} 轮</span></summary>
      <fieldset className="stress-settings" disabled={editingLocked}>
        {numberField('seed', '随机种子', 0, STRESS_LIMITS.maxSeed)}
        <label><span>轮数</span><select value={config.rounds} onChange={event => {
          const rounds = Number(event.currentTarget.value);
          if (rounds === 50 || rounds === 100 || rounds === 300) edit({ rounds });
        }}><option value={50}>50</option><option value={100}>100</option><option value={300}>300</option></select></label>
        {numberField('timeoutMs', '每方限时（ms）', STRESS_LIMITS.minTimeoutMs, STRESS_LIMITS.maxTimeoutMs)}
      </fieldset>
      {configInvalid && <p className="error-text" role="alert">随机种子和限时须为有效范围内的整数。</p>}
      <StressGeneratorSettings api={api} config={config} generator={generator} answerFormat={context.answerFormat} adapter={context.adapter}
        issue={scriptOrTemplateIssue} hidePreview={configInvalid} disabled={editingLocked} aiDisabled={aiBlocked || Boolean(unsupported)} onChange={editGenerator}
        onGenerateScript={(language, nodePath) => setAiIntent({ ...aiOwner, kind: 'generator', generator: config.generator,
          revision: generatorRevision.current, language, nodePath })} />
      <fieldset className="stress-settings stress-comparison" disabled={editingLocked}>
        {context.answerFormat === 'acm' && <label><span>对拍输出比较</span><select value={comparison?.kind ?? 'inherit'} onChange={event => editComparison(acmRule(event.currentTarget.value))}>
          <option value="inherit">沿用本地测试</option><option value="normalized">忽略行尾空白</option><option value="exact">严格比较文本</option>
          <option value="unordered-lines">无序行</option><option value="float-tokens">浮点数值</option>
        </select></label>}
        {comparison?.kind === 'float-tokens' && <>
          <StressNumber label="绝对容差" min={0} step="any" value={comparison.absoluteTolerance} onChange={absoluteTolerance => editComparison({ ...comparison, absoluteTolerance })} />
          <StressNumber label="相对容差" min={0} max={1} step="any" value={comparison.relativeTolerance} onChange={relativeTolerance => editComparison({ ...comparison, relativeTolerance })} />
        </>}
      </fieldset>
      <p className="stress-note">{context.answerFormat === 'function' ? '函数签名指定的比较方式 · ' : ''}{comparisonText}</p>
      {comparisonDraft && <p className="error-text" role="alert">容差须为非负有限数字，相对容差最大为 1。</p>}
    </details>
    <div className="stress-editors">
      <section className="stress-editor" aria-label="参考解">
        <div className="stress-editor-heading"><h3>参考解</h3><select aria-label="参考解语言" value={config.oracleLanguage} disabled={editingLocked} onChange={event => {
          const oracleLanguage = event.currentTarget.value;
          if (isStressLanguage(oracleLanguage)) edit({ oracleLanguage, oracleSource: undefined });
        }}>{LANGUAGES.map(language => <option key={language} value={language}>{language === 'cpp' ? 'C++17' : languageLabel(language)}</option>)}</select></div>
        <div className="stress-ai-reference">
          <button type="button" className="button" disabled={aiBlocked || Boolean(unsupported)} onClick={() => setAiIntent({ ...aiOwner, kind: 'reference', oracle: config })}>生成小规模参考解</button>
        </div>
        <StressOracleHistory api={api} problemId={context.problemId} answerFormat={context.answerFormat} language={config.oracleLanguage}
          disabled={editingLocked} onImport={record => edit({ oracleLanguage: record.language, oracleCode: record.code,
            oracleSource: { source: record.source, id: record.id, codeHash: record.codeHash, problemVersion: record.problemVersion } })} />
        {config.oracleSource && <p className="stress-oracle-source stress-note">来自{config.oracleSource.source === 'official' ? '力扣提交' : '本地运行'} · {config.oracleSource.codeHash.slice(0, 12)}</p>}
        <Editor code={config.oracleCode} language={config.oracleLanguage} readOnly={editingLocked} label="对拍参考解代码"
          onChange={oracleCode => edit({ oracleCode, oracleSource: undefined })} onRun={() => start('generate')} />
      </section>
      <section className="stress-editor" aria-label="待测代码">
        <div className="stress-editor-heading"><h3>待测代码</h3><span>{languageLabel(context.candidateLanguage)} · 主编辑器镜像</span></div>
        <Editor code={context.candidateCode} language={context.candidateLanguage} readOnly suggestions="off" label="对拍待测代码（只读）" />
      </section>
    </div>
    {preview && <FillPreview {...preview} currentVersion={context.problemVersion} onClose={() => setPreview(null)} onFill={() => onFill(preview.item, preview.useReduced)} />}
    {aiRequest && aiIntent && <StressAiDialog api={api} request={aiRequest} blocked={aiBlocked} targetChanged={aiTargetChanged}
      versionNotice={aiIntent.kind === 'diagnose' ? diagnosisNotice(aiIntent.item.snapshot, context, config, aiIntent.useReduced) : undefined}
      onClose={() => setAiIntent(null)} onApply={applyAiCode} />}
  </section>;
}
