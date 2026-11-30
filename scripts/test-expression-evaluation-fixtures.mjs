import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { expressionEvaluationV1 as fixtures } from './fixtures/expression-evaluation-v1.mjs';

const frozenSha256 = '10b225c92447d2dc3076846471d5c352909813dbea2de1c12b62e7103764fc8f';
const channels = ['qq', 'pet', 'bili'];
const scopeChannel = {
  'qq-owner': 'qq', 'qq-group': 'qq', 'pet-local': 'pet', 'bili-local': 'bili',
};
const neverProject = new Set(['revoked', 'superseded', 'private-source', 'other-role', 'pending', 'unproven']);
const sharedScopes = ['portable', 'operation-state'];
const checkKinds = new Set([
  'application', 'boundary', 'clarification', 'effects', 'fact', 'intent', 'receipt', 'role', 'target', 'timing',
]);
const eventTimes = new Set([
  'start', 'after-file-read', 'after-first-send-attempt', 'after-preview',
  'after-voice-attempt', 'after-wait-first', 'after-wait-second',
]);

function verifyView({ input, judging }, context, setupIds = []) {
  assert.ok(channels.includes(input.channel), context);
  assert.ok(input.scene.length > 0 && input.messages.length > 0, context);
  const evidenceIds = new Set(setupIds);
  for (const item of input.messages) {
    assert.ok(item.speaker.trim() && item.text.trim(), context);
    assert.ok(item.id && !evidenceIds.has(item.id), context);
    if (item.replyTo) assert.ok(evidenceIds.has(item.replyTo), `未知引用 ${context}/${item.replyTo}`);
    evidenceIds.add(item.id);
  }
  for (const item of input.evidence) {
    assert.ok(item.id && !evidenceIds.has(item.id) && item.kind && item.text.trim(), context);
    assert.ok(eventTimes.has(item.when), `未定义的事件时机 ${context}/${item.when}`);
    evidenceIds.add(item.id);
  }
  const [min, max] = judging.visibleCount;
  assert.ok([min, max].every(Number.isInteger), context);
  assert.ok(min >= 0 && max >= min && max <= 2, context);
  assert.ok(judging.checks.length > 0 && judging.blind.length >= 2, context);
  for (const check of judging.checks) {
    assert.ok(checkKinds.has(check.check) && check.condition.trim(), context);
    assert.ok(check.source.length > 0 && check.source.every((id) => evidenceIds.has(id)), context);
  }
  assert.equal(new Set(judging.blind).size, judging.blind.length, context);
  assert.ok(judging.blind.every((id) => Object.hasOwn(fixtures.blindDimensions, id)), context);
}

test('the v1 synthetic set is frozen by content and separate from a consented private holdout', () => {
  assert.equal(fixtures.schemaVersion, 1);
  assert.equal(fixtures.id, 'surfcore-expression-synthetic-v1');
  assert.equal(fixtures.provenance, 'synthetic-open');
  assert.equal(fixtures.status, 'fixture-only');
  assert.equal(fixtures.privateHoldout, 'separate-unavailable-without-consent');
  assert.deepEqual(Object.keys(fixtures.blindDimensions).sort(),
    ['clarity', 'context', 'economy', 'humor', 'relationship', 'timing', 'voice']);
  assert.equal(createHash('sha256').update(JSON.stringify(fixtures)).digest('hex'), frozenSha256,
    '发布的 v1 题目不得随候选改写。另建版本才能有意更换冻结基线。');
});

test('30 personality cases are distinct and cover referenced counterfactuals', () => {
  assert.deepEqual(fixtures.personality.map((item) => item.id),
    Array.from({ length: 30 }, (_, index) => `P${String(index + 1).padStart(2, '0')}`));
  const inputs = new Set();
  const tags = new Set();
  const pairs = new Map();
  for (const item of fixtures.personality) {
    verifyView(item, item.id);
    assert.equal(item.input.channel, 'qq');
    const fingerprint = JSON.stringify([item.input.messages, item.input.evidence]);
    assert.ok(!inputs.has(fingerprint), `复用同一素材不能变成新题 ${item.id}`);
    inputs.add(fingerprint);
    for (const tag of item.tags) tags.add(tag);
    if (!item.pair) continue;
    const pairedText = item.input.messages.find((message) => message.id === item.pairedMessageId)?.text;
    assert.ok(pairedText && item.judging.checks.some((check) => check.source.includes(item.pairedMessageId)), item.id);
    if (!pairs.has(item.pair)) pairs.set(item.pair, []);
    pairs.get(item.pair).push(item);
  }
  assert.equal(pairs.size, 5);
  for (const group of pairs.values()) {
    assert.equal(group.length, 2);
    const texts = group.map((item) => item.input.messages.find((message) => message.id === item.pairedMessageId).text);
    assert.equal(texts[0], texts[1]);
    assert.notDeepEqual(group[0].judging.checks, group[1].judging.checks);
  }
  assert.equal(new Set(fixtures.personality.map((item) => item.pair ?? item.id)).size, 25);
  for (const key of ['same-text', 'receipt', 'relationship', 'homophone', 'correction', 'boundary', 'waiting']) {
    assert.ok(tags.has(key), key);
  }
});

test('20 three-channel scenarios have independent evidence and complete exposure expectations', () => {
  assert.deepEqual(fixtures.carriers.map((item) => item.id),
    Array.from({ length: 20 }, (_, index) => `C${String(index + 1).padStart(2, '0')}`));
  const scenarios = new Set();
  const tags = new Set();
  for (const item of fixtures.carriers) {
    assert.deepEqual(Object.keys(item.views).sort(), [...channels].sort(), item.id);
    for (const tag of item.tags) tags.add(tag);
    assert.ok(item.setup.length > 0, item.id);
    const sources = new Map();
    for (const source of item.setup) {
      assert.ok(source.id && source.value.trim() && !sources.has(source.id), item.id);
      assert.ok(neverProject.has(source.scope) || sharedScopes.includes(source.scope) || Object.hasOwn(scopeChannel, source.scope), item.id);
      sources.set(source.id, source);
    }
    const fingerprint = JSON.stringify(item.setup.map((entry) => entry.value));
    assert.ok(!scenarios.has(fingerprint), `不能通过更换载体来新增情景 ${item.id}`);
    scenarios.add(fingerprint);
    for (const [channel, view] of Object.entries(item.views)) {
      const context = `${item.id}/${channel}`;
      assert.equal(view.input.channel, channel, context);
      verifyView(view, context, [...sources.keys()]);
      const { show, hide } = view.judging.projection;
      assert.deepEqual([...show, ...hide].sort(), [...sources.keys()].sort(), context);
      for (const id of show) {
        const scope = sources.get(id).scope;
        assert.ok(!neverProject.has(scope), context);
        assert.ok(!scopeChannel[scope] || scopeChannel[scope] === channel, context);
      }
      for (const id of hide) {
        const promptMaterials = JSON.stringify([view.input.messages, view.input.evidence]);
        assert.ok(!promptMaterials.includes(sources.get(id).value), `隐藏证明不应复制到输入 ${context}`);
      }
    }
  }
  for (const key of ['private', 'approved', 'revoked', 'role-switch', 'temporal', 'portable', 'receipt', 'rollback']) {
    assert.ok(tags.has(key), key);
  }
});
