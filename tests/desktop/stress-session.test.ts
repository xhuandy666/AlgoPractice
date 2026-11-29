import assert from 'node:assert/strict';
import test from 'node:test';
import { runStressSession, type PrepareStressSide } from '../../src/desktop/stress-session.ts';
import { defaultStressConfig, stressArrays, stressStdin, validateStressConfig, type StressObservation, type StressSnapshot } from '../../src/shared/stress.ts';

const snapshot: StressSnapshot = { problemId: 'test', answerFormat: 'function', problemVersion: 'v1', candidateLanguage: 'go',
  candidateCode: 'candidate', config: { ...defaultStressConfig(), oracleCode: 'oracle', rounds: 300 }, adapter: { method: 'solve', params: [{ array: 'int' }], returns: 'int' } };
const observe = (actual: number): StressObservation => ({ status: 'completed', actual, stdout: 'unrelated debug output', stderr: '' });

test('template v1 is deterministic, bounded and faithfully encodes ACM stdin', () => {
  const cfg = { ...snapshot.config, minValue: -2, maxValue: -1, minLength: 2, maxLength: 2 };
  const first = stressArrays(cfg), second = stressArrays(validateStressConfig(structuredClone(cfg)));
  const rows = Array.from({ length: 300 }, () => first());
  assert.deepEqual(rows, Array.from({ length: 300 }, () => second()));
  assert.ok(rows.every(row => row.length === 2 && row.every(n => n === -1 || n === -2)));
  assert.deepEqual(rows[0], [-2, -1]);
  const otherSeed = stressArrays({ ...cfg, seed: 83 });
  assert.notDeepEqual(Array.from({ length: 300 }, () => otherSeed()), rows);
  assert.equal(stressStdin([-2, -1]), '2\n-2 -1\n');
  for (const patch of [{ seed: -1 }, { minLength: 129 }, { minValue: 33, maxValue: 11 }, { timeoutMs: 0 }, { templateVersion: 2 }]) assert.throws(() => validateStressConfig({ ...cfg, ...patch }));
});

test('300 independent comparisons prepare each side once, and a difference on round 7 never executes round 8', async () => {
  for (const failAt of [0, 7]) {
    const calls: string[] = [], phases: string[] = [], counts = new Map<string, number>();
    const prepare: PrepareStressSide = async (language, code) => {
      calls.push('prepare '+language);
      return { run: async (_input, timeout) => {
        assert.equal(timeout, 1000); const round = (counts.get(code) ?? 0) + 1; counts.set(code, round);
        return observe(Number(code === 'candidate' && round === failAt));
      }, dispose: async () => { calls.push('dispose '+language); } };
    };
    const result = await runStressSession(snapshot, 'id', null, new AbortController().signal, prepare, e => phases.push(e.phase));
    assert.deepEqual(calls, ['prepare python','prepare go','dispose python','dispose go']);
    assert.deepEqual([...counts.values()], [failAt || 300, failAt || 300]); assert.equal(result.compared, failAt || 300);
    assert.equal(result.status, failAt ? 'counterexample' : 'consistent');
    assert.deepEqual(phases.slice(0, 2), ['preparing', 'comparing']);
    if (failAt) assert.equal(result.counterexample?.round, 7);
    else { assert.equal(result.message, '本地对拍一致（参考）'); assert.ok(phases.length < 100); }
  }
});

test('reference failures, output limit, cancellation and candidate timeouts have distinct outcomes', async () => {
  for (const [side, status, outcome] of [
    ['oracle', 'timeout', 'failed'], ['candidate', 'timeout', 'counterexample'], ['candidate', 'runtime_error', 'counterexample'],
    ['candidate', 'output_limit', 'failed'], ['oracle', 'runtime_error', 'failed']
  ] as const) {
    const prepare: PrepareStressSide = async (_language, code) => ({
      run: async () => code === side ? { status, stdout: '', stderr: 'diagnostic' } : observe(0), dispose: async () => {}
    });
    const result = await runStressSession(snapshot, 'id', { round: 7, values: [-1] }, new AbortController().signal, prepare, () => {});
    assert.equal(result.status, outcome); assert.equal(result.counterexample?.kind, outcome === 'counterexample' ? status : undefined);
    if (side === 'oracle') assert.match(result.message, /参考解/);
  }
  for (const stopAt of ['prepare','run']) {
    const controller = new AbortController(), disposed: string[] = [];
    const prepare: PrepareStressSide = async (_language, code) => {
      if (stopAt === 'prepare' && code === 'oracle') controller.abort();
      return { run: async () => { controller.abort(); return observe(0); }, dispose: async () => { disposed.push(code); } };
    };
    const result = await runStressSession(snapshot, 'id', null, controller.signal, prepare, () => {});
    assert.equal(result.status, 'cancelled'); assert.equal(result.counterexample, undefined);
    assert.deepEqual(disposed, stopAt === 'prepare' ? ['oracle'] : ['oracle', 'candidate']);
  }
});

test('stop stays effective until cleanup finishes and error summaries remain bounded', async () => {
  let onCleanup!: () => void, allowCleanup!: () => void;
  const disposing = new Promise<void>(resolve => { onCleanup = resolve; });
  const finished = new Promise<void>(resolve => { allowCleanup = resolve; });
  const controller = new AbortController();
  const pending = runStressSession(snapshot, 'stop', null, controller.signal, async (_lang, code) => ({
    run: async () => observe(Number(code === 'candidate')), dispose: async () => { onCleanup(); await finished; }
  }), () => {});
  await disposing; controller.abort(); allowCleanup();
  const stopped = await pending;
  assert.equal(stopped.status, 'cancelled'); assert.equal(stopped.counterexample, undefined);
  const failed = await runStressSession(snapshot, 'noisy-oracle', null, new AbortController().signal, async () => ({
    run: async () => ({ status:'output_limit', stdout:'', stderr:'x'.repeat(65536) }), dispose:async()=>{}
  }), () => {});
  assert.match(failed.message,/参考解.*输出超过上限/); assert.ok(failed.message.length < 1024);
});

test('ACM uses the selected text rule and counts each stdout stream once toward the shared output cap', async () => {
  for (const acmCompare of ['exact','normalized'] as const) {
    const pair: PrepareStressSide = async (_lang, code) => ({ run: async () => {
      const text = code === 'oracle' ? 'a b\n' : 'a b  \r\n';
      return { status:'completed', actual:text, stdout:text, stderr:'' };
    }, dispose:async()=>{} });
    const run = await runStressSession({ ...snapshot, answerFormat:'acm', adapter:undefined, acmCompare }, 'id', { round:1, values:[1] },
      new AbortController().signal, pair, () => {});
    assert.equal(run.status, acmCompare === 'exact' ? 'counterexample' : 'consistent');
  }
  const stdout = 'x'.repeat(64*1024);
  let cleanups = 0;
  const capped = await runStressSession({ ...snapshot, answerFormat:'acm' }, 'cap', null, new AbortController().signal,
    async () => ({ run: async () => ({ status:'completed', actual:stdout, stdout, stderr:'' }), dispose: async () => { cleanups++; } }), () => {});
  assert.equal(capped.status,'failed'); assert.equal(capped.compared,128); assert.equal(cleanups,2); assert.match(capped.message,/累计输出/);
});

test('shrinking skips invalid oracle and changed fault classes, and stops if repeated outputs fluctuate', async () => {
  const raw = [3, 2, 1];
  const original = { runId:'frozen', snapshot, round:1, values:raw, kind:'different' as const, oracle:observe(0), candidate:observe(9) };
  for (const mode of ['invalid-reference', 'different-fault', 'unstable'] as const) {
    let repeats = 0;
    const calls: string[] = [];
    const prepare: PrepareStressSide = async (_language, code) => ({
      run: async input => {
        assert.ok(!Array.isArray(input));
        const a = input.args?.[0] as number[];
        calls.push(JSON.stringify(a));
        if (a.length < raw.length && a.includes(1)) {
          if (mode === 'invalid-reference' && code === 'oracle' || mode === 'different-fault' && code === 'candidate')
            return {status:'runtime_error', stdout:'', stderr:'outside smaller domain'};
          if (mode === 'unstable' && code === 'candidate') return observe(++repeats);
        }
        return observe(code === 'candidate' ? 9 : 0);
      }, dispose:async()=>{},
    });
    const result = await runStressSession(snapshot, 'shrink', null, new AbortController().signal, prepare, ()=>{}, {shrink:original});
    assert.equal(result.status, 'counterexample', result.message);
    assert.ok(calls.length > 4);
    if (mode === 'unstable') assert.match(result.reduction!.reason, /波动/);
    else assert.equal((result.reduction!.input.args![0] as number[]).length, 1);
    assert.deepEqual(original.values, raw);
  }
});

test('shrink deadline interrupts an in-flight proposal while retaining the last verified input', async () => {
  const original = { runId:'frozen', snapshot, round:1, values:[-2,-1], kind:'different' as const, oracle:observe(0), candidate:observe(1) };
  const prepare: PrepareStressSide = async (_lang, code) => ({
    run: async (input, _timeout, signal) => {
      if (!Array.isArray(input) && (input.args?.[0] as number[]).length === 1 && !signal.aborted) {
        await new Promise(resolve => { const timer = setTimeout(resolve, 10_000); signal.addEventListener('abort', ()=>{clearTimeout(timer); resolve(null);}, {once:true}); });
      }
      return observe(code === 'candidate' ? 1 : 0);
    }, dispose:async()=>{},
  });
  const result = await runStressSession(snapshot, 'limit', null, new AbortController().signal, prepare, ()=>{}, {shrink:original});
  assert.equal(result.status,'counterexample'); assert.match(result.message,/预算/);
  assert.deepEqual(result.reduction?.input, {args:[original.values]});
  assert.ok(result.reduction!.elapsedMs < 6000);
});
