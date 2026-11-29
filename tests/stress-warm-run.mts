import assert from 'node:assert/strict';
import { defaultRuntimePath } from '../src/runner/runtime-paths.ts';
import { inspectRuntime } from '../src/runner/runtime-inspect.ts';
import { prepareStressProgram } from '../src/runner/stress.ts';
import type { Adapter } from '../src/runner/types.ts';
import { defaultStressConfig, stressArrays, type StressLanguage } from '../src/shared/stress.ts';

const runtimeRoot = process.env.ALGOPRACTICE_NATIVE_TEST_ROOT;
assert.ok(runtimeRoot, 'Provide the prepared native runtime root');
const sources: Record<StressLanguage, string> = {
  python: 'class Solution:\n    def solve(self, values): return sum(values)',
  java: 'class Solution { int solve(int[] values) { int sum = 0; for (int value : values) sum += value; return sum; } }',
  go: 'func solve(values []int) int { sum := 0; for _, value := range values { sum += value }; return sum }',
  cpp: 'class Solution { public: int solve(const vector<int>& values) { return accumulate(values.begin(), values.end(), 0); } };',
};
const config = { ...defaultStressConfig(), seed: 3457, minLength: 3, maxLength: 64, minValue: -50, maxValue: 50 };
const adapter: Adapter = { method: 'solve', params: [{ array: 'int' }], returns: 'int' };
const signal = new AbortController().signal;
const rounds = 100;
const versions = Object.fromEntries(await Promise.all((['python', 'java', 'go', 'cpp'] satisfies StressLanguage[]).map(async language =>
  [language, (await inspectRuntime(language, { root: runtimeRoot, prepare: false })).runtimeVersion])));
console.log(JSON.stringify({ platform: `${process.platform}-${process.arch}`, node: process.version, versions, seed: config.seed,
  rounds, minLength: config.minLength, maxLength: config.maxLength, minValue: config.minValue, maxValue: config.maxValue,
  preparation: 'Per program first preparation with toolchains already installed. Includes inspection and code compilation.',
  execution: 'Sequential oracle then candidate, including fresh process and run-directory cleanup for every side.' }, null, 2));

for (const [candidate, oracle] of [['go', 'python'], ['java', 'cpp']] satisfies [StressLanguage, StressLanguage][]) {
  const prepare = async (language: StressLanguage) => {
    const started = performance.now();
    const program = await prepareStressProgram({ language, code: sources[language], adapter, answerFormat: 'function',
      executable: defaultRuntimePath(language, runtimeRoot), runtimeRoot, signal });
    return { program, elapsedMs: performance.now() - started };
  };
  const reference = await prepare(oracle);
  try {
    const observed = await prepare(candidate);
    try {
      const create = stressArrays(config);
      const samples = Array.from({ length: rounds }, create);
      const started = performance.now();
      let successfulObservations = 0;
      for (const values of samples) {
        const expected = values.reduce((sum, value) => sum + value, 0);
        for (const prepared of [reference, observed]) {
          const result = await prepared.program.run({ args: [values] }, 1000, signal);
          assert.equal(result.status, 'completed', JSON.stringify(result));
          assert.equal(result.actual, expected);
          successfulObservations++;
        }
      }
      console.log(JSON.stringify({ candidate, oracle, candidatePrepareMs: observed.elapsedMs, oraclePrepareMs: reference.elapsedMs,
        warmRounds: rounds, successfulObservations, failedObservations: 2 * rounds - successfulObservations,
        warmPairedExecutionMs: performance.now() - started, sampleLengths: {
          minimum: Math.min(...samples.map(sample => sample.length)), maximum: Math.max(...samples.map(sample => sample.length)),
        } }));
    } finally { await observed.program.dispose(); }
  } finally { await reference.program.dispose(); }
}
