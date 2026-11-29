import { useEffect, useRef, useState } from 'react';
import type { AnswerFormat } from '../shared/answer-format';
import type { DesktopBridge } from '../shared/bridge';
import { languageLabel } from '../shared/languages';
import type { StressPersonalCase } from '../shared/stress';
import { stressComparisonLabel, stressInputText, stressValueText } from './stress-display';
import { errorText, statusText } from './ui';
import './stress-panel.css';
import './self-test.css';

type CaseList = { key: string; cases: StressPersonalCase[]; message: string; ready: boolean };
export type PersonalCaseResult = Awaited<ReturnType<DesktopBridge['runStressCase']>>;
type PersonalOutcome = { code: string; result: PersonalCaseResult };

export const stressCaseKey = (problemId: string, answerFormat: AnswerFormat) => JSON.stringify([problemId, answerFormat]);

export function useStressPersonalCases(api: DesktopBridge | undefined, problemId: string | undefined, answerFormat: AnswerFormat | undefined) {
  const [load, setLoad] = useState<CaseList | null>(null);
  const [revision, setRevision] = useState(0);
  const available = typeof api?.stressPersonalCases === 'function';
  const key = problemId && answerFormat ? stressCaseKey(problemId, answerFormat) : null;
  useEffect(() => {
    if (!api || !available || !problemId || !answerFormat || !key) return;
    let alive = true;
    void api.stressPersonalCases(problemId, answerFormat).then(cases => {
      if (alive) setLoad({ key, cases, message: '', ready: true });
    }).catch(error => { if (alive) setLoad({ key, cases: [], message: errorText(error), ready: true }); });
    return () => { alive = false; };
  }, [api, available, problemId, answerFormat, key, revision]);
  useEffect(() => available ? api?.onMaintenanceEnd(() => setRevision(value => value + 1)) : undefined, [api, available]);
  const current = load && load.key === key ? load : null;
  return {
    available, key, cases: current?.cases ?? [], message: current?.message ?? '',
    loading: available && Boolean(key) && !current?.ready,
    refresh: () => setRevision(value => value + 1),
    accept(item: StressPersonalCase) {
      const itemKey = stressCaseKey(item.problemId, item.answerFormat);
      setLoad(previous => previous?.key === itemKey
        ? { ...previous, cases: [...previous.cases.filter(row => row.id !== item.id), item], message: '' } : previous);
      setRevision(value => value + 1);
    },
    remove(id: string) {
      setLoad(previous => previous?.key === key ? { ...previous, cases: previous.cases.filter(row => row.id !== id) } : previous);
      setRevision(value => value + 1);
    },
  };
}

export function StressPersonalCasePicker({ cases, selected, onSelect }: {
  cases: readonly StressPersonalCase[]; selected: StressPersonalCase | undefined; onSelect: (id: string) => void;
}) {
  if (!cases.length) return null;
  return <div className="acm-case-picker stress-personal-picker" role="group" aria-label="选择个人调试用例">
    {cases.map((item, index) => <button type="button" key={item.id} className="text-button" aria-pressed={selected?.id === item.id}
      onClick={() => onSelect(item.id)}>个人用例 {index + 1}</button>)}
  </div>;
}

export function StressPersonalCaseDetails({ item, disabled, staleProblem, code, outcome, onRun, onDelete }: {
  item: StressPersonalCase; disabled: boolean; staleProblem: boolean; code: string; outcome: PersonalOutcome | null;
  onRun: () => void; onDelete: () => void;
}) {
  const acm = item.answerFormat === 'acm';
  const section = useRef<HTMLElement>(null);
  useEffect(() => { section.current?.scrollIntoView({ block: 'nearest' }); }, [item.id]);
  const result = outcome?.result.caseId === item.id ? outcome.result : undefined;
  const source = item.oracleSource?.source === 'official' ? '力扣提交' : item.oracleSource ? '本地运行' : '本地参考解编辑器';
  return <section ref={section} className="self-test stress-personal" aria-label="个人调试用例">
    <div className="self-test-heading"><strong>个人调试用例</strong><span>单独执行并与参考输出比较。</span></div>
    <label className="self-test-field">
      <span>{acm ? '标准输入 stdin' : '每行一个参数，按函数参数顺序'}</span>
      <textarea aria-label="个人用例输入" rows={4} spellCheck={false} readOnly value={stressInputText(item.input)} />
    </label>
    <dl>
      <dt>参考输出</dt><dd><pre aria-label="个人用例参考输出">{stressValueText(item.expected, item.answerFormat) || '（空输出）'}</pre></dd>
      <dt>比较规则</dt><dd>{stressComparisonLabel(item)}</dd>
      <dt>来源</dt><dd>对拍{item.useReduced ? '最小已验证反例' : '原始反例'} · {languageLabel(item.oracleLanguage)} · {source}
        {item.oracleSource && <> · {item.oracleSource.codeHash.slice(0, 12)}</>}</dd>
      <dt>题目版本</dt><dd>{item.problemVersion}</dd>
    </dl>
    {staleProblem && <p className="stress-note">此用例来自先前的题目版本，可在对应版本的练习中运行。</p>}
    <div className="button-row">
      <button type="button" className="button" disabled={disabled || staleProblem} onClick={onRun}>只运行这条用例</button>
      <button type="button" className="text-button" disabled={disabled} onClick={onDelete}>删除个人用例</button>
    </div>
    {result && <div className="self-test-result" role="status" data-status={result.observation.status}>
      <p><strong className={result.passed === true ? 'success-text' : result.passed === false ? 'error-text' : undefined}>
        {result.passed === true ? '实际输出与参考一致' : result.passed === false ? '实际输出与参考不一致' : statusText[result.observation.status]}
      </strong>{outcome?.code !== code && <span className="old-version">针对先前的代码</span>}</p>
      <dl>
        <dt>实际输出</dt><dd><pre>{stressValueText(result.observation.actual, item.answerFormat) || '（空输出）'}</pre></dd>
        {result.observation.message && <><dt>诊断信息</dt><dd><pre>{result.observation.message}</pre></dd></>}
        {!acm && result.observation.stdout && <><dt>标准输出</dt><dd><pre>{result.observation.stdout}</pre></dd></>}
        {result.observation.stderr && <><dt>标准错误</dt><dd><pre>{result.observation.stderr}</pre></dd></>}
      </dl>
    </div>}
  </section>;
}
