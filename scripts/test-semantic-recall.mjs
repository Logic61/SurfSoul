import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createEventRecall } from '../src/memory-search.js';
import { createSemanticRecall, requestQwenSelection, chooseFlashCandidates } from '../src/memory-semantic.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const scope='group:456', actor='8', query='摸黑时去哪里拿能发光的东西';
const answer='备用手电筒一直放在鞋柜底层。';
const options={conversationKey:scope,limit:3,crossConversation:false};
const evt=(id,text,extra={})=>({id,key:scope,sender:'fixture',senderId:actor,role:'human',
  messageId:id,at:1700000000000+Number(id),text,...extra});
const ok=()=>({canCall:()=>true,onUsage:()=>{}});
function temp(t,rows) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'semantic-test-'));
  t.after(()=>fs.rmSync(dir,{force:true,recursive:true}));
  const file=path.join(dir,'events.jsonl');
  fs.writeFileSync(file,rows.map(r=>JSON.stringify(r)).join('\n'));
  const memoryCardFile=path.join(dir,'memory-card.json');
  return {reader:createEventRecall({dir,memoryCardFile}),file,memoryCardFile};
}
const receipt={model:'qwen3.8-flash',requestId:'synthetic-receipt',inputTokens:120,outputTokens:5,cachedInput:0};

test('one bounded selection rotates through old paraphrases, discards local-only sources and supports exact dates',async t=>{
  const rows=Array.from({length:151},(_,i)=>evt(String(i+1),i===70 ? answer : '无关资料编号 '+i));
  rows.push(evt('158','应仅留本地',{localOnly:true}),evt('159','不同主体',{senderId:'9'}));
  const {reader,file}=temp(t,rows);
  let calls=0;
  const engine=createSemanticRecall({request:async({query:q,candidates})=>{
    calls++;
    assert.equal(q,query); assert.ok(candidates.length<=768);
    assert.ok(candidates.reduce((s,r)=>s+r.text.length,0)<=48000);
    assert.ok(candidates.every(r=>Object.keys(r).sort().join() === 'at,text' && !/仅留本地|不同主体/.test(r.text)));
    const i=candidates.findIndex(r=>r.text===answer);
    return {...receipt,indices:i<0?[]:[i]};
  }});
  assert.deepEqual(await engine.search(reader,query,options,actor),[]);
  assert.equal(calls,0);
  assert.equal(reader.search(query,options).length,0);
  assert.equal((await engine.search(reader,query,options,actor,ok()))[0]?.text,answer);
  assert.deepEqual(await engine.search(reader,'2023年1月 '+query,options,actor,ok()),[]);
  fs.writeFileSync(file,rows.filter(r=>r.id!=='71').map(r=>JSON.stringify(r)).join('\n'));
  assert.deepEqual(await engine.search(reader,query,options,actor,ok()),[]);
});

test('large history keeps all fitting rows, rotates across dates when full, and bounds the serialized request',async t=>{
  const previous=process.env.QWEN_API_KEY;
  process.env.QWEN_API_KEY='fixture-only';
  t.after(()=>{if(previous===undefined) delete process.env.QWEN_API_KEY; else process.env.QWEN_API_KEY=previous;});
  const rows=Array.from({length:1700},(_,i)=>evt(String(i+1),'我记录了这个月的日程。'.repeat(18)+'结论在行尾。'));
  const pick=(list,offset=0)=>chooseFlashCandidates(list,[list[11]],query,{offset});
  const fits=pick(rows.slice(0,738));
  assert.equal(fits.candidates.length,738);
  const first=pick(rows), next=pick(rows,first.nextOffset);
  assert.equal(first.candidates.length,768);
  assert.equal(first.candidates[0].id,rows[11].id);
  assert.ok(first.candidates.some(r=>Number(r.id)>1620));
  assert.ok(first.candidates.some(r=>Number(r.id)<100));
  const visited=new Set(first.candidates.map(r=>r.id));
  assert.ok(next.candidates.filter(r=>!visited.has(r.id)).length>700);
  await requestQwenSelection({query,candidates:first.candidates,limit:3,fetchImpl:async(_,request)=>{
    const user=JSON.parse(request.body).messages[1].content;
    assert.ok(user.length<=48000);
    const lines=user.split('\n').slice(2);
    assert.equal(lines.length,768);
    assert.match(lines.at(-1),/^768 \d{4}-\d\d-\d\d .+结论在行尾。$/);
    return new Response(JSON.stringify({choices:[{finish_reason:'stop',message:{content:'{"ids":[]}'}}]}));
  }});
});

test('verified same-speaker evidence outranks an exact lexical hit by another person, including limit one',async t=>{
  const other='摸黑时去哪里拿能发光的东西';
  const {reader}=temp(t,[evt('1',answer),evt('2',other,{senderId:'9'})]);
  const searchOptions={...options,limit:1};
  assert.equal(reader.search(query,searchOptions)[0].id,'2');
  let choose=true;
  const engine=createSemanticRecall({request:async({candidates})=>{
    assert.equal(candidates.length,1);assert.equal(candidates[0].text,answer);
    return {...receipt,indices:choose?[0]:[]};
  }});
  assert.equal((await engine.search(reader,query,searchOptions,actor,ok()))[0].id,'1');
  choose=false;
  assert.equal((await engine.search(reader,query,searchOptions,actor,ok()))[0].id,'2');
});

test('long source is checked in full and the later correction reaches both Qwen and the returned evidence',async t=>{
  const old='日程记录：原先约在南门。', tail='正式更正，最后改到北门。';
  const middle='中间有个普通安排。'.repeat(95);
  const {reader}=temp(t,[evt('1',old+middle+tail),evt('2',old+middle+'口令是秘密字样。'+middle+tail)]);
  let sent;
  const engine=createSemanticRecall({request:async({candidates})=>{
    sent=candidates;return {...receipt,indices:[0]};
  }});
  const hits=await engine.search(reader,'日程记录',{...options,limit:1},actor,ok());
  assert.equal(sent.length,1);assert.ok(sent[0].text.endsWith(tail));
  assert.equal(hits[0].id,'1');assert.ok(hits[0].text.length<=400 && hits[0].text.endsWith(tail));
});

test('one provider request carries only dated snippets, uses strict reply ID validation and retains charge on invalid output',async t=>{
  const previous=process.env.QWEN_API_KEY;
  process.env.QWEN_API_KEY='fixture-only';
  t.after(()=>{if(previous===undefined) delete process.env.QWEN_API_KEY; else process.env.QWEN_API_KEY=previous;});
  const at=new Date(2026,10,27,0,5,0).getTime();
  const ask=(raw)=>requestQwenSelection({query,candidates:[evt('1',answer,{at})],limit:1,
    fetchImpl:async(url,req)=>{
      assert.equal(new URL(url).host,'dashscope.aliyuncs.com'); assert.equal(req.redirect,'error');
      const body=JSON.parse(req.body);assert.equal(body.model,receipt.model); assert.equal(body.enable_thinking,false);
      const data=JSON.parse(body.messages[1].content);
      assert.equal(data.candidates[0].day,'2026-11-27');
      assert.deepEqual(Object.keys(data.candidates[0]).sort(),['day','n','text']);
      assert.ok(!JSON.stringify(data).includes(scope));
      return new Response(JSON.stringify({id:'rq',model:receipt.model, usage:{prompt_tokens:21,completion_tokens:4},
        choices:[{finish_reason:'stop',message:{content:raw}}]}));
    }});
  assert.deepEqual((await ask('{"ids":[1]}')).indices,[0]);
  assert.deepEqual((await ask('{"ids":[]}')).indices,[]);
  for(const bad of ['{"ids":[1,1]}','{"ids":["1"]}','{"ids":[0]}','{"ids":[2]}','{"ids":[1],"text":"should not return"}']){
    await assert.rejects(ask(bad),e=>e.receipt.inputTokens===21 && e.receipt.outputTokens===4);
  }
  const c=chooseFlashCandidates([evt('2','密钥=sk-1234567890123456'),evt('4','metadata secret',{cloudAllowed:false})],[],query);
  assert.deepEqual(c.candidates,[]);
});

test('timeout and invalid results return lexical with one attempt; changed sources cannot be returned',async t=>{
  const {reader,file}=temp(t,[evt('1',answer),evt('2','蓝色标签')]);
  let calls=0, billed=0;
  const policy={canCall:()=>true,onUsage:()=>{billed++}};
  const invalid=createSemanticRecall({request:async()=>{calls++;return {...receipt,indices:[99]}}});
  for(let i=0;i<2;i++) assert.deepEqual(await invalid.search(reader,'蓝色标签',options,actor,policy),reader.search('蓝色标签',options));
  assert.equal(calls,1);assert.equal(billed,1);
  const started=Promise.withResolvers(), finish=Promise.withResolvers();
  const engine=createSemanticRecall({request:async()=>{started.resolve(); await finish.promise; return {...receipt,indices:[0]};}});
  const pending=engine.search(reader,query,options,actor,ok());
  await started.promise;
  assert.deepEqual(await engine.search(reader,query,options,actor,ok()),[]);
  fs.writeFileSync(file,JSON.stringify(evt('2','蓝色标签')));
  finish.resolve();assert.deepEqual(await pending,[]);
  const alive=setTimeout(()=>{},1000);
  try {
    const slow=createSemanticRecall({deadlineMs:10,request:async({signal})=>new Promise((resolve,reject)=>{
      signal.addEventListener('abort',()=>reject(Error('timeout')),{once:true});
    })});
    assert.deepEqual(await slow.search(reader,'蓝色标签',options,actor,ok()),reader.search('蓝色标签',options));
  } finally {clearTimeout(alive);}
});

test('a source restriction during a semantic lookup is checked before submission and before using a result',async t=>{
  const {reader,memoryCardFile}=temp(t,[evt('1',answer),evt('2','鞋柜底层有一盒备用电池。')]);
  const text='鞋柜底层';
  const writeCard=(refs,revision)=>fs.writeFileSync(memoryCardFile,JSON.stringify({records:[],meta:{revision,restrictedSourceRefs:refs}}));
  const admission=[];
  const blocked=createSemanticRecall({request:async({maySend})=>{
    admission.push(maySend());
    writeCard([],1);
    admission.push(maySend());
    writeCard([`qq:${scope}:1`],2);
    admission.push(maySend());
    throw Error('changed before send');
  }});
  assert.deepEqual((await blocked.search(reader,text,options,actor,ok())).map(row=>row.id),['2']);
  assert.deepEqual(admission,[true,true,false]);

  writeCard([],3);
  const started=Promise.withResolvers(), finish=Promise.withResolvers();
  let chosen=-1, admitted=false;
  const engine=createSemanticRecall({request:async({candidates,maySend})=>{
    chosen=candidates.findIndex(row=>row.text===answer);
    admitted=maySend();
    started.resolve();
    await finish.promise;
    return {...receipt,indices:[chosen]};
  }});
  const result=engine.search(reader,text,options,actor,ok());
  await started.promise;
  assert.ok(chosen>=0);
  assert.equal(admitted,true);
  writeCard([`qq:${scope}:1`],4);
  finish.resolve();
  assert.deepEqual((await result).map(row=>row.id),['2']);
});

test('qq_recall HTTP requires instance cloud consent and a host-accepted sender; budget, opt-out and epoch change protect delivery',async t=>{
  const sent=[];
  let duringLookup;
  const h=await bridgeHarness({character:{id:'demo',epoch:1}, globals:{
    createSemanticRecall:()=>createSemanticRecall({request:async({candidates})=>{
      duringLookup?.();sent.push(...candidates.map(r=>r.text));
      const chosen=candidates.findIndex(r=>r.text===answer);
      return {...receipt,indices:chosen<0?[]:[chosen]};
    }}), createRecallBudget:ok
  }});
  t.after(()=>h.close());
  const events=path.join(h.character.dir,'memory','events');
  fs.mkdirSync(events,{recursive:true});
  const rows=[evt('1',answer),evt('2','同名他人资料',{senderId:'9'}),evt('3','另一个群',{key:'group:999'}),
    evt('4','敏感原文',{sensitive:true}),evt('5','待定关键词'),evt('6','仅在本机看',{localOnly:true}),
    evt('7','旧记录邮件地址禁止发出',{cloudAllowed:false})];
  fs.writeFileSync(path.join(events,'events.jsonl'),rows.map(r=>JSON.stringify(r)).join('\n'));
  h.setMode('reserved2');
  assert.equal((await h.deliverPrompt(scope,'',{wakeReason:'bootstrap',silent:true})).ok,true);
  const session=h.state.sessions[scope];
  const server=h.startConsoleServer();
  if(!server.listening) await new Promise((resolve,reject)=>{server.once('listening',resolve); server.once('error',reject);});
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const token=h.getSocialV2State(scope).agentToken;
  const get=(route,agent=true)=>new Promise((resolve,reject)=>{
    const headers={'x-console-token':'fixture-console-token',...(agent?{'x-agent-call':'1','x-agent-token':token}:{})};
    http.get({host:'127.0.0.1',port:server.address().port,headers,path:route},res=>{
      let raw='';res.on('data',c=>raw+=c);res.on('end',()=>resolve({status:res.statusCode,...JSON.parse(raw)}));
    }).on('error',reject);
  });
  const read=(text,agent=true)=>get('/api/socialV2/recall?'+new URLSearchParams({key:scope,q:text}),agent);
  const adminStatus=await get('/api/status',false);
  assert.equal(adminStatus.semanticRecallConfigured,false);
  assert.deepEqual(adminStatus.qqWork,{queuedSendConversations:0,awaitingSendToolResults:0,pendingWakeTimers:0,pendingReviewFallbacks:0});
  assert.equal((await get('/api/status')).qqWork,undefined);
  assert.deepEqual((await read(query)).hits,[]);
  assert.deepEqual((await read('仅在本机看')).hits,[]);
  assert.deepEqual((await read('仅在本机看',false)).hits.map(hit=>hit.id),['6']);
  h.alignTurnTriggerStart(session,scope);h.alignTurnTriggerEnd(session);
  h.appendSocialV2Message(scope,'群友',query,query,false,false,'17',[],actor);
  const wakeSeq=h.getSocialV2State(scope).lastUnreadSeq;
  await h.deliverPrompt(scope,'',{wakeReason:'question',wakeSeq,silent:true});
  h.alignTurnTriggerStart(session,scope);
  assert.equal(h.activeTurnTriggers.get(session)?.offeredQqInput?.accepted,true);
  assert.deepEqual((await read(query)).hits,[]);
  h.cfg.socialV2.recall.cloudHistory=true;
  assert.equal((await get('/api/status',false)).semanticRecallConfigured,true);
  assert.deepEqual((await read(query,false)).hits,[]);
  assert.deepEqual(sent,[]);
  const result=await read(query);
  assert.equal(result.status,200);assert.deepEqual(result.hits.map(hit=>hit.id),['1']);
  assert.match(result.block,/鞋柜底层/);
  assert.deepEqual(new Set(sent),new Set([answer,'待定关键词']));
  const cardFile=path.join(events,'..','memory-card.json');
  fs.writeFileSync(cardFile,JSON.stringify({records:[],meta:{restrictedSourceRefs:[`qq:${scope}:1`]}}));
  sent.length=0;
  assert.deepEqual((await read(query)).hits,[]);
  assert.deepEqual(sent,['待定关键词']);
  assert.deepEqual((await read('鞋柜底层',false)).hits,[]);
  fs.writeFileSync(cardFile,JSON.stringify({records:[]}));
  h.cfg.socialV2.recall.semantic=false;
  assert.deepEqual((await read(query)).hits,[]);
  assert.deepEqual((await read('待定关键词')).hits.map(hit=>hit.id),['5']);
  h.cfg.socialV2.recall.semantic=true;
  const turn=h.activeTurnTriggers.get(session);
  duringLookup=()=>{turn.offeredQqInput.accepted=false;};
  assert.equal((await read(query)).status,409);
  turn.offeredQqInput.accepted=true;
  duringLookup=()=>{h.character.epoch=2;};
  const switched=await read(query);
  assert.equal(switched.status,409);assert.equal(switched.hits,undefined);
});
