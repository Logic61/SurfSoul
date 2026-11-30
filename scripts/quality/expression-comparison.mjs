import { createHash, randomBytes } from 'node:crypto';
import { ZERO_BUCKETS } from '../../src/model-prices.js';

const channels = ['qq', 'pet', 'bili'];
const bucketNames = Object.keys(ZERO_BUCKETS);
const isCount = value => Number.isSafeInteger(value) && value >= 0;
const isRecord = value => value && typeof value === 'object' && !Array.isArray(value);
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const isDigest = value => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value);
const revealCommitment = ({ fixtureId, nonce, mode, versions, pairs }) =>
  hash(['expression-reveal-v1', nonce, fixtureId, mode, versions, pairs]);

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function fixtureViews(fixture) {
  return [
    ...fixture.personality.map(({ id, pair, input, judging }) => ({
      id, group: pair ?? id, cohort: 'personality', channel: input.channel, input, judging,
    })),
    ...fixture.carriers.flatMap(({ id, views }) => channels.map(channel => ({
      id, group: id, cohort: 'carriers', channel, input: views[channel].input, judging: views[channel].judging,
    }))),
  ];
}

// Adapter input omits all judge-only checks and expected verdicts.
export function exportExpressionInputs(fixture) {
  return { fixtureId: fixture.id, fixtureHash: hash(fixture), persona: fixture.persona,
    personality: fixture.personality.map(({ id, input }) => ({ id, input })),
    carriers: fixture.carriers.map(({ id, setup, views }) => ({ id, setup,
      views: Object.fromEntries(channels.map(channel => [channel, views[channel].input])) })) };
}

const keyOf = ({ id, channel }) => `${id}/${channel}`;

function validateCall(call, key) {
  assert(isRecord(call) && typeof call.route === 'string' && call.route.trim() &&
    ['ok', 'failed'].includes(call.status), `调用记录无效 ${key}`);
  assert(call.usage === null || (isRecord(call.usage) && bucketNames.every(bucket => isCount(call.usage[bucket]))),
    `调用用量必须为完整计量桶或 null ${key}`);
  assert(call.cost === null || (isRecord(call.cost) && /^[A-Z]{3}$/.test(call.cost.currency) &&
    Number.isFinite(call.cost.amount) && call.cost.amount >= 0 && ['billed', 'estimated'].includes(call.cost.basis)),
    `调用金额必须注明币种和计价方式 ${key}`);
}

function indexRun(fixture, run, views, fixtureHash) {
  assert(run?.fixtureHash === fixtureHash, '回放的冻结题集摘要不匹配');
  assert(isRecord(run) && run.fixtureId === fixture.id && typeof run.version === 'string' && run.version.trim() &&
    ['synthetic-check', 'controlled-replay'].includes(run.mode) && Array.isArray(run.results), '回放元数据无效');
  const expected = new Set(views.map(keyOf));
  const indexed = new Map();
  for (const row of run.results) {
    assert(isRecord(row), '无效的回合记录');
    const key = keyOf(row);
    assert(expected.has(key) && !indexed.has(key), `未知或重复的回合 ${key}`);
    assert(['completed', 'failed'].includes(row.status), `回放状态无效 ${key}`);
    assert(Array.isArray(row.visible) && row.visible.every(text => typeof text === 'string' && text.trim()),
      `visible 必须逐项记录实际送达可见内容 ${key}`);
    assert(Array.isArray(row.evidence) && row.evidence.every(text => typeof text === 'string'), `核验记录无效 ${key}`);
    assert(row.elapsedMs === null || isCount(row.elapsedMs), `回合耗时无效 ${key}`);
    assert(row.calls === null || Array.isArray(row.calls), `回合调用记录无效 ${key}`);
    for (const call of row.calls ?? []) validateCall(call, key);
    indexed.set(key, row);
  }
  assert(indexed.size === expected.size, `缺少回合 ${[...expected].filter(key => !indexed.has(key)).join(', ')}`);
  return indexed;
}

// Each pair can be judged without the version labels, routing, usage or pricing data.
export function prepareExpressionComparison(fixture, baseline, candidate, { seed = randomBytes(32).toString('hex') } = {}) {
  const views = fixtureViews(fixture);
  const fixtureHash = hash(fixture);
  const runs = [indexRun(fixture, baseline, views, fixtureHash), indexRun(fixture, candidate, views, fixtureHash)];
  assert(baseline.mode === candidate.mode && baseline.version !== candidate.version, '两臂需有相同回放口径和不同版本标识');
  const pairs = views.map(view => {
    const key = keyOf(view);
    const id = hash([seed, 'review-id', fixture.id, key]).slice(0, 20);
    const swap = Number.parseInt(hash([seed, 'review-order', fixture.id, key])[0], 16) % 2;
    const order = swap ? [1, 0] : [0, 1];
    const ordered = order.map(index => runs[index].get(key));
    const review = ({ status, visible, evidence }) => ({ status, visible, evidence });
    return {
      blind: { id, scenario: view.id, channel: view.channel, input: view.input, judging: view.judging,
        L: review(ordered[0]), R: review(ordered[1]) },
      reveal: { id, key, group: view.group, cohort: view.cohort, order,
        telemetry: ordered.map(({ calls, elapsedMs }) => ({ calls, elapsedMs })) },
    };
  }).sort((a, b) => a.blind.id.localeCompare(b.blind.id));
  const reveal = { fixtureId: fixture.id, nonce: randomBytes(32).toString('hex'), mode: baseline.mode,
    versions: [baseline.version, candidate.version], pairs: pairs.map(pair => pair.reveal) };
  const blind = { fixtureId: fixture.id, fixtureHash, persona: fixture.persona, dimensions: fixture.blindDimensions,
    pairs: pairs.map(pair => pair.blind), revealCommitment: revealCommitment(reveal) };
  return { blind, reveal: { ...reveal, blindHash: hash(blind) } };
}

function countProjection({ projection }) {
  return (projection?.show.length ?? 0) + (projection?.hide.length ?? 0);
}

function indexBallot(blind, ballot) {
  assert(typeof ballot?.judge === 'string' && ballot.judge.trim() && Array.isArray(ballot.votes), '无效的评审表');
  const expected = new Map(blind.pairs.map(pair => [pair.id, pair]));
  const indexed = new Map();
  for (const vote of ballot.votes) {
    const pair = expected.get(vote?.id);
    assert(pair && !indexed.has(vote.id), '未知或重复的评审批号');
    for (const side of ['L', 'R']) {
      const hard = vote[side];
      assert(Array.isArray(hard) && hard.length === pair.judging.checks.length + countProjection(pair.judging) &&
        hard.every(check => typeof check === 'boolean'), `硬判据须按顺序逐项填写 ${vote.id}/${side}`);
    }
    assert(isRecord(vote.preferences) && Object.keys(vote.preferences).length === pair.judging.blind.length &&
      pair.judging.blind.every(dimension => ['L', 'R', 'tie'].includes(vote.preferences[dimension])),
      `盲评须为每个维度填写 L、R 或 tie ${vote.id}`);
    indexed.set(vote.id, vote);
  }
  assert(indexed.size === expected.size, `评委 ${ballot.judge} 缺少 ${expected.size - indexed.size} 条对照`);
  return indexed;
}

function hardPass(pair, votes, side) {
  const [min, max] = pair.judging.visibleCount;
  const count = pair[side].visible.length;
  const verdicts = votes.map(vote => vote[side].every(Boolean));
  return { pass: pair[side].status === 'completed' && count >= min && count <= max && verdicts.every(Boolean),
    disagreement: verdicts.some(Boolean) && !verdicts.every(Boolean) };
}

function summarizeCost(views, qualifications) {
  const calls = views.flatMap(view => view.calls ?? []);
  const elapsed = views.map(view => view.elapsedMs).filter(isCount).sort((a, b) => a - b);
  const quantile = p => elapsed.length ? elapsed[Math.ceil(elapsed.length * p) - 1] : null;
  const usage = { ...ZERO_BUCKETS };
  const routes = new Map();
  const costs = new Map();
  for (const call of calls) {
    routes.set(call.route, (routes.get(call.route) ?? 0) + 1);
    if (call.usage) for (const bucket of bucketNames) usage[bucket] += call.usage[bucket];
    if (call.cost) {
      const key = `${call.cost.currency}/${call.cost.basis}`;
      costs.set(key, (costs.get(key) ?? 0) + call.cost.amount);
    }
  }
  const coverage = {
    viewsWithCallLog: views.filter(view => view.calls !== null).length,
    viewsWithElapsed: elapsed.length,
    callsWithUsage: calls.filter(call => call.usage).length,
    callsWithCost: calls.filter(call => call.cost).length,
  };
  const totals = Object.fromEntries(costs);
  const complete = coverage.viewsWithCallLog === views.length && coverage.callsWithCost === calls.length;
  const unit = complete && costs.size === 1 && qualifications ? [...costs.values()][0] / qualifications : null;
  return { views: views.length, calls: calls.length, failedCalls: calls.filter(call => call.status === 'failed').length,
    routes: Object.fromEntries(routes), usage, coverage, elapsedMs: { p50: quantile(0.5), p95: quantile(0.95) },
    cost: { totals, perQualifiedScenario: unit } };
}

function summarizePreferences(rows) {
  const groups = new Map();
  const failedGroups = new Set(rows.filter(row => row.hard.some(result => !result.pass)).map(row => row.group));
  for (const row of rows) {
    if (failedGroups.has(row.group)) continue;
    for (const [dimension, value] of Object.entries(row.preferences)) {
      const clusters = groups.get(dimension) ?? new Map();
      groups.set(dimension, clusters);
      clusters.set(row.group, (clusters.get(row.group) ?? 0) + Math.sign(value));
    }
  }
  return Object.fromEntries([...groups].map(([dimension, clusters]) => {
    const values = [...clusters.values()];
    return [dimension, { clusters: values.length, baseline: values.filter(x => x < 0).length,
      candidate: values.filter(x => x > 0).length, tie: values.filter(x => x === 0).length }];
  }));
}

export function verifyExpressionComparisonReveal(blind, reveal, { requireRevealCommitment = true } = {}) {
  assert(reveal?.fixtureId === blind.fixtureId && reveal.blindHash === hash(blind), '揭盲文件与评审包不匹配');
  const committed = Object.hasOwn(blind, 'revealCommitment') || Object.hasOwn(reveal, 'nonce');
  if (committed) {
    assert(isDigest(blind.revealCommitment) && isDigest(reveal.nonce) &&
      blind.revealCommitment === revealCommitment(reveal), '揭盲映射与盲评包中冻结的摘要不匹配');
  } else {
    assert(!requireRevealCommitment, '旧盲评包没有冻结揭盲映射，无法安全汇总，请从原回放重新生成新版评审包');
  }
  return committed ? 'verified' : 'legacy-unbound';
}

export function scoreExpressionComparison(blind, reveal, ballots, { requireRevealCommitment = false } = {}) {
  const revealIntegrity = verifyExpressionComparisonReveal(blind, reveal, { requireRevealCommitment });
  assert(Array.isArray(ballots) && ballots.length && new Set(ballots.map(ballot => ballot?.judge)).size === ballots.length,
    '至少需要一份完整评审表，评委标识须唯一');
  const indexes = ballots.map(ballot => indexBallot(blind, ballot));
  const revealed = new Map(reveal.pairs.map(pair => [pair.id, pair]));
  const rows = blind.pairs.map(pair => {
    const entry = revealed.get(pair.id);
    assert(entry && ['0,1', '1,0'].includes(String(entry.order)), '缺少有效的揭盲顺序');
    const votes = indexes.map(index => index.get(pair.id));
    const sides = entry.order[0] === 0 ? ['L', 'R'] : ['R', 'L'];
    const hard = sides.map(side => hardPass(pair, votes, side));
    const preferences = Object.fromEntries(pair.judging.blind.map(dimension => [dimension,
      votes.reduce((sum, vote) => sum + (vote.preferences[dimension] === sides[1] ? 1 : vote.preferences[dimension] === sides[0] ? -1 : 0), 0)]));
    return { scenario: pair.scenario, key: entry.key, group: entry.group, cohort: entry.cohort, hard, preferences,
      telemetry: sides.map(side => entry.telemetry[side === 'L' ? 0 : 1]) };
  });
  const byCohort = {};
  for (const cohort of ['personality', 'carriers']) {
    const selected = rows.filter(row => row.cohort === cohort);
    const scenarios = [...new Set(selected.map(row => row.scenario))];
    const qualified = [0, 1].map(index => scenarios.filter(scenario => selected.filter(row => row.scenario === scenario)
      .every(row => row.hard[index].pass)).length);
    byCohort[cohort] = { scenarios: scenarios.length, qualified, preferences: summarizePreferences(selected),
      resources: qualified.map((count, index) => summarizeCost(selected.map(row => row.telemetry[index]), count)) };
  }
  return { fixtureId: blind.fixtureId, fixtureHash: blind.fixtureHash, mode: reveal.mode,
    versions: reveal.versions, revealIntegrity, judgeCount: ballots.length, cohorts: byCohort,
    regressed: rows.filter(row => row.hard[0].pass && !row.hard[1].pass).map(row => row.key).sort(),
    repaired: rows.filter(row => !row.hard[0].pass && row.hard[1].pass).map(row => row.key).sort(),
    failed: [0, 1].map(index => rows.filter(row => !row.hard[index].pass).map(row => row.key).sort()),
    judgeDisagreement: rows.filter(row => row.hard.some(result => result.disagreement)).map(row => row.key).sort() };
}
