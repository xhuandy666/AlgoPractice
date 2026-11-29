import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { compareStressAnswer } from '../../src/desktop/stress-compare.ts';
import type { Adapter } from '../../src/runner/types.ts';
import { ACM_CASE_LIMIT, ACM_TEST_BYTES_LIMIT, type AcmTestConfig } from '../../src/shared/answer-format.ts';
import type { LibraryProblem, ProblemContent } from '../../src/shared/library.ts';
import { defaultStressConfig, type StressConfig, type StressCounterexample, type StressFill, type StressInput, type StressObservation } from '../../src/shared/stress.ts';
import { PracticeStore } from '../../src/storage/practice-store.ts';
import { APPLICATION_ID, MIGRATE_V11_TO_V12, SCHEMA_V11, SCHEMA_VERSION } from '../../src/storage/schema.ts';

const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const problemId = 'local:stress-personal';
const adapter: Adapter = { method: 'maxSubArray', params: [{ array: 'int' }], returns: 'int' };
const functionProblem: ProblemContent = { id: problemId, title: '最大连续子数组和', description: '题面原文', descriptionFormat: 'plain',
  source: 'local', tags: [], difficulty: '简单', constraints: [], mode: 'function', starter: { python: '# starter' },
  cases: [{ args: [[0]], expected: 0 }], adapter };
const acmProblem: ProblemContent = { ...functionProblem, mode: 'acm', adapter: undefined, acmCompare: 'exact', cases: [{ stdin: '1\n3\n', expected: '3\n' }] };

function isolatedDatabase(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'tilian-stress-personal-'));
  const file = join(root, 'practice.sqlite');
  let store: PracticeStore | undefined;
  t.after(() => { store?.close(); rmSync(root, { recursive: true, force: true }); });
  return { root, file, openStore() { store?.close(); return (store = new PracticeStore(file)); } };
}

function completed(actual: StressObservation['actual']): StressObservation {
  return { status: 'completed', actual, stdout: '', stderr: '' };
}

function original(problem: LibraryProblem, runId: string, answerFormat: StressFill['answerFormat'] = problem.content.mode): StressCounterexample {
  return {
    runId, round: 7, values: [-2, -1], kind: 'different',
    snapshot: { problemId: problem.id, problemVersion: problem.version, answerFormat, candidateLanguage: 'go', candidateCode: 'old candidate',
      config: { ...defaultStressConfig(), oracleCode: 'old oracle' },
      ...(answerFormat === 'function' ? { adapter } : { acmCompare: 'exact' }) },
    oracle: completed(answerFormat === 'function' ? -1 : '-1\n'), candidate: completed(answerFormat === 'function' ? 0 : '0\n'),
  };
}

function fillInput(item: StressCounterexample, useReduced = false): StressFill {
  const { problemId, problemVersion, answerFormat } = item.snapshot;
  return { problemId, problemVersion, answerFormat, sourceRunId: item.runId, useReduced, scopeId: 'practice', language: 'python' };
}

function acmCounterexample(problem: LibraryProblem, runId: string, input: StressInput, expected = '0\n'): StressCounterexample {
  return { ...original(problem, runId, 'acm'), input, oracle: completed(expected), candidate: completed('different\n') };
}

function schemaVersion(db: DatabaseSync) {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version);
}

function legacyCounterexampleJson(item: StressCounterexample) {
  return JSON.stringify(item, (_key, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
  });
}

test('schema 12 的 WAL 配置、收据和两种 v1 反例迁移到当前版本，并保留可恢复的原版本', async t => {
  const { root, file } = isolatedDatabase(t);
  const version = 'previous-statement';
  const oldProblem: LibraryProblem = { id: problemId, version, content: functionProblem, createdAt: 'old', updatedAt: 'old' };
  const cases = [original(oldProblem, 'old-function'), original(oldProblem, 'old-acm', 'acm')];
  const old = new DatabaseSync(file);
  try {
    old.exec(`PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;
      ${SCHEMA_V11} ${MIGRATE_V11_TO_V12} PRAGMA application_id = ${APPLICATION_ID}; PRAGMA user_version = 12;
      INSERT INTO problem_review_meta VALUES (1,0);`);
    old.prepare('INSERT INTO problems(id) VALUES (?)').run(problemId);
    old.prepare('INSERT INTO problem_versions VALUES(?,?,?)').run(problemId, version, JSON.stringify(functionProblem));
    old.prepare('INSERT INTO library_problem_heads VALUES(?,?,?,?)').run(problemId, version, 'old', 'old');
    old.exec('PRAGMA wal_checkpoint(TRUNCATE); BEGIN;');
    for (const item of cases) {
      const serialized = legacyCounterexampleJson(item);
      old.prepare('INSERT INTO stress_configs VALUES (?,?,?,?)').run(problemId, item.snapshot.answerFormat, 4, JSON.stringify(item.snapshot.config));
      old.prepare('INSERT INTO stress_counterexample_receipts VALUES (?,?)').run(item.runId, digest(serialized));
      old.prepare('INSERT INTO stress_counterexamples VALUES (?,?,?,?,?)').run(problemId, item.snapshot.answerFormat, version, item.runId, serialized);
    }
    old.exec('COMMIT');
    assert.ok(statSync(`${file}-wal`).size > 0);
    await PracticeStore.prepareDatabaseUpgrade(file);
  } finally { old.close(); }

  const backupDirectory = readdirSync(root).find(name => name.startsWith(`before-schema-${SCHEMA_VERSION}-`));
  assert.ok(backupDirectory);
  const backupFile = join(root, backupDirectory, 'practice.sqlite');
  const backup = new DatabaseSync(backupFile, { readOnly: true });
  try {
    assert.equal(schemaVersion(backup), 12);
    assert.equal(backup.prepare("SELECT name FROM sqlite_schema WHERE name='stress_personal_cases'").get(), undefined);
    for (const item of cases) {
      const serialized = legacyCounterexampleJson(item);
      assert.equal(backup.prepare('SELECT snapshot_hash FROM stress_counterexample_receipts WHERE run_id=?').get(item.runId)?.snapshot_hash, digest(serialized));
      assert.equal(backup.prepare('SELECT counterexample_json FROM stress_counterexamples WHERE run_id=?').get(item.runId)?.counterexample_json, serialized);
    }
  } finally { backup.close(); }

  const upgraded = new DatabaseSync(file, { readOnly: true });
  try { assert.equal(schemaVersion(upgraded), SCHEMA_VERSION); }
  finally { upgraded.close(); }
  const restoredFile = join(root, 'restored.sqlite');
  copyFileSync(backupFile, restoredFile);
  PracticeStore.migrateBackupSnapshot(restoredFile);

  for (const upgradedFile of [file, restoredFile]) {
    const store = new PracticeStore(upgradedFile);
    try {
      store.integrityCheck();
      assert.deepEqual(store.getProblem(problemId)?.content.cases, functionProblem.cases);
      for (const item of cases) {
        const format = item.snapshot.answerFormat;
        assert.deepEqual(store.getStressState(problemId, format), { config: { revision: 4, config: item.snapshot.config }, counterexample: item });
        store.saveStressCounterexample(item); // the pre-upgrade idempotency receipt still applies
        const saved = store.fillStressCase(fillInput(item));
        assert.deepEqual(saved.input, format === 'function' ? { args: [[-2, -1]] } : { stdin: '2\n-2 -1\n' });
        assert.equal(saved.expected, format === 'function' ? -1 : '-1\n');
        assert.deepEqual(store.stressPersonalCases(problemId, format), [JSON.parse(JSON.stringify(saved))]);
      }
    } finally { store.close(); }
  }
  await PracticeStore.prepareDatabaseUpgrade(file);
  assert.deepEqual(readdirSync(root).filter(name => name.startsWith('before-schema-')), [backupDirectory]);
});

test('函数回填可保留原始和缩减输入、参考版本与观察规则，重复回填复用原用例', t => {
  const { file, openStore } = isolatedDatabase(t);
  let store = openStore();
  const problem = store.upsertProblem(functionProblem);
  const item = original(problem, 'original-run');
  const config = item.snapshot.config;
  config.oracleLanguage = 'java';
  config.oracleCode = '历史参考解代码';
  config.timeoutMs = 2550;
  config.oracleSource = { source: 'official', id: 'prior-official', codeHash: digest(config.oracleCode), problemVersion: problem.version };
  item.input = { args: [[-2, -1]] };
  const recordedDraft = store.saveDraft({ problemId, language: 'python', code: '主代码', answerFormat: 'function' });
  store.saveStressCounterexample(item);
  assert.throws(() => store.fillStressCase(fillInput(item, true)), /未找到已验证的参考输出/);
  store.saveStressReduction(problemId, 'function', item.runId, { input: { args: [[-1]] }, model: { kind: 'array', values: [-1] },
    oracle: completed(-1), candidate: completed(0), attempts: 4, elapsedMs: 30, reason: 'verified' });
  const whole = store.fillStressCase(fillInput(item));
  const reduced = store.fillStressCase(fillInput(item, true));
  assert.notEqual(whole.id, reduced.id);
  assert.equal(store.fillStressCase(fillInput(item, true)).id, reduced.id);
  assert.deepEqual(reduced.input, { args: [[-1]] });
  assert.equal(reduced.expected, -1);
  assert.equal(reduced.sourceRunId, item.runId);
  assert.equal(reduced.problemVersion, problem.version);
  assert.equal(reduced.oracleLanguage, 'java');
  assert.equal(reduced.timeoutMs, 2550);
  assert.deepEqual(reduced.oracleSource, config.oracleSource);
  assert.deepEqual(reduced.adapter, item.snapshot.adapter);
  assert.equal(compareStressAnswer(reduced, 0, reduced.expected), false);
  assert.equal(compareStressAnswer(reduced, -1, reduced.expected), true);
  assert.deepEqual(store.getDraft(problemId, 'python', 'practice', 'function'), recordedDraft);
  assert.deepEqual(store.getProblem(problemId)?.content.cases, functionProblem.cases);
  assert.deepEqual(store.stressPersonalCases(problemId, 'acm'), []);

  store = openStore();
  assert.deepEqual(store.stressPersonalCases(problemId, 'function').map(c => c.id), [whole.id, reduced.id]);
  assert.deepEqual(store.getStressState(problemId, 'function').counterexample?.reduction?.input, { args: [[-1]] });
  const next = store.upsertProblem({ ...functionProblem, description: '新版题面' });
  assert.throws(() => store.fillStressCase({ ...fillInput(item), problemVersion: next.version }), /反例或题面版本已变化/);
  const latest = original(next, 'latest-run');
  store.saveStressCounterexample(latest);
  assert.equal(store.getStressState(problemId, 'function', problem.version).counterexample?.runId, item.runId);
  assert.equal(store.getStressCounterexampleById(problemId, 'function', item.runId)?.snapshot.problemVersion, problem.version);
  assert.throws(() => store.fillStressCase(fillInput(item)), /反例或题面版本已变化/);
  store.deleteStressCase(whole.id);
  assert.deepEqual(store.stressPersonalCases(problemId, 'function').map(c => c.id), [reduced.id]);
  const raw = new DatabaseSync(file, { readOnly: true });
  try {
    for (const table of ['attempts', 'runs', 'activity_samples', 'official_submissions', 'problem_review_plans', 'problem_review_events']) {
      assert.equal(raw.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()?.count, 0, table);
    }
  } finally { raw.close(); }
});

test('ACM 回填保留参考输出的空值、浮点容差与无序行的重复次数', t => {
  const { openStore } = isolatedDatabase(t);
  const store = openStore();
  const problem = store.upsertProblem(acmProblem);
  const add = (runId: string, stdin: string, expected: string, comparison?: StressConfig['comparison']) => {
    const item = acmCounterexample(problem, runId, { stdin }, expected);
    item.snapshot.config.comparison = comparison;
    store.saveStressCounterexample(item);
    return store.fillStressCase(fillInput(item));
  };
  const numeric = add('float', '', '0.3000001 1.5\n', { kind: 'float-tokens', absoluteTolerance: 0.000001, relativeTolerance: 0 });
  const lines = add('lines', 'input', 'b\na\na\n', { kind: 'unordered-lines' });
  const empty = add('exact-empty', '', '');
  const [savedNumeric, savedLines, savedEmpty] = store.stressPersonalCases(problemId, 'acm');
  assert.deepEqual([savedNumeric.id, savedLines.id, savedEmpty.id], [numeric.id, lines.id, empty.id]);
  assert.deepEqual(savedNumeric.input, { stdin: '' });
  assert.deepEqual(savedNumeric.comparison, numeric.comparison);
  assert.equal(compareStressAnswer(savedNumeric, '0.3\n1.5000001', savedNumeric.expected), true);
  assert.equal(compareStressAnswer(savedNumeric, '0.3', savedNumeric.expected), false);
  assert.throws(() => compareStressAnswer(savedNumeric, '0.3 oops', savedNumeric.expected), /第 2 项不是有限数值/);
  assert.equal(compareStressAnswer(savedLines, 'a\nb\na\n', savedLines.expected), true);
  assert.equal(compareStressAnswer(savedLines, 'a\nb\nb\n', savedLines.expected), false);
  assert.equal(savedEmpty.expected, '');
  assert.equal(compareStressAnswer(savedEmpty, '', savedEmpty.expected), true);
  assert.equal(compareStressAnswer(savedEmpty, '\n', savedEmpty.expected), false);
  assert.deepEqual(store.getProblem(problemId)?.content.cases, acmProblem.cases);
});

test('ACM 回填和保存普通测试双向保护 50 组容量，覆盖同题其他语言与作用域', t => {
  const { openStore } = isolatedDatabase(t);
  const store = openStore();
  const problem = store.upsertProblem(acmProblem);
  const testConfig: AcmTestConfig = { version: 1, compare: 'exact', cases: Array.from({ length: ACM_CASE_LIMIT - 1 }, (_, i) => ({ stdin: `${i}\n` })) };
  const other = { problemId, language: 'go', scopeId: 'other-scope', answerFormat: 'acm', code: 'other draft', testConfig } as const;
  const prior = store.saveDraft(other);
  const first = acmCounterexample(problem, 'fiftieth', { stdin: '50\n' });
  store.saveStressCounterexample(first);
  const last = store.fillStressCase(fillInput(first));
  assert.equal(store.fillStressCase(fillInput(first)).id, last.id);
  assert.throws(() => store.saveDraft({ ...other, testConfig: { ...testConfig, cases: [...testConfig.cases, { stdin: 'new ordinary' }] } }), /合计最多 50 组/);
  const overflow = acmCounterexample(problem, 'fifty-first', { stdin: '51\n' });
  store.saveStressCounterexample(overflow);
  assert.throws(() => store.fillStressCase(fillInput(overflow)), /合计最多 50 组/);
  assert.deepEqual(store.stressPersonalCases(problemId, 'acm').map(item => item.id), [last.id]);
  assert.deepEqual(store.getDraft(problemId, 'go', 'other-scope', 'acm'), prior);
  store.deleteStressCase(last.id);
  assert.equal(store.fillStressCase(fillInput(overflow)).sourceRunId, overflow.runId);
});

test('ACM 合计精确按 UTF-8 字节计，1 MiB 可用、再增加一个字节拒绝', t => {
  const { openStore } = isolatedDatabase(t);
  const store = openStore();
  const problem = store.upsertProblem(acmProblem);
  const first = acmCounterexample(problem, 'byte-limit', { stdin: '界🌱' });
  const expectedBytes = Buffer.byteLength('界🌱' + '0\n');
  const ordinaryBytes = ACM_TEST_BYTES_LIMIT - expectedBytes;
  const ordinaryStdin = '界'.repeat(Math.floor(ordinaryBytes / 3)) + 'x'.repeat(ordinaryBytes % 3);
  const testConfig: AcmTestConfig = { version: 1, compare: 'exact', cases: [{ stdin: ordinaryStdin, expected: '' }] };
  const draft = { problemId, language: 'python', scopeId: 'practice', answerFormat: 'acm', code: 'main draft', testConfig } as const;
  const prior = store.saveDraft(draft);
  store.saveStressCounterexample(first);
  const atLimit = store.fillStressCase(fillInput(first));
  assert.equal(store.fillStressCase(fillInput(first)).id, atLimit.id);
  const oneMore = acmCounterexample(problem, 'byte-overflow', { stdin: '' }, 'x');
  store.saveStressCounterexample(oneMore);
  assert.throws(() => store.fillStressCase(fillInput(oneMore)), /合计最多 50 组、1 MiB/);
  assert.throws(() => store.saveDraft({ ...draft, testConfig: { ...draft.testConfig, cases: [{ stdin: ordinaryStdin + 'x' }] } }), /合计最多 50 组、1 MiB/);
  assert.deepEqual(store.getDraft(problemId, 'python', 'practice', 'acm'), prior);
  assert.deepEqual(store.stressPersonalCases(problemId, 'acm').map(item => item.id), [atLimit.id]);
});
