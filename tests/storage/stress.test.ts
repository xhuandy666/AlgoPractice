import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { defaultStressConfig, type StressCounterexample } from '../../src/shared/stress.ts';
import { PracticeStore } from '../../src/storage/practice-store.ts';

test('stress configurations use revision CAS and preserve independent immutable counterexamples without learning writes', t => {
  const directory = mkdtempSync(join(tmpdir(), 'tilian-stress-'));
  const path = join(directory, 'practice.sqlite');
  let store = new PracticeStore(path);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const problem = store.upsertProblem({ id: 'local:max-subarray', title: '最大连续子数组和', source: 'local', tags: [], description: '',
    descriptionFormat: 'plain', difficulty: '简单', constraints: [], mode: 'function', starter: {},
    cases: [], adapter: { method: 'maxSubArray', params: [{ array: 'int' }], returns: 'int', compare: { kind: 'exact' } } });
  const problemId = problem.id;
  const functionKey = { problemId, answerFormat: 'function' } as const;
  const acmKey = { problemId, answerFormat: 'acm' } as const;
  const config = { ...defaultStressConfig(), oracleCode: 'reference code', maxLength: 2 };
  const caseFound: StressCounterexample = {
    runId: 'original-run', round: 1, values: [-2, -1], kind: 'different',
    snapshot: { ...functionKey, problemVersion: problem.version, candidateLanguage: 'go', candidateCode: 'original code', config,
      adapter: { method: 'maxSubArray', params: [{ array: 'int' }], returns: 'int', compare: { kind: 'exact' } } },
    oracle: { status: 'completed', actual: -1, stdout: 'debug\n', stderr: '' },
    candidate: { status: 'completed', actual: 0, stdout: '', stderr: '' },
  };
  const original = structuredClone(caseFound);
  assert.deepEqual(store.getStressState(problemId, 'function'), { config: null, counterexample: null });
  store.saveStressCounterexample(caseFound);
  assert.deepEqual(store.getStressState(problemId, 'function'), { config: null, counterexample: original });
  const create = { ...functionKey, expectedRevision: 0, config };
  assert.deepEqual(store.saveStressConfig(create), { revision: 1, config });
  assert.deepEqual(store.saveStressConfig(create), { revision: 1, config });
  assert.throws(() => store.saveStressConfig({ ...create, config: { ...config, seed: 12 } }), /对拍配置已更新/);
  const updated = { ...config, oracleCode: 'revised reference', seed: 15 };
  assert.deepEqual(store.saveStressConfig({ ...functionKey, expectedRevision: 1, config: updated }), { revision: 2, config: updated });
  store.saveStressCounterexample(caseFound);
  caseFound.snapshot.candidateCode = 'revised candidate';
  assert.throws(() => store.saveStressCounterexample(caseFound), /快照不可修改/);
  assert.deepEqual(store.getStressState(problemId, 'function'), { config: { revision: 2, config: updated }, counterexample: original });
  assert.deepEqual(store.saveStressConfig({ ...acmKey, expectedRevision: 0, config }), { revision: 1, config });
  const acmCounterexample: StressCounterexample = { ...original, runId: 'acm-run', kind: 'timeout',
    snapshot: { ...acmKey, problemVersion: problem.version, candidateLanguage: 'python', candidateCode: 'acm code', config, acmCompare: 'exact' },
    oracle: { status: 'completed', actual: '-1\n', stdout: '-1\n', stderr: '' }, candidate: { status: 'timeout', stdout: '', stderr: '' } };
  store.saveStressCounterexample(acmCounterexample);
  const newer = { ...original, runId: 'new-function-run', kind: 'runtime_error',
    candidate: { status: 'runtime_error', stdout: '', stderr: 'original error' } } satisfies StressCounterexample;
  store.saveStressCounterexample(newer);
  store.close();
  store = new PracticeStore(path);
  store.saveStressCounterexample(original);
  assert.throws(() => store.saveStressCounterexample(caseFound), /快照不可修改/);
  assert.deepEqual(store.getStressState(problemId, 'function'), { config: { revision: 2, config: updated }, counterexample: newer });
  assert.deepEqual(store.getStressState(problemId, 'acm'), { config: { revision: 1, config }, counterexample: acmCounterexample });
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const receipt = db.prepare('SELECT * FROM stress_counterexample_receipts WHERE run_id = ?').get(original.runId);
    assert.deepEqual(Object.keys(receipt ?? {}).sort(), ['run_id', 'snapshot_hash']);
    assert.match(String(receipt?.snapshot_hash), /^[a-f0-9]{64}$/);
    assert.equal(db.prepare('SELECT 1 FROM stress_counterexamples WHERE run_id = ?').get(original.runId), undefined);
    for (const table of ['attempts', 'drafts', 'runs', 'activity_samples', 'official_submissions', 'problem_review_plans', 'problem_review_events']) {
      assert.equal(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()?.count, 0, table);
    }
  } finally { db.close(); }
});
