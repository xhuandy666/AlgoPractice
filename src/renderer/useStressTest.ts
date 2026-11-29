import { useCallback, useEffect, useRef, useState } from 'react';
import type { DesktopBridge } from '../shared/bridge';
import type { AnswerFormat } from '../shared/answer-format';
import { defaultStressConfig, type StressConfig, type StressCounterexample, type StressKey, type StressProgress, type StressResult, type StressSnapshot, type StressStart } from '../shared/stress';
import { editsFrozen, registerPendingSave } from './pending-saves';
import { errorText } from './ui';

type Draft = StressKey & { problemVersion?: string; config: StressConfig; revision: number; dirty: boolean };
type Load = StressKey & { problemVersion?: string } & ({ kind: 'loading' } | { kind: 'failed'; message: string } | {
  kind: 'ready'; config: StressConfig; counterexample: StressCounterexample | null; save: 'clean' | 'saving' | 'failed'; message?: string;
});
type StressTask = {
  progress: StressProgress;
  snapshot: StressSnapshot;
  kind: StressStart['kind'];
  stopping: boolean;
};
type Finished = (StressKey & { kind: 'failed'; message: string }) | { kind: 'result'; result: StressResult; runKind: StressStart['kind'] };
const sameScope = (left: StressKey | null, right: StressKey) => left?.problemId === right.problemId && left.answerFormat === right.answerFormat;

export function useStressTest(api: DesktopBridge | undefined, enabled: boolean, problemId: string | undefined, answerFormat: AnswerFormat | undefined, problemVersion?: string) {
  const draft = useRef<Draft | null>(null);
  const saveFlight = useRef<Promise<void> | null>(null);
  const saveDelay = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [load, setLoad] = useState<Load | null>(null);
  const [loadAttempt, reload] = useState(0);
  const [activeTask, setActiveTask] = useState<StressTask | null>(null);
  const active = useRef<StressTask | null>(null);
  const [finished, setFinished] = useState<Finished | null>(null);
  const [lastCounterexample, setLastCounterexample] = useState<StressCounterexample | null>(null);
  const [stopError, setStopError] = useState('');

  const setTask = (task: StressTask | null) => { active.current = task; setActiveTask(task); };
  const ownsRun = (runId: string) => active.current?.progress.runId === runId;
  useEffect(() => {
    if (!api || !enabled) return;
    const unlisten = api.onStressProgress(progress => {
      const current = active.current;
      if (current && current.progress.runId === progress.runId && sameScope(current.progress, progress)) setTask({ ...current, progress });
    });
    const unlistenMaintenance = api.onMaintenanceEnd(() => { setFinished(null); setLastCounterexample(null); reload(attempt => attempt + 1); });
    return () => { unlisten(); unlistenMaintenance(); };
  }, [api, enabled]);

  useEffect(() => {
    if (!api || !enabled || !problemId || !answerFormat) return;
    const key = { problemId, answerFormat, problemVersion };
    let alive = true;
    setLastCounterexample(previous => previous?.snapshot.problemVersion !== problemVersion ? null : previous);
    setLoad({ ...key, kind: 'loading' });
    void api.stressState(problemId, answerFormat, problemVersion).then(state => {
      if (!alive) return;
      const config = state.config?.config ?? defaultStressConfig();
      draft.current = { ...key, config, revision: state.config?.revision ?? 0, dirty: false };
      setLoad({ ...key, kind: 'ready', config, counterexample: state.counterexample, save: 'clean' });
    }).catch(error => { if (alive) setLoad({ ...key, kind: 'failed', message: errorText(error) }); });
    return () => { alive = false; };
  }, [api, enabled, problemId, answerFormat, problemVersion, loadAttempt]);

  const flush = useCallback(async () => {
    if (saveDelay.current) clearTimeout(saveDelay.current);
    saveDelay.current = null;
    if (saveFlight.current) return saveFlight.current;
    if (!api || !draft.current?.dirty) return;
    const operation = (async () => {
      while (draft.current?.dirty) {
        const writing = draft.current;
        const { problemId, answerFormat, config, revision } = writing;
        setLoad(current => current?.kind === 'ready' && sameScope(current, writing) ? { ...current, save: 'saving', message: undefined } : current);
        try {
          const saved = await api.saveStressConfig({ problemId, answerFormat, config, expectedRevision: revision });
          writing.revision = saved.revision;
          if (writing.config === config) {
            writing.dirty = false;
            setLoad(current => current?.kind === 'ready' && sameScope(current, writing) ? { ...current, save: 'clean' } : current);
          }
        } catch (error) {
          setLoad(current => current?.kind === 'ready' && sameScope(current, writing) ? { ...current, save: 'failed', message: errorText(error) } : current);
          throw error;
        }
      }
    })();
    saveFlight.current = operation;
    try { await operation; }
    finally { saveFlight.current = null; }
  }, [api]);

  useEffect(() => {
    if (enabled) return registerPendingSave('stress-config', flush);
  }, [enabled, flush]);

  const key = problemId && answerFormat ? { problemId, answerFormat } : null;
  const currentLoad = key && load && sameScope(load, key) && load.problemVersion === problemVersion ? load : null;
  function edit(patch: Partial<StressConfig>, matches?: (config: StressConfig) => boolean) {
    const current = draft.current;
    if (editsFrozen() || !key || !current || !sameScope(current, key) || current.problemVersion !== problemVersion
      || (matches && !matches(current.config))) return false;
    current.config = { ...current.config, ...patch }; current.dirty = true;
    setLoad(previous => previous?.kind === 'ready' && sameScope(previous, current) ? { ...previous, config: current.config, save: 'saving', message: undefined } : previous);
    if (saveDelay.current) clearTimeout(saveDelay.current);
    saveDelay.current = setTimeout(() => { void flush().catch(() => {}); }, 350);
    return true;
  }

  async function start(input: StressStart, snapshot: StressSnapshot, previous?: StressCounterexample) {
    if (!api || active.current || editsFrozen()) return;
    const { runId, problemId, answerFormat } = input;
    const progress: StressProgress = { runId, problemId, answerFormat, phase: 'preparing', compared: 0, total: input.kind === 'generate' ? snapshot.config.rounds : 1 };
    setFinished(null); setStopError(''); setTask({ progress, snapshot, kind: input.kind, stopping: false });
    try {
      const result = await api.startStress(input);
      if (!ownsRun(runId)) return;
      setFinished({ kind: 'result', result, runKind: input.kind });
      const counterexample = input.kind === 'generate' ? result.counterexample : input.kind === 'shrink' && previous && result.reduction
        ? { ...previous, reduction: result.reduction } : undefined;
      if (counterexample) {
        setLastCounterexample(counterexample);
        setLoad(current => current?.kind === 'ready' && sameScope(current, input)
          && (!current.problemVersion || current.problemVersion === counterexample.snapshot.problemVersion) ? { ...current, counterexample } : current);
      }
    } catch (error) {
      if (ownsRun(runId)) setFinished({ kind: 'failed', problemId, answerFormat, message: errorText(error) });
    } finally {
      if (ownsRun(runId)) { setTask(null); setStopError(''); }
    }
  }

  async function stop() {
    const current = active.current;
    if (!api || !current || current.stopping) return;
    const { runId } = current.progress;
    setStopError(''); setTask({ ...current, stopping: true });
    try { await api.stopStress(runId); }
    catch (error) {
      const task = active.current;
      if (task?.progress.runId === runId) { setStopError(errorText(error)); setTask({ ...task, stopping: false }); }
    }
  }

  const currentTask = key && activeTask && sameScope(activeTask.progress, key) ? activeTask : null;
  const currentFinish = key && finished && sameScope(finished.kind === 'result' ? finished.result : finished, key)
    && (finished.kind !== 'result' || !problemVersion || finished.result.snapshot.problemVersion === problemVersion) ? finished : null;
  // An in-flight read may have started before the newest generated counterexample was stored.
  const counterexample = key && lastCounterexample && sameScope(lastCounterexample.snapshot, key)
    && (!problemVersion || lastCounterexample.snapshot.problemVersion === problemVersion)
    ? lastCounterexample : currentLoad?.kind === 'ready' ? currentLoad.counterexample : null;
  return { activeTask, currentTask, currentFinish, currentLoad, counterexample, stopError, edit, flush, start, stop,
    retryRead: () => reload(attempt => attempt + 1), isActive: () => Boolean(active.current) };
}
