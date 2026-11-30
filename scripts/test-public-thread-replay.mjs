import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { publicThreadRequest, replayPublicThreads, validatePublicThreads } from './quality/public-thread-replay.mjs';

const set = {kind:'public-bilibili-thread-study',cases:['first','second'].map((id,i)=>({
  id,group:'general',video:'https://www.bilibili.com/video/BV1f4411M7QC/',title:'Fixture video',
  root:'12345',comment:'公开主楼',context:['公开视频线索'],actual:i?'B':'A',
  options:['人类评论甲','人类评论乙','人类评论丙'].map((text,n)=>({id:String(12346+n),text})),
}))};

test('answer keys and provenance identifiers stay outside the model request', () => {
  const [example]=validatePublicThreads(set);
  assert.equal(publicThreadRequest(example,'comment').user.includes('公开视频线索'),false);
  assert.equal(publicThreadRequest(example,'context').user.includes('公开视频线索'),true);
  const deeper=publicThreadRequest(example,'context-and-checks');
  assert.match(deeper.user,/另一种读法/u);
  assert.doesNotMatch(deeper.user,/12345|12346|BV1f4411M7QC|actual/u);
});

test('public study refuses offsite URLs or identifying and secret-shaped input before inference', async () => {
  for (const problem of [
    {video:'https://example.invalid/video/BV1f4411M7QC/'},
    {context:['邮箱 example@example.com']},
    {comment:'SESSDATA=fake-credential'},
    {comment:'群号 1234567890'},
  ]) {
    const fixture=structuredClone(set);
    Object.assign(fixture.cases[0],problem);
    await assert.rejects(replayPublicThreads(fixture,()=>assert.fail('No API call allowed')));
  }
});

test('the offline checker scores the actual human-reply IDs, never the generated reply style', async () => {
  const result=await replayPublicThreads(set,async()=>({ok:true,pick:'A',reply:'随意生成一条',
    input:10,output:5,cache:0}));
  assert.equal(result.rows.length,6);
  for (const arm of Object.values(result.summary)) {
    assert.deepEqual(arm,{attempted:2,completed:2,actualReplyMatches:1,input:20,output:10,cache:0});
  }
});

test('remote authorization failure ends the batch after the first rejected request', async () => {
  let calls=0;
  const result=await replayPublicThreads(set,async()=>{ calls++; return {ok:false,status:401}; });
  assert.equal(calls,1);
  assert.equal(result.rows.length,1);
  assert.equal(result.summary.context.attempted,0);
  assert.equal(result.summary.context.input,null);
});

test('public blind review scores a verified pack and refuses tampered or legacy reveal mappings', t => {
  const tmp = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(tmp, 'public-reply-review-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(root)), tmp);
    fs.rmSync(root, { recursive:true });
  });
  const source = path.join(root, 'sources');
  const pack = path.join(root, 'pack');
  fs.mkdirSync(source);
  const cli = fileURLToPath(new URL('./quality/public-thread-blind-review.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding:'utf8', timeout:10000 });
  const read = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
  const write = (dir, name, value) => fs.writeFileSync(path.join(dir, name), JSON.stringify(value));
  const sha = data => createHash('sha256').update(data).digest('hex');
  const id = 'demo';
  const fixture = { kind:'public-bilibili-open-prefix-v1', cases:[{
    id, title:'公开视频', focus:{ speaker:'观众A', text:'哪一段？' }, ancestors:[], earlierEvidence:[],
  }] };
  const archiveHashes = {};
  for (const name of ['threads-archive.local.json','threads-fresh.local.json']) {
    write(source, name, []);
    archiveHashes[name] = sha('[]');
  }
  write(source, 'cases-v2.json', fixture);
  write(source, 'provenance-v2.local.json', { kind:'public-bilibili-open-prefix-provenance-local-v1', inputSha256:archiveHashes,
    cases:[{ id, video:'https://www.bilibili.com/video/BV1f4411M7QC/', root:'1', focus:{id:'1',parent:'0',at:1},
      ancestors:[], earlierEvidence:[], cutoffExclusive:2, firstObservedDirectReply:{parent:'1',at:2}, witness:{id:'2',at:2} }] });
  write(source, 'answer-key-v2.local.json', { kind:'public-bilibili-open-prefix-key-local-v1', cases:[{
    id, observed:'观众在问片段', expectedFacts:['当时不知道片段'], responseBoundaries:['保留不确定'],
    actualLaterReply:{text:'我找到位置了'},
  }] });
  write(source, 'deepseek-fact-boundary-v1-results.local.json', { sourceHash:sha(JSON.stringify(fixture)),
    rows:['brief-boundary','source-check'].map((arm,i)=>({id,arm,ok:true,model:'deepseek-flash',reading:'问片段',reply:['能再给段线索么？','你还记得哪句台词？'][i]})) });
  const prepared = run('prepare','fact-boundary',source,source,pack);
  assert.equal(prepared.status, 0, prepared.stderr);
  const blind = read(pack, 'review.json');
  const reveal = read(pack, 'reveal.private.json');
  assert.equal(reveal.pairs[0].group, 'BV1f4411M7QC/1');
  const vote = read(pack, 'ballot-template.json');
  vote.judge = 'synthetic-test';
  Object.assign(vote.votes[0], { L:['pass','pass','pass'], R:['unknown','fail','pass'],
    preferences:{贴题:'L',自然:'unknown',分寸:'tie'} });
  const ticket = path.join(root,'fake-vote.json');
  write(root,'fake-vote.json',vote);
  const verified = run('score',pack,ticket);
  assert.equal(verified.status, 0, verified.stderr);
  const report = JSON.parse(verified.stdout);
  assert.equal(report.revealIntegrity, 'verified');
  assert.equal(report.preferenceCoverage.qualifiedPairs, 0);
  assert.equal(report.rawPreferences['自然'].unknown, 1);
  assert.equal(report.preferences['自然'].unknown, 0);

  for (const legacy of [false,true]) {
    const location = path.join(root, legacy ? 'legacy' : 'tampered');
    fs.mkdirSync(location);
    fs.copyFileSync(path.join(pack,'01-short-replies.md'),path.join(location,'01-short-replies.md'));
    const view = structuredClone(blind);
    const mapping = structuredClone(reveal);
    if (legacy) {
      delete view.revealCommitment;
      delete mapping.nonce;
      mapping.blindHash = sha(JSON.stringify(view));
    } else {
      mapping.pairs[0].order.reverse();
    }
    write(location,'review.json',view);
    write(location,'reveal.private.json',mapping);
    const rejected = run('score',location,ticket);
    assert.equal(rejected.status, 1, rejected.stderr);
    assert.match(rejected.stderr, legacy ? /旧盲评包没有冻结揭盲映射/u : /揭盲映射.*摘要不匹配/u);
    assert.equal(rejected.stdout, '');
  }
});
