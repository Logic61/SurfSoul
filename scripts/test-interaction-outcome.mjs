import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createInteractionOutcome} from '../src/interaction-outcome.js';
import {createPresendReviewer} from '../src/presend-review.js';
import {reviewArm} from '../src/review-policy.js';
import {normalizeSlangEntry,rankScopedSlang,buildResearchPrompt,saveSlang} from '../src/slang-learner.js';
import {bridgeHarness} from './audit-bridge-harness.mjs';
import {summarizeOutcomes} from './report-interaction-outcomes.mjs';

const group='group:321', body='这一锅星星炖成了粥', term='星星';
function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'surf-outcome-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  let clock=1800000000000;
  const options={dir,now:()=>clock};
  const store=createInteractionOutcome(options);
  return {store,dir,options,at:()=>clock,advance(ms){clock+=ms;}};
}

test('receipts survive restarts and only distinct in-scope human evidence affects a term',t=>{
  const {store:s,options,advance,at}=fixture(t);
  const sent={key:group,turnId:'sid/7',text:body,terms:[term],messageId:'o1'};
  assert.equal(s.sent({...sent,messageId:null}),false);
  assert.ok(s.sent(sent));
  assert.equal(createInteractionOutcome(options).sent(sent),false);
  const recent=[{messageId:'o1',plain:body,isSelf:true,time:at()}];
  advance(8000);
  const reply={key:group,userId:'human-private-id',messageId:'r1',text:body+'！',terms:[term],recent};
  s.incoming({...reply,key:'group:322'});
  s.incoming({...reply,messageId:'else',replyToMessageId:'other'});
  s.incoming({...reply,messageId:'ambiguous',recent:[...recent,{...recent[0],messageId:'human',isSelf:false}]});
  s.incoming({...reply,messageId:'addressed',otherTarget:true});
  assert.ok(s.incoming(reply));
  assert.equal(s.incoming(reply),false);
  const origin=s.originReference({key:group,userId:reply.userId,messageId:'r1'});
  assert.match(origin.actor,/^[a-f0-9]{32}$/);
  assert.equal(s.originReference({key:group,userId:'different',messageId:'r1'}),null);
  s.incoming({...reply,messageId:'correct',owner:true,text:'别这么说',replyToMessageId:'o1'});
  s.incoming({...reply,messageId:'unverified',owner:false,text:'别这么说',replyToMessageId:'o1'});
  advance(610000);
  s.incoming({...reply,messageId:'late',replyToMessageId:'o1'});
  const events=s.events({key:group});
  const reactions=events.filter(r=>r.kind==='reaction');
  assert.equal(reactions.length,3);
  assert.equal(reactions.filter(r=>r.ownerCorrection).length,1);
  assert.ok(reactions.some(r=>r.topicContinuity==='lexical-overlap'));
  assert.ok(reactions.some(r=>r.basis==='echo' && r.echo && r.latencyMs===8000));
  assert.deepEqual(reactions.map(r=>r.turnId),['sid/7','sid/7','sid/7']);
  assert.equal(s.events({key:'group:322'}).filter(r=>r.kind==='reaction').length,0);
  assert.ok(reactions.some(row=>row.termHits.length===1));
  assert.deepEqual(s.profile(group,[term]).weights.get(term),{hits:0,misses:0,weight:0});
  assert.doesNotMatch(JSON.stringify(events),/炖成了|别这么说|星星|human-private-id|group:321/);
});

test('silence, later re-asking, and platform moderation have distinct evidence',t=>{
  const {store:s,advance}=fixture(t);
  s.silence({key:group,turnId:'s/8',anchorId:'a2',actorId:'u',direct:true});
  advance(2000);
  const ask={key:group,userId:'u',text:'怎么不回我',direct:true};
  s.incoming({...ask,userId:'someone',messageId:'r1'});
  s.incoming({...ask,replyToMessageId:'another',messageId:'r2'});
  s.incoming({...ask,messageId:'r3'});
  s.sent({key:group,turnId:'s/9',messageId:'p1',text:'听到了'});
  assert.equal(s.silence({key:group,turnId:'s/9'}),false);
  s.incoming({...ask,messageId:'r4'});
  assert.ok(s.moderation({key:group,messageId:'p1',notice:'recalled'}));
  assert.equal(s.moderation({key:'group:666',messageId:'p1',notice:'recalled'}),false);
  assert.ok(s.moderation({key:group,noticeId:'n20',notice:'muted'}));
  const events=s.events({key:group});
  assert.equal(events.filter(e=>e.kind==='missed-reply-candidate').length,1);
  assert.equal(events.find(e=>e.kind==='silence').assessment,'unknown');
  assert.equal(events.find(e=>e.notice==='muted').turnId,'');
  assert.equal(events.find(e=>e.notice==='recalled').turnId,'s/9');
  s.silence({key:group,anchorId:'skip-id',actorId:'u',cause:'no-trigger'});
  assert.equal(s.events({key:group}).find(r=>r.cause==='no-trigger').assessment,'unknown');
});

test('Bilibili only learns direct proven platform replies across days and keeps unrelated traffic out',t=>{
  const {options,advance,at}=fixture(t);
  const bili=createInteractionOutcome({...options,channel:'bili'});
  assert.equal(bili.sent({key:'post',messageId:'p1',receipt:'pet-history'}),false);
  assert.ok(bili.sent({key:'post',turnId:'b/7',messageId:'p1',receipt:'bili-api'}));
  assert.deepEqual(createInteractionOutcome({...options,channel:'qq'}).events(),[]);
  advance(2*86400000);
  const reply={key:'post',messageId:'r',userId:'u',replyToMessageId:'p1',knownTargetOnly:true,at:at()};
  assert.equal(bili.incoming({...reply,key:'other'}),false);
  assert.equal(bili.incoming({...reply,replyToMessageId:'unknown'}),false);
  assert.ok(bili.incoming(reply));
  advance(86400001);
  assert.equal(bili.incoming({...reply,messageId:'late',at:at()}),false);
  assert.equal(bili.events().length,3);
  assert.equal(bili.events().find(r=>r.kind==='sent').receipt,'bili-api');
  assert.equal(summarizeOutcomes(bili.events()).counts.sample,1);
});

test('Bilibili lexical feedback requires exact sent text and ignores reply mentions and emote labels',t=>{
  const {options,advance,at}=fixture(t);
  const bili=createInteractionOutcome({...options,channel:'bili'});
  const key='1/570', target='先说清假设再谈结果', emote='[25年度表情包_一][25年度表情包_猫]';
  const mention='回复 @港口边听风的人：';
  assert.ok(bili.sent({key,messageId:'110',text:target,receipt:'bili-api'}));
  assert.ok(bili.sent({key,messageId:'120',text:emote,receipt:'bili-api'}));
  assert.ok(bili.sent({key,messageId:'130',text:mention+'雨还在下',receipt:'bili-api'}));
  advance(8000);
  const reply=(id,replyToMessageId,text,quotedTargetText,overrides={})=>bili.incoming({
    key,userId:'21',messageId:id,replyToMessageId,text,quotedTargetText,knownTargetOnly:true,at:at(),...overrides});
  assert.ok(reply('211','110',target+'，但我不同意结论',target));
  assert.ok(reply('212','110',target+'，这个还要核实',target.slice(0,-1)+'…'));
  assert.ok(reply('213','110',target+'，请把例子给我',undefined));
  assert.ok(reply('214','110','这个结论我得再核对',mention+target));
  assert.ok(reply('221','120',emote,emote));
  assert.ok(reply('231','130',mention+'外面风大',mention+'雨还在下'));
  assert.ok(reply('251','110','这样回就好',target));
  assert.ok(reply('252','110','这样回就好',target.slice(0,-1)+'…'));
  assert.ok(reply('253','110','这样回就好[doge]',target));
  assert.equal(reply('241','999',target,target),false);
  assert.equal(reply('242','110',target,target,{key:'1/571'}),false);
  assert.equal(reply('211','110',target,target),false);

  const events=bili.events({key});
  const reactions=events.filter(row=>row.kind==='reaction');
  assert.equal(reactions.length,9);
  assert.equal(reactions.filter(row=>row.verifiedQuoteText).length,6);
  assert.equal(reactions.filter(row=>row.echo && row.topicContinuity==='lexical-overlap').length,1);
  assert.equal(reactions.filter(row=>row.ownerCorrection || row.termHits.length).length,0);
  assert.equal(summarizeOutcomes(events).arms.unassigned.verifiedQuoteText,6);
  assert.equal(summarizeOutcomes(events).arms.unassigned.explicitPositive,1);
  assert.equal(summarizeOutcomes(events).arms.unassigned.termEndorsements,0);
  assert.doesNotMatch(JSON.stringify(events),/先说清|不同意结论|年度表情包|港口边听风的人/u);
});

test('corruption keeps original file intact and never turns unavailable facts into successful events',t=>{
  const {dir,options}=fixture(t), file=path.join(dir,'interaction-outcome.sqlite');
  fs.writeFileSync(file,'unreadable-original');
  const s=createInteractionOutcome(options);
  assert.equal(s.sent({key:group,messageId:'x'}),false);
  assert.deepEqual(s.events(),[]);
  assert.equal(fs.readFileSync(file,'utf8'),'unreadable-original');
});

test('a full confirmed slang bank rejects a write without evicting an approved definition',t=>{
  const {dir}=fixture(t), file=path.join(dir,'slang.json');
  const entries=['甲','乙','丙'].map(content=>({status:'confirmed',source:'manual',content,meaning:'已确认'}));
  saveSlang(file,entries.slice(0,2),{max:2});
  const original=fs.readFileSync(file,'utf8');
  assert.throws(()=>saveSlang(file,entries,{max:2}),/已确认/);
  assert.equal(fs.readFileSync(file,'utf8'),original);
});

test('scope, register, aging, and explicit corrections govern eligible confirmed slang',t=>{
  const {store:s,at,advance}=fixture(t);
  const batch=[
    {content:'圈里典',meaning:'A群语义',evidence:[{key:group}],register:'teasing'},
    {content:'隔壁典',meaning:'B群语义',evidence:[{key:'group:666'}]},
    {content:'混杂典',meaning:'来源混合',evidence:[{key:group},{key:'group:666'}]},
    {content:'通用词',meaning:'手工通用',source:'manual'},
    {content:'陈年梗',meaning:'过时',count:3,updatedAt:'2001-01-01',scope:group},
  ].map(row=>normalizeSlangEntry({status:'confirmed',updatedAt:new Date(at()).toISOString(),...row}));
  const rank=(options)=>rankScopedSlang(batch,group,{at:at(),...options}).map(x=>x.content);
  assert.deepEqual(rank(),['圈里典','通用词','陈年梗']);
  assert.ok(!rank({serious:true}).includes('圈里典'));
  const weights=new Map([['圈里典',{misses:2,weight:-3}]]);
  assert.ok(!rank({weights}).includes('圈里典'));
  assert.deepEqual(rank({weights,query:'圈里典'}),['圈里典']);
  assert.deepEqual(rankScopedSlang(batch,'private:7').map(e=>e.content),['通用词']);
  assert.doesNotMatch(buildResearchPrompt([{content:'圈里典',evidence:[{text:'本群不公开的真名'}]}]),/本群不公开的真名/);
  for(let i=0;i<8;i++) {
    s.sent({key:group,turnId:'s/'+i,messageId:'p'+i,text:'你好'});
    advance(2000);
    s.incoming({key:group,userId:'u',messageId:'r'+i,text:'哈哈🙂？',replyToMessageId:'p'+i});
  }
  assert.equal(s.profile(group).paceMs,2000);
  assert.match(s.profile(group).hint,/短句.*表情.*问句/);
  assert.equal(s.profile('group:666').hint,'');
});

test('term ranking waits for two acknowledged uses and never mistakes quoted disagreement for approval',t=>{
  const {store:s,advance}=fixture(t);
  const chosen='星星粥', other='麦芽糖';
  const terms=[chosen,other];
  const weights=()=>s.profile(group,terms).weights;
  const words=[{content:chosen,count:1},{content:other,count:3}].map(row=>normalizeSlangEntry({
    ...row,meaning:'本场说法',status:'confirmed',scope:group,updatedAt:new Date(1800000000000).toISOString(),
  }));
  const first=()=>rankScopedSlang(words,group,{at:1800000000000,weights:weights()})[0].content;
  const send=(id,turnId=id)=>s.sent({key:group,text:'今天试试星星粥和麦芽糖。',terms,messageId:id,turnId});
  const feedback=(id,target,text,opts={})=>s.incoming({key:group,userId:'participant',messageId:id,
    text,terms,replyToMessageId:target,...opts});
  assert.ok(send('out-1'));
  advance(1000);
  assert.ok(feedback('echo','out-1','今天不试星星粥和麦芽糖。'));
  assert.ok(feedback('correction','out-1','你说错了',{owner:true}));
  assert.deepEqual(weights().get(chosen),{hits:0,misses:0,weight:0});
  assert.deepEqual(weights().get(other),{hits:0,misses:0,weight:0});
  assert.equal(first(),other);

  assert.ok(feedback('approval-a','out-1','「星星粥」这个梗接得好。'));
  assert.ok(feedback('approval-other','out-1','星星粥这个梗接得好！',{userId:'second-person'}));
  assert.deepEqual(weights().get(chosen),{hits:1,misses:0,weight:0},'同一次公开发言只提供一个独立用途证据');
  assert.ok(send('out-1bis','out-1'));
  assert.ok(feedback('same-turn-approval','out-1bis','星星粥这个梗接得好！'));
  assert.deepEqual(weights().get(chosen),{hits:1,misses:0,weight:0},'同一回合分两次发出仍是一次试用');
  assert.ok(send('out-2'));
  advance(1000);
  assert.ok(feedback('wrong-addressee','out-2','星星粥这个梗接得好',{otherTarget:true}));
  assert.ok(feedback('generic-approval','out-2','这次接得好'));
  assert.equal(weights().get(chosen).hits,1);
  assert.ok(feedback('approval-b','out-2','星星粥这个梗接得好。',{owner:true}));
  assert.equal(weights().get(chosen).hits,2);
  assert.ok(weights().get(chosen).weight>1.9);
  assert.equal(first(),chosen,'现有梗库排序采用本群两个不同回合的明确反馈');
  assert.equal(s.profile(group,terms,new Set(['qq:'+group+':approval-b'])).weights.get(chosen).weight,0);
  assert.equal(s.profile(group,terms,new Set(['qq:'+group+':out-2'])).weights.get(chosen).weight,0);
  assert.equal(weights().get(other).hits,0);
  assert.deepEqual(s.profile('group:999',terms).weights.get(chosen),{hits:0,misses:0,weight:0});
  advance(1000);
  assert.ok(feedback('owner-correction','out-2','别再接「星星粥」了。',{owner:true}));
  assert.deepEqual(weights().get(chosen),{hits:1,misses:1,weight:-2},'原发言的更新纠正替换较早的赞同');
  assert.deepEqual(weights().get(other),{hits:0,misses:0,weight:0});
  assert.equal(first(),other);

  const reactions=s.events({key:group}).filter(row=>row.kind==='reaction');
  assert.equal(reactions.find(row=>row.ownerCorrection&&row.termMisses.length)?.termMisses.length,1);
  assert.ok(reactions.some(row=>row.termHits.length===2&&row.termEndorsements.length===0),'词面匹配仍供回放');
  assert.ok(reactions.some(row=>row.expressionFeedback==='positive'&&row.termEndorsements.length===0),
    '赞同这一句与赞同某一个梗分别记录');
  assert.doesNotMatch(JSON.stringify(reactions),/星星粥|麦芽糖|你说错了/u);
});

test('the immutable old ledger retains its scoped correction but legacy overlap does not certify a term',async t=>{
  const {DatabaseSync}=await import('node:sqlite');
  const {store:s,dir,at}=fixture(t);
  assert.ok(s.sent({key:group,text:body,terms:[term],messageId:'old'}));
  const {scope,message,terms:[word]}=s.events().find(row=>row.kind==='sent');
  const db=new DatabaseSync(path.join(dir,'interaction-outcome.sqlite'));
  try {
    const add=db.prepare('INSERT INTO facts VALUES(?,?,?,?,?,?)');
    const legacy={actor:'legacy-owner',target:message,termHits:[word],basis:'quote',latencyMs:2000};
    add.run('old-repeat','reaction',scope,'turn-1',at(),JSON.stringify({...legacy,message:'sample-1',termMisses:[]}));
    add.run('old-correction','reaction',scope,'turn-1',at(),JSON.stringify({...legacy,message:'sample-2',termMisses:[word],ownerCorrection:true}));
  } finally {db.close();}
  assert.deepEqual(s.profile(group,[term]).weights.get(term),{hits:0,misses:1,weight:-2});
  assert.deepEqual(s.profile('group:999',[term]).weights.get(term),{hits:0,misses:0,weight:0});
  assert.equal(s.events().find(row=>row.id==='old-repeat')?.termEndorsements,undefined);
});

test('hard arm preserves style and blocks known factual faults on repeated submissions',async()=>{
  let category='style', calls=0;
  const r=createPresendReviewer({getConfig:()=>({enabled:true,policy:'hard',skipAfterPassMs:0,minChars:0}),
    memory:{get:()=>assert.fail('hard review must not request a memory summary')},
    completeText:async ({system,user})=>{
      calls++;
      assert.match(system,/wrong-target/);
      assert.doesNotMatch(user,/她的说话习惯/);
      return {text:JSON.stringify({score:15,action:'revise',category,reason:'模拟评审理由',fix:'模拟修订'})};
    }});
  const args={key:group,kind:'group',messages:['那我先把星星端上桌。']};
  assert.equal((await r.review(args)).allow,true);
  category='contradiction';
  args.messages=['已经查证正式记录。'];
  assert.equal((await r.review(args)).allow,false);
  assert.equal((await r.review(args)).category,'contradiction');
  assert.equal(calls,2);
  assert.equal((await r.review({...args,messages:['刚刚已经正式说明了这句话'],recent:[
    {isSelf:true,plain:'刚刚已经正式说明了这句话',time:Date.now()-1000}]})).category,'duplicate');
  assert.equal(calls,2);
  const arms=new Set(Array.from({length:60},(_,i)=>reviewArm('split','group:'+i)));
  assert.equal(arms.size,2);
});

test('cohort reporting joins review and reaction inside one conversation and one turn only',t=>{
  const {store:s}=fixture(t);
  s.review({key:group,turnId:'shared-turn',text:body,decision:'allow',arm:'hard',category:'none',score:92});
  s.sent({key:group,turnId:'shared-turn',messageId:'1',text:body});
  s.sent({key:'private:1',turnId:'shared-turn',messageId:'1',text:body});
  s.incoming({key:group,messageId:'r',userId:'u',replyToMessageId:'1',text:body});
  const report=summarizeOutcomes(s.events());
  assert.equal(report.arms.hard.sent,1);
  assert.equal(report.arms.hard.quoted,1);
  assert.equal(report.arms.unassigned.sent,1);
});

test('real bridge logs only gateway-confirmed sends and leaves learning disabled scopes untouched',async()=>{
  let receipt=false;
  const h=await bridgeHarness({config:{allow:{groups:['456']}},globals:{fetch:async()=>({
    ok:true,status:200,json:async()=>receipt?{status:'ok',retcode:0,data:{message_id:71}}:{status:'failed',retcode:1}})}});
  try {
    const key='group:456';
    h.setMode('reserved2');
    await assert.rejects(h.sendMessagesV2(key,[body],[]),/发送失败/);
    assert.equal(h.interaction.events().length,0);
    receipt=true;
    const delivered=await h.sendMessagesV2(key,[body],[]);
    h.recordSentMessagesV2(key,delivered);
    h.appendSocialV2Message(key,'人',body,body,true,false,'r1',[],'7',[],false,[],[],'71');
    assert.equal(h.interaction.events({key}).filter(e=>e.kind==='reaction').length,1);
    h.cfg.socialV2.interactionLearning={enabled:false};
    h.appendSocialV2Message(key,'人',body,body,true,false,'r2',[],'7',[],false,[],[],'71');
    assert.equal(h.interaction.events({key}).filter(e=>e.kind==='sample').length,1);
  } finally {await h.close();}
});

test('register and intent prompt requires explicit opt-in even after enough observations',async()=>{
  const key='group:456';
  const h=await bridgeHarness({config:{allow:{groups:['456']},slang:{enabled:true}},files:{'state/slang.json':[
    {status:'confirmed',source:'manual',content:'旧词面',meaning:'已确认的旧释义'}]}});
  try {
    h.setMode('reserved2');
    for(let i=0;i<9;i++) h.appendSocialV2Message(key,'群友','短句','短句',false,false,'r'+i,[],'7');
    assert.equal(h.interaction.profile(key).samples,9);
    const baseline=h.scopedLanguageBlock(key);
    assert.match(baseline,/旧词面/);
    assert.doesNotMatch(baseline,/先判断这一句想做什么/);
    h.cfg.socialV2.interactionLearning={register:true};
    assert.match(h.scopedLanguageBlock(key),/先判断这一句想做什么/);
    h.cfg.socialV2.interactionLearning={enabled:false,register:true};
    assert.equal(h.scopedLanguageBlock(key),baseline);
  } finally {await h.close();}
});

test('QQ falls back to manual slang order when feedback source restrictions cannot be read',async()=>{
  const key='group:456', lower='星星粥', higher='麦芽糖';
  let sentId=710;
  const h=await bridgeHarness({
    character:{id:'term-feedback-access'},
    config:{allow:{groups:['456']},slang:{enabled:true,injectMax:1}},
    files:{'state/slang.json':[lower,higher].map((content,index)=>({
      status:'confirmed',source:'manual',content,meaning:'夹具词义',count:1+2*index,
      updatedAt:new Date().toISOString(),
    }))},
    globals:{fetch:async()=>({ok:true,status:200,json:async()=>({status:'ok',retcode:0,data:{message_id:++sentId}})})},
  });
  try {
    h.setMode('reserved2');
    const first=()=>h.confirmedSlangListV2(key)[0]?.content;
    assert.equal(first(),higher);
    for (const replyId of ['901','902']) {
      const deliveries=await h.sendMessagesV2(key,['准备了星星粥。'],[]);
      h.recordSentMessagesV2(key,deliveries);
      const endorsement='「星星粥」这个梗接得好。';
      h.appendSocialV2Message(key,'群友',endorsement,endorsement,true,false,replyId,[],'88',[],false,[],[],String(sentId));
    }
    const card=path.join(h.character.dir,'memory','memory-card.json');
    const original=JSON.stringify({records:[],meta:{}});
    fs.writeFileSync(card,original);
    assert.equal(first(),lower);
    fs.writeFileSync(card,'{');
    assert.equal(first(),higher);
    fs.writeFileSync(card,original);
    assert.equal(first(),lower);
    fs.writeFileSync(card,JSON.stringify({records:[],meta:{restrictedSourceRefs:[`qq:${key}:902`]}}));
    assert.equal(first(),higher);
    assert.equal(h.interaction.events({key}).filter(row=>row.kind==='reaction').length,2);
  } finally {await h.close();}
});
