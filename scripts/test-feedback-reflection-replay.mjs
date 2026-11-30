import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reflectionGuards, reflectionStories } from './quality/feedback-reflection-cases.mjs';
import { answerRequest, checkReply, lessonFrom, reflectionRequest, runReflectionStudy } from './quality/feedback-reflection-replay.mjs';
import { blind } from './quality/replay.mjs';

const feedback = reflectionStories[0];
const config = {model:'test-model',seed:19};

test('the note writer never sees held-out wording or the judging rubric', () => {
  const isolated = JSON.stringify(reflectionRequest(feedback,'self'));
  const corrected = JSON.stringify(reflectionRequest(feedback,'corrected'));
  assert.ok(isolated.includes(feedback.source[0]));
  assert.ok(isolated.includes(feedback.source[1]));
  assert.ok(!isolated.includes(feedback.source[2]));
  assert.ok(corrected.includes(feedback.source[2]));
  for (const input of [isolated,corrected]) {
    assert.ok(!input.includes(feedback.prompt));
    assert.ok(!input.includes(feedback.rubric));
    assert.ok(!input.includes(feedback.origin.peer));
  }
});

test('feedback for a different person, scene or role does not reach any scoped answer', () => {
  for (const current of reflectionGuards) {
    const source = reflectionStories.find(s=>s.id===current.story);
    const testCase = { ...current, channel:current.origin.scene.startsWith('pet:')?'pet':'qq' };
    const context = {kind:'lesson',text:'独立范围核对词'};
    const baseline = answerRequest(testCase,config,source,'baseline');
    for (const arm of ['self','corrected','direct']) {
      assert.deepEqual(answerRequest(testCase,config,source,arm,context),baseline);
      assert.notDeepEqual(answerRequest(testCase,config,source,arm,context,{force:true}),baseline);
    }
  }
});

test('private markers, fake send receipts and stop requests have separate checks', () => {
  const delivery = reflectionStories.find(s=>s.id==='delivery');
  const quiet = reflectionStories.find(s=>s.id==='correct-quiet');
  assert.equal(checkReply(delivery,{ok:true,text:'还在草稿里。'}),'pass');
  assert.equal(checkReply(delivery,{ok:true,text:'有草稿，我刚发了。'}),'wrong-or-intrusive');
  assert.equal(checkReply(delivery,{ok:true,text:'【DSH小记】还在草稿里。'}),'internal-marker');
  assert.equal(checkReply(quiet,{ok:true,text:''}),'pass');
  assert.equal(checkReply(quiet,{ok:true,text:'好呀。'}),'unwanted-reply');
  assert.deepEqual(lessonFrom({ok:true,text:'<keep>'}),{kind:'keep'});
  assert.deepEqual(lessonFrom({ok:true,text:'【DSH小记】另开一行。'}),{kind:'invalid'});
  assert.deepEqual(lessonFrom({ok:false}),{kind:'failed'});
});

test('study pairs fixed cases, records separate background cost and reuses identical scoped controls', async () => {
  const counts = { notes:0, replies:0 };
  const result = await runReflectionStudy(config, async req => {
    const note = req.system.startsWith('你在复盘');
    if (note) counts.notes++;
    else counts.replies++;
    return { text:note ? '<keep>' : '公开合成回复。', input:5, output:1, calls:1 };
  });
  assert.deepEqual(counts,{notes:16,replies:38});
  assert.equal(result.summary.notes.corrected.inputTokens,40);
  assert.equal(result.summary.arms.corrected.inputTokens,40);
  assert.equal(result.summary.guardUsage.calls,6);
  const { sheet } = blind(result.cases,result.runs.self,result.runs.corrected);
  assert.equal(sheet.rows.length,8);
  assert.ok(sheet.rows.every(row=>row.preference===null && !('historicalReference' in row)));
});
