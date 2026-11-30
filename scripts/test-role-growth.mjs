import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { register } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import {test} from 'node:test';
import { fileURLToPath } from 'node:url';
import {applyRecallFeedback,growthBlock,ownerGrowthCommand,preferenceTimelines,proposeHabit,stageObservations} from '../src/role-growth.js';
import {matchExpressionCue,matchExpressionFeedback,recordExpressionDelivery,recordExpressionFeedback,recordExpressionFeedbackWithdrawal,
  selectExpressionTrial} from '../src/role-growth.js';
import {createMemoryUseTracker,growthEvidence} from '../src/memory-use.js';
import {findArchivedRecords} from '../src/memory-source-index.js';
import {createEventRecall,formatRecallHits} from '../src/memory-search.js';
import {appendMemoryInboxEvent,maintainMemoryCard,resolveMemoryCardPaths,targetClarity} from '../src/memory-card.js';
import {bridgeHarness} from './audit-bridge-harness.mjs';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'surf-growth-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const role = {id:'fixture',dir,epoch:1};
  fs.writeFileSync(path.join(dir,'persona.md'),'# 测试角色');
  const paths = resolveMemoryCardPaths(path.join(dir,'memory'));
  fs.mkdirSync(paths.dir);
  let seq=0;
  const cmd = (command,overrides={}) => ownerGrowthCommand({dir:paths.dir,role,owner:'7',sender:'7',key:'private:7',
    message:String(++seq),command:'/growth '+command,resolveEvidence:(refs,scene)=>growthEvidence(paths,refs,scene),...overrides});
  return {paths,role,cmd};
}

test('owner edition is previewed, approved, verified, projected across carriers, and revoked', t=>{
  const {paths,role,cmd}=fixture(t);
  assert.throws(()=>cmd('propose shared 敢说自己拿不准',{sender:'9'}),/主人私聊/);
  assert.throws(()=>cmd('propose shared 敢说自己拿不准',{key:'group:7'}),/主人私聊/);
  const id=cmd('propose shared 敢说自己拿不准').match(/提案 (\w+)/)[1];
  assert.throws(()=>cmd('apply '+id),/批准/);
  const preview=cmd('preview '+id), nonce=preview.split(' ').at(-1);
  assert.match(preview,/新增 \[shared\].*敢说自己拿不准/);
  assert.equal(growthBlock(paths.dir,'bili'),'');
  assert.throws(()=>cmd('approve '+id+' '+nonce,{role:{...role,epoch:2}}),/代次/);
  assert.throws(()=>cmd('approve '+id+' '+nonce,{now:Date.now()+20*60000}),/重新预览/);
  cmd('approve '+id+' '+nonce);
  assert.throws(()=>cmd('apply '+id,{currentRole:()=>({...role,epoch:2})}),/执行时/);
  assert.match(cmd('verify '+id),/^approved/);
  cmd('apply '+id);
  for (const scene of ['private:7','group:4','pet','bili']) assert.match(growthBlock(paths.dir,scene),/敢说自己拿不准/);
  fs.writeFileSync(path.join(role.dir,'persona.md'),'# 另一版基础人格');
  assert.match(cmd('verify '+id),/^inactive-base-changed/);
  assert.equal(growthBlock(paths.dir,'pet'),'');
  fs.writeFileSync(path.join(role.dir,'persona.md'),'# 测试角色');
  cmd('rollback '+id,{role:{...role,epoch:2}});
  assert.match(cmd('verify '+id),/^reverted/);
  assert.equal(growthBlock(paths.dir,'bili'),'');
});

test('only same speaker, scene, days and verified evidence support a local temporal observation', t=>{
  const {paths,role,cmd}=fixture(t);
  const record=(n,text,extras={})=>({id:'r'+n,sourceId:'src'+n,text,source:'qq-group',conversationKey:'group:4',
    evidence:{senderId:'8'},createdAt:'2026-01-0'+n,...extras});
  const records=[record(1,'我喜欢观星'),record(2,'我不再喜欢观星'),record(3,'我喜欢观星',{conversationKey:'group:9'}),
    record(4,'我喜欢观星',{evidence:{senderId:'4'}}),record(5,'我喜欢观星',{sensitive:true})];
  fs.writeFileSync(paths.json,JSON.stringify({records}));
  assert.deepEqual(preferenceTimelines(records).find(g=>g.scene==='group:4'&&g.entity==='8').entries.map(e=>e.stance),['喜欢','不再喜欢']);
  stageObservations(paths,role,records);
  stageObservations(paths,role,records);
  assert.equal(cmd('list').split('\n').length,1);
  const id=cmd('list').split(' ')[0], ticket=cmd('preview '+id).split(' ').at(-1);
  records[0].text='我喜欢摄影';
  fs.writeFileSync(paths.json,JSON.stringify({records}));
  assert.throws(()=>cmd('approve '+id+' '+ticket),/重新预览/);
  records[0].text='我喜欢观星'; fs.writeFileSync(paths.json,JSON.stringify({records}));
  cmd('approve '+id+' '+ticket); cmd('apply '+id);
  assert.equal(growthBlock(paths.dir,'group:4'),'', 'a group alone does not identify the speaker');
  assert.equal(growthBlock(paths.dir,'group:4',{observationPeer:'4'}),'');
  assert.match(growthBlock(paths.dir,'group:4',{observationPeer:'8'}),/本轮来信者.*2026-01-01.*2026-01-02/);
  for (const record of records.slice(0,2)) record.evidence = {senderId:'4'};
  fs.writeFileSync(paths.json,JSON.stringify({records}));
  assert.equal(growthBlock(paths.dir,'group:4',{observationPeer:'4'}),'', 'approval cannot be rebound to a different speaker');
  assert.match(cmd('verify '+id),/^inactive-evidence/);
  for (const record of records.slice(0,2)) record.evidence = {senderId:'8'};
  fs.writeFileSync(paths.json,JSON.stringify({records}));
  for (const scene of ['private:7','bili','pet','group:9']) assert.equal(growthBlock(paths.dir,scene),'');
  const db = new DatabaseSync(path.join(paths.dir,'role-growth.sqlite'));
  try {
    const legacyProof = createHash('sha256').update(JSON.stringify([['src1','src2'],records.slice(0,2).map(row=>row.text)])).digest('hex');
    db.prepare('UPDATE proposals SET nonce=? WHERE id=?').run(legacyProof,id);
  } finally { db.close(); }
  assert.match(growthBlock(paths.dir,'group:4',{observationPeer:'8'}),/本轮来信者.*2026-01-02/);
  assert.equal(growthBlock(paths.dir,'group:4',{observationPeer:'4'}),'');
  records[1].evidence = {senderId:'4'};
  fs.writeFileSync(paths.json,JSON.stringify({records}));
  assert.equal(growthBlock(paths.dir,'group:4',{observationPeer:'8'}),'', 'old approvals still need two statements from the same speaker');
  records[1].evidence = {senderId:'8'};
  fs.writeFileSync(paths.json,JSON.stringify({records}));
  assert.throws(()=>proposeHabit(paths.dir,role,{scene:'group:4',scope:'shared',text:'群里的账号与私事',refs:['src1']}),/有效/);
  applyRecallFeedback(paths.dir,records); assert.deepEqual(records[0].useCounts,{verified:1});
  cmd('rollback '+id);
  applyRecallFeedback(paths.dir,records); assert.equal(records[0].useCounts.verified,0);
});

const restoreVisibilityCase = 'restored source restrictions suppress applied habits across all carriers';
const restoreFixtureMarker = '.restore-fixture';

test(restoreVisibilityCase, async (t) => {
  const home = process.env.SURFCORE_TEST_GROWTH_RESTORE_HOME;
  const isFixture = dir => typeof dir === 'string' && path.isAbsolute(dir)
    && path.dirname(dir) === path.resolve(os.tmpdir()) && path.basename(dir).startsWith('surf-growth-visibility-')
    && fs.existsSync(path.join(dir, restoreFixtureMarker));
  if (!isFixture(home)) {
    // The bridge harness imports the platform path modules before this test runs.
    // A fresh process makes the real plugin resolve its own isolated DSH root.
    const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'surf-growth-visibility-'));
    fs.writeFileSync(path.join(isolated, restoreFixtureMarker), 'test');
    t.after(() => {
      assert.ok(isFixture(fs.realpathSync(isolated)));
      fs.rmSync(isolated, { recursive:true, force:true });
    });
    const env = { ...process.env, SURFCORE_TEST_GROWTH_RESTORE_HOME:isolated,
      DSH_HOME:path.join(isolated, 'dsh'), SURFCORE_QQBOT_ROOT:path.join(isolated, 'qqbot'),
      SURFCORE_DISABLE_MEMORY_TIMER:'1' };
    delete env.NODE_TEST_CONTEXT;
    const nested = spawnSync(process.execPath, [
      '--test-reporter=tap','--test-name-pattern',`^${restoreVisibilityCase}$`,fileURLToPath(import.meta.url),
    ], {
      env,
      encoding:'utf8', timeout:30000, windowsHide:true,
    });
    assert.ifError(nested.error);
    assert.equal(nested.status,0,nested.stdout + nested.stderr);
    assert.match(nested.stdout,/^# pass 1$/mu);
    return;
  }

  const dshHome = path.join(home, 'dsh');
  const fakeRepo = path.join(home, 'qqbot');
  assert.equal(process.env.DSH_HOME,dshHome);
  assert.equal(process.env.SURFCORE_QQBOT_ROOT,fakeRepo);
  const config = { enabled:true, notifyOwner:false };
  fs.mkdirSync(path.join(dshHome, 'surfcore'), { recursive:true });
  fs.mkdirSync(path.join(fakeRepo, 'src'), { recursive:true });
  fs.writeFileSync(path.join(fakeRepo, 'src', 'bridge.js'), '// offline fixture');
  fs.writeFileSync(path.join(fakeRepo, 'config.json'), '{}');
  fs.writeFileSync(path.join(dshHome, 'surfcore', 'config.json'), JSON.stringify({ memoryCard:config }));

  const { createCharacter, readCurrentCharacter, switchCharacter } = await import('../src/character-persona.js');
  const { BACKUP_DIR } = await import('../plugins/surfcore/lib/paths.js');
  const { applyMemoryCardAction, memoryCardPaths, restoreMemoryCardBackup, runMemoryCardMaintenance } =
    await import('../plugins/surfcore/lib/memory-card.js');
  createCharacter({ id:'restore-audit',name:'审计角色',personaText:'# 角色底稿' });
  switchCharacter('restore-audit');
  const role = readCurrentCharacter(), paths = memoryCardPaths(), scene = 'group:42';
  const owner = '123', sourceId = 'qq:group:42:101';
  assert.equal(appendMemoryInboxEvent(paths, {
    platform:'qq',kind:'group',conversationKey:scene,groupId:'42',senderId:owner,sender:'夹具主人',
    isOwner:true,direct:true,messageId:'100',text:'今天这边窗框换成木头了。',at:Date.now()-60000,
  }),true);
  assert.equal(appendMemoryInboxEvent(paths, {
    platform:'qq',kind:'group',conversationKey:scene,groupId:'42',senderId:owner,sender:'夹具主人',
    isOwner:true,direct:true,messageId:'101',text:'先别给建议，我想先讲清楚这个缘由。',
  }),true);
  assert.equal((await runMemoryCardMaintenance({ config })).ok,true);
  const card = JSON.parse(fs.readFileSync(paths.json,'utf8'));
  const source = card.records.find(row=>row.sourceId===sourceId);
  assert.ok(source);

  let sequence = 0;
  const cmd = command => ownerGrowthCommand({ dir:paths.dir,role,currentRole:readCurrentCharacter,
    owner,sender:owner,key:'private:'+owner,message:String(++sequence),command:'/growth '+command,
    resolveEvidence:(refs,key)=>growthEvidence(paths,refs,key) });
  const derivedId = /^(\w+) pending \[shared\]/mu.exec(cmd('list'))?.[1];
  assert.ok(derivedId);
  const ownerText = '答复有疑问时先把缺的证据说清楚';
  const ownerId = /提案 (\w+)/u.exec(cmd('propose shared '+ownerText))?.[1];
  assert.ok(ownerId);
  for (const id of [derivedId,ownerId]) {
    const ticket = cmd('preview '+id).split(' ').at(-1);
    cmd(`approve ${id} ${ticket}`);
    cmd('apply '+id);
  }
  const visible = (carrier) => growthBlock(paths.dir,carrier);
  const derivedText = /等对方愿意时再给建议/u;
  const carriers = [scene,'pet','bili'];
  for (const carrier of carriers) assert.match(visible(carrier),derivedText);
  function assertDerivedHidden(reason) {
    assert.match(cmd('verify '+derivedId),/^inactive-evidence /u);
    assert.match(cmd('verify '+ownerId),/^applied /u);
    for (const carrier of carriers) {
      const projected = visible(carrier);
      assert.ok(projected.includes(ownerText),'explicit owner-authored habits do not depend on the memory card');
      assert.doesNotMatch(projected,derivedText,`${carrier} must honor ${reason} over the old archive`);
    }
  }

  async function restore(label, flags) {
    const backup = `memory-card-${role.id}-${label}.json`;
    fs.mkdirSync(BACKUP_DIR, { recursive:true });
    const records = flags === null ? card.records.filter(row=>row.id!==source.id)
      : card.records.map(row=>row.id===source.id?{...row,...flags}:row);
    fs.writeFileSync(path.join(BACKUP_DIR,backup),JSON.stringify({ ...card, records }));
    assert.equal((await restoreMemoryCardBackup(backup,{ config })).ok,true);
  }
  async function forgetSource() {
    const forgotten = await applyMemoryCardAction('forget',{ id:source.id },{ config });
    assert.equal(forgotten.ok,true,forgotten.error);
    const current = JSON.parse(fs.readFileSync(paths.json,'utf8'));
    assert.ok(current.records.every(row=>row.sourceId!==sourceId));
  }
  for (const [label,flags] of [['sensitive',{sensitive:true}],['private-only',{audience:'private-only'}]]) {
    await restore(label,flags);
    const archived = findArchivedRecords(paths,new Set([sourceId])).get(sourceId);
    assert.ok(archived && !archived.sensitive && archived.audience !== 'private-only','the earlier archive remains unrestricted');
    assert.deepEqual(growthEvidence(paths,[sourceId],scene),[],'the active card denies this source');
    assertDerivedHidden(`the active ${label} source`);
  }
  const replacement = '这次想和你一起讨论怎么解决。';
  await restore('changed-text',{ text:replacement });
  assert.equal(growthEvidence(paths,[sourceId],scene)[0]?.text,replacement,'the source is still visible but its text changed');
  assertDerivedHidden('the changed text of the approved source');

  await restore('unrestricted',{});
  await forgetSource();
  assert.equal(growthEvidence(paths,[sourceId],scene).length,1,'soft forget still finds the original in the archive');
  for (const carrier of carriers) assert.match(visible(carrier),derivedText);

  await restore('sensitive-before-forget',{ sensitive:true });
  await forgetSource();
  assert.deepEqual(growthEvidence(paths,[sourceId],scene),[],'soft forget keeps the newer source restriction');
  assertDerivedHidden('the remembered restriction of the forgotten source');
  await restore('no-source-in-backup',null);
  assert.deepEqual(growthEvidence(paths,[sourceId],scene),[],'an absent source in the backup does not grant access');
  assertDerivedHidden('the retained restriction on a source absent from the backup');
  await restore('explicitly-visible-again',{});
  assert.equal(growthEvidence(paths,[sourceId],scene).length,1,'restoring the actual visible source supersedes its prior restriction');
  for (const carrier of carriers) assert.match(visible(carrier),derivedText);

  // Applied rows written before source fingerprints used an empty nonce.
  const db = new DatabaseSync(path.join(paths.dir,'role-growth.sqlite'));
  try { db.prepare("UPDATE proposals SET nonce='' WHERE id=?").run(derivedId); }
  finally { db.close(); }
  for (const carrier of carriers) assert.match(visible(carrier),derivedText);
  await restore('legacy-sensitive',{ sensitive:true });
  assertDerivedHidden('the active sensitive source of an older applied row');
});

test('only independent, quoted confirmations create a pending expression proposal; approval and revocation use the same projection', t=>{
  const {paths,role,cmd}=fixture(t);
  const now = Date.now();
  const scope = {scene:'group:4',peer:'8',cue:'correction'};
  const receipt = (triggerId,replyId,at=now) =>
    recordExpressionDelivery(paths.dir,role,{...scope,triggerId,replyId},at);
  const feedback = ({replyId,feedbackId,verdict='positive',scene=scope.scene,peer=scope.peer,at=now}) =>
    recordExpressionFeedback(paths.dir,role,{scene,peer,replyId,feedbackId,verdict},at);
  const project = ({peer=scope.peer,cue=scope.cue,active=role}={}) =>
    growthBlock(paths.dir,scope.scene,{role:active,peer,cue});
  assert.equal(matchExpressionCue('不是我，是对面那位。'),'correction');
  assert.equal(matchExpressionCue('我不是在开玩笑'),'');
  assert.equal(matchExpressionCue('开玩笑的。'),'banter');
  assert.equal(matchExpressionFeedback('对，就是这个意思。'),'positive');
  assert.equal(matchExpressionFeedback('对，别人刚刚说这次接得好'),'');
  assert.equal(matchExpressionFeedback('还是说错了！'),'negative');
  assert.equal(feedback({replyId:'failed-send',feedbackId:'no-proof'}).changed,false);
  assert.equal(selectExpressionTrial(paths.dir,role,{...scope,triggerId:'trigger-1'},now)?.phase,'trial');
  assert.equal(fs.existsSync(path.join(paths.dir,'role-growth.sqlite')),false);
  assert.equal(receipt('trigger-1','reply-1'),true);
  assert.equal(receipt('trigger-1','reply-2'),false);
  assert.equal(receipt('trigger-2','reply-1'),false);
  assert.equal(selectExpressionTrial(paths.dir,role,{...scope,triggerId:'trigger-1'},now),null);
  assert.equal(feedback({replyId:'reply-1',feedbackId:'other-scene',scene:'group:5'}).changed,false);
  assert.equal(feedback({replyId:'reply-1',feedbackId:'other-peer',peer:'9'}).changed,false);
  assert.equal(feedback({replyId:'reply-1',feedbackId:'late',at:now+49*3600000}).changed,false);
  assert.deepEqual(feedback({replyId:'reply-1',feedbackId:'feedback-1'}),{changed:true});
  assert.deepEqual(feedback({replyId:'reply-1',feedbackId:'feedback-1'}),{changed:false});
  assert.match(cmd('list'),/没有待处理/);
  assert.equal(receipt('trigger-2','reply-2'),true);
  assert.equal(feedback({replyId:'reply-2',feedbackId:'feedback-1'}).changed,false);
  const {proposal} = feedback({replyId:'reply-2',feedbackId:'feedback-2'});
  assert.equal(proposal.status,'pending');
  assert.equal(selectExpressionTrial(paths.dir,role,{...scope,triggerId:'before-approval'},now),null);
  assert.equal(project(),'');
  assert.throws(()=>cmd('apply '+proposal.id),/批准/);
  const preview = cmd('preview '+proposal.id);
  assert.match(preview,/两条不同回合的当事人引用确认/);
  assert.doesNotMatch(preview,/trigger-1|reply-1|feedback-1/);
  cmd('approve '+proposal.id+' '+preview.split(' ').at(-1));
  cmd('apply '+proposal.id);
  assert.match(project(),/接住纠正/);
  assert.equal(growthBlock(paths.dir,'pet'),'');
  assert.equal(growthBlock(paths.dir,scope.scene),'');
  assert.equal(project({peer:'9'}),'');
  assert.equal(project({cue:'banter'}),'');
  assert.match(project({active:{...role,epoch:role.epoch+1}}),/接住纠正/);
  const applied = selectExpressionTrial(paths.dir,role,{...scope,triggerId:'trigger-3'},now);
  assert.equal(applied?.phase,'applied');
  assert.equal(applied.cue,'correction');
  assert.equal(applied.text,'');
  assert.equal(receipt('trigger-3','reply-3'),true);
  assert.deepEqual(feedback({replyId:'reply-3',feedbackId:'correction-3',verdict:'negative'}),{changed:true,stopped:true});
  assert.equal(project(),'');
  assert.match(cmd('verify '+proposal.id),/^reverted /);
  assert.equal(selectExpressionTrial(paths.dir,role,{...scope,triggerId:'trigger-4'},now+8*86400000),null);
});

test('a template upgrade keeps the words tried and approved, and cannot change the delivery evidence', async t=>{
  const {paths,role,cmd}=fixture(t);
  const now=Date.now();
  const historical='先复述对方刚纠正的称谓，等待确认再回复。';
  const oldUrl=new URL('../src/role-growth.js?historical-expression-template',import.meta.url).href;
  // Isolate an old release of the wording while using the actual role-growth APIs and database.
  const hookSource=`
    export async function load(url, context, next) {
      const result=await next(url,context);
      if (url!==${JSON.stringify(oldUrl)}) return result;
      const source=Buffer.from(result.source).toString('utf8');
      const template=/\\['correction', '[^'\\r\\n]*'\\]/u;
      if (!template.test(source)) throw Error('Historical template fixture could not locate its correction rule');
      return {...result,source:source.replace(template,${JSON.stringify(`['correction', ${JSON.stringify(historical)}]`)})};
    }
  `;
  register('data:text/javascript,'+encodeURIComponent(hookSource),import.meta.url);
  const older=await import(oldUrl);
  const scope={scene:'group:4',peer:'8',cue:'correction'};
  const pick=(library,triggerId,subject=scope)=>library.selectExpressionTrial(paths.dir,role,{...subject,triggerId},now);
  const send=(library,n,version,subject=scope)=>library.recordExpressionDelivery(paths.dir,role,
    {...subject,triggerId:'upgrade-trigger-'+n,replyId:'upgrade-reply-'+n,version},now);
  const note=(library,n,feedbackId,verdict='positive',subject=scope)=>library.recordExpressionFeedback(paths.dir,role,
    {...subject,replyId:'upgrade-reply-'+n,feedbackId,verdict},now);
  const current={selectExpressionTrial,recordExpressionDelivery,recordExpressionFeedback};

  const oldTrial=pick(older,'upgrade-trigger-1');
  const newTrial=pick(current,'upgrade-trigger-1');
  assert.equal(oldTrial?.text,historical);
  assert.notEqual(oldTrial.text,newTrial.text);
  assert.equal(send(older,1,oldTrial.version),true);
  assert.deepEqual(note(older,1,'upgrade-confirm-old'),{changed:true});

  const continued=pick(current,'upgrade-trigger-2');
  assert.equal(continued?.text,historical);
  assert.ok(oldTrial.version && newTrial.version);
  assert.notEqual(oldTrial.version,newTrial.version);
  assert.equal(continued.version,oldTrial.version);
  assert.equal(send(current,2,newTrial.version),false);
  assert.deepEqual(note(current,2,'upgrade-confirm-wrong'),{changed:false});
  assert.equal(send(current,2,continued.version),true);
  assert.deepEqual(note(current,2,'upgrade-confirm-other','positive',{...scope,peer:'9'}),{changed:false});
  const {proposal}=note(current,2,'upgrade-confirm-correct');
  assert.equal(proposal.status,'pending');

  const preview=cmd('preview '+proposal.id,{now});
  assert.ok(preview.includes(historical));
  assert.ok(!preview.includes(newTrial.text));
  assert.doesNotMatch(preview,/upgrade-(trigger|reply|confirm)/u);
  cmd('approve '+proposal.id+' '+preview.split(' ').at(-1),{now});
  cmd('apply '+proposal.id,{now});
  assert.ok(cmd('verify '+proposal.id,{now}).includes(historical));
  assert.equal(growthBlock(paths.dir,scope.scene,{role,...scope}),`【已确认的习惯与观察】\n· ${historical}`);
  assert.equal(growthBlock(paths.dir,'group:5',{role,...scope}),'');
  assert.equal(growthBlock(paths.dir,scope.scene,{role,...scope,peer:'9'}),'');
  assert.equal(growthBlock(paths.dir,scope.scene,{role,...scope,cue:'banter'}),'');
  assert.equal(growthBlock(paths.dir,'bili'),'');
  assert.equal(growthBlock(paths.dir,'pet'),'');

  const approved=pick(current,'upgrade-trigger-3');
  assert.equal(approved?.phase,'applied');
  assert.equal(send(current,3,approved.version),true);
  assert.deepEqual(note(current,3,'upgrade-stop','negative'),{changed:true,stopped:true});
  assert.match(cmd('verify '+proposal.id,{now}),/^reverted /u);
  assert.equal(growthBlock(paths.dir,scope.scene,{role,...scope}),'');
  assert.equal(pick(older,'upgrade-trigger-4'),null);
  assert.equal(pick(current,'upgrade-trigger-4'),null);

  const priorScope={...scope,peer:'10'};
  assert.equal(send(older,4,oldTrial.version,priorScope),true);
  assert.equal(send(older,5,oldTrial.version,priorScope),true);
  assert.deepEqual(note(older,4,'prior-release-first','positive',priorScope),{changed:true});
  const {proposal:alreadyApproved}=note(older,5,'prior-release-second','positive',priorScope);
  let oldMessage=0;
  const oldCmd=command=>older.ownerGrowthCommand({dir:paths.dir,role,owner:'7',sender:'7',key:'private:7',
    message:'prior-release-'+(++oldMessage),command:'/growth '+command,resolveEvidence:()=>[],now});
  const oldPreview=oldCmd('preview '+alreadyApproved.id);
  assert.ok(oldPreview.includes(historical));
  oldCmd('approve '+alreadyApproved.id+' '+oldPreview.split(' ').at(-1));
  oldCmd('apply '+alreadyApproved.id);
  assert.equal(growthBlock(paths.dir,scope.scene,{role,...priorScope}),`【已确认的习惯与观察】\n· ${historical}`);
});

test('an unpinned legacy approval waits for a new cohort without reusing its votes or quota', t=>{
  const {paths,role,cmd}=fixture(t);
  const now=Date.now();
  const scope={scene:'group:4',peer:'8',cue:'correction'};
  const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const base=hash(fs.readFileSync(path.join(role.dir,'persona.md'),'utf8'));
  const trial=hash([role.id,role.epoch,base,scope.scene,scope.peer,scope.cue]);
  const legacyText='先复述对方刚纠正的称谓，等待确认再回复。';
  const votes=[
    {trigger:'legacy-trigger',reply:'legacy-reply',sent:now-1600,positive:'legacy-feedback',positive_at:now-1100},
    {trigger:'legacy-second-trigger',reply:'legacy-second-reply',sent:now-1500,positive:'legacy-second-feedback',positive_at:now-1000},
  ];
  const refs=votes.map(({trigger,reply,positive})=>'expression:'+hash([trigger,reply,positive])).sort();
  const proposalScope='expression:'+trial;
  const oldProposal=hash([role.id,role.epoch,base,proposalScope,scope.scene,legacyText,refs]).slice(0,16);
  const db=new DatabaseSync(path.join(paths.dir,'role-growth.sqlite'));
  try {
    db.exec(`PRAGMA application_id=0x53434752; PRAGMA user_version=1;
      CREATE TABLE proposals(id TEXT PRIMARY KEY,role TEXT,epoch INTEGER,scope TEXT,scene TEXT,text TEXT,refs TEXT,
        base TEXT,status TEXT,nonce TEXT,expires INTEGER,created INTEGER);
      CREATE TABLE expression_trials(id TEXT PRIMARY KEY,role TEXT NOT NULL,epoch INTEGER NOT NULL,base TEXT NOT NULL,
        scene TEXT NOT NULL,peer TEXT NOT NULL,cue TEXT NOT NULL,created INTEGER NOT NULL,stopped INTEGER,proposal TEXT UNIQUE);
      CREATE TABLE expression_deliveries(trial TEXT NOT NULL,trigger TEXT NOT NULL,reply TEXT NOT NULL,sent INTEGER NOT NULL,
        positive TEXT,positive_at INTEGER,negative TEXT,negative_at INTEGER,PRIMARY KEY(trial,reply),UNIQUE(trial,trigger));`);
    db.prepare('INSERT INTO expression_trials VALUES(?,?,?,?,?,?,?,?,NULL,?)')
      .run(trial,role.id,role.epoch,base,scope.scene,scope.peer,scope.cue,now-2000,oldProposal);
    const insert=db.prepare('INSERT INTO expression_deliveries VALUES(?,?,?,?,?,?,NULL,NULL)');
    for (const {trigger,reply,sent,positive,positive_at} of votes) insert.run(trial,trigger,reply,sent,positive,positive_at);
    insert.run(trial,'legacy-extra-trigger','legacy-extra-reply',now-1200,null,null);
    for (let n=1;n<=9;n++) insert.run(trial,'legacy-quota-trigger-'+n,'legacy-quota-reply-'+n,now-1300,null,null);
    db.prepare('INSERT INTO proposals VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(oldProposal,role.id,role.epoch,proposalScope,
      scope.scene,legacyText,JSON.stringify(refs),base,'approved',hash(['7',refs,votes]),now+60_000,now-900);
  } finally { db.close(); }

  const select=triggerId=>selectExpressionTrial(paths.dir,role,{...scope,triggerId},now);
  const receipt=(triggerId,replyId,version)=>recordExpressionDelivery(paths.dir,role,{...scope,triggerId,replyId,version},now);
  const feedback=(replyId,feedbackId)=>recordExpressionFeedback(paths.dir,role,
    {...scope,replyId,feedbackId,verdict:'positive'},now);
  assert.match(cmd('verify '+oldProposal,{now}),/^inactive-evidence /u);
  assert.throws(()=>cmd('preview '+oldProposal,{now}),/重新取证/u);
  assert.throws(()=>cmd('apply '+oldProposal,{now}),/重新取证/u);
  assert.equal(select('legacy-trigger'),null);
  const fresh=select('new-trigger-1');
  assert.equal(fresh?.phase,'trial');
  assert.deepEqual(feedback('legacy-extra-reply','late-legacy-feedback'),{changed:false});
  assert.ok(fresh.version);
  assert.equal(receipt('new-trigger-1','legacy-reply',fresh.version),false);
  assert.equal(receipt('new-trigger-1','new-reply-1',fresh.version),true);
  assert.match(cmd('verify '+oldProposal,{now}),/^expired /u);
  assert.throws(()=>cmd('apply '+oldProposal,{now}),/依据已失效/u);
  assert.equal(growthBlock(paths.dir,scope.scene,{role,...scope}),'');
  assert.deepEqual(feedback('new-reply-1','legacy-feedback'),{changed:false});
  assert.deepEqual(feedback('new-reply-1','new-feedback-1'),{changed:true});
  assert.match(cmd('list',{now}),/没有待处理/u);
  assert.equal(receipt('new-trigger-2','new-reply-2',fresh.version),true);
  const {proposal}=feedback('new-reply-2','new-feedback-2');
  assert.equal(proposal.status,'pending');
  const preview=cmd('preview '+proposal.id,{now});
  assert.ok(preview.includes(fresh.text));
  assert.doesNotMatch(preview,/(?:legacy|new)-(?:trigger|reply|feedback)/u);
});

test('applied local habits survive actual role switches while new feedback and approval stay in the active epoch', async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'surf-growth-switch-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const previousHome=process.env.DSH_HOME;
  let characters;
  try {
    process.env.DSH_HOME=home;
    characters=await import('../src/character-persona.js?growth-role-switch-fixture');
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME=previousHome;
  }
  const {createCharacter,switchCharacter,readCurrentCharacter}=characters;
  const persona='# 同一份底稿';
  createCharacter({id:'fixture-a',name:'角色甲',personaText:persona});
  createCharacter({id:'fixture-b',name:'角色乙',personaText:persona});
  switchCharacter('fixture-a');
  const original=readCurrentCharacter();
  const now=Date.now();
  const dir=role=>path.join(role.dir,'memory');
  const correction={scene:'group:4',peer:'8',cue:'correction'};
  const banter={...correction,cue:'banter'};
  const pending={...correction,peer:'9'};
  const stopped={...correction,peer:'10'};
  const receipt=(role,scope,triggerId,replyId)=>recordExpressionDelivery(dir(role),role,{...scope,triggerId,replyId},now);
  const feedback=(role,scope,replyId,feedbackId,verdict='positive')=>
    recordExpressionFeedback(dir(role),role,{...scope,replyId,feedbackId,verdict},now);
  const pick=(role,scope,triggerId)=>selectExpressionTrial(dir(role),role,{...scope,triggerId},now);
  const model=(role,scope)=>growthBlock(dir(role),scope.scene,{role,peer:scope.peer,cue:scope.cue});
  let message=0;
  const cmd=(command,role=readCurrentCharacter())=>ownerGrowthCommand({dir:dir(role),role,owner:'7',sender:'7',key:'private:7',
    message:String(++message),command:'/growth '+command,resolveEvidence:()=>[],currentRole:readCurrentCharacter,now});
  const propose=(scope,seed)=>{
    assert.equal(receipt(original,scope,seed+'T1',seed+'R1'),true);
    assert.equal(receipt(original,scope,seed+'T2',seed+'R2'),true);
    assert.equal(feedback(original,scope,seed+'R1',seed+'F1').proposal,undefined);
    return feedback(original,scope,seed+'R2',seed+'F2').proposal.id;
  };
  const approve=id=>cmd('approve '+id+' '+cmd('preview '+id).split(' ').at(-1));
  const first=propose(correction,'C'); approve(first); cmd('apply '+first);
  const second=propose(banter,'B'); approve(second); cmd('apply '+second);
  const unapplied=propose(pending,'P');
  const oldTicket=cmd('preview '+unapplied).split(' ').at(-1);
  assert.equal(receipt(original,stopped,'ST','SR'),true);
  assert.equal(feedback(original,stopped,'SR','SF','negative').stopped,true);

  switchCharacter('fixture-b');
  const other=readCurrentCharacter();
  assert.equal(model(other,correction),'');
  assert.equal(pick(other,correction,'CT1')?.phase,'trial');
  assert.throws(()=>cmd('verify '+first),/找不到/);
  switchCharacter('fixture-a');
  const current=readCurrentCharacter();
  assert.ok(current.epoch>original.epoch);
  assert.match(model(current,correction),/接住纠正/);
  assert.match(model(current,banter),/用一句短话接住/);
  assert.match(cmd('verify '+first),/^applied /);
  assert.equal(pick(current,correction,'new-T')?.phase,'applied');
  assert.equal(pick(current,correction,'CT1'),null);
  assert.equal(receipt(current,correction,'other-T','CR2'),false);
  assert.equal(feedback(current,correction,'CR2','stale-negative','negative').changed,false);
  assert.equal(pick(current,pending,'new-T')?.phase,'trial');
  assert.throws(()=>cmd('approve '+unapplied+' '+oldTicket),/代次/);
  assert.throws(()=>cmd('apply '+unapplied),/代次/);
  assert.equal(pick(current,stopped,'new-T'),null);
  assert.equal(receipt(current,stopped,'new-T','new-R'),false);

  fs.writeFileSync(path.join(current.dir,'persona.md'),'# 改过的底稿');
  assert.equal(model(current,correction),'');
  assert.match(cmd('verify '+first),/^inactive-base-changed /);
  assert.equal(pick(current,correction,'new-T')?.phase,'trial');
  fs.writeFileSync(path.join(current.dir,'persona.md'),persona.trim()+'\n');
  assert.match(model(current,correction),/接住纠正/);
  assert.equal(receipt(current,correction,'new-T','new-R'),true);
  assert.deepEqual(feedback(current,correction,'new-R','new-F'),{changed:false});
  assert.equal(feedback(current,correction,'new-R','new-stop','negative').stopped,true);
  assert.match(cmd('verify '+first),/^reverted /);
  assert.equal(model(current,correction),'');
  assert.match(model(current,banter),/用一句短话接住/);
  cmd('rollback '+second);
  switchCharacter('fixture-b'); switchCharacter('fixture-a');
  const after=readCurrentCharacter();
  assert.equal(model(after,correction),'');
  assert.equal(model(after,banter),'');
  assert.equal(pick(after,correction,'another-T'),null);
  assert.equal(pick(after,banter,'another-T'),null);
});

test('memory maintenance does not resurrect decided desktop feedback across role epochs', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'surf-growth-pet-observation-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const previousHome = process.env.DSH_HOME;
  let characters;
  try {
    process.env.DSH_HOME = home;
    characters = await import('../src/character-persona.js?maintained-pet-feedback-fixture');
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
  }
  const { createCharacter, readCurrentCharacter, switchCharacter } = characters;
  const personaText = '# 共同角色的基础设定';
  createCharacter({ id: 'maintenance-a', name: '角色甲', personaText });
  createCharacter({ id: 'maintenance-b', name: '角色乙', personaText });
  switchCharacter('maintenance-a');
  const original = readCurrentCharacter();
  const paths = resolveMemoryCardPaths(path.join(original.dir, 'memory'));
  let clock = Date.parse('2026-11-24T00:00:00Z');
  let commandId = 0;
  const persisted = () => {
    const db = new DatabaseSync(path.join(paths.dir, 'role-growth.sqlite'), { readOnly: true });
    try { return db.prepare('SELECT id, epoch, status, text, refs FROM proposals').all(); }
    finally { db.close(); }
  };
  function command(text) {
    return ownerGrowthCommand({ dir: paths.dir, role: readCurrentCharacter(), owner: '7', sender: '7', key: 'private:7',
      message: String(++commandId), command: '/growth ' + text, currentRole: readCurrentCharacter,
      resolveEvidence: (refs, scene) => growthEvidence(paths, refs, scene), now: clock });
  }
  function ownerMessage(messageId, text) {
    assert.equal(appendMemoryInboxEvent(paths, {
      platform: 'pet', kind: 'private', conversationKey: 'pet', isOwner: true, sender: '主人', messageId, text, at: clock,
    }), true);
    return fs.readFileSync(paths.inbox, 'utf8').trimEnd().split('\n').at(-1);
  }
  function maintain(inboxLines = []) {
    const { card } = maintainMemoryCard({ paths, inboxLines, now: clock });
    stageObservations(paths, readCurrentCharacter(), card.records);
  }

  maintain([
    ownerMessage('rejected-source', '先别给建议，我想先说清楚今天的感受。'),
    ownerMessage('reverted-source', '平时一句就好，别总反问。'),
    ownerMessage('pending-source', '这个梗看场合，别硬接梗。'),
  ]);
  const first = persisted();
  assert.equal(first.length, 3);
  const fromSource = (source) => first.find(({ refs }) => JSON.parse(refs).includes('pet:' + source));
  const rejected = fromSource('rejected-source');
  const reverted = fromSource('reverted-source');
  const pending = fromSource('pending-source');
  command('reject ' + rejected.id);
  const ticket = command('preview ' + reverted.id).split(' ').at(-1);
  command('approve ' + reverted.id + ' ' + ticket);
  command('apply ' + reverted.id);
  assert.match(growthBlock(paths.dir, 'bili'), /给对方留下接话的空隙/u);
  command('rollback ' + reverted.id);
  const oldTicket = command('preview ' + pending.id).split(' ').at(-1);

  clock += 11 * 60_000;
  switchCharacter('maintenance-b', { now: clock });
  switchCharacter('maintenance-a', { now: clock });
  const current = readCurrentCharacter();
  assert.ok(current.epoch > original.epoch);
  assert.throws(() => command('approve ' + pending.id + ' ' + oldTicket), /代次|重新预览/u);
  maintain();
  maintain();

  const afterSwitch = persisted();
  assert.equal(afterSwitch.find(({ id }) => id === rejected.id).status, 'rejected');
  assert.equal(afterSwitch.find(({ id }) => id === reverted.id).status, 'reverted');
  assert.deepEqual(afterSwitch.filter(({ epoch }) => epoch === current.epoch).map(({ status, refs }) => [status, JSON.parse(refs)]),
    [['pending', ['pet:pending-source']]], 'only the undecided evidence is eligible for a fresh proposal');
  assert.equal(growthBlock(paths.dir, 'bili'), '');

  maintain([ownerMessage('new-source', '这次先听我讲，听完再讨论怎么解决。')]);
  const afterNew = persisted().filter(({ epoch, text }) => epoch === current.epoch && text === rejected.text);
  assert.deepEqual(afterNew.map(({ status, refs }) => [status, JSON.parse(refs)]), [['pending', ['pet:new-source']]],
    'new owner evidence can propose the same habit again');

  // Previous versions could have persisted these duplicates after returning to the role.
  const legacyPending = 'c001e0dca4400001';
  const legacyApproved = 'c001e0dca4400002';
  const db = new DatabaseSync(path.join(paths.dir, 'role-growth.sqlite'));
  try {
    const copy = db.prepare(`INSERT INTO proposals (id,role,epoch,scope,scene,text,refs,base,status,nonce,expires,created)
      SELECT ?, role, ?, scope, scene, text, refs, base, ?, ?, ?, ? FROM proposals WHERE id=?`);
    const refs = JSON.parse(reverted.refs);
    const sources = growthEvidence(paths, refs, 'pet');
    assert.equal(sources.length, refs.length);
    const proof = createHash('sha256').update(JSON.stringify(['7', refs, sources.map(({ text }) => text)])).digest('hex');
    copy.run(legacyPending, current.epoch, 'pending', '', 0, clock, rejected.id);
    copy.run(legacyApproved, current.epoch, 'approved', proof, clock + 60_000, clock, reverted.id);
  } finally { db.close(); }
  const active = command('list');
  assert.ok(!active.includes(legacyPending) && !active.includes(legacyApproved));
  assert.ok(active.includes(afterNew[0].id), 'fresh evidence still appears beside an upgraded ledger');
  assert.match(command('verify ' + legacyPending), /^inactive-evidence-decided /u);
  assert.match(command('verify ' + legacyApproved), /^inactive-evidence-decided /u);
  assert.throws(() => command('preview ' + legacyPending), /相同的来源已有决定/u);
  assert.throws(() => command('apply ' + legacyApproved), /相同的来源已有决定/u);
  assert.equal(growthBlock(paths.dir, 'bili'), '');
});

test('the existing SQLite format works before indexing and a newer historical stop never reveals an older applied row', t=>{
  const {paths,role,cmd}=fixture(t);
  const now=Date.now();
  const scope={scene:'group:4',peer:'8',cue:'correction'};
  for (const n of [1,2]) assert.equal(recordExpressionDelivery(paths.dir,role,{...scope,triggerId:'T'+n,replyId:'R'+n},now),true);
  const feedback=n=>recordExpressionFeedback(paths.dir,role,{...scope,replyId:'R'+n,feedbackId:'F'+n,verdict:'positive'},now);
  feedback(1);
  const {id}=feedback(2).proposal;
  cmd('approve '+id+' '+cmd('preview '+id).split(' ').at(-1));
  cmd('apply '+id);
  const current={...role,epoch:role.epoch+2};
  const model=()=>growthBlock(paths.dir,scope.scene,{role:current,peer:scope.peer,cue:scope.cue});
  const pick=()=>selectExpressionTrial(paths.dir,current,{...scope,triggerId:'fresh-T'},now);
  const db=new DatabaseSync(path.join(paths.dir,'role-growth.sqlite'));
  try {
    db.exec('DROP INDEX expression_trials_decision');
    db.exec('DROP INDEX expression_deliveries_confirmations');
    assert.match(model(),/接住纠正/);
    assert.equal(pick()?.phase,'applied');
    // Older releases could trial the same subject each time the role was activated.
    db.prepare(`INSERT INTO proposals SELECT ?,role,?, ?,scene,text,refs,base,'reverted','',0,created FROM proposals WHERE id=?`)
      .run('legacy-reverted',role.epoch+1,'expression:legacy-trial',id);
    db.prepare(`INSERT INTO expression_trials(id,role,epoch,base,scene,peer,cue,created,stopped,proposal)
      SELECT ?,role,?,base,scene,peer,cue,created,NULL,? FROM expression_trials WHERE proposal=?`)
      .run('legacy-trial',role.epoch+1,'legacy-reverted',id);
    assert.equal(model(),'');
    assert.equal(pick(),null);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version,1);
  } finally { db.close(); }
  assert.match(cmd('verify '+id,{role:current}),/^inactive-superseded /);
  assert.match(cmd('verify legacy-reverted',{role:current}),/^reverted /);
});

test('restricted sources pause trial evidence and existing approvals without deleting the decision', t=>{
  const {paths,role,cmd}=fixture(t);
  const subject={scene:'private:8',peer:'8',cue:'correction'};
  const now=Date.now();
  const restrict=refs=>fs.writeFileSync(paths.json,JSON.stringify({records:[],meta:{restrictedSourceRefs:refs}}));
  const delivered=n=>recordExpressionDelivery(paths.dir,role,{...subject,triggerId:String(10+n),replyId:String(20+n)},now);
  const confirmed=n=>recordExpressionFeedback(paths.dir,role,{...subject,replyId:String(20+n),feedbackId:String(30+n),verdict:'positive'},now);
  const project=(active=role)=>growthBlock(paths.dir,subject.scene,{...subject,role:active});
  assert.equal(delivered(1),true);
  assert.equal(delivered(2),true);
  confirmed(1);
  restrict(['qq:private:8:32']);
  assert.deepEqual(confirmed(2),{changed:false});
  restrict([]);
  const proposal=confirmed(2).proposal.id;
  const ticket=cmd('preview '+ proposal).split(' ').at(-1);
  cmd('approve '+proposal+' '+ticket);
  restrict(['qq:private:8:21']);
  assert.match(cmd('verify '+proposal),/^inactive-evidence /u);
  assert.throws(()=>cmd('apply '+proposal),/两次独立肯定/u);
  restrict([]);
  cmd('apply '+proposal);
  assert.match(project(),/接住纠正/);
  restrict(['qq:private:8:31']);
  const sameRoleNewEpoch={...role,epoch:role.epoch+1};
  assert.equal(project(), '');
  assert.equal(project(sameRoleNewEpoch), '');
  assert.equal(selectExpressionTrial(paths.dir,sameRoleNewEpoch,{...subject,triggerId:'42'},now),null);
  assert.match(cmd('verify '+proposal,{role:sameRoleNewEpoch}),/^inactive-evidence /u);
  restrict(['qq:group:8:31']);
  assert.match(project(sameRoleNewEpoch),/接住纠正/);
  assert.match(cmd('verify '+proposal,{role:sameRoleNewEpoch}),/^applied /u);
  assert.equal(recordExpressionFeedbackWithdrawal(paths.dir,sameRoleNewEpoch,{scene:'group:8',peer:'8',feedbackId:'31'}),false);
  assert.equal(recordExpressionFeedbackWithdrawal(paths.dir,sameRoleNewEpoch,{scene:subject.scene,peer:'8',feedbackId:'31'}),true);
  assert.equal(recordExpressionFeedbackWithdrawal(paths.dir,sameRoleNewEpoch,{scene:subject.scene,peer:'8',feedbackId:'31'}),false);
  restrict([]);
  assert.equal(project(sameRoleNewEpoch),'','role reactivation and a visible card do not restore recalled confirmation');
  assert.match(cmd('verify '+proposal,{role:sameRoleNewEpoch}),/^inactive-evidence /u);
  const reopened=new DatabaseSync(path.join(paths.dir,'role-growth.sqlite'),{readOnly:true});
  try {
    assert.deepEqual({...reopened.prepare('SELECT scene,peer,message FROM expression_feedback_withdrawals').get()},
      {scene:subject.scene,peer:'8',message:'31'});
    assert.equal(reopened.prepare('SELECT status FROM proposals WHERE id=?').get(proposal).status,'applied');
  } finally {reopened.close();}
});

test('natural expiry renews an expression trial without reusing old replies, approvals or feedback', t=>{
  const {paths,role,cmd}=fixture(t);
  const start = Date.now();
  const again = start + 7 * 86400000;
  const subject = {scene:'private:8',peer:'8',cue:'banter'};
  const select = (triggerId, at) => selectExpressionTrial(paths.dir,role,{...subject,triggerId},at);
  const receipt = (triggerId, replyId, at) => recordExpressionDelivery(paths.dir,role,{...subject,triggerId,replyId},at);
  const feedback = (replyId, feedbackId, at) => recordExpressionFeedback(paths.dir,role,{...subject,replyId,feedbackId,verdict:'positive'},at);

  assert.equal(receipt('T1','R1',start),true);
  assert.equal(receipt('T2','R2',start),true);
  assert.equal(feedback('R1','F1',start).proposal,undefined);
  const old = feedback('R2','F2',start).proposal.id;
  const oldPreview = cmd('preview '+old,{now:start});
  cmd('approve '+old+' '+oldPreview.split(' ').at(-1),{now:start});
  assert.match(cmd('verify '+old,{now:again}),/^expired /);
  assert.doesNotMatch(cmd('list',{now:again}),new RegExp(old));
  assert.throws(()=>cmd('apply '+old,{now:again}),/试行已结束/);

  assert.equal(select('T1',again),null);
  assert.equal(receipt('T3','R2',again),false);
  assert.equal(select('T3',again)?.phase,'trial');
  assert.equal(receipt('T3','R3',again),true);
  assert.equal(feedback('R3','F1',again).changed,false);
  assert.equal(feedback('R1','F3',again).changed,false);
  assert.equal(feedback('R3','F3',again).proposal,undefined);
  assert.equal(receipt('T4','R4',again),true);
  const renewed = feedback('R4','F4',again).proposal.id;
  assert.notEqual(renewed,old);
  assert.match(cmd('verify '+old,{now:again}),/^expired /);
  cmd('reject '+renewed,{now:again});
  assert.equal(select('T5',again+8*86400000),null);
});

test('only current active attempts use the expression trial quota', t=>{
  const {paths,role}=fixture(t);
  const start = Date.now();
  const scope = peer => ({scene:'group:4',peer:String(peer),cue:'banter',triggerId:'T'+peer});
  const select = (peer, now) => selectExpressionTrial(paths.dir,role,scope(peer),now);
  const receipt = (peer, now) => recordExpressionDelivery(paths.dir,role,{...scope(peer),replyId:'R'+peer},now);
  for (let peer=1;peer<=64;peer++) assert.equal(receipt(peer,start),true);
  assert.equal(select(65,start),null);
  assert.equal(receipt(65,start),false);
  assert.equal(select(65,start+7*86400000)?.phase,'trial');
  assert.equal(receipt(65,start+7*86400000),true);
});

test('a timely rejection after natural expiry stops an attempt that has not restarted', t=>{
  const {paths,role}=fixture(t);
  const start = Date.now();
  const end = start+7*86400000;
  const subject = {scene:'group:4',peer:'8',cue:'correction'};
  const receipt = (triggerId,replyId,at) => recordExpressionDelivery(paths.dir,role,{...subject,triggerId,replyId},at);
  assert.equal(receipt('T1','R1',start),true);
  assert.equal(receipt('T2','R2',end-60000),true);
  const feedback = (verdict, feedbackId) => recordExpressionFeedback(paths.dir,role,
    {...subject,replyId:'R2',feedbackId,verdict},end+60000);
  assert.equal(feedback('positive','F1').changed,false);
  assert.deepEqual(feedback('negative','F2'),{changed:true,stopped:true});
  assert.equal(selectExpressionTrial(paths.dir,role,{...subject,triggerId:'T3'},end+120000),null);
  assert.equal(receipt('T3','R3',end+120000),false);
});

test('owner management replies hide a different private scene’s observation and exact evidence', t=>{
  const {paths,role,cmd}=fixture(t);
  const scene = 'private:9';
  const original = '甲的私聊原文只可以由原场合读取';
  const candidate = '乙的私聊复述只可以由原场合读取';
  const records = [{sourceId:'qq:private:9:source',conversationKey:scene,text:original,private:true}];
  fs.writeFileSync(paths.json,JSON.stringify({records}));
  const {id} = proposeHabit(paths.dir,role,{scene,text:candidate,refs:[records[0].sourceId]});
  const check = response => {
    assert.doesNotMatch(response,/甲的私聊原文|乙的私聊复述/);
    assert.match(response,/private:9/);
  };
  check(cmd('list'));
  check(cmd('verify '+id));
  const preview = cmd('preview '+id);
  check(preview);
  records[0].text += '（更正）';
  fs.writeFileSync(paths.json,JSON.stringify({records}));
  assert.throws(()=>cmd('approve '+id+' '+preview.split(' ').at(-1)),/重新预览/);
  const ticket = cmd('preview '+id).split(' ').at(-1);
  cmd('approve '+id+' '+ticket);
  check(cmd('apply '+id));
  assert.equal(growthBlock(paths.dir,'private:7'),'');
  assert.match(growthBlock(paths.dir,scene),/乙的私聊复述/);
});

test('archive address supports append, replace, byte offsets, ids and aliases', t=>{
  const {paths}=fixture(t);
  const row=(id,sourceId,text)=>JSON.stringify({id,sourceId,text});
  fs.writeFileSync(paths.fullJsonl,row('一','src:1','很早的中文记录')+'\n'+' '.repeat(5*1024*1024)+'\n');
  assert.equal(findArchivedRecords(paths,new Set(['src:1'])).get('src:1').id,'一');
  fs.appendFileSync(paths.fullJsonl,row('二','src:2','另一段中文')+'\n');
  assert.equal(findArchivedRecords(paths,new Set(['二'])).get('二').text,'另一段中文');
  fs.renameSync(paths.fullJsonl,paths.fullJsonl+'.original');
  fs.writeFileSync(paths.fullJsonl,row('三','fresh','替代的全量档')+'\n');
  const result=findArchivedRecords(paths,new Set(['二','fresh']));
  assert.equal(result.has('二'),false); assert.equal(result.get('fresh').id,'三');
});

test('an old archive record alias cannot bypass a restriction on its source ID',t=>{
  const {paths}=fixture(t);
  const older={id:'archive-alias',sourceId:'shared-source',conversationKey:'group:4',text:'当前版本正文'};
  fs.writeFileSync(paths.fullJsonl,JSON.stringify(older)+'\n');
  assert.equal(growthEvidence(paths,[older.id],'group:4').length,1);
  fs.writeFileSync(paths.json,JSON.stringify({records:[{...older,id:'active-alias',sensitive:true}]}));
  assert.deepEqual(growthEvidence(paths,[older.id,older.sourceId],'group:4'),[]);
  fs.writeFileSync(paths.json,JSON.stringify({records:[],meta:{restrictedSourceRefs:[older.sourceId]}}));
  assert.deepEqual(growthEvidence(paths,[older.id,older.sourceId],'group:4'),[]);
});

test('a cold archive warms outside growth projection while current evidence stays visible',async t=>{
  const {paths,role,cmd}=fixture(t);
  const scene='group:4';
  const old={id:'older',sourceId:'archived:1',conversationKey:scene,text:'这个依据已归档'};
  const active={id:'current',sourceId:'active:1',conversationKey:scene,text:'这个依据仍在卡上'};
  fs.writeFileSync(paths.json,JSON.stringify({records:[old,active]}));
  function apply(source,text) {
    const {id}=proposeHabit(paths.dir,role,{scene,text,refs:[source]});
    const nonce=cmd('preview '+id).match(/[a-f0-9]{16}$/u)[0];
    cmd('approve '+id+' '+nonce);
    cmd('apply '+id);
  }
  apply(old.sourceId,'使用旧依据的观察');
  apply(active.sourceId,'使用当前依据的观察');
  fs.writeFileSync(paths.json,JSON.stringify({records:[active]}));
  const filler=Array.from({length:2200},(_,i)=>JSON.stringify({id:'filler:'+i,text:'x'.repeat(1024)}));
  fs.writeFileSync(paths.fullJsonl,[...filler,JSON.stringify(old),''].join('\n'));
  assert.ok(fs.statSync(paths.fullJsonl).size > 2 * 1024 * 1024);

  const first=growthBlock(paths.dir,scene);
  assert.match(first,/使用当前依据的观察/u);
  assert.doesNotMatch(first,/使用旧依据的观察/u,'a request never builds the cold large index itself');
  const deadline=Date.now()+8_000;
  while (Date.now() < deadline) {
    await new Promise(resolve=>setTimeout(resolve,40));
    const warmed=growthBlock(paths.dir,scene);
    if (warmed.includes('使用旧依据的观察')) {
      assert.match(warmed,/使用当前依据的观察/u);
      return;
    }
  }
  assert.fail('background index must make the old archived source visible again');
});

test('old archived preferences can pair with a live card; keyword recall labels earlier and later declarations',t=>{
  const {paths,role,cmd}=fixture(t);
  const rec=(n,stance)=>({id:'m'+n,sourceId:'qq:group:4:'+n,source:'qq-group',conversationKey:'group:4',evidence:{senderId:'8'},
    text:'我'+stance+'观星',createdAt:'2026-01-0'+n});
  const old=rec(1,'喜欢'), recent=rec(2,'不喜欢');
  fs.writeFileSync(paths.fullJsonl,JSON.stringify(old)+'\n');
  fs.writeFileSync(paths.json,JSON.stringify({records:[recent]}));
  stageObservations(paths,role,[recent]);
  const list=cmd('list'), id=list.split(' ')[0];
  assert.match(list,/group:4.*2 条已登记依据/);
  const preview=cmd('preview '+id);
  assert.match(preview,/2 条已核对的场合来源/);
  cmd('approve '+id+' '+preview.split(' ').at(-1));
  const applied=cmd('apply '+id);
  for (const response of [list,preview,applied,cmd('verify '+id)]) {
    assert.doesNotMatch(response,/观星|2026-01-0[12]/);
  }
  assert.match(growthBlock(paths.dir,'group:4',{observationPeer:'8'}),/2026-01-01.*喜欢观星.*2026-01-02.*不喜欢观星/);
  assert.equal(growthBlock(paths.dir,'group:4',{observationPeer:'9'}),'');
  for (const scene of ['private:7','group:5','pet','bili']) assert.equal(growthBlock(paths.dir,scene),'');
  fs.writeFileSync(paths.fullJsonl,JSON.stringify({...old,localOnly:true})+'\n');
  assert.match(cmd('verify '+id),/^inactive-evidence /,'a local-only archive row without a current card entry still invalidates old growth');
  assert.equal(growthBlock(paths.dir,'group:4',{observationPeer:'8'}),'');
  const stale=proposeHabit(paths.dir,role,{scene:'group:4',text:'依据两次表述形成的旧习惯',refs:[old.sourceId,recent.sourceId]});
  assert.throws(()=>cmd('preview '+stale.id),/来源暂未归档或不可见/u);
  const events=path.join(paths.dir,'events'); fs.mkdirSync(events);
  const rows=[old,recent].map(r=>({id:r.sourceId,key:r.conversationKey,senderId:r.evidence.senderId,sender:'同时期的人',role:'human',text:r.text,at:Date.parse(r.createdAt)}));
  fs.writeFileSync(path.join(events,'2026-01.jsonl'),rows.map(r=>JSON.stringify(r)).join('\n'));
  const hits=createEventRecall({dir:events}).search('观星',{conversationKey:'group:4'});
  assert.match(formatRecallHits(hits),/较早表述/); assert.match(formatRecallHits(hits),/较晚表述/);
});

test('growth proposes the first and last usable statements even when archive boundaries are restricted',t=>{
  const {paths,role,cmd}=fixture(t);
  const scene='group:4';
  const rec=(day,stance,overrides={})=>({id:'row'+day,sourceId:'source'+day,source:'qq-group',conversationKey:scene,
    evidence:{senderId:'8'},text:'我'+stance+'观星',createdAt:'2026-01-0'+day,...overrides});
  const first=rec(1,'不喜欢');
  const local=rec(2,'喜欢',{localOnly:true});
  const allowed=rec(3,'喜欢');
  const live=rec(4,'不再喜欢');
  const former=rec(5,'喜欢');
  const replaced={...former,evidence:{senderId:'9'}};
  const newest=rec(6,'喜欢');
  const card={records:[live,replaced],meta:{restrictedSourceRefs:[first.id],modelExcludedSources:[[newest.sourceId]]}};
  fs.writeFileSync(paths.fullJsonl,[first,local,allowed,former,newest].map(row=>JSON.stringify(row)).join('\n')+'\n');
  fs.writeFileSync(paths.json,JSON.stringify(card));

  stageObservations(paths,role,card.records);
  const id=cmd('list').split(' ')[0];
  const preview=cmd('preview '+id);
  cmd('approve '+id+' '+preview.split(' ').at(-1));
  cmd('apply '+id);
  const projected=growthBlock(paths.dir,scene,{observationPeer:'8'});
  assert.match(projected,/2026-01-03.*喜欢观星.*2026-01-04.*不再喜欢观星/u);
  assert.doesNotMatch(projected,/2026-01-0[1256]/u);
  assert.equal(growthBlock(paths.dir,scene,{observationPeer:'9'}),'');
  for (const other of ['pet','bili','group:5']) assert.equal(growthBlock(paths.dir,other),'');

  card.meta.modelExcludedSources.push([allowed.sourceId]);
  fs.writeFileSync(paths.json,JSON.stringify(card));
  stageObservations(paths,role,card.records);
  assert.match(cmd('verify '+id),/^inactive-evidence /);
  assert.equal(growthBlock(paths.dir,scene,{observationPeer:'8'}),'');
  assert.equal(cmd('list').split('\n').length,1,'restricted boundaries cannot seed a replacement proposal');
});

test('a stopped owner source cannot stage a new shared communication habit',t=>{
  const {paths,role,cmd}=fixture(t);
  const row={id:'row1',sourceId:'source1',source:'qq-owner',conversationKey:'private:7',text:'先听我说'};
  const card={records:[row],meta:{modelExcludedSources:[[row.sourceId]]}};
  fs.writeFileSync(paths.json,JSON.stringify(card));
  stageObservations(paths,role,[row]);
  assert.match(cmd('list'),/^没有待处理/u);
  card.meta.modelExcludedSources=[];
  fs.writeFileSync(paths.json,JSON.stringify(card));
  stageObservations(paths,role,[row]);
  const id=cmd('list').split(' ')[0], preview=cmd('preview '+id);
  cmd('approve '+id+' '+preview.split(' ').at(-1));
  cmd('apply '+id);
  for (const channel of ['private:7','pet','bili']) assert.match(growthBlock(paths.dir,channel),/等对方愿意时再给建议/u);
});

test('receipt, exact reused source and owner verification have distinct effects; retries, private data and ambiguous matches do not earn extra credit', t=>{
  const {paths}=fixture(t);
  const scene='group:4';
  const rec={id:'r1',sourceId:'source1',source:'qq-owner',conversationKey:scene,
    text:'上次共同约定要先数一数屋檐上的瓦片',botReply:'旧卡靠时间猜测的另一条答复没有真实关联'};
  const other={...rec,id:'r2',sourceId:'source2',conversationKey:'group:5'};
  fs.writeFileSync(paths.json,JSON.stringify({records:[rec,other]}));
  const tracker=createMemoryUseTracker(paths);
  tracker.accepted(scene,'a','不含原文的候选'); tracker.sent(scene,'a',rec.text);
  tracker.accepted(scene,'old',JSON.stringify({记录者或说话人:'角色',内容:rec.botReply,来源:rec.sourceId}));
  tracker.sent(scene,'old',rec.botReply);
  assert.equal(applyRecallFeedback(paths.dir,[rec]),false);
  tracker.accepted(scene,'a','【记忆卡】\n- 2026-01-01 [清楚] '+rec.text); tracker.accepted(scene,'a',rec.text);
  tracker.sent(scene,'b',rec.text); tracker.sent('group:5','a',rec.text);
  tracker.sent(scene,'a','不是逐字引用'); tracker.sent(scene,'a',rec.text); tracker.sent(scene,'a',rec.text);
  tracker.offer(scene,'c',[rec,{...rec,id:'r3',sourceId:'source3'}]); tracker.sent(scene,'c',rec.text);
  applyRecallFeedback(paths.dir,[rec,other]); assert.deepEqual(rec.useCounts,{quoted:1,retrieved:2}); assert.equal(other.useCounts,undefined);
  const old={importance:43,tags:[],createdAt:'2020-01-01',lastSeenAt:'2020-04-01',recallCount:0};
  assert.notEqual(targetClarity({...old,useCounts:{verified:2}},{forgetAfterDays:60},Date.parse('2020-04-01')),targetClarity(old,{forgetAfterDays:60},Date.parse('2020-04-01')));
});

test('inbox and monthly shard retain admission reason and visibility; old unlabelled records stay explicitly unknown',t=>{
  const {paths}=fixture(t);
  appendMemoryInboxEvent(paths,{conversationKey:'group:4',kind:'group',quoteSelf:true,messageId:'12',audience:'group-only',text:'这是一条有引用关系的消息'});
  const raw=JSON.parse(fs.readFileSync(paths.inbox,'utf8'));
  assert.equal(raw.reason,'quoted-reply');
  const other={...raw,messageId:'13'}; delete other.reason;
  const {card}=maintainMemoryCard({paths,inboxLines:[JSON.stringify(raw),JSON.stringify(other)]});
  assert.equal(card.records.find(r=>r.evidence?.messageId==='12').evidence.reason,'quoted-reply');
  const file=fs.readdirSync(path.join(paths.dir,'events')).find(n=>n.endsWith('.jsonl'));
  const events=fs.readFileSync(path.join(paths.dir,'events',file),'utf8').trim().split('\n').map(l=>JSON.parse(l));
  assert.deepEqual(events.map(e=>[e.reason,e.audience]),[['quoted-reply','group-only'],['legacy-unspecified','group-only']]);
});

test('real bridge only accepts a live owner private administrative message and projects its confirmed text on QQ',async t=>{
  const h=await bridgeHarness({character:{id:'demo',epoch:2,persona:'# 演示'}});
  t.after(()=>h.close());
  let seq=0;
  async function inbound(text,kind='private',id='123',sender=id) {
    const event={user_id:sender,self_id:'99',message_id:String(++seq),message:[{type:'text',data:{text}}]};
    await h.handleIncoming(kind,id,event,h.cfg);
    return h.calls.sent.at(-1)?.text;
  }
  await inbound('/growth propose shared 一句话说清楚','group','456','123');
  assert.equal(h.calls.sent.length,0);
  const find=await inbound('/growth propose shared 一句话说清楚');
  const id=String(find).match(/提案 (\w+)/)[1];
  const preview=String(await inbound('/growth preview '+id));
  await inbound('/growth approve '+id+' '+preview.split(' ').at(-1));
  await inbound('/growth apply '+id);
  assert.match(h.buildWakePromptV2('group:456','bootstrap'),/一句话说清楚/);
  await inbound('/growth rollback '+id);
  assert.doesNotMatch(h.buildWakePromptV2('group:456','bootstrap'),/一句话说清楚/);
});

test('agent selfNote enters the pending queue through the actual HTTP tool, and admin notes stay protected',async t=>{
  const h=await bridgeHarness({character:{id:'test',epoch:1}});
  t.after(()=>h.close());
  const role=h.character;
  const scene='group:456';
  h.setMode('reserved2');
  assert.equal((await h.deliverPrompt(scene,'',{wakeReason:'bootstrap',silent:true})).ok,true);
  const session=h.state.sessions[scene];
  assert.ok(session);
  const token=h.getSocialV2State(scene).agentToken;
  h.alignTurnTriggerStart(session,scene);
  h.activeTurnTriggers.set(session,{trigger:{messageId:'16'},updatedAt:Date.now()});
  const server=h.startConsoleServer();
  if (!server.listening) await new Promise((resolve,reject)=>{server.once('listening',resolve); server.once('error',reject);});
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const post=(route,body)=>new Promise((resolve,reject)=>{
    const req=http.request({hostname:'127.0.0.1',port:server.address().port,path:'/api/socialV2/'+route,agent:false,
      method:'POST',headers:{'content-type':'application/json','x-console-token':'fixture-console-token','x-agent-call':'1','x-agent-token':token}},
    res=>{let raw=''; res.setEncoding('utf8'); res.on('data',chunk=>{raw+=chunk}); res.on('end',()=>resolve({status:res.statusCode,data:JSON.parse(raw)}));});
    req.on('error',reject); req.end(JSON.stringify(body));
  });
  const note={key:scene,category:'selfNote',content:'先听听对方的意思'};
  assert.equal((await post('memory-append',note)).status,409);
  h.alignTurnTriggerEnd(session);
  h.appendSocialV2Message(scene,'群友','这句话怎么理解','这句话怎么理解',false,false,'17',[],'8');
  const wakeSeq=h.getSocialV2State(scene).lastUnreadSeq;
  assert.equal((await h.deliverPrompt(scene,'',{wakeReason:'question',wakeSeq,silent:true})).ok,true);
  assert.equal(h.state.sessions[scene],session);
  h.alignTurnTriggerStart(session,scene);
  assert.equal(h.activeTurnTriggers.get(session)?.offeredQqInput?.accepted,true);
  const response=await post('memory-append',note);
  assert.equal(response.status,200,JSON.stringify(response.data)); assert.equal(response.data.proposal.status,'pending');
  assert.equal(growthBlock(path.join(role.dir,'memory'),scene),'');
  assert.equal(fs.existsSync(path.join(role.dir,'memory','self-notes.json')),false);
  assert.equal((await post('self-notes',{text:'绕过候选审批'})).status,403);
  assert.equal((await post('style-notes',{text:'绕过候选审批'})).status,403);
  assert.equal((await post('memory-append',{key:scene,category:'rule',content:'改全场规矩',extra:{scope:'global'}})).status,403);
  assert.equal((await post('memory-append',{key:scene,category:'rule',content:'本场约定',extra:{scope:'here'}})).status,200);
});
