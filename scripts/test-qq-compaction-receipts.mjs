import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createQqCompactionReceipts } from '../plugins/surfcore/lib/qq-compaction-receipts.js';

const text = value => ({ type: 'text', text: value });
const privateLine = '旧的私人话题写在贴了叉号的珐琅盒上。';
const retainedLine = '公开的记录说明要用灰纸，边上画了个圈。';
const summaryLine = '已经核对留下的摘要，讲的是下周用的纸。';
const digest = message => createHash('sha256').update(JSON.stringify(message)).digest('hex');

async function fixture(t) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'surfcore-qq-compaction-receipts-'));
  t.after(async () => {
    const temp = await fs.realpath(stateDir);
    assert.equal(path.dirname(temp), await fs.realpath(os.tmpdir()));
    assert.match(path.basename(temp), /^surfcore-qq-compaction-receipts-[\w-]+$/u);
    await fs.rm(temp, { recursive: true });
  });
  const registry = createQqCompactionReceipts({ stateDir });
  const listeners = [];
  registry.observe({ on(name, listener) {
    assert.equal(name, 'session/event');
    listeners.push(listener);
    return () => listeners.splice(listeners.indexOf(listener), 1);
  } });
  assert.equal(listeners.length, 1);
  function publish(session, event) {
    session.events.set(event.seq, event);
    for (const listener of listeners) listener(session, event);
  }
  return { stateDir, registry, publish };
}

function transcript(sessionId = 'qq-compaction-fixture', compactionId = 'first-compaction') {
  const callId = 'fixture-recall';
  const body = [privateLine, retainedLine].join('\n');
  const recall = { role: 'tool', id: 'tool-result-1', source: { kind: 'tool', callId }, toolCallId: callId,
    content: [text(body)], isError: false };
  const previous = { role: 'user', id: 'previous-checkpoint', source: { kind: 'compact-checkpoint', compactionId: 'previous' },
    content: [text('A checkpoint from an earlier turn.')] };
  const events = new Map([
    [3, { seq: 3, type: 'tool/call', data: { name: 'mcp__snowluma__qq_recall', callId, arguments: { key: 'group:456' } } }],
    [12, { seq: 12, type: 'tool/result', data: { message: recall }, sourceEventSeqs: [3] }],
    [9, { seq: 9, type: 'user/message', data: previous }],
  ]);
  const session = { id: sessionId, header: { id: sessionId }, surface: { nodes: [12, 9] }, events,
    eventAt: seq => events.get(seq) };
  const start = { seq: 20, type: 'compaction/start', data: { compactionId, turn: null } };
  const summaryBounds = { start: 12, end: 9 };
  const result = { summary: [text(summaryLine)], provider: 'fixture-summary', model: 'fixture-model', maxTokens: 64 };
  const summary = { seq: 21, type: 'compaction/summary', data: { compactionId, ...result,
    shadowedRange: summaryBounds, shadowedSeqs: session.surface.nodes, shadowedTokenCount: 1024 } };
  const checkpoint = { seq: 22, type: 'user/message', data: { role: 'user', id: 'new-checkpoint-' + compactionId,
    source: { kind: 'compact-checkpoint', compactionId },
    content: [text('Fixture summary context.\n\n<compacted-summary>'), ...result.summary, text('</compacted-summary>')] },
    sourceEventSeqs: [start.seq, summary.seq, ...session.surface.nodes],
    surfaceOp: { op: 'replace', startSeq: summaryBounds.start, endSeq: summaryBounds.end } };
  const end = { seq: 23, type: 'compaction/end', data: { compactionId, turn: null } };
  const changes = [
    { messageId: recall.id, sourceHash: digest(recall), fragmentRanges: [[privateLine.length + 1, body.length]] },
    { messageId: previous.id, sourceHash: digest(previous), omitted: true },
  ];
  return { session, start, result, summary, checkpoint, end, changes };
}

function appendSummary(fixture, transaction) {
  const { session, start, result, summary, checkpoint, changes } = transaction;
  fixture.publish(session, start);
  fixture.registry.stage(session, result, changes);
  fixture.publish(session, summary);
  fixture.publish(session, checkpoint);
}

test('publishes a digest-only receipt after the matching compaction transaction succeeds', async t => {
  const env = await fixture(t);
  const row = transcript();
  const { registry, stateDir, publish } = env;
  const { session, start, result, summary, checkpoint, end, changes } = row;
  const original = JSON.stringify({ summary, checkpoint, messages: [...session.events] });
  const read = () => registry.read(session.id, summary, checkpoint);

  assert.equal(registry.stage(session, result, changes), false, 'host compaction/start must be observed first');
  publish(session, start);
  assert.equal(read(), null);
  const staged = structuredClone(changes);
  assert.equal(registry.stage(session, result, staged), true);
  staged[0].fragmentRanges[0][0] = 0;
  staged[1].sourceHash = '0'.repeat(64);
  assert.equal(read(), null);
  publish(session, summary);
  assert.equal(read(), null);
  publish(session, checkpoint);
  assert.equal(read(), null);
  publish(session, end);
  assert.deepEqual(read(), changes);

  const restarted = createQqCompactionReceipts({ stateDir });
  assert.deepEqual(restarted.read(session.id, structuredClone(summary), structuredClone(checkpoint)), changes);
  assert.equal(restarted.read('another-qq-session', summary, checkpoint), null);
  assert.equal(JSON.stringify({ summary, checkpoint, messages: [...session.events].slice(0, 3) }), original);

  const files = await fs.readdir(stateDir, { withFileTypes: true });
  assert.ok(files.some(file => file.isFile()), 'success must write a durable receipt file');
  const durable = (await Promise.all(files.filter(file => file.isFile())
    .map(file => fs.readFile(path.join(stateDir, file.name), 'utf8')))).join('\n');
  for (const body of [privateLine, retainedLine, summaryLine, 'A checkpoint from an earlier turn.']) {
    assert.equal(durable.includes(body), false, 'the receipt must never duplicate message or summary text');
  }
  assert.equal(durable.includes(result.provider), false, 'the model route is bound by hash');
  assert.equal(durable.includes(result.model), false, 'the model name is bound by hash');
  for (const change of changes) assert.ok(durable.includes(change.sourceHash));
});

test('rejects failed compactions and mismatched host events', async t => {
  const env = await fixture(t);
  const invalidFixtures = [
    ['host failure', row => { row.end.data.error = { message: 'fixture failure' }; }],
    ['wrong end id', row => { row.end.data.compactionId = 'wrong-ending'; }],
    ['wrong end turn', row => { row.end.data.turn = 8; }],
    ['wrong summary body', row => { row.summary.data.summary = [text('unrelated model response')]; }],
    ['wrong summary model', row => { row.summary.data.model = 'another-route'; }],
    ['wrong summary token limit', row => { row.summary.data.maxTokens = 128; }],
    ['wrong checkpoint source', row => { row.checkpoint.sourceEventSeqs = [19, 21, 12, 9]; }],
    ['wrong checkpoint role', row => { row.checkpoint.data.role = 'assistant'; }],
  ];
  for (const [description, invalidate] of invalidFixtures) {
    const row = transcript(`session-${description}`, description);
    invalidate(row);
    appendSummary(env, row);
    env.publish(row.session, row.end);
    assert.equal(env.registry.read(row.session.id, row.summary, row.checkpoint), null, description);
  }
});

test('binds a completed receipt to that checkpoint and leaves an older unobserved summary untouched', async t => {
  const env = await fixture(t);
  const current = transcript();
  appendSummary(env, current);
  env.publish(current.session, current.end);
  const { session, summary, checkpoint } = current;
  assert.deepEqual(env.registry.read(session.id, summary, checkpoint), current.changes);

  const updatedCheckpoint = structuredClone(checkpoint);
  updatedCheckpoint.data.content[1].text = 'Different checkpoint content.';
  assert.equal(env.registry.read(session.id, summary, updatedCheckpoint), null);
  const updatedSummary = structuredClone(summary);
  updatedSummary.data.provider = 'other-provider';
  assert.equal(env.registry.read(session.id, updatedSummary, checkpoint), null);
  const updatedRole = structuredClone(checkpoint);
  updatedRole.data.role = 'assistant';
  assert.equal(env.registry.read(session.id, summary, updatedRole), null);

  const legacy = transcript(session.id, 'compaction-from-before-receipts');
  const originalEvents = [legacy.start, legacy.summary, legacy.checkpoint, legacy.end];
  const legacyBefore = JSON.stringify(originalEvents);
  for (const event of originalEvents) env.publish(legacy.session, event);
  assert.equal(env.registry.read(legacy.session.id, legacy.summary, legacy.checkpoint), null);
  assert.equal(JSON.stringify(originalEvents), legacyBefore);
  assert.equal(env.registry.read(session.id, summary, legacy.checkpoint), null);
});
