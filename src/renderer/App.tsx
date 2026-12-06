import { setPerformancePage } from './performance-monitor';
import { LANGUAGES, languageLabel } from '../shared/languages';
import { version as appVersion } from '../../package.json';
import { InterviewPage } from './InterviewPage';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DesktopBridge, EnvironmentInfo, LibraryIndex, Page, RunArchive } from '../shared/bridge';
import type { Language, RunEvent, RunResult, WireValue } from '../runner/types';
import { capability, difficultyLabel, previewProblems, sourceLabel } from '../shared/presentation';
import type { ProblemListItem } from '../shared/learning';
import type { ReviewSession } from '../shared/review-plan';
import type { AiHelpDecision } from '../shared/ai';
import { TodayPage } from './TodayPage';
import { NotesPage } from './NotesPage';
import { WorkbenchNoteDialog } from './WorkbenchNoteDialog';
import { SubmissionHistory } from './SubmissionHistory';
import { HistoricalCodePanel } from './HistoricalCodePanel';
import type { SubmissionHistoryDetail, SubmissionHistoryItem } from '../shared/submission-history';
import { LearningSettingsPage } from './LearningSettingsPage';
import { AiPanel } from './AiPanel';
import { OfficialJudgePanel } from './OfficialJudgePanel';
import type { OfficialSubmission } from '../shared/official';
import { ReviewPlanPage } from './ReviewPlanPage';
import { ProblemReviewRating } from './ProblemReviewRating';
import { localPassMayPrompt, reviewDraftKey, shouldOfferLocalReview } from './local-review-prompt';
import { useOfficialReviewPrompt } from './useOfficialReviewPrompt';
import './review-workbench.css';
import { editsFrozen, flushPendingSaves, setEditsFrozen, useEditsFrozen } from './pending-saves';
import { Editor } from './Editor';
import { LibraryPage } from './LibraryPage';
import { IntakeDialog, type IntakeStart } from './IntakeDialog';
import type { IntakeDraft, IntakeRunEvidence } from '../shared/interview-intake';
import type { LibraryProblem } from '../shared/library';
import { ImportPage } from './ImportPage';
import { ArchivePage } from './ArchivePage';
import { EnvironmentPage } from './EnvironmentPage';
import { AppUpdateNotice } from './AppUpdate';
import { usePractice } from './usePractice';
import { makeFrozenPracticeSource, makeLibraryPracticeSource, makeReviewSessionPracticeSource, type PracticeNavigationSource } from '../shared/practice-navigation';
import { isIntakeRevisionScope, readPracticeMemory, savePracticeMemory, withOpenedProblem } from './practice-memory';
import { REDO_SCOPE_PREFIX, redoScope } from './redo-scope';
import { usePracticeNavigation } from './usePracticeNavigation';
import { useWorkbenchLayout } from './useWorkbenchLayout';
import { WorkbenchSplitter } from './WorkbenchSplitter';
import { practiceShortcutDirection, sidebarAfterNavigation } from './workbench-navigation';
import { reviewSessionSummary } from './review-session';
import { ReviewSessionBar } from './ReviewSessionBar';
import { ReviewReferenceDialog } from './ReviewReferenceDialog';
import { REVIEW_RATING_REQUIRED } from '../shared/review-plan';
import './workbench-layout.css';
import './workbench-navigation.css';
import { useRuntimeGate } from './useRuntimeGate';
import { RuntimePreparation } from './RuntimePreparation';
import { AcmInputPanel } from './AcmInputPanel';
import { resolvePracticeSpec, serializeAcmTestConfig, type AnswerFormat } from '../shared/answer-format';
import { StatBar } from './PlayerStats';
import { Mascot, type MascotMood } from './Mascot';
import { WorkbenchLoading } from './WorkbenchLoading';
import { useRewardProfile } from './useRewardProfile';
import { useEditorPreferences } from './editor-preferences';
import { useDisplayPreferences } from './display-preferences';
import { PracticeTimer } from './PracticeTimer';
import { celebrate, celebrateOnce, checkDailyGoal, recordRunOutcome, rewardActivity } from './reward-bus';
import { errorText, formatValue, Icon, type IconName, shortcut, Statement, statusClass, statusText } from './ui';
import { compareWithExample, statementExampleOutputs, templateParameterNames } from '../source/statement-examples';
import { designStepRows } from './design-steps';
import { isDesignAdapter } from '../runner/design';
import { ExampleSummary } from './ExampleCheck';
import { CaseResults } from './CaseResults';
import { SelfTestPanel } from './SelfTestPanel';
import { selfTestAdapter } from '../shared/self-test';
import { StressPanel } from './StressPanel';
import { StressPersonalCaseDetails, StressPersonalCasePicker, stressCaseKey, useStressPersonalCases, type PersonalCaseResult } from './StressPersonalCases';
import type { StressCounterexample, StressPersonalCase } from '../shared/stress';
import { useStressTest } from './useStressTest';
import { caseInputRows } from './case-input';
import { finishAfterAccepted, nextAiActivity } from './finish-after-accepted';

const EMPTY_LIBRARY: LibraryIndex = { problems: [], totalProblems: 0, lists: [], jobs: [] };

type NavTone = 'green' | 'orange' | 'blue' | 'purple' | 'red' | 'gold' | 'teal' | 'sky' | 'gray';
const pages: { id: Page; label: string; icon: IconName; group: string; tone: NavTone }[] = [
  { id: 'today', label: '学习中心', icon: 'home', group: '学习', tone: 'green' }, { id: 'reviews', label: '复习计划', icon: 'calendar', group: '学习', tone: 'orange' },
  { id: 'library', label: '题库', icon: 'library', group: '练习', tone: 'blue' }, { id: 'workbench', label: '练习工作台', icon: 'code', group: '练习', tone: 'purple' }, { id: 'interview', label: '模拟面试', icon: 'timer', group: '练习', tone: 'red' },
  { id: 'notes', label: '学习笔记', icon: 'note', group: '积累', tone: 'gold' }, { id: 'archives', label: '练习档案', icon: 'archive', group: '积累', tone: 'teal' }, { id: 'sources', label: '导入题单', icon: 'source', group: '积累', tone: 'sky' },
  { id: 'learning-settings', label: '学习设置', icon: 'settings', group: '设置', tone: 'gray' }, { id: 'environment', label: '运行环境', icon: 'environment', group: '设置', tone: 'gray' },
];
const resultMood = (status: RunArchive['result']['status']): MascotMood => status === 'passed' ? 'cheer' : ['completed', 'cancelled', 'interrupted'].includes(status) ? 'think' : 'sad';
const resultLine = (status: RunArchive['result']['status'], examples?: { matched: number; total: number } | null) => status === 'completed' && examples ? (examples.matched === examples.total ? '输出与题面示例一致，可提交到力扣确认' : '部分输出与题面示例不同；答案不唯一的题可能仍然正确')
  : status === 'passed' ? '全部用例通过'
  : status === 'wrong_answer' ? '请查看未通过的用例' : status === 'compile_error' ? '请根据诊断信息修正' : status === 'timeout' ? '运行超时，可考虑更高效的算法' : ['completed', 'cancelled', 'interrupted'].includes(status) ? '本次运行未作判定' : '运行异常，请查看下方信息';
export function App() {
  const api: DesktopBridge | undefined = window.algo;
  const [page, setPageRaw] = useState<Page>(() => { const desired = sessionStorage.getItem('algo-page'); sessionStorage.removeItem('algo-page'); return desired === 'interview' ? 'interview' : 'today'; }); const [error, setError] = useState(''); const [notice, setNotice] = useState('');
  const [libraryIndex, setLibrary] = useState<LibraryIndex | null>(() => api ? null : { problems: previewProblems.map(problem => ({ ...problem, capability: capability(problem.content), capabilities: { statement: true, adapter: true, python: true, java: true, go: true, cpp: true, cases: problem.content.cases.length, expected: true } })), totalProblems: previewProblems.length, lists: [], jobs: [] });
  const library = libraryIndex ?? EMPTY_LIBRARY;
  const [environment, setEnvironment] = useState<EnvironmentInfo | null>(null);
  const [workbenchMounted, setWorkbenchMounted] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const profile = useRewardProfile(api);
  const [practiceSource, setPracticeSource] = useState<PracticeNavigationSource | null>(null);
  const [problemOpening, setProblemOpening] = useState(false); const problemOpenAction = useRef(false), reviewEntryAction = useRef(false);
  const [neighborOpening, setNeighborOpening] = useState(false); const neighborAction = useRef(false);
  useEffect(() => setPerformancePage(page), [page]);
  const [archiveDate, setArchiveDate] = useState<string | undefined>();
  const [initialImport, setInitialImport] = useState<string | undefined>(); const [importPageKey, setImportPageKey] = useState(0);
  const practice = usePractice(api, setError);
  const workspace = practice.workspace; const problem = workspace?.problem.content;
  const problemVersion = workspace?.problem.version;
  const spec = useMemo(() => problem && problemVersion ? resolvePracticeSpec(problem, problemVersion, practice.target.answerFormat, practice.testConfig) : null,
    [problem, problemVersion, practice.target.answerFormat, practice.testConfig]);
  const runFingerprint = () => `${practice.currentKey.current}:${practice.snapshot().generation}:${page}`;
  const runtimeGate = useRuntimeGate(api, runFingerprint, setError);
  const [running, setRunning] = useState(false); const [runEvent, setRunEvent] = useState<RunEvent | null>(null); const runId = useRef<string | null>(null);
  const [finishing, setFinishing] = useState(false); const finishAction = useRef(false);
  const runCancelled = useRef(false);
  const [selectedRun, setSelectedRun] = useState<RunArchive | null>(null);
  // A self-written input for the open function problem: shown beside the results, never recorded (see shared/self-test.ts).
  const [selfTestOpen, setSelfTestOpen] = useState(false); const [selfTest, setSelfTest] = useState<{ key: string; code: string; input: string; result: RunResult } | null>(null);
  const [historicalCode, setHistoricalCode] = useState<SubmissionHistoryDetail | null>(null);
  const [historyOpening, setHistoryOpening] = useState(false); const historyAction = useRef(false);
  const historyRequest = useRef(0);
  const [historyRevision, setHistoryRevision] = useState(0);
  const [notePane, setNotePane] = useState<{ problemId: string; initialNoteId?: string; visible: boolean } | null>(null);
  const [noteExpanded, setNoteExpanded] = useState(false);
  const currentNotePane = notePane?.problemId === practice.target.id ? notePane : null;
  const showNote = currentNotePane?.visible === true;
  const noteToggle = useRef<HTMLButtonElement>(null);
  const [intakeStart, setIntakeStart] = useState<IntakeStart | null>(null);
  const openIntake = useCallback((start: IntakeStart) => { if (!editsFrozen()) setIntakeStart(current => current ?? start); }, []);
  const remarkSaved = useCallback(() => setHistoryRevision(value => value + 1), []);
  const closeHistoricalCode = useCallback(() => {
    if (editsFrozen() || historyAction.current) return;
    historyAction.current = true; setHistoryOpening(true);
    void flushPendingSaves().then(() => setHistoricalCode(null)).catch(error => setError(errorText(error))).finally(() => { historyAction.current = false; setHistoryOpening(false); });
  }, []);
  const [resultTab, setResultTab] = useState<'local' | 'official' | 'stress'>('local');
  const [stressOpened, setStressOpened] = useState(false);
  const stress = useStressTest(api, stressOpened, spec?.problemId, spec?.answerFormat, spec?.problemVersion);
  const personalCases = useStressPersonalCases(api, spec?.problemId, spec?.answerFormat);
  const [personalSelection, setPersonalSelection] = useState<{ key: string; id: string } | null>(null);
  const [personalOutcome, setPersonalOutcome] = useState<{ key: string; code: string; result: PersonalCaseResult } | null>(null);
  const [personalBusy, setPersonalBusy] = useState(false);
  const personalAction = useRef(false);
  const activePersonalCase = personalSelection && personalSelection.key === personalCases.key
    ? personalCases.cases.find(item => item.id === personalSelection.id) : undefined;
  const stressBusy = Boolean(stress.activeTask);
  const diagnosticBusy = stressBusy || personalBusy;
  const [activityPausedForStress, setActivityPausedForStress] = useState(false);
  const [officialRecords, setOfficialRecords] = useState<OfficialSubmission[]>([]);
  const [officialFocus, setOfficialFocus] = useState('');
  const [submitting, setSubmitting] = useState(false); const officialAction = useRef(false);
  const attemptId = practice.workspace?.attempt?.id;
  const activeOfficialRecords = officialRecords.filter(record => record.attemptId === attemptId);
  const officialBusy = submitting || activeOfficialRecords.some(record => ['submitting', 'judging'].includes(record.status));
  useEffect(() => {
    let alive = true; setOfficialRecords([]); setOfficialFocus(''); setResultTab(current => current === 'stress' ? current : 'local');
    const refresh = () => { if (api && attemptId) void api.officialSubmissions(attemptId).then(records => { if (alive) setOfficialRecords(current => {
      const newer = new Map(current.map(record => [record.id, record]));
      for (const record of records) if (!newer.has(record.id) || newer.get(record.id)!.updatedAt < record.updatedAt) newer.set(record.id, record);
      return [...newer.values()];
    }); }).catch(error => { if (alive) setError(errorText(error)); }); };
    refresh();
    const removeMaintenance = api?.onMaintenanceEnd(refresh);
    const remove = api?.onOfficialEvent(record => {
      if (alive && record.attemptId === attemptId) setOfficialRecords(current => [record, ...current.filter(item => item.id !== record.id)]);
      if (record.status === 'completed' && record.result?.status === 'accepted' && Date.now() - Date.parse(record.updatedAt) < 120000) {
        celebrateOnce(`official:${record.id}`, { kind: 'official-accepted', runtime: record.result.runtime, memory: record.result.memory });
        rewardActivity(); if (api) void checkDailyGoal(api).catch(() => {});
      }
    });
    return () => { alive = false; remove?.(); removeMaintenance?.(); };
  }, [api, attemptId]);
  const [showHistory, setShowHistory] = useState(true); const [showStatement, setShowStatement] = useState(true);
  const statementToggle = useRef<HTMLButtonElement>(null);
  const layout = useWorkbenchLayout({ active: page === 'workbench', showStatement, showHistory });
  const practiceNavigation = usePracticeNavigation(api, practiceSource, practice.target.id);
  const [reveal, setReveal] = useState<{ line: number; column: number; serial: number } | null>(null);
  const [command, setCommand] = useState(''); const [commandIndex, setCommandIndex] = useState(0); const commandDialog = useRef<HTMLDialogElement>(null);
  const [commandProblems, setCommandProblems] = useState<ProblemListItem[]>([]);
  useEffect(() => { let alive = true; const timer = setTimeout(() => { if (api) void api.problemPage({ search: command, limit: 20 }).then(value => { if (alive) setCommandProblems(value.items); }).catch(error => { if (alive) setError(errorText(error)); }); else setCommandProblems(library.problems); }, 150); return () => { alive = false; clearTimeout(timer); }; }, [api, command, library]);
  const frozen = useEditsFrozen(); const navigationBusy = useRef(false); const editorPreferences = useEditorPreferences(), display = useDisplayPreferences();
  const activeAttempt = practice.workspace?.attempt;
  const [maintenance, setMaintenance] = useState(false); const [panel, setPanel] = useState<'history' | 'ai'>('history');
  useEffect(() => api?.onAiEvent(event => { if (event.kind === 'official-review' && event.attemptId === attemptId && event.phase === 'queued' && page === 'workbench') setPanel('ai'); }), [api, attemptId, page]);
  function selectRecordPanel(next: typeof panel) {
    setNotePane(current => current && { ...current, visible: false });
    setPanel(next);
  }
  function openNotePane() {
    setNotePane(current => current?.problemId === practice.target.id ? { ...current, visible: true } : { problemId: practice.target.id, visible: true });
  }
  async function openAiNote(problemId: string, noteId: string) {
    const key = practice.currentKey.current;
    try {
      await flushPendingSaves();
      if (practice.currentKey.current === key && problemId === practice.target.id) setNotePane({ problemId, initialNoteId: noteId, visible: true });
    } catch (error) { setError(errorText(error)); }
  }
  function closeNotePane() {
    setNoteExpanded(false);
    setNotePane(null);
    noteToggle.current?.focus({ preventScroll: true });
  }
  const [reviewSession, setReviewSession] = useState<ReviewSession | null>(null);
  const [manualReview, setManualReview] = useState<{ id: string; title: string; attemptId?: string; sampleRunId?: string; prompt?: { learningDate: string }; advance?: boolean } | null>(null);
  // Whether the review session's shown problem already has a rating today; decides if "next" must rate first.
  const [reviewRated, setReviewRated] = useState<boolean | null>(null); const [ratingRevision, setRatingRevision] = useState(0);
  // The compare step of a recall review, and the problems of this session whose earlier solution was opened.
  const [reviewReference, setReviewReference] = useState<{ id: string; title: string } | null>(null); const [referenced, setReferenced] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => { setReferenced(new Set()); setReviewReference(null); }, [reviewSession?.id]);
  const putOffPrompts = useRef(new Set<string>());
  const [localOffer, setLocalOffer] = useState<{ problemId: string; title: string; runId: string; attemptId: string; learningDate: string } | null>(null);
  const [intakeEvidence, setIntakeEvidence] = useState<{ runId: string; evidence: IntakeRunEvidence } | null>(null);
  const [confirmedIntakeRuns, setConfirmedIntakeRuns] = useState<ReadonlySet<string>>(() => new Set());
  const [intakeMarking, setIntakeMarking] = useState(false);
  const intakeMarkAction = useRef(false);
  const [reviewAdvancing, setReviewAdvancing] = useState(false);
  const officialPrompt = useOfficialReviewPrompt(api, { page, workspaceKey: practice.key, problemId: practice.target.id,
    submitCleaningUp: submitting, blocked: maintenance || frozen || running || stressBusy || finishing || practice.switching ||
      historyOpening || (showHistory && showNote) || Boolean(manualReview || intakeStart) || !practice.ready }, setError);
  useEffect(() => { if (officialPrompt.resolvedId) { setNotice('该题此学习日的自评已记录；可在复习计划中查看或更正。'); setRatingRevision(value => value + 1); } }, [officialPrompt.resolvedId]);
  const reviewScope = reviewSession && practice.target.scope === `review:${reviewSession.id}` ? reviewSession.id : null;
  useEffect(() => {
    let alive = true; setReviewRated(null); if (!api || !reviewScope) return;
    // Unknown counts as unrated: the rating dialog itself reports a day that is already rated.
    void api.previewProblemReview({ problemId: practice.target.id, rating: 3, source: 'manual' }).then(preview => { if (alive) setReviewRated(preview.conflictEventId !== null); }).catch(() => { if (alive) setReviewRated(false); });
    return () => { alive = false; };
  }, [api, reviewScope, practice.target.id, ratingRevision]);
  const [help, setHelp] = useState<AiHelpDecision | null>(null);
  async function setPage(next: Page) {
    if (navigationBusy.current || finishAction.current || intakeMarkAction.current || editsFrozen() || ((problemOpenAction.current || reviewEntryAction.current || neighborAction.current) && next !== 'workbench')) return false; officialPrompt.invalidate(); navigationBusy.current = true; setEditsFrozen(true, 'navigation');
    try { await flushPendingSaves(); if (next !== page) { runtimeGate.invalidate(); setManualReview(null); officialPrompt.dismiss(); } if (next === 'archives') setArchiveDate(undefined); if (next === 'workbench') setWorkbenchMounted(true); else { historyRequest.current++; setHistoricalCode(null); } setSidebarCollapsed(current => sidebarAfterNavigation(page, next, current)); setPageRaw(next); return true; } catch (error) { setError(errorText(error)); return false; }
    finally { navigationBusy.current = false; setEditsFrozen(false, 'navigation'); }
  }
  const refreshLibrary = useCallback(async () => { if (api) setLibrary(await api.libraryIndex()); }, [api]);
  const refreshEnvironment = useCallback(async () => { if (api) setEnvironment(await api.environment()); }, [api]);
  useEffect(() => { void refreshLibrary().catch(error => setError(errorText(error))); void refreshEnvironment().catch(error => setError(errorText(error))); }, [refreshLibrary, refreshEnvironment]);
  useEffect(() => { let timer: ReturnType<typeof setTimeout> | null = null; const remove = api?.onLibraryChanged(() => { if (timer) return; timer = setTimeout(() => { timer = null; void refreshLibrary().catch(error => setError(errorText(error))); }, 250); }); return () => { remove?.(); if (timer) clearTimeout(timer); }; }, [api, refreshLibrary]);
  useEffect(() => api?.onNavigate(next => { setPage(next); void refreshEnvironment().catch(error => setError(errorText(error))); }), [api, refreshEnvironment]);
  useEffect(() => { const remove = api?.onMaintenance(id => { setMaintenance(true); setEditsFrozen(true, 'maintenance'); void flushPendingSaves().then(() => api.maintenanceReady(id)).catch(error => api.maintenanceReady(id, errorText(error))); }); const end = api?.onMaintenanceEnd(() => { setMaintenance(false); setEditsFrozen(false, 'maintenance'); }); return () => { remove?.(); end?.(); }; }, [api]);
  useEffect(() => {
    if (diagnosticBusy) { setActivityPausedForStress(true); return; }
    if (!api || page !== 'workbench' || !practice.workspace?.attempt?.isActive) return;
    let lastInput = activityPausedForStress ? -Infinity : performance.now();
    const input = () => { lastInput = performance.now(); if (activityPausedForStress) setActivityPausedForStress(false); };
    const pause = () => { void api.pauseActivity().catch(() => {}); };
    const pulse = () => {
      if (!editsFrozen() && !stress.isActive() && !personalAction.current && document.visibilityState === 'visible' && document.hasFocus() && performance.now() - lastInput < 300000) void api.activityPulse(practice.workspace!.attempt!.id).catch(() => {});
      else pause();
    };
    const visibility = () => { if (document.visibilityState === 'visible') pulse(); else pause(); };
    for (const name of ['keydown', 'pointerdown', 'wheel']) window.addEventListener(name, input, { passive: true });
    window.addEventListener('blur', pause); window.addEventListener('focus', pulse); document.addEventListener('visibilitychange', visibility);
    pulse(); const timer = setInterval(pulse, 10000);
    return () => {
      clearInterval(timer); pause();
      for (const name of ['keydown', 'pointerdown', 'wheel']) window.removeEventListener(name, input);
      window.removeEventListener('blur', pause); window.removeEventListener('focus', pulse); document.removeEventListener('visibilitychange', visibility);
    };
  }, [api, page, practice.workspace?.attempt?.id, practice.workspace?.attempt?.isActive, diagnosticBusy, activityPausedForStress]);
  useEffect(() => { let alive = true; setHelp(null); if (api && practice.workspace?.attempt) void api.takeAiHelp(practice.workspace.attempt.id).then(value => { if (alive && value.show) setHelp(value); }).catch(error => { if (alive) setError(errorText(error)); }); return () => { alive = false; }; }, [api, practice.workspace?.attempt?.id, practice.workspace?.history.length]);
  useEffect(() => api?.onRunEvent(event => { if (event.runId === runId.current) setRunEvent(event); }), [api]);
  useEffect(() => { setSelectedRun(null); setHistoricalCode(null); setReveal(null); setNotice(''); setLocalOffer(null); setSelfTest(null); }, [practice.key]);
  useEffect(() => { if (selectedRun && practice.workspace && !practice.workspace.history.some(run => run.id === selectedRun.id)) { setSelectedRun(null); setReveal(null); } }, [practice.workspace, selectedRun]);
  useEffect(() => {
    setIntakeEvidence(null);
    if (!api || !selectedRun || problem?.source !== 'custom_interview') return;
    let active = true;
    const id = selectedRun.id;
    void api.intakeRunEvidence(id).then(evidence => { if (active && evidence) setIntakeEvidence({ runId: id, evidence }); }).catch(error => { if (active) setError(errorText(error)); });
    return () => { active = false; };
  }, [api, selectedRun?.id, problem?.source]);
  useEffect(() => { const handler = (event: KeyboardEvent) => { if (event.defaultPrevented || document.querySelector('dialog[open]')) return; if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); setCommand(''); setCommandIndex(0); commandDialog.current?.showModal(); } }; window.addEventListener('keydown', handler); return () => window.removeEventListener('keydown', handler); }, []);

  async function openProblem(id: string, language = practice.target.language, scope = 'practice', answerFormat?: AnswerFormat, source?: PracticeNavigationSource, list?: { id: string; title: string }) {
    if (running || officialBusy || problemOpenAction.current || practice.switching || historyAction.current || finishAction.current || editsFrozen()) return false;
    problemOpenAction.current = true; setProblemOpening(true);
    try {
      if (!await setPage('workbench')) return false;
      officialPrompt.invalidate(); runtimeGate.invalidate(); setManualReview(null); officialPrompt.dismiss();
      const opened = await practice.open({ id, language, scope, answerFormat });
      if (opened) {
        if (id !== practice.target.id) setNotePane(null);
        setNotice(''); if (!scope.startsWith('review:')) setReviewSession(null);
        if (scope === 'practice' || isIntakeRevisionScope(scope)) {
          const intake = isIntakeRevisionScope(scope) && answerFormat ? { scope, answerFormat } : undefined;
          savePracticeMemory(withOpenedProblem(readPracticeMemory(), id, list, intake));
        }
        if (source) setPracticeSource(source);
        else if (!practiceSource || id !== practice.target.id) setPracticeSource(makeFrozenPracticeSource([id], '单题练习'));
      }
      return Boolean(opened);
    } finally { problemOpenAction.current = false; setProblemOpening(false); }
  }
  function openPublishedIntake(published: LibraryProblem, draft?: IntakeDraft) {
    setIntakeStart(null);
    setShowStatement(true);
    const language = practice.target.language;
    const format = published.content.mode === 'function' && !published.content.starter[language] ? 'acm' : published.content.mode;
    const scope = draft?.baseVersion || !draft ? `intake-revision:${published.version}` : 'practice';
    const destination = draft?.fields.list;
    const list = destination?.kind === 'existing' ? library.lists.find(item => item.id === destination.id) : undefined;
    const source = list ? makeLibraryPracticeSource({ listId: list.id }, list.title) : makeFrozenPracticeSource([published.id], '面经导入 · 单题');
    void openProblem(published.id, language, scope, format, source, list).catch(error => setError(errorText(error)));
    void refreshLibrary().catch(error => setError(errorText(error)));
  }
  async function openLatestIntake() {
    if (!api || !workspace) return;
    try {
      const latest = await api.workspace(workspace.problem.id, practice.target.language, `intake-revision:${workspace.latestVersion}`);
      openPublishedIntake(latest.problem);
    } catch (error) { setError(errorText(error)); }
  }
  async function openReviewProblem(problemId: string, session?: ReviewSession, source?: PracticeNavigationSource) {
    if (!api) { setError('复习和草稿保存需要打开桌面应用。'); return; }
    if (reviewEntryAction.current || problemOpenAction.current || running || officialBusy || editsFrozen() || finishAction.current || historyAction.current) return;
    reviewEntryAction.current = true;
    try {
      const current = session ?? await api.startReviewSession({ requestId: crypto.randomUUID(), problemIds: [problemId] });
      if (current.currentProblemId !== problemId || current.status !== 'active') throw new Error('复习队列已经变化，请在复习计划中重新选择。');
      const metadata = (await api.problemPage({ ids: [problemId], limit: 1 })).items[0];
      let language = practice.target.language;
      if (metadata && !metadata.capabilities[language]) language = LANGUAGES.find(id => metadata.capabilities[id]) ?? language;
      if (await openProblem(problemId, language, `review:${current.id}`, undefined, source ?? makeReviewSessionPracticeSource(current))) {
        setReviewSession(current); setShowHistory(false); selectRecordPanel('history'); setHelp(null);
      }
    } catch (error) { setError(errorText(error)); }
    finally { reviewEntryAction.current = false; }
  }
  /** Rewrites struggling problems from the template in their own draft scope (see redoScope). */
  async function openRedo(ids: string[], label: string) {
    try {
      const scope = api ? await redoScope(api, ids[0], practice.target.language, () => crypto.randomUUID()) : `${REDO_SCOPE_PREFIX}${crypto.randomUUID()}`;
      await openProblem(ids[0], undefined, scope, undefined, makeFrozenPracticeSource(ids, label));
    } catch (error) { setError(errorText(error)); }
  }
  const navigationDisabled = !practice.ready || practice.switching || problemOpening || neighborOpening || frozen || finishing || running || officialBusy || historyOpening || intakeMarking || reviewAdvancing || practiceNavigation.loading || noteExpanded || Boolean(manualReview || intakeStart || officialPrompt.opportunity);
  async function jumpToProblem(id: string | null) {
    if (!id || navigationDisabled || neighborAction.current || !practiceSource) return;
    const expectedKey = practice.currentKey.current;
    neighborAction.current = true; setNeighborOpening(true);
    try {
      const metadata = api ? (await api.problemPage({ ids: [id], limit: 1 })).items[0] : null;
      if (practice.currentKey.current !== expectedKey) return;
      const language = metadata && !metadata.capabilities[practice.target.language]
        ? (LANGUAGES.find(id => metadata.capabilities[id]) ?? practice.target.language) : practice.target.language;
      // Browsing keeps both the entry sequence and a review session's persisted position untouched.
      await openProblem(id, language, isIntakeRevisionScope(practice.target.scope) ? 'practice' : practice.target.scope, undefined, practiceSource);
    } catch (error) { setError(errorText(error)); }
    finally { neighborAction.current = false; setNeighborOpening(false); }
  }
  useEffect(() => {
    if (page !== 'workbench') return;
    const handler = (event: KeyboardEvent) => {
      const editable = event.target instanceof Element && Boolean(event.target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), .monaco-editor'));
      const direction = practiceShortcutDirection(event, editable, Boolean(document.querySelector('dialog[open]')));
      if (!direction || navigationDisabled) return;
      event.preventDefault(); void jumpToProblem(direction === 'previous' ? practiceNavigation.previousId : practiceNavigation.nextId);
    };
    window.addEventListener('keydown', handler); return () => window.removeEventListener('keydown', handler);
  });
  async function advanceReview(skipped: boolean) {
    if (!api || !reviewSession || reviewSession.currentProblemId !== practice.target.id || reviewAdvancing || editsFrozen() || running || officialBusy) return;
    setReviewAdvancing(true);
    try {
      await flushPendingSaves();
      const next = await api.advanceReviewSession({ sessionId: reviewSession.id, problemId: practice.target.id, skipped });
      setReviewSession(next);
      if (next.currentProblemId) await openReviewProblem(next.currentProblemId, next, practiceSource ?? undefined);
      else { await setPage('reviews'); setNotice(reviewSessionSummary(next, true)); }
    } catch (error) {
      // The rating state shown was stale: ask for the rating instead of reporting a failure.
      if (!skipped && errorText(error) === REVIEW_RATING_REQUIRED) { setReviewRated(false); rateInReview(true); } else setError(errorText(error));
    }
    finally { setReviewAdvancing(false); }
  }
  /** Opens today's self-rating for the review problem on screen; with `advance` the session moves on once it is saved. */
  function rateInReview(advance: boolean) {
    if (!problem || officialPrompt.opportunity) return;
    setManualReview({ id: practice.target.id, title: problem.title, attemptId: practice.workspace?.attempt?.id, advance });
  }
  async function endReview() {
    if (!api || !reviewSession || reviewAdvancing || editsFrozen()) return;
    setReviewAdvancing(true);
    try {
      await flushPendingSaves();
      const ended = await api.endReviewSession(reviewSession.id);
      setReviewSession(ended);
      await setPage('reviews'); setNotice(reviewSessionSummary(ended, false));
    } catch (error) { setError(errorText(error)); }
    finally { setReviewAdvancing(false); }
  }
  async function openArchives(date?: string) { if (await setPage('archives')) setArchiveDate(date); }
  async function openHistoricalCode(item: SubmissionHistoryItem) {
    if (!api || editsFrozen() || historyAction.current || running || officialBusy || practice.switching) return;
    const key = practice.currentKey.current; const request = ++historyRequest.current;
    historyAction.current = true; setHistoryOpening(true);
    try {
      await flushPendingSaves();
      const record = await api.submissionHistoryDetail(item.source, item.id);
      if (practice.currentKey.current === key && historyRequest.current === request) setHistoricalCode(record);
    } catch (error) { setError(errorText(error)); }
    finally { historyAction.current = false; setHistoryOpening(false); }
  }
  async function submitOfficial() {
    const attempt = practice.workspace?.attempt;
    if (!api || !attempt?.isActive || !practice.ready || practice.switching || editsFrozen() || officialAction.current || officialBusy || historyAction.current || finishAction.current || stress.isActive() || personalAction.current) return;
    officialAction.current = true; setSubmitting(true); setError(''); setResultTab('official');
    const snapshot = practice.snapshot(); const expectedKey = practice.currentKey.current;
    try {
      await flushPendingSaves();
      setHistoricalCode(null);
      // Read the saved revision after flushing, then let main validate both code and revision.
      let saved = await api.workspace(snapshot.target.id, snapshot.target.language, snapshot.target.scope, snapshot.target.answerFormat);
      if (!saved.draft && practice.currentKey.current === expectedKey && practice.snapshot().code === snapshot.code) {
        await api.saveDraft(snapshot.target.id, snapshot.target.language, snapshot.code, snapshot.target.scope, { answerFormat: snapshot.target.answerFormat });
        saved = await api.workspace(snapshot.target.id, snapshot.target.language, snapshot.target.scope, snapshot.target.answerFormat);
      }
      if (practice.currentKey.current !== expectedKey || saved.attempt?.id !== attempt.id || saved.draft?.code !== snapshot.code) throw new Error('代码或练习已切换，请重新点击提交。');
      const record = await api.officialSubmit({ requestId: crypto.randomUUID(), attemptId: attempt.id, code: snapshot.code, expectedDraftRevision: saved.draft.revision });
      if (practice.currentKey.current === expectedKey) {
        setOfficialFocus(record.id);
        setOfficialRecords(current => current.some(item => item.id === record.id && item.updatedAt >= record.updatedAt) ? current : [record, ...current.filter(item => item.id !== record.id)]);
      }
    } catch (error) { setError(errorText(error)); }
    finally { officialAction.current = false; setSubmitting(false); }
  }
  async function resumeOfficial(id: string) {
    if (!api || officialAction.current || editsFrozen() || stress.isActive()) return;
    officialAction.current = true; setSubmitting(true);
    try { await api.officialResume(id); } catch (error) { setError(errorText(error)); }
    finally { officialAction.current = false; setSubmitting(false); }
  }
  function openImport(url?: string) { setInitialImport(url); setImportPageKey(value => value + 1); setPage('sources'); }
  /** After a pass on the problem's own cases the store has already put the problem into review; offer today's self-rating. */
  async function offerLocalReview(problemId: string, title: string, runId: string, attemptId: string, expectedKey: string) {
    if (!api) return;
    try {
      const [draft, preview] = await Promise.all([api.reviewAssessmentDraft(reviewDraftKey('manual', problemId)),
        api.previewProblemReview({ problemId, rating: 3, source: 'manual' })]);
      if (practice.currentKey.current !== expectedKey || !shouldOfferLocalReview({ frozen: editsFrozen(),
        dismissedToday: putOffPrompts.current.has(`${problemId}:${preview.learningDate}`), draft, conflictEventId: preview.conflictEventId })) return;
      setLocalOffer({ problemId, title, runId, attemptId, learningDate: preview.learningDate });
    } catch { /* Optional: the problem is in the review plan and can be rated there. */ }
  }
  async function run() {
    if (editsFrozen() || !api || running || runId.current || stress.isActive() || personalAction.current || runtimeGate.checking || runtimeGate.isInstalling(practice.target.language) || !practice.ready || practice.switching || !practice.workspace || historyAction.current || finishAction.current) return;
    const snapshot = practice.snapshot(); const expectedKey = practice.key; const version = practice.workspace.problem.version;
    const hadPass = practice.workspace.history.some(item => item.result.status === 'passed');
    const fingerprint = runFingerprint(); setError(''); setNotice('');
    try {
      await flushPendingSaves();
      setHistoricalCode(null);
      if (fingerprint !== runFingerprint() || stress.isActive()) return;
      await runtimeGate.request({ problemId: snapshot.target.id, language: snapshot.target.language, code: snapshot.code, scope: snapshot.target.scope, version, answerFormat: snapshot.target.answerFormat, fingerprint }, async token => {
        if (stress.isActive() || personalAction.current) { await api.cancelPreparedRun(token); return; }
        const request = crypto.randomUUID(); runId.current = request; runCancelled.current = false; setRunning(true); setResultTab('local'); setRunEvent(null);
        try {
          const archive = await api.run(snapshot.target.id, snapshot.target.language, snapshot.code, snapshot.target.scope, request, version, { answerFormat: snapshot.target.answerFormat, preparationToken: token });
          const status = archive.result.status, passed = status === 'passed';
          if (passed || ['wrong_answer', 'compile_error', 'runtime_error', 'timeout', 'output_limit'].includes(status)) {
            const combo = recordRunOutcome(passed);
            if (passed && practice.currentKey.current === expectedKey) celebrate({ kind: 'local-pass', first: !hadPass, combo, cases: archive.result.caseResults.length });
          }
          if (practice.currentKey.current === expectedKey) { practice.acceptRun(archive, expectedKey); setSelectedRun(archive); await practice.refresh(expectedKey); }
          if (problem?.source !== 'custom_interview' && practice.currentKey.current === expectedKey && localPassMayPrompt({ status: archive.result.status, expectedOutputSource: archive.expectedOutputSource }, snapshot.target.scope))
            void offerLocalReview(snapshot.target.id, problem?.title ?? '本题', archive.id, archive.attemptId, expectedKey);
          rewardActivity();
          if (archive.result.status === 'passed' && archive.expectedOutputSource === 'native-samples') void checkDailyGoal(api).catch(() => {});
          await refreshLibrary();
        } finally { setRunning(false); runId.current = null; }
      });
    } catch (error) { setError(errorText(error)); }
  }
  /** Runs the saved code on one self-written input through the same runtime gate as a normal run; nothing is recorded. */
  async function runSelfTest(args: WireValue[], input: string) {
    if (editsFrozen() || !api || running || runId.current || stress.isActive() || personalAction.current || runtimeGate.checking || runtimeGate.isInstalling(practice.target.language) || !practice.ready || practice.switching || !practice.workspace || historyAction.current || finishAction.current) return;
    const snapshot = practice.snapshot(); const expectedKey = practice.key; const version = practice.workspace.problem.version;
    const fingerprint = runFingerprint(); setError('');
    try {
      await flushPendingSaves();
      if (fingerprint !== runFingerprint() || stress.isActive()) return;
      await runtimeGate.request({ problemId: snapshot.target.id, language: snapshot.target.language, code: snapshot.code, scope: snapshot.target.scope, version, answerFormat: snapshot.target.answerFormat, fingerprint }, async token => {
        if (stress.isActive() || personalAction.current) { await api.cancelPreparedRun(token); return; }
        const request = crypto.randomUUID(); runId.current = request; runCancelled.current = false; setRunning(true); setResultTab('local'); setRunEvent(null);
        try {
          const outcome = await api.selfTest(snapshot.target.id, snapshot.target.language, snapshot.code, snapshot.target.scope, version, { args, preparationToken: token, requestId: request });
          if (practice.currentKey.current === expectedKey) setSelfTest({ key: expectedKey, code: snapshot.code, input, result: outcome });
        } finally { setRunning(false); runId.current = null; }
      });
    } catch (error) { setError(errorText(error)); }
  }
  function pickPersonalCase(id?: string) {
    setPersonalSelection(id && personalCases.key ? { key: personalCases.key, id } : null);
  }
  async function fillPersonalCase(item: StressCounterexample, useReduced: boolean) {
    if (!api || !spec || !canStartStress() || stress.isActive()) throw new Error('工作台正忙，稍后重试。');
    const { problemId, answerFormat, problemVersion } = spec;
    if (item.snapshot.problemId !== problemId || item.snapshot.answerFormat !== answerFormat || item.snapshot.problemVersion !== problemVersion)
      throw new Error('当前题目、格式或版本已变化，请重新选择反例。');
    const { language, scope: scopeId } = practice.target;
    const fingerprint = runFingerprint();
    personalAction.current = true; setPersonalBusy(true);
    try {
      await flushPendingSaves();
      if (fingerprint !== runFingerprint() || editsFrozen()) throw new Error('工作台已变化，请重新确认反例。');
      const added = await api.fillStressCase({ problemId, answerFormat, problemVersion, scopeId, language, sourceRunId: item.runId, useReduced });
      personalCases.accept(added);
      if (fingerprint === runFingerprint()) {
        setPersonalSelection({ key: stressCaseKey(added.problemId, added.answerFormat), id: added.id });
        setResultTab('local');
      }
    } finally { personalAction.current = false; setPersonalBusy(false); }
  }
  async function runPersonalCase(item: StressPersonalCase) {
    if (!api || !spec || !canStartStress() || stress.isActive() || item.problemVersion !== spec.problemVersion) return;
    const { target, code } = practice.snapshot();
    const { problemId, problemVersion, answerFormat } = spec;
    const fingerprint = runFingerprint(); const expectedKey = practice.key;
    personalAction.current = true; setPersonalBusy(true); setError('');
    try {
      await flushPendingSaves();
      if (fingerprint !== runFingerprint() || editsFrozen()) return;
      const request = crypto.randomUUID();
      runId.current = request; runCancelled.current = false; setRunning(true); setRunEvent(null);
      const result = await api.runStressCase({ caseId: item.id, problemId, answerFormat, problemVersion, runId: request, scopeId: target.scope, language: target.language, code });
      if (practice.currentKey.current === expectedKey) setPersonalOutcome({ key: expectedKey, code, result });
    } catch (error) { setError(errorText(error)); }
    finally { setRunning(false); runId.current = null; personalAction.current = false; setPersonalBusy(false); }
  }
  async function deletePersonalCase(item: StressPersonalCase) {
    if (!api || !canStartStress() || stress.isActive()) return;
    const expectedKey = practice.key;
    personalAction.current = true; setPersonalBusy(true); setError('');
    try {
      await api.deleteStressCase(item.id);
      personalCases.remove(item.id);
      if (practice.currentKey.current === expectedKey) pickPersonalCase();
    } catch (error) { setError(errorText(error)); }
    finally { personalAction.current = false; setPersonalBusy(false); }
  }
  async function finish() {
    if (running || officialBusy || editsFrozen() || finishAction.current || historyAction.current || stress.isActive() || personalAction.current) return;
    runtimeGate.invalidate(); finishAction.current = true; setFinishing(true);
    try { await flushPendingSaves(); const ended = await practice.finish(); if (ended) { setNotice(ended.completedAt ? '本次练习已归档，已计入完成；结束练习不自动记录自评。' : ended.notCountedBecause === 'failed' ? '本次练习已归档。最后一次运行或官方提交未通过，本次练习不计入今日完成。' : ended.notCountedBecause === 'unconfirmed' ? '本次练习已归档。面经题可在通过本地样例或手动标记后计入完成。' : '本次练习已归档。最终代码未运行或提交，本次练习不计入今日完成。'); rewardActivity(); if (api) void checkDailyGoal(api).catch(() => {}); await refreshLibrary(); } }
    finally { finishAction.current = false; setFinishing(false); }
  }
  const commands = [
    ...pages.map(item => ({ label: item.label, action: () => setPage(item.id) })),
    ...commandProblems.map(problem => ({ label: `练习 · ${problem.content.title}`, action: () => openProblem(problem.id, undefined, 'practice', undefined, makeFrozenPracticeSource([problem.id], '快速切换 · 单题')) })),
  ].filter(item => item.label.toLowerCase().includes(command.toLowerCase())).slice(0, 20);
  const activeAttemptId = workspace?.attempt?.isActive ? workspace.attempt.id : undefined;
  const [attemptAiActivity, setAttemptAiActivity] = useState<ReadonlySet<string>>(() => new Set());
  // Live events only: a fetched snapshot could arrive after the completion event and leave the button stuck.
  useEffect(() => { setAttemptAiActivity(new Set()); if (!api || !activeAttemptId) return; return api.onAiEvent(event => setAttemptAiActivity(current => nextAiActivity(current, event, activeAttemptId))); }, [api, activeAttemptId]);
  const available = spec ? capability(spec.content, practice.target.language) : null;
  const canSubmitOfficial = problem?.source === 'leetcode-cn' && Boolean(problem.sourceId && problem.starter[practice.target.language]) && practice.target.answerFormat === 'function' && /^https:\/\/leetcode\.cn\/problems\/[a-z0-9][a-z0-9-]*(?:\/description)?\/?$/.test(problem.sourceUrl ?? '');
  const result = selectedRun?.result;
  // The run used the cases the workbench shows now (the code may have been edited since).
  const sameCases = Boolean(selectedRun && selectedRun.problemVersion === workspace?.problem.version && (selectedRun.answerFormat ?? problem?.mode) === practice.target.answerFormat && (!selectedRun.specVersion || selectedRun.specVersion === spec?.specVersion));
  const sameVersion = Boolean(sameCases && selectedRun!.code === practice.code && (practice.target.answerFormat !== 'acm' || (selectedRun!.testConfig && practice.testConfig && serializeAcmTestConfig(selectedRun!.testConfig) === serializeAcmTestConfig(practice.testConfig))));
  const selectedIntakeEvidence = selectedRun && intakeEvidence?.runId === selectedRun.id ? intakeEvidence.evidence : null;
  const confirmedIntake = Boolean(selectedRun && confirmedIntakeRuns.has(selectedRun.id));
  const mayConfirmIntake = sameVersion && (practice.target.scope === 'practice' || isIntakeRevisionScope(practice.target.scope)) && !frozen && !running && !finishing && !practice.switching;
  async function markIntakeSolved() {
    if (!api || !selectedRun || intakeMarkAction.current || selectedIntakeEvidence?.kind !== 'manual' || !mayConfirmIntake) return;
    intakeMarkAction.current = true; setIntakeMarking(true);
    try {
      await api.markIntakeSolved(selectedRun.id);
      setConfirmedIntakeRuns(previous => new Set(previous).add(selectedRun.id));
      setNotice('本题已手动标记为已解出，并加入复习计划。可稍后补填首次自评。');
      rewardActivity(); void checkDailyGoal(api).catch(() => {});
      await refreshLibrary();
    } catch (error) { setError(errorText(error)); }
    finally { intakeMarkAction.current = false; setIntakeMarking(false); }
  }
  // An ACM run carries its own stdin snapshot; a function run's arguments are the problem version's cases.
  const inputOf = (index: number) => !selectedRun ? null : (selectedRun.answerFormat ?? problem?.mode) === 'acm' ? selectedRun.testConfig ? caseInputRows({ mode: 'acm', cases: selectedRun.testConfig.cases }, index) : null
    : sameCases && spec ? caseInputRows(spec.content, index) : null;
  // Statement examples are a hint for runs without a trusted expected output; never a pass (see statement-examples.ts).
  const examples = useMemo(() => practice.target.answerFormat === 'function' && problem && problem.source !== 'custom_interview' ? statementExampleOutputs(problem) : null, [problem, practice.target.answerFormat]);
  const exampleOf = (test: RunArchive['result']['caseResults'][number]) => sameVersion && examples && test.status === 'completed' && test.expected === undefined ? examples[test.index] : undefined;
  const verdictByCase = new Map(result ? result.caseResults.flatMap(test => { const example = exampleOf(test); return example !== undefined && problem?.adapter ? [[test.index, compareWithExample(test.actual, example, problem.adapter, problem.cases[test.index]?.args)] as const] : []; }) : []);
  const designAdapter = isDesignAdapter(problem?.adapter) ? problem.adapter : null;
  const selfAdapter = spec && practice.target.answerFormat === 'function' && available?.canRun ? selfTestAdapter(spec.content.mode, spec.content.adapter) : null;
  const parameterNames = useMemo(() => selfAdapter && problem ? templateParameterNames(problem.starter, selfAdapter.method, selfAdapter.params.length) : null, [selfAdapter, problem]);
  const designRowsOf = (test: RunArchive['result']['caseResults'][number]) => designAdapter && sameVersion ? designStepRows(designAdapter, problem!.cases[test.index]?.args, test.actual, test.expected ?? exampleOf(test)) : null;
  const finishState = finishAfterAccepted({ attemptActive: Boolean(workspace?.attempt?.isActive), records: activeOfficialRecords, aiActive: attemptAiActivity.size > 0,
    busy: frozen || finishing || historyOpening || running || diagnosticBusy || officialBusy || practice.switching || !practice.ready });
  const stressBlocked = running || officialBusy || frozen || finishing || historyOpening || practice.switching || problemOpening || personalBusy || !practice.ready || runtimeGate.checking || Boolean(runtimeGate.pending) || Object.values(runtimeGate.installing).some(Boolean);
  const canStartStress = () => !stressBlocked && !runId.current && !officialAction.current && !finishAction.current && !personalAction.current && !editsFrozen();
  const personalDetails = activePersonalCase && spec && <StressPersonalCaseDetails item={activePersonalCase} disabled={stressBlocked || stressBusy}
    staleProblem={activePersonalCase.problemVersion !== spec.problemVersion} code={practice.code}
    outcome={personalOutcome?.key === practice.key ? personalOutcome : null}
    onRun={() => { void runPersonalCase(activePersonalCase); }} onDelete={() => { void deletePersonalCase(activePersonalCase); }} />;
  const exampleSummary = verdictByCase.size ? { matched: [...verdictByCase.values()].filter(verdict => verdict === 'match').length, total: verdictByCase.size } : null;
  const phase = runEvent ? ({ queued: '正在排队', compile: '正在编译', run: '正在执行', finished: '正在保存结果' }[runEvent.phase]) : '正在准备运行';
  const viewControls = <div className="view-controls"><button ref={statementToggle} aria-pressed={showStatement} onClick={() => setShowStatement(!showStatement)}>{showStatement ? '收起题面' : '展开题面'}</button><button aria-pressed={showHistory} onClick={() => setShowHistory(!showHistory)}>{showHistory ? '收起记录' : '展开记录'}</button>{workspace?.attempt ? <button disabled={frozen || finishing || historyOpening || running || diagnosticBusy || officialBusy || practice.switching || !practice.ready} onClick={() => { void finish().catch(error => setError(errorText(error))); }}>结束练习</button> : <button disabled={!api || practice.switching || !practice.ready} onClick={() => { void openProblem(practice.target.id, practice.target.language, practice.target.scope, practice.target.answerFormat); }}>开始新练习</button>}</div>;
  return <div className="app-shell app-shell-p2" data-page={page} data-sidebar-collapsed={sidebarCollapsed}>
    <aside id="main-navigation" className="sidebar"><a className="wordmark" aria-label="题炼 · 学习中心" title="学习中心" href="#today" onClick={event => { event.preventDefault(); setPage('today'); }}><Mascot className="brand-symbol" size={38} /><span>题炼</span></a>
      <nav aria-label="主导航">{pages.map((item, index) => <button key={item.id} title={item.label} aria-label={item.label} data-tone={item.tone} data-group-start={(index > 0 && pages[index - 1].group !== item.group) || undefined} aria-current={page === item.id ? 'page' : undefined} onClick={() => setPage(item.id)}><span className="nav-icon"><Icon name={item.icon} size={22} /></span><span className="nav-label">{item.label}</span></button>)}</nav>
      <button className="search-launch" aria-label="快速切换页面或题目" onClick={() => { setCommand(''); setCommandIndex(0); commandDialog.current?.showModal(); }}><Icon name="search" /><span>快速切换</span><kbd>{shortcut('K')}</kbd></button>
      <div className="sidebar-footer">{library.jobs.some(job => job.status === 'running') ? <><span className="local-indicator" data-busy="true" />题单正在后台准备</> : <><span className="local-indicator" />本地 · {library.totalProblems} 道题</>}<span className="sidebar-version" aria-label={`当前版本 ${appVersion}`}>v{appVersion}</span></div>
    </aside>
    <main className="main-shell"><header className="app-header"><div className="header-title"><button type="button" className="sidebar-toggle" aria-label={sidebarCollapsed ? '展开侧边栏' : '收起侧边栏'} title={sidebarCollapsed ? '展开侧边栏' : '收起侧边栏'} aria-expanded={!sidebarCollapsed} aria-controls="main-navigation" onClick={() => setSidebarCollapsed(current => !current)}><Icon name="sidebar" /></button><div><span className="breadcrumb">{page === 'workbench' && problem ? `${sourceLabel(problem.source)} / ${display.topicTags && problem.tags[0] ? problem.tags[0] : '算法练习'}` : `题炼 / ${pages.find(item => item.id === page)?.group ?? '学习'}`}</span><h1>{pages.find(item => item.id === page)?.label}</h1></div></div>{page === 'workbench' && problem && viewControls}{api && <StatBar profile={profile} onOpen={() => { void setPage('today'); }} />}</header>
      {maintenance && <div className="maintenance-banner" role="status">正在保存编辑并恢复备份，请等待应用重新打开。</div>}
      {error && <div role="alert" className="error-banner"><span>{error}</span><button onClick={() => setError('')}>收起</button></div>}
      {notice && <div role="status" className="preview-banner"><span>{notice}</span><button className="text-button" onClick={() => setPage(/自评|复习/.test(notice) ? 'reviews' : 'archives')}>{/自评|复习/.test(notice) ? '查看复习计划' : '查看档案'}</button><button onClick={() => setNotice('')}>收起</button></div>}
      {page !== 'interview' && <AppUpdateNotice api={api} disabled={maintenance || frozen || running || stressBusy || officialBusy || finishing} />}
      {environment?.reminder && !environment.reminder.deliveredAt && Date.parse(environment.reminder.dueAt) <= Date.now() && <div className="preview-banner overdue-banner" role="status">有一条测试提醒已逾期。<button className="text-button" onClick={() => setPage('environment')}>查看提醒</button></div>}
      {!api && <p className="preview-banner">当前为浏览器设计预览。运行、导入和保存需要打开桌面应用。</p>}
      {page === 'interview' && <InterviewPage api={api} lists={library.lists} onError={setError} onNavigate={next => { void setPage(next); }} />}
      {page === 'today' && <TodayPage api={api} library={library} libraryReady={libraryIndex !== null} profile={profile} language={practice.target.language} onOpenProblems={(ids, label) => { void openProblem(ids[0], undefined, 'practice', undefined, makeFrozenPracticeSource(ids, label)); }} onRedoProblems={(ids, label) => { void openRedo(ids, label); }} onReviewPlan={() => { void setPage('reviews'); }} onStartReview={openReviewProblem} onResume={choice => { void openProblem(choice.problemId, undefined, choice.intake?.scope ?? 'practice', choice.intake?.answerFormat, choice.list ? makeLibraryPracticeSource({ listId: choice.list.id }, choice.list.title) : makeFrozenPracticeSource([choice.problemId], '继续练习 · 单题'), choice.list); }} onSettings={() => { void setPage('learning-settings'); }} onArchives={date => { void openArchives(date); }} onBrowse={() => { void setPage('library'); }} onNavigate={next => { void setPage(next); }} onError={setError} />}
      {page === 'reviews' && <ReviewPlanPage api={api} onPractice={openReviewProblem} onChanged={refreshLibrary} onError={setError} />}
      {page === 'notes' && <NotesPage api={api} library={library} initialSubject={practice.target.id} onError={setError} />}
      {page === 'learning-settings' && <LearningSettingsPage api={api} onError={setError} />}
      {page === 'library' && <LibraryPage api={api} data={library} onOpen={(id, source, list) => { void openProblem(id, undefined, 'practice', undefined, source, list); }} onImport={openImport} onChanged={refreshLibrary} onError={setError} onIntake={openIntake} />}
      {page === 'sources' && <ImportPage key={importPageKey} api={api} lists={library.lists} jobs={library.jobs} initialUrl={initialImport} onChanged={refreshLibrary} onOpenLibrary={() => setPage('library')} onError={setError} />}
      {page === 'archives' && <ArchivePage key={archiveDate ?? 'all'} initialLearningDate={archiveDate} api={api} onError={setError} onRestore={async archive => { if (!api) return; await practice.flush(); const restored = await api.restoreRun(archive.id, crypto.randomUUID()); await openProblem(restored.draft.problemId, restored.draft.language, restored.draft.scopeId, restored.draft.answerFormat ?? undefined, makeFrozenPracticeSource([restored.draft.problemId], '档案恢复 · 单题')); setNotice('已恢复为新草稿。'); }} />}
      {page === 'environment' && <EnvironmentPage api={api} onError={setError} onChanged={() => { void refreshEnvironment().catch(error => setError(errorText(error))); }} />}
      {workbenchMounted && <div className="workbench-screen" hidden={page !== 'workbench'}>{problem ? <>
        {reviewSession && practice.target.scope === `review:${reviewSession.id}` && <ReviewSessionBar session={reviewSession} onCurrent={reviewSession.currentProblemId === practice.target.id} rated={reviewRated} disabled={navigationDisabled} leaveDisabled={frozen || reviewAdvancing || problemOpening || neighborOpening} ratingBlocked={Boolean(officialPrompt.opportunity)} referenced={referenced.has(practice.target.id)}
          onReference={api ? () => { setReferenced(current => new Set(current).add(practice.target.id)); setReviewReference({ id: practice.target.id, title: problem.title }); } : undefined}
          onNext={() => { if (reviewRated) void advanceReview(false); else rateInReview(true); }} onRate={() => rateInReview(false)} onSkip={() => { void advanceReview(true); }} onReturn={() => { void jumpToProblem(reviewSession.currentProblemId); }} onLeave={() => { void setPage('reviews'); }} onEnd={() => { void endReview(); }} />}
        {help?.show && <div className="help-prompt"><span>连续 3 次运行未通过</span><button className="button" onClick={() => { selectRecordPanel('ai'); setShowHistory(true); setHelp(null); }}>打开 AI 教练</button><button className="text-button" onClick={() => { if (workspace?.attempt) void api?.dismissAiHelp(workspace.attempt.id); setHelp(null); }}>关闭提示</button></div>}
        {workspace?.latestVersion !== workspace?.problem.version && <div className="version-notice">此练习使用开始时的题面。{problem.source === 'custom_interview' ? <button type="button" className="text-button" disabled={navigationDisabled} onClick={() => { void openLatestIntake(); }}>打开新版题面</button> : '结束后，新练习将使用已缓存的新版。'}</div>}
        {practice.target.scope !== 'practice' && <div className="version-notice">{practice.target.scope.startsWith('review:') ? '当前为独立复习草稿，不覆盖普通练习。' : practice.target.scope.startsWith(REDO_SCOPE_PREFIX) ? '当前为重练草稿：从模板重新编写，不覆盖普通练习。完成后可记录自评以更新复习安排。' : '当前是从档案恢复的独立草稿。'}{practice.target.scope.startsWith(REDO_SCOPE_PREFIX) && api && <button className="text-button" disabled={navigationDisabled || Boolean(officialPrompt.opportunity)} onClick={() => setManualReview({ id: practice.target.id, title: problem.title, attemptId: workspace?.attempt?.id })}>记录本题自评</button>}<button className="text-button" onClick={() => { void openProblem(practice.target.id, practice.target.language); }}>回到普通草稿</button></div>}
        {runtimeGate.pending && <RuntimePreparation language={runtimeGate.pending.input.language} state={runtimeGate.pending.prepared.runtime} progress={runtimeGate.progress[runtimeGate.pending.input.language]} installing={runtimeGate.installing[runtimeGate.pending.input.language]} autoInstall={runtimeGate.pending.prepared.autoInstall} intentCurrent={runtimeGate.intentCurrent} error={runtimeGate.error} onInstall={() => { void runtimeGate.install(); }} onOffline={() => { void runtimeGate.install(true); }} onSelect={() => { void runtimeGate.select(); }} onCancel={() => { void runtimeGate.cancel(); }} onDismiss={runtimeGate.dismiss} onAutoInstallChange={value => { void runtimeGate.setAutoInstall(value); }} />}
        {stress.activeTask && (!stress.currentTask || stress.currentLoad?.kind !== 'ready' || resultTab !== 'stress' || historicalCode) && <div className="stress-background version-notice">
          <span>对拍继续运行 · 已比较 {stress.activeTask.progress.compared} / {stress.activeTask.progress.total}</span>
          <button type="button" className="button stress-stop" disabled={stress.activeTask.stopping} onClick={() => { void stress.stop(); }}>{stress.activeTask.stopping ? '正在停止…' : '立即停止'}</button>
          {stress.stopError && <span className="error-text" role="alert">{stress.stopError}</span>}
        </div>}
        {practice.target.answerFormat === 'acm' && problem.source === 'custom_interview' && problem.mode === 'function' && <div className="version-notice">当前为 ACM 自由练习。{problem.adapter ? '可选择支持本题签名的编程语言，再切换函数式。' : '补全并核对函数签名后，可切换函数式。'}</div>}
        {practice.target.answerFormat === 'acm' && problem.source === 'leetcode-cn' && <div className="version-notice">当前为本地 ACM 练习，不能直接提交力扣。<button className="text-button" disabled={running || officialBusy || problem.mode !== 'function'} onClick={() => { void openProblem(practice.target.id, practice.target.language, practice.target.scope, 'function'); }}>切换函数式</button></div>}
        <div ref={layout.workbenchRef} className="workbench workbench-p2" data-layout={layout.mode} data-statement={showStatement} data-history={showHistory} style={layout.style}>
          {showStatement && <><section className="statement" aria-label="题目描述"><div className="statement-heading"><span>题目</span><button aria-label="收起题目描述" onClick={() => { setShowStatement(false); statementToggle.current?.focus(); }}>收起</button></div><nav className="practice-navigation" aria-label="题目切换"><div className="button-row"><button className="button" aria-keyshortcuts="Alt+ArrowLeft" title="上一题 · Alt + ←（输入框和代码编辑器内不触发）" disabled={navigationDisabled || !practiceNavigation.previousId} onClick={() => { void jumpToProblem(practiceNavigation.previousId); }}>← 上一题</button><button className="button" aria-keyshortcuts="Alt+ArrowRight" title="下一题 · Alt + →（输入框和代码编辑器内不触发）" disabled={navigationDisabled || !practiceNavigation.nextId} onClick={() => { void jumpToProblem(practiceNavigation.nextId); }}>下一题 →</button></div><p className="practice-navigation-status" role="status">{practiceNavigation.loading ? '正在读取题单顺序…' : practiceNavigation.index >= 0 ? `${practiceNavigation.label} · ${practiceNavigation.index + 1} / ${practiceNavigation.total}` : practiceNavigation.label || '单题练习'}</p>{practiceNavigation.error && <p className="practice-navigation-error">{practiceNavigation.error}<button className="text-button" disabled={problemOpening || neighborOpening} onClick={practiceNavigation.reload}>重试</button></p>}<span className="practice-navigation-help">Alt + ← / → 切题；输入时不触发</span></nav><h2>{problem.title}</h2><div className="statement-meta"><span className="problem-difficulty" data-difficulty={problem.difficulty.toLowerCase()}>{difficultyLabel(problem.difficulty)}</span><span>{problem.mode === 'function' ? '函数题' : 'ACM'}</span>{problem.source === 'custom_interview' && <><span>面经导入</span>{problem.intake?.sourceLabel && <span>来源标签 · {problem.intake.sourceLabel}</span>}{problem.intake?.importDate && <span>{problem.intake.importDate}</span>}<button type="button" className="text-button" disabled={!api || navigationDisabled || diagnosticBusy || Boolean(reviewScope)} onClick={() => openIntake({ problemId: problem.id })}>编辑题面 / 样例</button></>}{problem.sourceUrl && <button className="text-button" disabled={!api} onClick={() => api?.openSource(problem.sourceUrl!).catch(error => setError(errorText(error)))}>打开原站 ↗</button>}</div><Statement content={problem} />{problem.tags.length > 0 && <details className="statement-topics"><summary>相关专题</summary><p>{problem.tags.join(' · ')}</p></details>}<div className="statement-footnote"><strong>{available?.label}</strong><p>{available?.reason}</p></div></section><WorkbenchSplitter side="statement" value={layout.sizes.statement} {...layout.ranges.statement} defaultValue={layout.defaults.statement} onChange={value => layout.changeSize('statement', value)} /></>}
          <section ref={layout.codingRef} style={layout.codingStyle} className="coding-pane" aria-label="代码与测试"><div className="editor-toolbar"><label className="language-label"><span className="sr-only">编程语言</span><select aria-label="编程语言" value={practice.target.language} disabled={!practice.ready || practice.switching || running || officialBusy} onChange={event => { const language = event.target.value as Language; savePracticeMemory({ ...readPracticeMemory(), language }); const format = problem.source === 'custom_interview' && practice.target.answerFormat === 'function' && !problem.starter[language] ? 'acm' : practice.target.answerFormat; void openProblem(practice.target.id, language, practice.target.scope, format); }}>{LANGUAGES.map(language => <option key={language} value={language}>{languageLabel(language)}</option>)}</select></label><label className="language-label"><span className="sr-only">答题格式</span><select aria-label="答题格式" value={practice.target.answerFormat ?? problem.mode} disabled={!practice.ready || practice.switching || running || officialBusy} onChange={event => { void openProblem(practice.target.id, practice.target.language, practice.target.scope, event.target.value as AnswerFormat); }}><option value="function" disabled={problem.mode !== 'function' || problem.source === 'custom_interview' && !problem.starter[practice.target.language]}>函数式</option><option value="acm">ACM · 标准输入输出</option></select></label><span className={practice.saving === '保存失败' ? 'save-state error-text' : 'save-state'} role="status">{practice.saving}</span>{practice.saving === '保存失败' && <button className="text-button" onClick={() => { void practice.flush().catch(() => {}); }}>重试保存</button>}<PracticeTimer api={api} attemptId={activeAttempt?.id ?? null} counting={page === 'workbench' && Boolean(activeAttempt?.isActive) && !frozen && !diagnosticBusy && !activityPausedForStress} /><div className="run-actions">{canSubmitOfficial && <button className="button official-judge" disabled={!api || !practice.ready || practice.switching || frozen || diagnosticBusy || officialBusy || !workspace?.attempt?.isActive} title="以当前力扣账号提交代码，结果将保存在练习档案" onClick={() => { void submitOfficial(); }}>{officialBusy ? '正在判题…' : '提交到力扣'}</button>}{running ? <button className="button primary" onClick={() => { runCancelled.current = true; void api?.cancel().catch(error => setError(errorText(error))); }}><Icon name="stop" />停止</button> : <button className="button primary" disabled={!api || !practice.ready || practice.switching || diagnosticBusy || runtimeGate.checking || runtimeGate.installing[practice.target.language] || !available?.canRun} onClick={() => { void run(); }}><Icon name="play" />{runtimeGate.installing[practice.target.language] ? '环境安装中…' : runtimeGate.checking ? '检测环境…' : '运行'}</button>}</div></div>
            {practice.ready ? <Editor key={practice.key} code={practice.code} language={practice.target.language} suggestions={editorPreferences.suggestions ? 'auto' : 'manual'} readOnly={practice.switching || frozen || finishing} onChange={value => { runtimeGate.invalidate(); practice.edit(value); }} onRun={run} diagnostics={sameVersion ? result?.diagnostics : []} reveal={reveal} /> : <div className="editor-loading">正在读取草稿…</div>}
            <WorkbenchSplitter side="results" value={layout.sizes.results} {...layout.ranges.results} defaultValue={layout.defaults.results} onChange={value => layout.changeSize('results', value)} />
            {historicalCode && api ? <HistoricalCodePanel key={`${historicalCode.source}:${historicalCode.id}`} api={api} record={historicalCode} busy={historyOpening || practice.switching || !practice.ready || running || submitting || finishing} onClose={closeHistoricalCode} onRemarkSaved={remarkSaved} /> : <section className="results-pane" aria-label="测试结果"><div className="results-heading"><div className="panel-tabs" role="group" aria-label="判题来源"><button aria-pressed={resultTab === 'local'} onClick={() => setResultTab('local')}>本地运行</button><button aria-pressed={resultTab === 'stress'} title="用参考解比较同一组输入，找出反例" onClick={() => { setStressOpened(true); setResultTab('stress'); }}>对拍</button>{(canSubmitOfficial || activeOfficialRecords.length > 0) && <button aria-pressed={resultTab === 'official'} onClick={() => setResultTab('official')}>力扣官方{officialBusy ? ' · 判题中' : ''}</button>}</div>{resultTab === 'local' && <div className="results-tools"><span>{running ? `${phase}${runEvent?.caseIndex === undefined ? '' : ` · 用例 ${runEvent.caseIndex + 1}`}` : `${spec?.content.cases.length ?? 0} 个本地用例`}</span>{selfAdapter && <button type="button" className="text-button self-test-toggle" aria-expanded={selfTestOpen} onClick={() => setSelfTestOpen(open => !open)}>自测输入</button>}</div>}</div>
              {resultTab === 'local' && personalCases.message && <p className="error-text" role="alert">{personalCases.message} <button type="button" className="text-button" onClick={personalCases.refresh}>重读个人用例</button></p>}
              {resultTab !== 'stress' && practice.target.answerFormat === 'acm' && practice.testConfig && spec && <AcmInputPanel key={spec.problemId}
                config={practice.testConfig} disabled={running || frozen || personalBusy || practice.switching} inputDescription={spec.inputDescription} outputDescription={spec.outputDescription}
                personal={personalCases.available ? { cases: personalCases.cases, selected: resultTab === 'local' ? activePersonalCase : undefined,
                  loading: personalCases.loading, unavailable: Boolean(personalCases.message), onSelect: id => { pickPersonalCase(id); if (id) setResultTab('local'); }, details: personalDetails } : undefined}
                onChange={value => { runtimeGate.invalidate(); practice.editTests(value); }} />}
              {resultTab === 'official' ? <OfficialJudgePanel key={attemptId} records={activeOfficialRecords} currentCode={practice.code} problemVersion={workspace?.problem.version} focusId={officialFocus} busy={officialBusy || frozen || stressBusy} onResume={id => { void resumeOfficial(id); }} onLogin={() => { void api?.loginSource().catch(error => setError(errorText(error))); }} onOpen={url => { void api?.openWebLink(url).catch(error => setError(errorText(error))); }} onCoach={() => { selectRecordPanel('ai'); setShowHistory(true); }} finish={finishState ? { state: finishState, onFinish: () => { void finish().catch(error => setError(errorText(error))); } } : undefined} /> : resultTab === 'stress' ? api && spec ?
                <StressPanel key={stressCaseKey(spec.problemId, spec.answerFormat)} api={api} controls={stress} editingLocked={frozen || practice.switching || !practice.ready}
                  blocked={stressBlocked} canStart={canStartStress} onFill={fillPersonalCase} context={{ problemId: spec.problemId, answerFormat: spec.answerFormat,
                    problemVersion: spec.problemVersion, scopeId: practice.target.scope, candidateLanguage: practice.target.language,
                    candidateCode: practice.code, adapter: spec.content.adapter, acmCompare: spec.content.acmCompare }} />
                : <p className="stress-note">请在桌面应用中打开题目后运行对拍。</p> : <>
              {practice.target.answerFormat === 'function' && <>
                <StressPersonalCasePicker cases={personalCases.cases} selected={activePersonalCase} onSelect={pickPersonalCase} />
                {personalDetails}
              </>}
              {selfTestOpen && selfAdapter && <SelfTestPanel key={practice.target.id} problemId={practice.target.id} adapter={selfAdapter} names={parameterNames} sample={spec?.content.cases[0]?.args}
                disabled={!api || running || diagnosticBusy || frozen || practice.switching || !practice.ready || finishing || runtimeGate.checking || Boolean(runtimeGate.installing[practice.target.language])}
                outcome={selfTest && selfTest.key === practice.key ? { result: selfTest.result, stale: selfTest.code !== practice.code, input: selfTest.input } : null} onRun={(args, input) => { void runSelfTest(args, input); }} />}
              {result ? <><div key={selectedRun?.id} className="result-summary" data-status={result.status} data-current={sameVersion}><Mascot mood={resultMood(result.status)} size={52} className="result-mascot" /><div className="result-copy"><span className="result-line" aria-hidden="true">{result.status === 'passed' && problem?.source === 'custom_interview' ? selectedRun?.expectedOutputSource === 'native-samples' ? '本地面经样例通过' : '自定义测试通过' : resultLine(result.status, exampleSummary)}</span><strong className={statusClass(result.status)}>{statusText[result.status]}</strong><span className="result-meta">{selectedIntakeEvidence?.kind === 'samples' && <span>本地面经样例 · {selectedIntakeEvidence.expectedPassed} 组有期望的样例通过</span>}{selectedIntakeEvidence?.kind === 'manual' && <span>本地面经样例 · {selectedIntakeEvidence.casesCompleted} 组正常运行，均无期望输出</span>}{!selectedIntakeEvidence && result.caseResults.length > 0 && <span className="result-cases">{result.caseResults.filter(test => test.status === 'passed').length} / {result.caseResults.length} 用例</span>}{exampleSummary && <ExampleSummary matched={exampleSummary.matched} total={exampleSummary.total} />}<span>{Math.round(result.durationMs)} ms</span>{!sameVersion && <span className="old-version">针对先前代码、题面或测试配置</span>}</span>{result.caseResults.length > 0 && <span className="case-strip" aria-hidden="true">{result.caseResults.map(test => <i key={test.index} data-status={test.status} />)}</span>}</div>{localOffer && selectedRun?.id === localOffer.runId && <button className="button result-rate" disabled={Boolean(manualReview) || editsFrozen()} onClick={() => setManualReview({ id: localOffer.problemId, title: localOffer.title, attemptId: localOffer.attemptId, prompt: { learningDate: localOffer.learningDate } })}>记录自评</button>}{confirmedIntake && selectedIntakeEvidence && <span className="success-text">{selectedIntakeEvidence.kind === 'samples' ? '自评已记录' : '已手动标记'}</span>}{!confirmedIntake && selectedIntakeEvidence?.kind === 'samples' && selectedRun && problem && <button className="button result-rate" disabled={!mayConfirmIntake || Boolean(manualReview)} onClick={() => setManualReview({ id: problem.id, title: problem.title, attemptId: selectedRun.attemptId, sampleRunId: selectedRun.id })}>记录自评并加入复习</button>}{!confirmedIntake && selectedIntakeEvidence?.kind === 'manual' && <button className="button result-rate" disabled={!mayConfirmIntake || intakeMarking} onClick={() => { void markIntakeSolved(); }}>{intakeMarking ? '正在标记…' : '手动标记已解出'}</button>}{result.status === 'passed' && sameVersion && practiceNavigation.nextId && <button className="button primary result-next" disabled={navigationDisabled} onClick={() => { void jumpToProblem(practiceNavigation.nextId); }}>下一题<Icon name="arrow" size={18} /></button>}</div><CaseResults key={selectedRun?.id} cases={result.caseResults} inputOf={inputOf} verdicts={verdictByCase} exampleOf={exampleOf} designRowsOf={designRowsOf} />{result.diagnostics.map((diagnostic, index) => <div key={index} className="diagnostic-item">{diagnostic.line && diagnostic.source === 'user' && <button className="text-button" disabled={!sameVersion} onClick={() => setReveal({ line: diagnostic.line!, column: diagnostic.column ?? 1, serial: Date.now() })}>定位第 {diagnostic.line} 行{diagnostic.column ? `，第 ${diagnostic.column} 列` : ''}</button>}<pre className="diagnostic">{diagnostic.message}</pre></div>)}{result.stdout && <details><summary>标准输出</summary><pre className="diagnostic">{result.stdout}</pre></details>}</> : <div className="results-empty"><Mascot mood={available?.canRun ? 'happy' : 'sleep'} size={64} /><p>{available?.canRun ? '尚未运行' : '此题暂不支持本地运行'}<br /><span>{available?.canRun ? `${shortcut('Enter')} 运行` : available?.reason}</span></p></div>}
              </>}
            </section>}
          </section>
          {showHistory && <WorkbenchSplitter side="history" value={layout.sizes.history} {...layout.ranges.history} defaultValue={layout.defaults.history} onChange={value => layout.changeSize('history', value)} />}
          {(showHistory || currentNotePane) && <aside className="history-pane" aria-label="练习记录与 AI" hidden={!showHistory}>
            <div className="panel-tabs" role="group" aria-label="工作台侧栏">
              <button aria-pressed={!showNote && panel === 'history'} onClick={() => selectRecordPanel('history')}>运行记录</button>
              <button aria-pressed={!showNote && panel === 'ai'} onClick={() => selectRecordPanel('ai')}>AI 教练</button>
              <button ref={noteToggle} aria-pressed={showNote} disabled={!api || frozen || practice.switching || finishing} onClick={openNotePane}>记笔记</button>
            </div>
            {showHistory && panel === 'ai' && <AiPanel key={workspace?.attempt?.id ?? 'none'} active={page === 'workbench' && !showNote} api={api} attempt={workspace?.attempt ?? null} code={practice.code} selectedRun={selectedRun} flush={flushPendingSaves} onApply={async requestId => { if (!api || editsFrozen()) return; const key = practice.currentKey.current; setEditsFrozen(true, 'patch'); try { await flushPendingSaves(); const draft = await api.applyAiPatch(requestId); practice.acceptDraft(draft.code, key); await practice.refresh(key); } finally { setEditsFrozen(false, 'patch'); } }} onNoteSaved={note => { void openAiNote(note.subjectId, note.id); }} onSettings={() => { void setPage('learning-settings'); }} onError={setError} />}
            {showHistory && !showNote && panel === 'history' && <SubmissionHistory key={practice.key} active={page === 'workbench'} api={api} problemId={practice.target.id} language={practice.target.language} answerFormat={practice.target.answerFormat} refreshKey={`${workspace?.history[0]?.id ?? ''}:${activeOfficialRecords.map(record => `${record.id}:${record.updatedAt}`).join(',')}:${historyRevision}`} selectedKey={historicalCode ? `${historicalCode.source}:${historicalCode.id}` : undefined} busy={historyOpening || frozen || running || officialBusy || practice.switching || finishing} onSelect={item => { void openHistoricalCode(item); }} onArchives={() => { void setPage('archives'); }} />}
            {currentNotePane && api && <WorkbenchNoteDialog key={`${currentNotePane.problemId}:${currentNotePane.initialNoteId ?? 'new'}`}
              api={api} problem={{ id: currentNotePane.problemId, title: problem.title }} initialNoteId={currentNotePane.initialNoteId}
              active={showHistory && showNote && page === 'workbench'} expanded={noteExpanded} onExpandedChange={setNoteExpanded}
              onClose={closeNotePane} onError={setError} />}
          </aside>}
        </div>
      </> : <WorkbenchLoading error={practice.loadError} disabled={frozen || practice.switching} onRetry={practice.retryLoading} onLibrary={() => { void setPage('library'); }} />}</div>}
    </main>
    {reviewReference && api && <ReviewReferenceDialog api={api} problem={reviewReference} language={practice.target.language} canRate={reviewRated === false && reviewReference.id === practice.target.id && !officialPrompt.opportunity}
      onRate={() => { setReviewReference(null); rateInReview(reviewSession?.currentProblemId === practice.target.id); }} onClose={() => setReviewReference(null)} />}
    {intakeStart && api && <IntakeDialog api={api} start={intakeStart} lists={library.lists} onClose={() => setIntakeStart(null)} onSaved={openPublishedIntake} onSimilar={id => { setIntakeStart(null); void openProblem(id); }} onAiSettings={() => { setIntakeStart(null); void setPage('learning-settings'); }} />}
    {officialPrompt.opportunity && api && <ProblemReviewRating key={officialPrompt.opportunity.id} api={api} problem={{ id: officialPrompt.opportunity.problemId, title: problem?.title ?? '本题' }} mode={{ kind: 'official', opportunity: officialPrompt.opportunity }} autoPrompt onSaved={async () => { officialPrompt.dismiss(); setRatingRevision(value => value + 1); setNotice('自评已记录，题目复习计划已更新。'); await refreshLibrary(); }} onDismiss={officialPrompt.dismiss} onError={setError} />}
    {manualReview && api && <ProblemReviewRating key={`manual:${manualReview.id}`} api={api} problem={manualReview} mode={{ kind: 'manual', attemptId: manualReview.attemptId, sampleRunId: manualReview.sampleRunId }} autoPrompt={Boolean(manualReview.prompt || manualReview.sampleRunId)} onSaved={async () => { const advance = manualReview.advance && reviewSession?.currentProblemId === manualReview.id && reviewScope !== null; setManualReview(null); setLocalOffer(null); if (manualReview.sampleRunId) setConfirmedIntakeRuns(previous => new Set(previous).add(manualReview.sampleRunId!)); setReviewRated(current => reviewScope && manualReview.id === practice.target.id ? true : current); setNotice(advance ? '' : '自评已记录，可继续下一题。'); await refreshLibrary(); if (advance) await advanceReview(false); }} onDismiss={() => { if (manualReview.prompt) { putOffPrompts.current.add(`${manualReview.id}:${manualReview.prompt.learningDate}`); setLocalOffer(null); setNotice('本题已加入复习计划，可稍后在“复习计划”中记录自评。'); } setManualReview(null); }} onError={setError} />}
    <dialog ref={commandDialog} className="command-dialog" aria-labelledby="command-title" onClick={event => { if (event.target === commandDialog.current) commandDialog.current.close(); }}><h2 id="command-title">快速切换</h2><label htmlFor="command-search" className="sr-only">搜索页面或题目</label><input id="command-search" autoFocus placeholder="搜索页面或题目" value={command} onChange={event => { setCommand(event.target.value); setCommandIndex(0); }} onKeyDown={event => { if (event.key === 'ArrowDown') { event.preventDefault(); setCommandIndex(index => Math.max(0, Math.min(index + 1, commands.length - 1))); } if (event.key === 'ArrowUp') { event.preventDefault(); setCommandIndex(index => Math.max(0, index - 1)); } if (event.key === 'Enter' && commands[commandIndex]) { event.preventDefault(); void commands[commandIndex].action(); commandDialog.current?.close(); } }} /><div className="command-list">{commands.map((item, index) => <button key={item.label} className={index === commandIndex ? 'selected' : ''} onClick={() => { void item.action(); commandDialog.current?.close(); }}>{item.label}<span>↵</span></button>)}{!commands.length && <p>未找到匹配的页面或题目。</p>}</div><button className="text-button" onClick={() => commandDialog.current?.close()}>关闭 <kbd>Esc</kbd></button></dialog>
  </div>;
}
