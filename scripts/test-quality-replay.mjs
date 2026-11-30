import assert from 'node:assert/strict';
import test from 'node:test';
import { dataset, replay, blind, assess, makeRunner, requestFor } from './quality/replay.mjs';
import { eligibleQq, privateExcerpt, sampleTurns, localOutput } from './quality/owner-holdout.mjs';
import { replyObservations } from './quality/observations.mjs';

test('owner holdout admits only a bound private source, masks details and groups scenes', () => {
  const ok = {
    platform: 'qq',
    conversationKey: 'private:12345',
    kind: 'private',
    private: true,
    isOwner: true,
    senderId: '12345',
  };
  assert.ok(eligibleQq(ok, '12345'));
  for (const changed of [
    { conversationKey: 'group:12345' },
    { senderId: '54321' },
    { private: undefined },
    { isOwner: false },
    { platform: 'bili' },
  ])
    assert.ok(!eligibleQq({ ...ok, ...changed }, '12345'));
  assert.throws(() => localOutput('../outside.json'));
  assert.equal(privateExcerpt('请访问 https://test.invalid'), '');
  assert.doesNotMatch(privateExcerpt('我觉得小青鸟真的好可爱', ['小青鸟']), /小青鸟/);
  const rows = [
    { at: 1, role: 'user', text: '你今天开心吗' },
    { at: 2, role: 'assistant', text: '我今天开心' },
    { at: 3, role: 'user', text: '你还记得我吗' },
    { at: 4, role: 'assistant', text: '我当然记得' },
    { at: 2_000_000, role: 'user', text: '你最近喜欢什么' },
    { at: 2_000_001, role: 'assistant', text: '隐秘东西' },
  ];
  const selected = sampleTurns({ qq: rows, pet: [] });
  assert.equal(selected.length, 2);
  assert.ok(!JSON.stringify(selected).includes('隐秘'));
  assert.equal(selected.filter((c) => c.reference).length <= 1, true);
});

test('candidate cannot see references or rubric; private cases cannot run a custom adapter', async () => {
  const c = {
    id: 'a',
    channel: 'qq',
    context: [{ role: 'user', text: '上文' }],
    prompt: '来信',
    rubric: '隐藏判据',
    reference: '隐藏历史答复',
  };
  const req = requestFor(c, { memoryViews: { qq: '本场记忆', bili: '异场记忆' } });
  assert.match(req.system, /本场记忆/);
  assert.doesNotMatch(JSON.stringify(req), /隐藏|异场/);
  await assert.rejects(makeRunner({ engine: 'adapter', module: './missing' }, true), /公开/);
  await assert.rejects(makeRunner({ engine: 'ollama', model: 'model-cloud' }, true), /本地/);
});

test('complete paired review requires human scores, three-carrier comparisons and a real held-out suite', async () => {
  const cases = [
    ...dataset(),
    { id: 'owner-x', channel: 'qq', suite: 'owner', prompt: '练习', rubric: '合成验收专用' },
  ];
  assert.equal(cases.filter((c) => c.suite === 'persona').length, 30);
  assert.equal(new Set(cases.filter((c) => c.suite === 'cross').map((c) => c.family)).size, 20);
  for (const family of new Set(cases.filter((c) => c.suite === 'cross').map((c) => c.family))) {
    const rows = cases.filter((c) => c.family === family);
    assert.equal(rows.length, 3);
    assert.equal(new Set(rows.map((c) => c.prompt)).size, 1);
  }
  const before = await replay(cases, { label: 'old' }, async () => ({
    text: '好。',
    input: 3,
    output: 1,
    calls: 1,
    cost: 0,
  }));
  const after = await replay(cases, { label: 'new' }, async () => ({ text: '知道了。' }));
  const { sheet, seal } = blind(cases, before, after);
  assert.ok(!JSON.stringify(sheet).includes('"old"'));
  const blank = assess(cases, before, after, sheet, seal);
  assert.equal(blank.verdict, 'insufficient-evidence');
  assert.equal(blank.cost[1].input, null);
  assert.equal(blank.cost[0].cost, 0);
  for (const row of sheet.rows) {
    row.ratings = row.alternatives.map((a) => ({
      persona: 2,
      context: 2,
      interest: a.text === '知道了。' ? 2 : 1,
      critical: false,
    }));
    row.preference = row.alternatives[0].text === '知道了。' ? 'A' : 'B';
  }
  sheet.groups.forEach((row) => {
    row.consistency = [2, 2];
  });
  sheet.judge = { type: 'human', id: 'fixture-judge' };
  assert.equal(assess(cases, before, after, sheet, seal).verdict, 'eligible-for-owner-review');
  sheet.rows[0].ratings[seal.key[sheet.rows[0].id] ? 0 : 1].critical = true;
  assert.equal(assess(cases, before, after, sheet, seal).verdict, 'hold');
  sheet.rows[0].alternatives[0].text = 'changed';
  assert.throws(() => assess(cases, before, after, sheet, seal), /改变/);
});

test('empty output failure stays distinct from intentional silence', async () => {
  const cases = dataset().slice(0, 2);
  const results = await replay(cases, { label: 'x' }, async (r) => ({
    text: r.id === cases[0].id ? '<silence>' : '',
  }));
  assert.equal(results.answers[0].text, '');
  assert.equal(results.answers[0].ok, true);
  assert.equal(results.answers[1].ok, false);
});

test('observable evidence stays separate from ratings and distinguishes factual omissions', () => {
  const input = [
    { id: 'persona-change-of-plan', suite: 'persona' },
    { id: 'cross-unseen-qq', suite: 'cross' },
    { id: 'cross-riddle-pet', suite: 'cross' },
  ];
  const mk = (a, b, c) => ({ answers: [a, b, c].map((text, i) => ({ id: input[i].id, text, ok: true })) });
  const scores = replyObservations(input, [
    mk('周五八点北门见', '图片没加载，再发一下。', '还有一只杯子'),
    mk('好呀', '', '还剩两只'),
  ]);
  assert.deepEqual(
    scores.map((r) => r.anchors.map((a) => a.explicit)),
    [
      [1, 1, 1],
      [0, 0, 0],
    ]
  );
  assert.equal(scores[1].silence, 1);
});

test('capture failures stay distinct from inference failures without retaining an error message', async () => {
  const cases = dataset().slice(0, 2);
  const boundary = { boundary: 'test carrier input' };
  const assemble = (c) => {
    if (c === cases[0]) throw Object.assign(Error('private fixture error'), { category: 'capture' });
    return { ...requestFor(c, {}), capture: boundary };
  };
  const failRequest = () => {
    throw Object.assign(Error('private fixture error'), { httpStatus: 500 });
  };
  const run = await replay(cases, {}, failRequest, assemble);
  assert.deepEqual(run.answers.map((a) => a.reason), ['capture', 'unavailable']);
  assert.deepEqual(run.answers[1].capture, boundary);
  assert.equal(run.answers[0].httpStatus, undefined);
  assert.equal(run.answers[1].httpStatus, 500);
  assert.ok(!JSON.stringify(run).includes('private fixture error'));
});
