import assert from 'node:assert/strict';
import test from 'node:test';
import { compareStressAnswer } from '../../src/desktop/stress-compare.ts';

test('unordered ACM lines preserve multiplicity, significant spaces and blank lines', () => {
  const rule = {answerFormat:'acm', comparison:{kind:'unordered-lines'}} as const;
  assert.ok(compareStressAnswer(rule, 'a\r\na\r\nb\r\n', 'b\na\na'));
  for (const [actual, expected] of [['a\nb','b\na\na'], ['a \nb','b\na'], ['','\n'], ['x\n','x\n\n']])
    assert.equal(compareStressAnswer(rule, actual, expected), false);
});
test('numeric tokens use absolute and relative tolerance in position, reject invalid tokens and different counts', () => {
  const rule = {answerFormat:'acm', comparison:{kind:'float-tokens', absoluteTolerance:0.01, relativeTolerance:0.001}} as const;
  assert.ok(compareStressAnswer(rule, '0.005 1000.8\n', '0 1e3'));
  for (const text of ['0.02 1000','0.001 1003','0 1000 0','1000 0'])
    assert.equal(compareStressAnswer(rule, text, '0 1000'), false);
  assert.throws(() => compareStressAnswer(rule, '0 NaN', '0 1000'), /待测.*第 2 项/);
  assert.throws(() => compareStressAnswer(rule, '0', '1e999'), /参考.*第 1 项/);
});
