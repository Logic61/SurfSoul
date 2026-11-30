import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createBiliMemory } from '../src/bili-memory.js';
import { createMemorySourceAccess, retainMemorySourceRestrictions } from '../src/memory-source-policy.js';
import * as purpose from '../src/purpose-engine.js';
import { readPurposeStateSnapshot } from '../src/purpose-state-store.js';

const day = 86_400_000;
const directVideo = 'BV11Whale001';
const aliasedVideo = 'BV11Whale002';
const controlVideo = 'BV11Whale003';
const directId = `bili:bv:${directVideo}`;
const aliasId = 'bili:dynamic:temple-clock';
const controlId = `bili:bv:${controlVideo}`;

test('a group-only source remains hidden from the owner after archival without losing group access', t => {
  const f=fixture(t);
  const file=path.join(path.dirname(f.cardFile),'owner-policy-card.json');
  const ref='qq:group:42:701';
  const groupRecord={id:'group-note',sourceId:ref,conversationKey:'group:42',audience:'group-only',text:'本群的晚间读书记录'};
  const groupCard=retainMemorySourceRestrictions({records:[groupRecord],meta:{}});
  const write=card=>fs.writeFileSync(file,JSON.stringify(card));
  write(groupCard);
  const owner=()=>({...createMemorySourceAccess(file,{ownerAudience:true})(),ownerKey:'private:20'});
  const state={
    pending:[
      {id:'group-derived',text:'问群聊活动',sourceRefs:['qq|'+ref]},
      {id:'owned',text:'合法独立待办'},
      {id:'foreign-private',text:'问旧主人的私事',sourceRefs:['memory|qq:private:21:99']},
    ],
  };
  assert.equal(createMemorySourceAccess(file)().refs.has(ref),false);
  assert.deepEqual(purpose.projectPurposeState(state,owner()).pending.map(row=>row.id),['owned']);
  const archived=retainMemorySourceRestrictions({records:[],meta:{}},groupCard);
  write(archived);
  assert.equal(createMemorySourceAccess(file)().refs.has(ref),false);
  assert.deepEqual(purpose.projectPurposeState(state,owner()).pending.map(row=>row.id),['owned']);
  write(retainMemorySourceRestrictions({records:[{...groupRecord,audience:'any'}],meta:{}},archived,{restoreVisibleSources:true}));
  assert.deepEqual(purpose.projectPurposeState(state,owner()).pending.map(row=>row.id),['group-derived','owned']);
});

function fixture(t) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'surfcore-purpose-bili-provenance-'));
  const previousFetch = globalThis.fetch;
  globalThis.fetch = () => { throw Error('Fixture network is disabled'); };
  t.after(() => {
    globalThis.fetch = previousFetch;
    const resolved = fs.realpathSync(scratch);
    assert.equal(path.dirname(resolved), fs.realpathSync(os.tmpdir()));
    assert.match(path.basename(resolved), /^surfcore-purpose-bili-provenance-[\w-]+$/u);
    fs.rmSync(resolved, { recursive: true });
  });

  const bornAt = Date.now() - 2 * day;
  const now = bornAt + 2 * day;
  const cardFile = path.join(scratch, 'memory-card.json');
  const stateFile = path.join(scratch, 'purpose-outreach.json');
  const index = createBiliMemory({ stateDir: scratch, memoryCardFile: cardFile });
  const readAccess = createMemorySourceAccess(cardFile);
  const rows = [
    { id: `bv:${directVideo}`, bvid: directVideo, type: 'video', title: '青铜按钮插件',
      text: '这个青铜按钮插件好用，想安装试试看。', favorite: true, score: 18 },
    { id: 'dynamic:temple-clock', type: 'dynamic', title: '古钟修复现场', text: '古钟修复现场有意思，想和朋友分享。',
      url: `https://www.bilibili.com/video/${aliasedVideo}`, priority: 4 },
    { id: `bv:${controlVideo}`, bvid: controlVideo, type: 'video', title: '天台青瓦纪录片',
      text: '拍天台青瓦的一场纪录片，结尾值得回味。', favorite: true, score: 15 },
  ].map((row, n) => ({ ...row, at: bornAt - (n + 1) * 60000 }));
  fs.writeFileSync(index.paths.index, JSON.stringify({ entries: rows }));
  const writeCard = refs => fs.writeFileSync(cardFile, JSON.stringify({ records: [], meta: { restrictedSourceRefs: refs } }));
  const access = () => ({ ...readAccess(), memoryEnabled: true, biliEnabled: true });
  const collect = at => purpose.collectMaterials({ now: at, ownerUin: '7', config: { biliWindowDays: 1 },
    biliEntries: index.readVisibleEntries() }).items;
  const load = () => purpose.normalizePurposeState(readPurposeStateSnapshot(stateFile).state, now);
  writeCard([]);
  const materials = collect(bornAt);
  const formed = purpose.formGoalHypotheses({ materials, now: bornAt,
    persona: { hasText: true, traits: [], text: '平日喜欢写字画画，也会惦记着主人。' } });
  const save = state => fs.writeFileSync(stateFile, JSON.stringify(state));
  save({ ...purpose.createPurposeState(bornAt), ...formed });

  return { now, bornAt, cardFile, index, access, collect, load, materials, save, writeCard };
}

function goalByEvidence(state, id) {
  return state.goals.find(goal => goal.evidence.some(item => item.id === id));
}

function observationByEvidence(state, id) {
  return state.observations.find(observation => observation.seenIds.includes(id));
}

test('durable outreach sources honor a canonical Bilibili video and an explicit URL alias after state reload', t => {
  const f = fixture(t);
  const baseline = f.load();
  for (const id of [directId, aliasId, controlId]) {
    assert.ok(f.materials.some(material => material.id === id), `the real merged index supplied ${id}`);
    assert.ok(goalByEvidence(baseline, id), `the hypothesis persists for ${id}`);
    assert.ok(observationByEvidence(baseline, id), `the original observation persists for ${id}`);
  }
  assert.equal(f.collect(f.now).length, 0, 'all three Bilibili rows have aged outside the fresh material window');

  f.writeCard([`bv:${directVideo}`, `bv:${aliasedVideo}`]);
  assert.deepEqual(f.index.readVisibleEntries().map(row => row.id), [`bv:${controlVideo}`]);
  const policy = f.access();
  const original = JSON.stringify(baseline);
  for (const [id, bvid] of [[directId, directVideo], [aliasId, aliasedVideo]]) {
    const material = f.materials.find(row => row.id === id);
    const goal = goalByEvidence(baseline, id);
    const materialRefs = purpose.purposeSourceRefs(material);
    const goalRefs = purpose.purposeSourceRefs(goal, goal.evidence);
    assert.ok(materialRefs.some(ref => ref.endsWith(bvid)), `the raw index mapped ${id} to its canonical video`);
    assert.ok(goalRefs.some(ref => ref.endsWith(bvid)), `the canonical video for ${id} survived disk reload`);
    assert.equal(purpose.purposeSourcesAllowed(goalRefs, policy), false);
  }
  const projected = purpose.projectPurposeState(baseline, policy);
  for (const id of [directId, aliasId]) {
    assert.ok(!goalByEvidence(projected, id), `the revoked goal for ${id} was hidden`);
    assert.ok(!observationByEvidence(projected, id), `the revoked observation for ${id} cannot boost a new goal`);
  }
  assert.ok(goalByEvidence(projected, controlId), 'an allowed persistent goal need not be in the fresh material window');
  assert.ok(observationByEvidence(projected, controlId));
  assert.ok(projected.goals.some(goal => goal.source === 'persona'));
  assert.equal(JSON.stringify(baseline), original, 'projection must preserve the audit-facing saved state');
});

test('legacy direct-video IDs are recoverable and unavailable policy suppresses sourced goals without suppressing persona', t => {
  const f = fixture(t);
  const current = f.load();
  const direct = goalByEvidence(current, directId);
  // The older JSON schema stored plain material IDs and copied evidence text, with no typed source references.
  const { id, owner, domain, object, intent, status, expiresAt, source } = direct;
  const evidence = direct.evidence.map(({ id, text, source, at }) => ({ id, text, source, at }));
  const legacy = { id, owner, domain, object, intent, status, expiresAt, source, evidence };
  f.save({ ...current, goals: current.goals.map(goal => goal.id === id ? legacy : goal) });
  const reloaded = f.load();
  assert.ok(goalByEvidence(reloaded, directId));
  f.writeCard([`bv:${directVideo}`]);
  const policy = f.access();
  assert.ok(!goalByEvidence(purpose.projectPurposeState(reloaded, policy), directId));
  fs.writeFileSync(f.cardFile, '{corrupt policy');
  const corrupt = f.access();
  assert.equal(corrupt.available, false);
  const projected = purpose.projectPurposeState(reloaded, corrupt);
  for (const id of [directId, aliasId, controlId]) assert.ok(!goalByEvidence(projected, id));
  assert.ok(projected.goals.some(goal => goal.source === 'persona'));
});
