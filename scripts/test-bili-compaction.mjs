import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { biliCheckpointOmissionSource, createBiliCheckpointReplacer, createBiliCompactionEngine,
  createBiliSummaryProjector } from '../plugins/surfcore/lib/bili-compaction.js';
import { createQqCompactionReceipts } from '../plugins/surfcore/lib/qq-compaction-receipts.js';
import { apply as mountBiliCompaction } from '../plugins/surfcore/lib/bili-native-compaction-loader.js';
import { whaleRecallContextName } from '../plugins/surfcore/lib/whale-recall-tool.js';
import { biliActionContextName } from '../plugins/surfcore/lib/bili-action-packet.js';

const prefix = 'bili-whale-scope-0123456789abcdefabcdefab-12345678-1234-4234-8234-123456789abc';
const pendingHabit = '已撤回的候鸟习惯';
const retainedPlugin = { name: 'fixture:other', text: '其他插件备注仍有效 </system-reminder>' };
const affectedSummary = '旧摘要保留了一条现已不该沿用的选片偏好。';
const recent = '用户刚发的公开 B 站来信。';
const cleanSummary = '已核对的任务摘要保留了可继续处理的公开讨论。';
const text = value => ({ type: 'text', text: value });

test('Bili compaction mounts in the selected preset and falls back to the original engine on an unverified host', async () => {
  const config={model:'fixture-model'};
  class Basic {
    summarize() { return 'base engine'; }
  }
  for (const version of ['0.2.2-rc.5','0.2.3']) {
    let mounted, receivedConfig, observed = 0;
    const ctx = {
      loader:{import:async()=>({default:Basic})},
      baseUrl:'file:///fixture/',
      get:name=>name==='pluginPackages' ? {packageOf:()=>({version})} : undefined,
      on(event) { assert.equal(event,'session/event'); observed++; },
      plugin(loaded, options) {
        mounted=loaded;
        receivedConfig=options;
        return {await:async()=>{}};
      },
    };
    await mountBiliCompaction(ctx,config);
    assert.equal(receivedConfig,config);
    if (version==='0.2.2-rc.5') {
      assert.ok(mounted.prototype instanceof Basic);
      assert.equal(observed,1);
    } else {
      assert.equal(mounted,Basic);
      assert.equal(observed,0);
    }
  }
});

function snapshot(id, owned = 'surfcore:whale-shared', other = true) {
  const sections = [
    { name: owned, text: pendingHabit },
    ...(other ? [retainedPlugin] : []),
  ];
  const rendered = sections.map(section => section.text).join('\n\n')
    .replace(/<\/system-reminder\s*>/giu, tag => `<\\${tag.slice(1)}`);
  return { id, role: 'user', source: { kind: 'runtime-context', form: 'snapshot', sections },
    content: [text(`<system-reminder>\nThe following information describes your current session:\n\n${rendered}\n</system-reminder>`)] };
}

async function setup(t, sessionId = prefix, recordMetrics) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'surfcore-bili-compaction-'));
  t.after(async () => {
    const absolute = await fs.realpath(stateDir);
    assert.equal(path.dirname(absolute), await fs.realpath(os.tmpdir()));
    assert.match(path.basename(absolute), /^surfcore-bili-compaction-[\w-]+$/u);
    await fs.rm(absolute, { recursive: true });
  });
  const receipts = createQqCompactionReceipts({ stateDir });
  let observe;
  receipts.observe({ on(event, listener) { assert.equal(event, 'session/event'); observe = listener; } });

  const events = [];
  const surface = { nodes: [], contentGeneration: 0 };
  const session = { header: { id: sessionId }, surface, eventAt: seq => events[seq], append };
  function append(type, data, intent = {}) {
    const event = { seq: events.length, type, data: structuredClone(data), ...structuredClone(intent) };
    events.push(event);
    if (event.surfaceOp === 'append') surface.nodes.push(event.seq);
    else if (event.surfaceOp?.op === 'replace') {
      const start = surface.nodes.indexOf(event.surfaceOp.startSeq);
      const end = surface.nodes.indexOf(event.surfaceOp.endSeq);
      assert.ok(start >= 0 && end >= start);
      surface.nodes.splice(start, end - start + 1, event.seq);
    }
    if (event.surfaceOp) surface.contentGeneration++;
    observe(session, event);
    return event;
  }

  const user = data => append('user/message', data, { surfaceOp: 'append' });
  const input = sources => ({ messages: sources.map(source => source.data), tools: [{ name: 'fixture' }] });
  const calls = [];
  const result = value => ({ summary: [text(value)], provider: 'fixture', model: 'fixture-model', maxTokens: 128 });
  class Basic {
    async summarize(request, agent, signal) {
      calls.push({ request, agent, signal });
      if (request.fixtureError) throw request.fixtureError;
      return { ...result(cleanSummary), ...(request.fixtureUsage ? { usage:request.fixtureUsage } : {}) };
    }
  }
  const engine = new (createBiliCompactionEngine(Basic, { receipts, recordMetrics }))();
  const summarize = (request, targetSession = session) => engine.summarize(request, { session: targetSession }, new AbortController().signal);

  async function compact(id, sources, legacyText) {
    const lifecycle = { compactionId: id, turn: null, sourceCommandId: `command-${id}` };
    const start = append('compaction/start', lifecycle);
    const generated = legacyText === undefined ? await summarize(input(sources)) : result(legacyText);
    const seqs = sources.map(source => source.seq);
    const first = seqs[0], last = seqs.at(-1);
    const summary = append('compaction/summary', { ...lifecycle, ...generated, shadowedSeqs: seqs,
      shadowedRange: { start: first, end: last } });
    const checkpoint = append('user/message', { role: 'user', id: `summary-${id}`,
      source: { kind: 'compact-checkpoint', compactionId: id, sourceCommandId: lifecycle.sourceCommandId },
      content: [text('Compaction fixture\n\n<compacted-summary>'), ...generated.summary, text('</compacted-summary>')] },
    { surfaceOp: { op: 'replace', startSeq: first, endSeq: last }, sourceEventSeqs: [start.seq, summary.seq, ...seqs] });
    append('compaction/end', lifecycle);
    return { summary, checkpoint };
  }

  return { surface, session, stateDir, receipts, events, user, input, calls, summarize, compact };
}

test('Bili compaction records only numerical shapes before and after projection and preserves failures', async t => {
  const measurements=[];
  const f=await setup(t,prefix,value=>measurements.push(value));
  const dropped=f.user(snapshot('private-shape-source','surfcore:bili-growth',false));
  const message=f.user({id:'task-private-id',role:'user',source:{kind:'user'},content:[text('公开短句')]});
  const args={fixtureKey:'请勿原样记录'};
  const request={...f.input([dropped,message]),messages:[dropped.data,message.data,
    {role:'assistant',content:[{type:'reasoning',text:'本机推理只计字节'},{type:'tool-call',arguments:args}]},
    {role:'tool',content:[text('结果'),{type:'image',attachment:{cacheKey:'secret-ref'}}]},
  ]};
  await f.summarize(request);
  assert.equal(measurements.length,1);
  const [ok]=measurements;
  assert.equal(ok.outcome,'returned');
  assert.equal(ok.before.messages,4);
  assert.equal(ok.projected.messages,3);
  assert.ok(ok.before.textBytes>ok.projected.textBytes);
  assert.equal(ok.projected.textBytes,Buffer.byteLength('公开短句结果'));
  assert.equal(ok.projected.toolTextBytes,Buffer.byteLength('结果'));
  assert.equal(ok.projected.reasoningBytes,Buffer.byteLength('本机推理只计字节'));
  assert.equal(ok.projected.toolArgumentsBytes,Buffer.byteLength(JSON.stringify(args)));
  assert.equal(ok.projected.images,1);
  assert.equal(ok.usage,null);
  assert.doesNotMatch(JSON.stringify(ok),/private|本机推理|请勿|secret-ref|结果|fixtureKey/u);
  const error=Error('敏感失败原因');
  await assert.rejects(f.summarize({...request,fixtureError:error}),e=>e===error);
  assert.equal(measurements[1].outcome,'failed');
  assert.doesNotMatch(JSON.stringify(measurements[1]),/敏感失败原因/u);
  await f.summarize(request,{header:{id:'ordinary-standard'}});
  assert.equal(measurements.length,2);
  await f.summarize({...request,fixtureUsage:{inputTokens:45,cacheReadTokens:10,outputTokens:7}});
  assert.deepEqual(measurements[2].usage,{cacheMiss:45,cacheHit:10,cacheWrite:0,output:7,reasoning:0});
});

test('Bili compaction strips named Bili background, recall and a structurally contaminated legacy summary', async t => {
  const f = await setup(t);
  const old = f.user(snapshot('old'));
  const { checkpoint } = await f.compact('old', [old], affectedSummary);
  const current = f.user(snapshot('current', 'surfcore:bili-growth'));
  const lookup = f.user(snapshot('lookup', whaleRecallContextName, false));
  const action = f.user(snapshot('action', biliActionContextName, false));
  const latest = f.user({ id: 'recent', role: 'user', source: { kind: 'user' }, content: [text(recent)] });
  const source = f.input([checkpoint, current, lookup, action, latest]);
  const original = JSON.stringify({ events: f.events, surface: f.surface });
  await f.summarize(source);
  const request = f.calls[0].request;
  assert.equal(request.tools, source.tools);
  const forwarded = JSON.stringify(request.messages);
  for (const hidden of [pendingHabit, affectedSummary]) assert.ok(!forwarded.includes(hidden), hidden);
  assert.ok(forwarded.includes(recent));
  assert.deepEqual(request.messages[1].source.sections, [retainedPlugin]);
  assert.ok(request.messages[1].content[0].text.includes('其他插件备注仍有效 <\\/system-reminder>'));
  assert.deepEqual(request.messages.map(message => message.id), [checkpoint.data.id, current.data.id, latest.data.id]);
  assert.equal(request.messages[2], source.messages[4]);
  assert.equal(JSON.stringify({ events: f.events, surface: f.surface }), original);
  const project = createBiliSummaryProjector({ session: f.session, receipts: f.receipts });
  assert.notEqual(project(checkpoint.data, checkpoint.seq), checkpoint.data.content);
});

test('a receipt observed through compaction end protects a freshly filtered Bili checkpoint', async t => {
  const f = await setup(t);
  const old = f.user(snapshot('only-bili', 'surfcore:whale-shared', false));
  const { checkpoint, summary } = await f.compact('clean', [old]);
  assert.ok(!JSON.stringify(f.calls[0].request).includes(pendingHabit));
  const reopened = createQqCompactionReceipts({ stateDir: f.stateDir });
  assert.equal(reopened.read(f.session.header.id, summary, checkpoint)?.[0]?.messageId, old.data.id);
  const project = createBiliSummaryProjector({ session: f.session, receipts: reopened });
  assert.equal(project(checkpoint.data), checkpoint.data.content);
  f.events.at(-1).data.error = { message: 'simulated unsuccessful completion' };
  assert.notEqual(createBiliSummaryProjector({ session: f.session, receipts: reopened })(checkpoint.data), checkpoint.data.content);
});

test('nested legacy contamination is isolated and a receipt for an omitted prior summary prevents inheritance', async t => {
  const f = await setup(t);
  const raw = f.user(snapshot('nested', 'surfcore:bili-growth'));
  const old = (await f.compact('legacy-1', [raw], affectedSummary)).checkpoint;
  const merged = (await f.compact('legacy-2', [old], '旧摘要二次改写，字面不含原话。')).checkpoint;
  const project = createBiliSummaryProjector({ session: f.session, receipts: f.receipts });
  assert.notEqual(project(merged.data), merged.data.content);
  const latest = f.user({ id: 'new-read', role: 'user', source: { kind: 'user' }, content: [text(recent)] });
  const clean = (await f.compact('forward', [merged, latest])).checkpoint;
  assert.ok(!JSON.stringify(f.calls[0].request).includes('二次改写'));
  assert.ok(JSON.stringify(f.calls[0].request).includes(recent));
  assert.equal(createBiliSummaryProjector({ session: f.session, receipts: f.receipts })(clean.data), clean.data.content);
});

test('the same Basic instance leaves unrelated sessions and clean Bili legacy checkpoints alone', async t => {
  const f = await setup(t, 'ordinary-chat');
  const old = f.user(snapshot('similar-ordinary-section'));
  const send = f.input([old]);
  await f.summarize(send);
  assert.equal(f.calls[0].request, send);
  const b = await setup(t, 'bili-whale-workspace-' + 'a'.repeat(64));
  const task = b.user({ id: 'plain-task', role: 'user', source: { kind: 'user' }, content: [text(recent)] });
  const { checkpoint } = await b.compact('legacy-clean', [task], cleanSummary);
  const allowed = b.input([checkpoint]);
  await f.summarize(allowed, b.session);
  assert.equal(f.calls[1].request, allowed);
});

test('ordinary Bili requests shadow a contaminated checkpoint once and retain the original journal', async t => {
  const f = await setup(t);
  const raw = f.user(snapshot('tainted', whaleRecallContextName));
  const { checkpoint } = await f.compact('persisted', [raw], affectedSummary);
  const opaque = f.user({ id: 'unknown-lineage', role: 'user', source: { kind: 'compact-checkpoint', compactionId: 'unknown' },
    content: [text('这份摘要的来源不详。')] });
  const replace = createBiliCheckpointReplacer({ receipts: f.receipts });
  const original = JSON.stringify(checkpoint);
  replace(f.session);
  const visible = f.surface.nodes.map(f.session.eventAt);
  assert.equal(visible.length, 2);
  assert.equal(visible[1], opaque);
  assert.deepEqual(visible[0].sourceEventSeqs, [checkpoint.seq]);
  assert.deepEqual(visible[0].data.source, { kind: biliCheckpointOmissionSource });
  assert.notEqual(visible[0].data.id, checkpoint.data.id);
  assert.ok(!JSON.stringify(visible).includes(affectedSummary));
  assert.equal(JSON.stringify(f.session.eventAt(checkpoint.seq)), original);
  const length = f.events.length;
  replace(f.session);
  assert.equal(f.events.length, length);
});
