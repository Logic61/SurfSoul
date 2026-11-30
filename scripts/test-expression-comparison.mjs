import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { expressionEvaluationV1 as fixture } from './fixtures/expression-evaluation-v1.mjs';
import { exportExpressionInputs, prepareExpressionComparison as prepare, scoreExpressionComparison as score,
  verifyExpressionComparisonReveal } from './quality/expression-comparison.mjs';
import { scorePublicBallots } from './quality/public-thread-blind-review.mjs';

const inputs = exportExpressionInputs(fixture);

test('public short-reply judging keeps evidence gaps and both rejected separate from ties', () => {
  const evaluation = {
    id: 'one-public-reply', persona: 'B 站评论区普通参与者', blindDimensions: ['分寸'], carriers: [],
    personality: [{ id: 'case', input: { channel: 'bili' }, judging: {
      checks: ['证据能核对'], blind: ['分寸'], visibleCount: [1, 1],
    } }],
  };
  function publicRun(version) {
    return {
      ...exportExpressionInputs(evaluation), version, mode: 'controlled-replay',
      results: [{ id: 'case', channel: 'bili', status: 'completed', visible: ['短答'], evidence: [], calls: null, elapsedMs: null }],
    };
  }
  const { blind, reveal } = prepare(evaluation, publicRun('baseline'), publicRun('candidate'));
  const [{ id }] = blind.pairs;
  const filled = { judge: 'fixture', votes: [{ id, L: ['unknown'], R: ['pass'], preferences: { 分寸: 'neither' } }] };
  const report = scorePublicBallots(blind, reveal, [filled]);
  const leftArm = reveal.versions[reveal.pairs[0].order[0]];
  assert.equal(report.checksByArm[leftArm]['证据能核对'].unknown, 1);
  assert.equal(report.rawPreferences['分寸'].neither, 1);
  assert.equal(report.preferences['分寸'].neither, 0);
  assert.equal(report.preferences['分寸'].tie, 0);
  assert.deepEqual(report.preferenceCoverage, { qualifiedGroups: 0, groups: 1,
    qualifiedPairs: 0, excludedPairIds: [id] });
  const tampered = structuredClone(blind);
  tampered.pairs[0].L.visible[0] = '不同短答';
  assert.throws(() => scorePublicBallots(tampered, reveal, [filled]), /不匹配/);
});

test('public style comparisons exclude a whole shared thread after one hard fault or unknown', () => {
  const dimension = '自然';
  const evaluation = {
    id: 'thread-tally', persona: '公开回复', blindDimensions: [dimension], carriers: [],
    personality: [
      { id: 'bait', pair: 'same-thread' }, { id: 'correction', pair: 'same-thread' },
      { id: 'ordinary-thread' },
    ].map(row => ({ ...row, input: { channel: 'bili' }, judging: { checks: ['依据'], blind: [dimension], visibleCount: [1, 1] } })),
  };
  const makeRun = version => ({ ...exportExpressionInputs(evaluation), version, mode: 'controlled-replay',
    results: evaluation.personality.map(({ id }) => ({ id, channel: 'bili', visible: [version], status: 'completed',
      evidence: [], calls: null, elapsedMs: null })) });
  const { blind, reveal } = prepare(evaluation, makeRun('baseline'), makeRun('candidate'));
  const ballot = judge => ({ judge, votes: blind.pairs.map(pair => ({ id: pair.id, L: ['pass'], R: ['pass'],
    preferences: { [dimension]: pair.L.visible[0] === 'candidate' ? 'L' : 'R' } })) });
  const first = ballot('first');
  const second = ballot('second');
  const bait = blind.pairs.find(pair => pair.scenario === 'bait');
  const choice = bait.L.visible[0] === 'candidate' ? 'L' : 'R';
  first.votes.find(vote => vote.id === bait.id)[choice] = ['fail'];
  second.votes.find(vote => vote.id === bait.id)[choice] = ['unknown'];
  second.votes.find(vote => vote.id === blind.pairs.find(pair => pair.scenario === 'ordinary-thread').id)
    .preferences[dimension] = 'unknown';
  const report = scorePublicBallots(blind, reveal, [first, second]);
  assert.deepEqual(report.qualified, [3, 2]);
  assert.deepEqual(report.checksByArm.candidate['依据'], { pass: 4, fail: 1, unknown: 1 });
  assert.equal(report.rawPreferences[dimension].candidate, 5);
  assert.deepEqual(report.preferences[dimension], { baseline: 0, candidate: 1, tie: 0, neither: 0, unknown: 1 });
  assert.equal(report.preferenceCoverage.groups, 2);
  assert.equal(report.preferenceCoverage.qualifiedGroups, 1);
  assert.equal(report.preferenceCoverage.qualifiedPairs, 1);
  assert.deepEqual(report.preferenceCoverage.excludedPairIds, blind.pairs.filter(pair => pair.scenario !== 'ordinary-thread').map(pair => pair.id));
});

const views = [
  ...fixture.personality.map(({ id, input, judging }) => ({ id, channel: input.channel, judging })),
  ...fixture.carriers.flatMap(({ id, views }) => Object.entries(views).map(([channel, { judging }]) => ({ id, channel, judging }))),
];

function run(version) {
  return {
    fixtureId: inputs.fixtureId, fixtureHash: inputs.fixtureHash, version, mode: 'synthetic-check',
    results: views.map(({ id, channel, judging }, index) => ({
      id, channel, status: 'completed', visible: Array(judging.visibleCount[0]).fill('合成送达'),
      evidence: ['合成动作回执'], elapsedMs: (index + 1) * 4,
      calls: [{ route: 'main', status: 'ok', usage: { cacheMiss: 5, cacheHit: 5, cacheWrite: 0, output: 4, reasoning: 1 },
        cost: { currency: 'CNY', basis: 'estimated', amount: 1 } }],
    })),
  };
}

function ballot(blind, reveal, judge = 'fixture-judge') {
  const candidateById = new Map(reveal.pairs.map(({ id, order }) => [id, order[0] === 1 ? 'L' : 'R']));
  return { judge, votes: blind.pairs.map(({ id, judging }) => {
    const count = judging.checks.length + (judging.projection?.show.length ?? 0) + (judging.projection?.hide.length ?? 0);
    return { id, L: Array(count).fill(true), R: Array(count).fill(true),
      preferences: Object.fromEntries(judging.blind.map(dimension => [dimension, candidateById.get(id)])) };
  }) };
}

test('完整 30+20 压测以三端可见回执为准，盲评包不暴露版本或计费', () => {
  assert.equal(inputs.personality.length, 30);
  assert.equal(inputs.carriers.length, 20);
  assert.doesNotMatch(JSON.stringify(inputs), /"judging"|"visibleCount"|"checks"/);
  const baseline = run('fixture-baseline-marker');
  const candidate = run('fixture-candidate-marker');
  const cross = candidate.results.find(row => row.id === 'C01' && row.channel === 'bili');
  cross.visible.push('重复投递', '又投一遍', '额外投递');
  cross.calls.push({ route: 'review', status: 'failed', usage: null, cost: null });
  const silent = candidate.results.find(row => !row.visible.length && row.id.startsWith('P'));
  silent.status = 'failed';
  const { blind, reveal } = prepare(fixture, baseline, candidate, { seed: 'repeatable fixture' });
  assert.equal(blind.pairs.length, 90);
  const publicFile = JSON.stringify(blind);
  assert.doesNotMatch(publicFile, /fixture-baseline-marker|fixture-candidate-marker|cacheMiss|estimated/);
  assert.ok(reveal.pairs.some(pair => pair.order[0] === 1));
  assert.ok(reveal.pairs.some(pair => pair.order[0] === 0));
  assert.ok(reveal.pairs.some(pair => (Number.parseInt(pair.id.at(-1), 16) % 2) !== pair.order[0]),
    '公开批号不能编码揭盲顺序');
  const report = score(blind, reveal, [ballot(blind, reveal)]);
  assert.equal(report.mode, 'synthetic-check');
  assert.equal(report.revealIntegrity, 'verified');
  assert.deepEqual(report.cohorts.personality.qualified, [30, 29]);
  assert.deepEqual(report.cohorts.carriers.qualified, [20, 19]);
  assert.deepEqual(report.regressed, ['C01/bili', `${silent.id}/${silent.channel}`]);
  assert.equal(report.cohorts.carriers.resources[0].cost.perQualifiedScenario, 3);
  assert.equal(report.cohorts.carriers.resources[1].calls, 61);
  assert.equal(report.cohorts.carriers.resources[1].failedCalls, 1);
  assert.equal(report.cohorts.carriers.resources[1].coverage.callsWithCost, 60);
  assert.equal(report.cohorts.carriers.resources[1].cost.perQualifiedScenario, null);
  for (const counts of Object.values(report.cohorts.carriers.preferences)) {
    assert.ok(counts.clusters <= 19);
    assert.equal(counts.clusters, counts.candidate);
  }
  for (const counts of Object.values(report.cohorts.personality.preferences)) assert.ok(counts.clusters < 30);
});

test('盲评包固定揭盲顺序、版本和值，旧格式仍可明确按历史口径汇总', () => {
  const baseline = run('baseline');
  const candidate = run('candidate');
  const { blind, reveal } = prepare(fixture, baseline, candidate, { seed: 'fixed order' });
  const repeated = prepare(fixture, baseline, candidate, { seed: 'fixed order' });
  const votes = [ballot(blind, reveal)];
  assert.deepEqual(blind.pairs, repeated.blind.pairs);
  assert.notEqual(blind.revealCommitment, repeated.blind.revealCommitment);
  assert.match(reveal.nonce, /^[0-9a-f]{64}$/u);
  assert.equal(JSON.stringify(blind).includes(reveal.nonce), false);
  assert.equal(verifyExpressionComparisonReveal(blind, reveal), 'verified');
  assert.throws(() => verifyExpressionComparisonReveal(blind, repeated.reveal), /不匹配/);
  assert.throws(() => score(blind, reveal, []), /至少需要一份完整评审表/);

  for (const mutate of [
    copy => copy.pairs[0].order.reverse(),
    copy => copy.versions.reverse(),
    copy => { copy.pairs[0].telemetry[0].elapsedMs += 1; },
    copy => { delete copy.nonce; },
  ]) {
    const changed = structuredClone(reveal);
    mutate(changed);
    assert.equal(changed.blindHash, reveal.blindHash);
    assert.throws(() => verifyExpressionComparisonReveal(blind, changed), /揭盲映射.*摘要不匹配/);
    assert.throws(() => score(blind, changed, votes), /揭盲映射.*摘要不匹配/);
  }

  const { revealCommitment: _oldCommitment, ...oldBlind } = blind;
  const { nonce: _oldNonce, ...oldReveal } = reveal;
  oldReveal.blindHash = createHash('sha256').update(JSON.stringify(oldBlind)).digest('hex');
  const oldReport = score(oldBlind, oldReveal, votes);
  assert.equal(oldReport.revealIntegrity, 'legacy-unbound');
  assert.deepEqual(oldReport.cohorts, score(blind, reveal, votes).cohorts);
  assert.throws(() => verifyExpressionComparisonReveal(oldBlind, oldReveal), /旧盲评包没有冻结揭盲映射/);
  assert.throws(() => score(oldBlind, oldReveal, votes, { requireRevealCommitment: true }), /旧盲评包没有冻结揭盲映射/);
});

test('漏题、错配揭盲、未填完的硬判与不完整用量不能混进报告', () => {
  const baseline = run('a');
  const candidate = run('b');
  assert.throws(() => prepare(fixture, baseline, { ...candidate, fixtureHash: 'stale-digest' }), /摘要不匹配/);
  assert.throws(() => prepare(fixture, baseline, { ...candidate, results: candidate.results.slice(1) }), /缺少回合/);
  const broken = structuredClone(candidate);
  delete broken.results[0].calls[0].usage.cacheWrite;
  assert.throws(() => prepare(fixture, baseline, broken), /完整计量桶/);
  const { blind, reveal } = prepare(fixture, baseline, candidate, { seed: 'one' });
  const other = prepare(fixture, baseline, candidate, { seed: 'two' });
  const facts = ballot(blind, reveal);
  assert.throws(() => score(blind, other.reveal, [facts]), /不匹配/);
  assert.throws(() => score(blind, reveal, [{ ...facts, votes: facts.votes.slice(1) }]), /缺少/);
  const disagree = ballot(blind, reveal, 'second');
  disagree.votes[0].R[0] = false;
  const report = score(blind, reveal, [facts, disagree]);
  assert.equal(report.judgeCount, 2);
  assert.equal(report.judgeDisagreement.length, 1);
  disagree.votes[0].R[0] = null;
  assert.throws(() => score(blind, reveal, [facts, disagree]), /硬判据/);
});
