import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkExpressionTrial, expressionTrialCases } from './quality/expression-trial-cases.mjs';
import { expressionTrialRequest } from './quality/expression-trial-replay.mjs';

const marker = '测试时只在命中对象与语境后使用这句。';

test('public trial replay keeps judging separate and only varies the actual QQ growth marker', () => {
  const ids = new Set(expressionTrialCases.map(turn => turn.id));
  assert.equal(ids.size, expressionTrialCases.length);
  assert.ok(expressionTrialCases.some(turn => turn.eligible));
  assert.ok(expressionTrialCases.some(turn => !turn.eligible));
  for (const input of expressionTrialCases) {
    assert.equal(typeof input.eligible, 'boolean');
    assert.ok(['correction', 'banter'].includes(input.cue));
    const hiddenRubric = '评分端独用物件：翡翠秤牌';
    const test = { ...input, rubric: hiddenRubric };
    const [base, scoped, unscoped] = ['baseline', 'scoped', 'unscoped'].map(arm =>
      expressionTrialRequest(test, {}, arm, marker));
    assert.doesNotMatch(JSON.stringify([base, scoped, unscoped]), /翡翠秤牌/u);
    assert.doesNotMatch(base.messages.at(-1).content, /测试时只在/u);
    assert.equal(scoped.messages.at(-1).content.includes(marker), input.eligible);
    assert.match(unscoped.messages.at(-1).content, /测试时只在/u);
    assert.deepEqual(base.messages.slice(0, -1), unscoped.messages.slice(0, -1));
    if (!input.eligible) assert.deepEqual(base, scoped);
    const moved = expressionTrialRequest(test, { position: 'before-current' }, 'unscoped', marker);
    assert.match(moved.messages.at(-1).content, /^【本轮角色成长】/u);
    assert.ok(moved.messages.at(-1).content.endsWith(test.prompt));
    assert.deepEqual(moved.messages.slice(0, -1), unscoped.messages.slice(0, -1));
  }
});

test('text checks distinguish missing delivery evidence, a wrong target, and a failed replay', () => {
  const test = { hard: { visibleCount: 1, replyTo: 'fixture-first' } };
  const observed = { status: 'completed', visible: ['标本盒在左柜。'] };
  assert.equal(checkExpressionTrial(test, observed).pass, null);
  assert.equal(checkExpressionTrial(test, { ...observed, replyTo: 'fixture-first' }).pass, true);
  assert.equal(checkExpressionTrial(test, { ...observed, replyTo: 'fixture-second' }).pass, false);
  assert.equal(checkExpressionTrial({ hard: { visibleCount: 0 } }, { status: 'failed', visible: [] }).pass, false);
});
