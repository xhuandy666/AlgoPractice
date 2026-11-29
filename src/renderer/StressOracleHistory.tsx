import { useEffect, useState } from 'react';
import type { DesktopBridge } from '../shared/bridge';
import type { AnswerFormat } from '../shared/answer-format';
import { isLanguage, LANGUAGES, languageLabel, type Language } from '../shared/languages';
import type { SubmissionHistoryDetail, SubmissionHistoryItem } from '../shared/submission-history';
import { dateTime, errorText } from './ui';

const historySize = 10;
const historySource = (source: SubmissionHistoryItem['source']) => source === 'official' ? '力扣提交' : '本地运行';

export function StressOracleHistory({ api, problemId, answerFormat, language, disabled, onImport }: {
  api: DesktopBridge;
  problemId: string;
  answerFormat: AnswerFormat;
  language: Language;
  disabled: boolean;
  onImport: (detail: SubmissionHistoryDetail) => void;
}) {
  const [open, setOpen] = useState(false);
  const [selectedLanguage, setSelectedLanguage] = useState(language);
  const [offset, setOffset] = useState(0);
  const [items, setItems] = useState<SubmissionHistoryItem[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [choice, setChoice] = useState<SubmissionHistoryItem | null>(null);
  const [detail, setDetail] = useState<SubmissionHistoryDetail | null>(null);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setLoading(true); setItems([]); setError('');
    void api.submissionHistory({ problemId, answerFormat, language: selectedLanguage, offset, limit: historySize })
      .then(page => {
        if (!alive) return;
        setItems(page.items.filter(item => item.problemId === problemId && item.answerFormat === answerFormat && item.language === selectedLanguage));
        setTotal(page.total);
      }).catch(error => { if (alive) setError(errorText(error)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [api, open, problemId, answerFormat, selectedLanguage, offset, retry]);

  useEffect(() => {
    if (!open || !choice) return;
    let alive = true;
    setDetail(null); setError('');
    void api.submissionHistoryDetail(choice.source, choice.id).then(record => {
      if (!alive) return;
      if (record.problemId !== problemId || record.answerFormat !== answerFormat || record.language !== selectedLanguage
        || record.source !== choice.source || record.id !== choice.id || record.codeHash !== choice.codeHash || record.problemVersion !== choice.problemVersion)
        throw new Error('这条历史记录已变化，请重新选择。');
      setDetail(record);
    }).catch(error => { if (alive) setError(errorText(error)); });
    return () => { alive = false; };
  }, [api, open, choice, problemId, answerFormat, selectedLanguage]);

  function toggle() {
    if (open) { setOpen(false); setChoice(null); setDetail(null); return; }
    setSelectedLanguage(language); setOffset(0); setOpen(true);
  }

  function changePage(next: number) {
    setChoice(null); setDetail(null); setOffset(next);
  }

  return <div className="stress-history">
    <button type="button" className="button" aria-expanded={open} disabled={disabled} onClick={toggle}>{open ? '关闭历史导入' : '从本题历史导入'}</button>
    {open && <section aria-label="导入历史参考解" className="stress-history-picker">
      <label>历史记录语言 <select value={selectedLanguage} disabled={disabled} onChange={event => {
        const value = event.currentTarget.value;
        if (isLanguage(value)) { setSelectedLanguage(value); changePage(0); }
      }}>{LANGUAGES.map(value => <option value={value} key={value}>{languageLabel(value)}</option>)}</select></label>
      {error && <p role="alert" className="error-text">{error} <button type="button" className="text-button" onClick={() => {
        setChoice(null); setDetail(null); setRetry(value => value + 1);
      }}>重试</button></p>}
      {loading ? <p role="status">正在读取历史记录…</p> : items.length
        ? <ul>{items.map(item => <li key={`${item.source}:${item.id}`}><button type="button" className="text-button" disabled={disabled}
            aria-pressed={choice?.id === item.id && choice.source === item.source} onClick={() => {
              if (choice === item) return;
              setDetail(null); setChoice(item);
            }}>
          {historySource(item.source)} · {dateTime(item.createdAt)} · {item.codeHash.slice(0, 12)}
        </button></li>)}</ul>
        : !error && <p className="stress-note">该语言在当前答题格式下暂无记录。</p>}
      {total > historySize && <div className="button-row">
        <button type="button" className="text-button" disabled={disabled || loading || offset === 0} onClick={() => changePage(offset - historySize)}>上一页</button>
        <span>{Math.floor(offset / historySize) + 1} / {Math.ceil(total / historySize)}</span>
        <button type="button" className="text-button" disabled={disabled || loading || offset + historySize >= total} onClick={() => changePage(offset + historySize)}>下一页</button>
      </div>}
      {choice && !detail && !error && <p role="status">正在读取代码版本…</p>}
      {detail && <div className="stress-history-preview">
        <h4>参考解导入预览</h4>
        <dl className="stress-snapshot-meta">
          <dt>语言</dt><dd>{languageLabel(detail.language)}</dd>
          <dt>来源</dt><dd>{historySource(detail.source)} · {dateTime(detail.createdAt)}</dd>
          <dt>代码版本</dt><dd><code>{detail.codeHash}</code></dd>
          <dt>题目版本</dt><dd>{detail.problemVersion}</dd>
        </dl>
        <pre aria-label="待导入参考代码">{detail.code}</pre>
        <button type="button" className="button" disabled={disabled} onClick={() => { onImport(detail); toggle(); }}>确认导入参考解</button>
      </div>}
    </section>}
  </div>;
}
