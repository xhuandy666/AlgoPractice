import { useCallback, useEffect, useRef, useState } from 'react';
import type { DesktopBridge, RunArchive, WorkspaceData } from '../shared/bridge';
import type { Language } from '../runner/types';
import { previewProblems } from '../shared/presentation';
import { defaultAcmTestConfig, validateAcmTestConfig, type AnswerFormat, type AcmTestConfig } from '../shared/answer-format';
import { errorText } from './ui';
import { editsFrozen, flushPendingSaves, registerPendingSave, setEditsFrozen } from './pending-saves';
import { readPracticeMemory, SAMPLE_PROBLEM_ID, savePracticeMemory, withoutMissing } from './practice-memory';

export interface PracticeTarget { id: string; language: Language; scope: string; answerFormat?: AnswerFormat; }
const targetKey = (target: PracticeTarget) => `${target.id}:${target.language}:${target.scope}:${target.answerFormat ?? 'preferred'}`;
export function usePractice(api: DesktopBridge | undefined, onError: (error: string) => void) {
  // A new launch continues with the remembered language and problem instead of the Python sample.
  const [target, setTarget] = useState<PracticeTarget>(() => { const memory = readPracticeMemory(); return { id: memory.problemId ?? SAMPLE_PROBLEM_ID, language: memory.language, scope: memory.intake?.scope ?? 'practice', answerFormat: memory.intake?.answerFormat }; });
  const restored = useRef(target.id !== SAMPLE_PROBLEM_ID);
  const key = targetKey(target);
  const [workspace, setWorkspace] = useState<WorkspaceData | null>(null);
  const [code, setCode] = useState('');
  const [testConfig, setTestConfig] = useState<AcmTestConfig | undefined>();
  const [ready, setReady] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [switching, setSwitching] = useState(false);
  const [saving, setSaving] = useState('正在读取草稿');
  const dirty = useRef(false); const queue = useRef(Promise.resolve()); const navigating = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null); const maxWait = useRef<ReturnType<typeof setTimeout> | null>(null);
  const current = useRef<{ target: PracticeTarget; code: string; testConfig?: AcmTestConfig; revision: number; generation: number }>({ target, code: '', revision: 0, generation: 0 }); const currentKey = useRef(key); currentKey.current = key;
  const reportError = useRef(onError); reportError.current = onError;

  const flush = useCallback(async () => {
    if (timer.current) clearTimeout(timer.current);
    if (maxWait.current) { clearTimeout(maxWait.current); maxWait.current = null; }
    if (!dirty.current) return queue.current;
    const snapshot = { ...current.current, target: { ...current.current.target } }; dirty.current = false;
    const operation = queue.current.catch(() => {}).then(async () => {
      if (!api) throw new Error('浏览器预览不保存草稿，请打开桌面应用。');
      const saved = await api.saveDraft(snapshot.target.id, snapshot.target.language, snapshot.code, snapshot.target.scope, { answerFormat: snapshot.target.answerFormat, testConfig: snapshot.testConfig, expectedRevision: current.current.revision });
      if (targetKey(snapshot.target) === currentKey.current) {
        current.current.revision = saved.revision;
        if (current.current.generation === snapshot.generation) setSaving('已保存到本机');
      }
    });
    queue.current = operation;
    try { await operation; } catch (error) { dirty.current = true; setSaving('保存失败'); reportError.current(errorText(error)); throw error; }
  }, [api]);

  useEffect(() => registerPendingSave('code-draft', flush), [flush]);

  useEffect(() => {
    let alive = true; setReady(false); setLoadError(null);
    (async () => {
      try {
        const state: WorkspaceData = api ? await api.workspace(target.id, target.language, target.scope, target.answerFormat) : { problem: previewProblems.find(p => p.id === target.id) || previewProblems[0], latestVersion: 'preview', draft: null, attempt: null, history: [] };
        if (!alive) return;
        const format = state.spec?.answerFormat ?? state.problem.content.mode;
        if (!target.answerFormat) { setTarget({ ...target, answerFormat: format }); return; }
        const next = state.draft?.code ?? (state.spec?.content ?? state.problem.content).starter[target.language] ?? '';
        const tests = format === 'acm' ? state.draft?.testConfig ?? defaultAcmTestConfig(state.problem.content) : undefined;
        current.current = { target, code: next, testConfig: tests, revision: state.draft?.revision ?? 0, generation: current.current.generation + 1 }; dirty.current = false;
        setWorkspace(state); setCode(next); setTestConfig(tests); setSaving(api ? state.draft ? '已恢复本机草稿' : '尚未修改' : '浏览器仅预览'); setReady(true); restored.current = false;
      } catch (error) {
        if (!alive) return;
        // A failed workspace read can be temporary. Only a separate, successful identity lookup may
        // discard the remembered problem; a failed lookup is not evidence that the problem is gone.
        if (api && restored.current) {
          try {
            const page = await api.problemPage({ ids: [target.id], limit: 1 });
            if (!alive) return;
            if (restored.current && currentKey.current === key && page.items.length === 0 && page.total === 0 && page.offset === 0 && !page.hasMore) {
              restored.current = false;
              const memory = readPracticeMemory();
              if (memory.problemId === target.id) savePracticeMemory(withoutMissing(memory, { problem: true }));
              setTarget({ id: SAMPLE_PROBLEM_ID, language: target.language, scope: 'practice' });
              return;
            }
          } catch { /* Preserve the target and memory until reading or confirming its identity succeeds. */ }
        }
        if (!alive) return;
        setSaving('读取失败'); setLoadError(errorText(error));
      }
    })();
    return () => { alive = false; };
  }, [api, key, loadAttempt]);
  const retryLoading = useCallback(() => { if (!navigating.current && !editsFrozen()) setLoadAttempt(value => value + 1); }, []);
  useEffect(() => api?.onClosing(() => {
    navigating.current = true; setSwitching(true); setEditsFrozen(true);
    void (async () => { try { await flushPendingSaves(); while (dirty.current) await flush(); api.closeReady(); }
      catch { /* Keep the window and unsaved text available for retry. */ }
      finally { navigating.current = false; setSwitching(false); setEditsFrozen(false); } })();
  }), [api, flush]);

  const scheduleSave = () => {
    dirty.current = true; setSaving('正在保存');
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => { void flush().catch(() => {}); }, 250);
    if (!maxWait.current) maxWait.current = setTimeout(() => { void flush().catch(() => {}); }, 2000);
  };
  const edit = (value: string) => {
    if (navigating.current || editsFrozen()) return;
    setCode(value); current.current = { ...current.current, target, code: value, generation: current.current.generation + 1 }; scheduleSave();
  };
  const editTests = (value: AcmTestConfig) => {
    if (navigating.current || editsFrozen()) return;
    try { const checked = validateAcmTestConfig(value); setTestConfig(checked); current.current = { ...current.current, testConfig: checked, generation: current.current.generation + 1 }; scheduleSave(); }
    catch (error) { reportError.current(errorText(error)); }
  };
  const guarded = async <T,>(action: () => Promise<T>): Promise<T | undefined> => {
    if (navigating.current || editsFrozen()) return; navigating.current = true; setSwitching(true);
    try { await flush(); while (dirty.current) await flush(); return await action(); }
    catch (error) { reportError.current(errorText(error)); return undefined; }
    finally { navigating.current = false; setSwitching(false); }
  };
  const open = (next: PracticeTarget, start = true) => guarded(async () => {
    restored.current = false;
    if (api && start) await api.startPractice(next.id, next.language, next.scope, next.answerFormat);
    setLoadError(null);
    if (targetKey(next) === targetKey(target) && ready) {
      if (api) setWorkspace(await api.workspace(next.id, next.language, next.scope, next.answerFormat));
    } else {
      // A failed initial read still needs full draft/readiness initialization when the same target is opened again.
      setReady(false); setWorkspace(null);
      if (targetKey(next) === targetKey(target)) setLoadAttempt(value => value + 1);
      else setTarget(next);
    }
    return true;
  });
  const refresh = async (expectedKey = key) => {
    if (!api) return;
    const generation = current.current.generation;
    const state = await api.workspace(target.id, target.language, target.scope, target.answerFormat);
    if (currentKey.current === expectedKey) {
      current.current.revision = Math.max(current.current.revision, state.draft?.revision ?? 0);
      if (generation === current.current.generation) setWorkspace(state);
    }
  };
  const finish = () => guarded(async () => {
    if (!api || !workspace?.attempt) return null;
    const ended = await api.finishPractice(workspace.attempt.id, current.current.code);
    await refresh(); return ended;
  });
  const snapshot = () => ({ ...current.current, target: { ...current.current.target } });
  const acceptDraft = (nextCode: string, expectedKey: string) => { if (currentKey.current !== expectedKey) return; current.current = { ...current.current, code: nextCode }; dirty.current = false; setCode(nextCode); setSaving('已保存到本机'); };
  const acceptRun = (run: RunArchive, expectedKey: string) => { if (currentKey.current === expectedKey) setWorkspace(state => state ? { ...state, history: [run, ...state.history.filter(previous => previous.id !== run.id)] } : state); };
  return { key, target, workspace, code, testConfig, ready, loadError, retryLoading, switching, saving, edit, editTests, flush, open, refresh, finish, snapshot, acceptDraft, acceptRun, currentKey };
}
