import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { InterviewService } from '../../src/interview/service.ts';
import type { RunResult, TestCase } from '../../src/runner/types.ts';
import { applyIntakeExtraction, classifyIntakeRun, previewIntake, type IntakeDraft, type IntakeSample } from '../../src/shared/interview-intake.ts';
import { nativeExpectedOutputSource } from '../../src/shared/answer-format.ts';
import { defaultInterviewRules } from '../../src/shared/interview.ts';
import type { LibraryProblem } from '../../src/shared/library.ts';
import { PracticeStore, type JsonValue } from '../../src/storage/practice-store.ts';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'tilian-intake-store-'));
  const file = join(dir, 'practice.sqlite');
  let store = new PracticeStore(file);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, get store() { return store; }, reopen() { store.close(); store = new PracticeStore(file); return store; } };
}

function publish(store: PracticeStore, draft: IntakeDraft) {
  return store.confirmIntake(draft.id, draft.revision, previewIntake(draft.fields, draft.problemId).content);
}

const sample = (input: string, expected?: string): IntakeSample => ({ input, hasInput: true, expected: expected ?? '', hasExpected: expected !== undefined });

function execute(store: PracticeStore, problem: LibraryProblem, cases: TestCase[] = problem.content.cases) {
  const attempt = store.startAttempt({ problemId: problem.id, problemVersion: problem.version, language: 'python' });
  const unmodified = cases === problem.content.cases;
  const expectedOutputSource = nativeExpectedOutputSource(cases);
  const run = store.beginRun({ attemptId: attempt.id, code: 'print(input())', testSuiteVersion: 'v1',
    adapterVersion: 'v1', runtimeVersion: 'v1', testSnapshot: JSON.parse(JSON.stringify({ cases, acmCompare: 'normalized' })), expectedOutputSource });
  const result: RunResult = {
    status: 'completed', diagnostics: [], stdout: '', stderr: '', runtimeVersion: 'v1', durationMs: 1,
    executionScope: 'local-user-code-not-sandboxed', hostPlatform: 'test',
    caseResults: cases.map((item, index) => ({ index, status: item.expected === undefined ? 'completed' : 'passed',
      actual: '', stdout: '', stderr: '', durationMs: 1 })),
  };
  const final = classifyIntakeRun(problem.content, 'acm', unmodified, result);
  return { attempt, run: store.finishRun(run.id, { status: final.status, result: JSON.parse(JSON.stringify(final)) as JsonValue }) };
}

test('速录重启恢复、修订 CAS、事务题单关联和重复确认都以草稿为身份', async t => {
  const f = fixture(t);
  let store = f.store;
  const cancelled = store.beginIntake();
  store.discardIntake(cancelled.id, cancelled.revision);
  assert.deepEqual(store.listProblemIds(), []);
  const initial = store.beginIntake();
  assert.notEqual(initial.id, cancelled.id);
  const image = { hash: 'a'.repeat(64), width: 100, height: 500, bytes: 120 };
  const draft = store.saveIntake({ ...initial, fields: { ...initial.fields, title: ' 图上的题 ',
    tags: ['图论'], sourceLabel: '个人聊天', images: [image],
    list: { kind: 'existing', id: 'missing' }, samples: [sample('0', '')] } });
  store = f.reopen();
  assert.deepEqual(store.beginIntake(), draft);
  assert.throws(() => store.saveIntake(initial), /草稿已更新/);
  assert.throws(() => publish(store, draft), /题单已不存在/);
  assert.deepEqual(store.listProblemIds(), []);
  assert.equal(store.getIntakeConfirmation(draft.id, draft.revision), undefined);
  assert.deepEqual(store.getInterviewImageReferences().draftAssets, [{ draftId: draft.id, problemId: draft.problemId, images: [image] }]);

  const withList = store.saveIntake({ ...draft, fields: { ...draft.fields, list: { kind: 'new', title: ' 线下面试 ' } } });
  const problem = publish(store, withList);
  assert.deepEqual(publish(store, withList), problem);
  assert.throws(() => store.getIntakeConfirmation(withList.id, withList.revision - 1), /另一个修订/);
  assert.equal(store.getIntakeDraft(draft.id), undefined);
  assert.deepEqual(store.listProblemIds(), [problem.id]);
  assert.deepEqual(problem.content.cases, [{ stdin: '0', expected: '' }]);
  assert.equal(problem.content.intake?.sourceLabel, '个人聊天');
  assert.equal(problem.content.sourceUrl, undefined);
  assert.deepEqual(store.listLists().map(list => [list.title, list.items.map(item => item.problemId)]), [['线下面试', [problem.id]]]);
  assert.equal(store.listProblemPage().items[0].capabilities.statement, true);
  assert.deepEqual(store.similarIntake('图上的题', []), [{ id: problem.id, title: '图上的题', source: 'custom_interview' }]);
  assert.deepEqual(store.similarIntake('新标题', ['图论'], problem.id), []);

  const { attempt, run } = execute(store, problem);
  const note = store.saveNote({ requestId: 'old-note', kind: 'problem', subjectId: problem.id, title: '旧版笔记', markdown: '对应旧版样例。', state: 'confirmed' });
  store.finishAttempt(attempt.id);
  const draft2 = store.beginIntake(problem.id);
  assert.notEqual(draft2.id, withList.id);
  assert.equal(draft2.baseVersion, problem.version);
  const revision = store.saveIntake({ ...draft2, fields: { ...draft2.fields, markdown: '新版题面', images: [], samples: [sample('1', '1')] } });
  const edited = publish(store, revision);
  assert.equal(edited.id, problem.id);
  assert.notEqual(edited.version, problem.version);
  assert.equal(store.getRun(run.id)?.problemVersion, problem.version);
  assert.deepEqual(store.getAttempt(attempt.id)?.problemSnapshot, problem.content);
  assert.deepEqual(store.getAttemptNoteVersions(attempt.id), [note.current]);
  assert.equal(store.getIntakeConfirmation(withList.id, withList.revision)?.version, problem.version);
  assert.deepEqual(store.getProblem(problem.id, problem.version)?.content.intake?.images, [image]);
  assert.equal(store.hasIntakeProblemImage(problem.id, image.hash), true);
  const backup = await store.backupTo(join(f.dir, 'backup.sqlite'));
  const snapshot = PracticeStore.inspectBackupSnapshot(backup);
  assert.deepEqual(snapshot.problemAssets, [{ problemId: problem.id, images: [image] }]);
  assert.deepEqual(snapshot.draftAssets, []);
});

test('AI 面经重启后保留原文和核对状态，待核对期望不会成为发布用例', t => {
  const f = fixture(t);
  const initial = f.store.beginIntake();
  const rawText = '**原始素材**\n一组标注和一张截图。';
  const images = [{ hash: 'b'.repeat(64), width: 30, height: 100, bytes: 98 }];
  const extraction = applyIntakeExtraction({ ...initial.fields, markdown: rawText, images, samples: [sample('原有输入', '原有期望')] }, {
    title: '待核对', markdown: '处理一行数据。', inputFormat: '一行文字', outputFormat: '处理结果',
    samples: [{ input: 'A', expected: 'B', expectedSource: 'inferred' }, { input: 'C', expected: 'D', expectedSource: 'quoted' }],
    lowConfidence: ['outputFormat'], missing: ['constraints'],
  });
  assert.deepEqual(extraction.samples.map(item => [item.hasInput, item.hasExpected]), [[true, true], [false, false], [false, false]]);
  const samples = extraction.samples.map(item => ({ ...item, hasInput: true, hasExpected: true }));
  const draft = f.store.saveIntake({ ...initial, fields: { ...extraction, samples } });
  const store = f.reopen();
  assert.deepEqual(store.beginIntake(), draft);
  assert.deepEqual(draft.fields.samples.map(item => item.hasExpected), [true, false, false]);
  const problem = publish(store, draft);
  assert.deepEqual(problem.content.cases, [{ stdin: '原有输入', expected: '原有期望' }, { stdin: 'A' }, { stdin: 'C' }]);
  assert.equal(problem.content.description, '处理一行数据。');
  const revision = store.beginIntake(problem.id);
  assert.equal(revision.fields.sourceText, rawText);
  assert.deepEqual(revision.fields.images, images);
  assert.equal(revision.fields.inputFormat, '一行文字');
  assert.equal(revision.fields.outputFormat, '处理结果');
  assert.deepEqual(revision.fields.aiReview, { lowConfidence: ['outputFormat'], missing: ['constraints'] });
  assert.deepEqual(revision.fields.samples[1].expectedReview, { origin: 'inferred', status: 'pending' });
  const reviewed = store.saveIntake({ ...revision, fields: { ...revision.fields, samples: revision.fields.samples.map((item, index) =>
    index === 1 ? { ...item, hasExpected: true, expectedReview: { origin: 'inferred', status: 'confirmed' } } : item) } });
  assert.deepEqual(publish(store, reviewed).content.cases, [{ stdin: '原有输入', expected: '原有期望' }, { stdin: 'A', expected: 'B' }, { stdin: 'C' }]);
});

test('面经样例与手动解出保留练习来源，题库、题单、归档与学习按题合并', t => {
  const { store } = fixture(t);
  const original = store.beginIntake();
  const draft = store.saveIntake({ ...original, fields: { ...original.fields, title: '回声',
    markdown: '输出收到的一行。', list: { kind: 'new', title: '面经' }, samples: [sample('hello')] } });
  const problem = publish(store, draft);
  const listId = store.listLists()[0].id;
  const modified = execute(store, problem, [{ stdin: 'other' }]);
  assert.equal(store.intakeRunEvidence(modified.run.id), null);
  assert.throws(() => store.markIntakeSolved(modified.run.id), /原始面经样例/);
  const { attempt, run } = execute(store, problem);
  store.finishAttempt(attempt.id);
  assert.deepEqual(store.intakeRunEvidence(run.id), { kind: 'manual', casesCompleted: 1 });
  assert.deepEqual(store.attemptCompletion(attempt.id), { completedAt: null, notCountedBecause: 'unconfirmed' });
  assert.equal(store.getArchiveStatistics().solvedProblems, 0);
  assert.equal(store.getLearningDashboard().totals.completedProblems, 0);
  assert.equal(store.getProblemReview(problem.id), undefined);
  store.markIntakeSolved(run.id);
  store.markIntakeSolved(run.id);
  assert.deepEqual(store.listProblemPage({ practice: 'solved' }).items.map(item => item.practice?.solvedSource), ['intake-manual']);
  assert.equal(store.listProgress()[listId].solved, 1);
  assert.equal(store.getAttempt(attempt.id)?.intakeManualSolve?.runId, run.id);
  assert.equal(store.getArchiveStatistics({ attemptId: attempt.id }).solvedProblems, 1);
  assert.equal(store.getLearningDashboard().totals.completedProblems, 1);
  assert.equal(store.getProblemReview(problem.id)?.card, null);

  const edit = store.beginIntake(problem.id);
  const revised = publish(store, store.saveIntake({ ...edit, fields: { ...edit.fields, samples: [sample('one', ''), sample('two')] } }));
  const mixed = execute(store, revised);
  assert.equal(mixed.run.status, 'passed');
  assert.deepEqual(store.intakeRunEvidence(mixed.run.id), { kind: 'samples', expectedPassed: 1 });
  assert.equal(store.getProblemReview(problem.id)?.observationCount, 0);
  const review = store.assessIntakeSamples(mixed.run.id, 'explicit-self-assessment', 3);
  assert.equal(review.event.attemptId, mixed.attempt.id);
  assert.deepEqual(review.event.intakeEvidence, { runId: mixed.run.id, problemVersion: revised.version, expectedPassed: 1 });
  assert.deepEqual(store.assessIntakeSamples(mixed.run.id, 'explicit-self-assessment', 3), review);
  assert.throws(() => store.assessIntakeSamples(mixed.run.id, 'other-request', 3), /已记录自评/);
  assert.equal(store.getArchiveStatistics().solvedProblems, 1);
  assert.equal(store.getArchiveStatistics().officialSolvedProblems, 0);
  assert.equal(store.getLearningDashboard().totals.completedProblems, 1);
  assert.equal(store.listProgress()[listId].solved, 1);
  assert.equal(store.listProblemPage().items[0].practice?.solvedSource, 'intake-samples');
  store.integrityCheck();
});

test('指定题单的面试按语言、原有答题格式和难度抽取可运行面经题', async t => {
  const { store } = fixture(t);
  const add = (title: string, fields: Partial<IntakeDraft['fields']>) => {
    const initial = store.beginIntake();
    return publish(store, store.saveIntake({ ...initial, fields: { ...initial.fields, title, markdown: title, difficulty: '简单', ...fields } }));
  };
  const acm = add('标准输入题', { samples: [sample('1','1')], list: { kind: 'new', title: '面经题单' }, tags: ['分类'] });
  const listId = store.listLists()[0].id;
  const list = { kind: 'existing', id: listId } as const;
  const fn = add('大整数函数题', { list, mode: 'function', signature: { confirmed: true, method: 'solve', params: 'bigint', returns: 'bigint', observation: 'return' },
    samples: [sample('["2"]', '"2"')] });
  const pending = add('签名待确认的函数题', { list, mode: 'function', samples: [sample('[2]', '2')] });
  const outOfScope = add('题单外的 ACM 题', { samples: [sample('2', '2')] });

  const service = new InterviewService({ store: () => store });
  const rules = { ...defaultInterviewRules, listId, seed: 'intake', counts: { easy: 1, medium: 0, hard: 0 } };
  const defaultPool = service.preview(rules).pool;
  assert.deepEqual(new Set(defaultPool.candidates.map(candidate => candidate.problem.id)), new Set([acm.id, fn.id]));
  assert.ok(defaultPool.exclusions.some(item => item.problemId === pending.id));
  assert.ok(!defaultPool.exclusions.some(item => item.problemId === outOfScope.id));
  const cppFunction = service.preview({ ...rules, language: 'cpp', answerFormat: 'function' }).pool;
  assert.deepEqual(cppFunction.selectedIds, []);
  assert.match(cppFunction.exclusions.find(item => item.problemId === fn.id)?.reason ?? '', /C\+\+/);
  const cppAcm = service.preview({ ...rules, language: 'cpp', answerFormat: 'acm' });
  assert.deepEqual(cppAcm.pool.selectedIds, [acm.id]);
  const started = await service.start(cppAcm.id, 'strict-intake');
  assert.equal(started.items[0].attempt.answerFormat, 'acm');
  assert.equal(started.items[0].attempt.problemVersion, acm.version);
  assert.deepEqual(started.session.items[0].problem.content.tags, []);
  assert.throws(() => service.assertChannel('ai:start'), /严格面试/);
  assert.throws(() => service.assertChannel('archive:overview', [started.items[0].attempt.id]), /严格面试/);
});
