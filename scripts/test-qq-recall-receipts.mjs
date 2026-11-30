import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { createOpenAiAdapter } from '../plugins/surfcore/lib/qq-codex-provider.js';
import { apply as registerQqModelRoute } from '../plugins/surfcore/lib/qq-model-route.js';
import { registerQqRecallReceipts } from '../plugins/surfcore/lib/qq-recall-receipts.js';
import { resolveMemoryCardPaths } from '../src/memory-card.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const recallTool = 'mcp__snowluma__qq_recall';
const otherTool = 'mcp__snowluma__qq_get_recent_messages';
const originalChat = '测试群友原话：请找那次讨论印刷样张之后的记录。';
const firstMemory = '被收紧的样张交接地址是蓝釉门口。';
const secondMemory = '仍可查证的样张由灰棉册管理员登记。';
const noteMemory = '共享文档中的有权限样张说明。';
const ownerNote = '只给主人的样张批注。';
const errorText = '这次原文召回连接失败，请稍候。';
const legacyText = '早已保存的成功召回，来自旧工坊凭证。';
const privateHistoryText = '工具读取的独立私聊原话，必须保持原样。';
const groupHistoryText = '工具读取的独立群聊原话，必须保持原样。';
const query = '样张';

const text = value => ({type:'text',text:value});

async function setup(t, { engine='openai-api', key='group:456' }={}) {
  const h = await bridgeHarness({
    character:{id:'qq-recall-receipts',epoch:5,persona:'# 隔离验证用角色'},
    config:{ ownerQQ:123,allow:{private:['123'],groups:['456']},dsh:engine==='deepseek'
      ? {qqEngine:engine,provider:'deepseek-official',model:'deepseek-flash'} : {qqEngine:engine} },
  });
  t.after(()=>h.close());
  h.setMode('reserved2');
  const author = key === 'private:123' ? '123' : '8';
  h.appendSocialV2Message(key,'夹具来信人',originalChat,originalChat,false,false,'201',[],author,[]);
  const accepted = await h.deliverPrompt(key,'',{wakeReason:'question',silent:true});
  assert.equal(accepted.ok,true);
  const dispatch = h.calls.prompts.at(-1);
  const stateDir = path.join(h.temp,'state');
  const configFile = path.join(h.temp,'config.json');
  const paths = resolveMemoryCardPaths(path.join(h.character.dir,'memory'));
  await fs.mkdir(paths.dir,{recursive:true});
  const writeCard = (refs = []) => fs.writeFile(paths.json,JSON.stringify({records:[],meta:{restrictedSourceRefs:refs}}));
  await writeCard();
  const at = Date.now() - 60*60_000;
  const eventRows = [firstMemory,secondMemory].map((value,index)=>{
    const messageId = String(61+index);
    return {id:`qq:${key}:${messageId}`,key,at:at+index,platform:'qq',role:'human',
      kind:'msg',sender:'夹具说话人',senderId:author,isSelf:false,text:value,messageId};
  });
  const month = new Date(at);
  const eventFile = path.join(paths.dir,'events',`${month.getFullYear()}-${String(month.getMonth()+1).padStart(2,'0')}.jsonl`);
  const writeEvents = async rows => {
    await fs.mkdir(path.dirname(eventFile),{recursive:true});
    await fs.writeFile(eventFile,`${rows.map(row=>JSON.stringify(row)).join('\n')}\n`);
  };
  await writeEvents(eventRows);
  const noteFile = path.join(h.character.dir,'bili','whale-diary.md');
  const writeNote = async value => {
    await fs.mkdir(path.dirname(noteFile),{recursive:true});
    await fs.writeFile(noteFile,`## 样张\n${value}\n`);
  };
  await writeNote(noteMemory);
  if (key==='private:123') {
    await fs.writeFile(path.join(h.character.dir,'bili','whale-diary-private.md'),`## 样张\n${ownerNote}\n`);
  }

  // The real bridge generates the spans from its lexical recall and document paths.
  const server = h.startConsoleServer();
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  if (!server.listening) await once(server,'listening');
  const recall = await new Promise((resolve,reject)=>{
    const headers = {'x-console-token':'fixture-console-token','x-agent-call':'1','x-agent-token':h.getSocialV2State(key).agentToken};
    http.get({host:'127.0.0.1',port:server.address().port,
      path:'/api/socialV2/recall?'+new URLSearchParams({key,q:query}),headers},response=>{
      response.setEncoding('utf8');
      let body='';
      response.on('data',chunk=>{body+=chunk;});
      response.on('end',()=>{
        try { resolve({status:response.statusCode,...JSON.parse(body)}); } catch (error) { reject(error); }
      });
      response.on('error',reject);
    }).on('error',reject);
  });
  assert.equal(recall.status,200,JSON.stringify(recall));
  const {block:body, recallReceipt:metadata} = recall;
  assert.equal(metadata.spans.length,key==='private:123' ? 4 : 3);
  for (const value of [firstMemory, secondMemory, noteMemory]) assert.ok(body.includes(value));
  return {h,key,dispatch,stateDir,configFile,cardFile:paths.json,eventRows,body,metadata,writeCard,writeEvents,writeNote};
}

function outcome(name, output, {key='group:456',isError=false}={}) {
  const callId = randomUUID();
  const args = JSON.stringify({key,query});
  const toolCall = {type:'tool-call',id:callId,name,arguments:args};
  return {name,callId,args, request:{role:'assistant',id:randomUUID(),content:[toolCall]}, result:{
    role:'tool',id:randomUUID(),source:{kind:'tool',callId},toolCallId:callId,content:[text(output)],isError,
  }};
}

function fixtureTools(fixture) {
  const {key,body} = fixture;
  return {
    success:outcome(recallTool,body,{key}), legacy:outcome(recallTool,legacyText,{key}),
    error:outcome(recallTool,errorText,{key,isError:true}),
    privateHistory:outcome(otherTool,privateHistoryText,{key:'private:123'}),
    groupHistory:outcome(otherTool,groupHistoryText),
  };
}

function hookHost() {
  const handlers = new Map();
  const contributors = [];
  const ctx = {
    on(name,handler) { handlers.set(name,[...(handlers.get(name)??[]),handler]); },
    get(name) {
      if (name==='systemPrompt') return {context:contributor=>contributors.push(contributor)};
    },
  };
  return {ctx,handlers,contributors};
}

async function capture(fixture, host, run, session={header:{id:fixture.dispatch.sessionId}}) {
  const listeners = host.handlers.get('tools/result');
  assert.ok(listeners?.length,'registered host result observer');
  for (const receive of listeners) {
    await receive({name:run.name,callId:run.callId,arguments:run.args,agent:{session}},
      {isError:false,content:run.result.content,value:{structuredContent:{surfcoreQqRecall:fixture.metadata}}});
  }
}

function commonProvider(fixture, readGrowthRole=()=>fixture.h.character) {
  const captured = [];
  const adapter = createOpenAiAdapter({},async ({input,purpose})=>{
    captured.push(JSON.parse(input[0].text));
    return {output:purpose==='compaction' ? '隔离摘要' : {action:'end',arguments:'{}',text:''}};
  },undefined,{stateDir:fixture.stateDir,readGrowthRole});
  return async (messages,{purpose}={}) => {
    const before=captured.length;
    await Array.fromAsync(adapter.stream({messages,sessionId:fixture.dispatch.sessionId,purpose,tools:[],model:'gpt-4o'}));
    assert.equal(captured.length,before+1,'each test assembles one model request');
    return captured.at(-1).messages;
  };
}

function capturedTool(messages, run) {
  const tool = messages.find(message=>message.role==='tool' && message.toolCallId===run.callId);
  assert.ok(tool,`missing result for ${run.name}`);
  return tool.content.map(part=>part.text).join('\n');
}

function transcript(fixture, ...runs) {
  return [{role:'user',id:randomUUID(),source:{kind:'user',rpcId:fixture.dispatch.requestId},content:fixture.dispatch.content},
    ...runs.flatMap(run=>[run.request,run.result])];
}

// Carries the real host semantics of one tool-result surface replacement:
// the old journal event and the tool/call link remain intact, and only message.content may change.
function nativeSurface(fixture) {
  const events = [];
  const surface = {nodes:[],contentGeneration:0};
  const session = {
    header:{id:fixture.dispatch.sessionId},
    surface,
    eventAt:seq=>events[seq-1],
    append(type,data,intent={}) {
      const seq=events.length+1;
      const op=intent.surfaceOp;
      if (op?.op==='replace') {
        assert.equal(op.startSeq,op.endSeq);
        const at=surface.nodes.indexOf(op.startSeq);
        assert.ok(at>=0,'only a visible tool result may be replaced');
        assert.ok(intent.sourceEventSeqs.includes(op.startSeq),'replacement links to the existing journal event');
        const prior=session.eventAt(op.startSeq);
        assert.equal(type,'tool/result');
        assert.equal(prior.type,type);
        assert.deepEqual({...data,message:{...data.message,content:null}},
          {...prior.data,message:{...prior.data.message,content:null}},'only tool result content can change');
        surface.nodes[at]=seq;
        surface.contentGeneration++;
      } else if (op==='append') surface.nodes.push(seq);
      const event={seq,type,data:structuredClone(data),...intent};
      events.push(event);
      return event;
    },
    deriveMessages() {
      return surface.nodes.map(seq=>session.eventAt(seq)).map(event=>event.data.message??event.data);
    },
  };
  const stored = new Map();
  function appendTools(...runs) {
    for (const run of runs) {
      const event = session.append('tool/call',{turn:1,step:1,callId:run.callId,name:run.name,arguments:run.args});
      const result = session.append('tool/result',{turn:1,step:1,message:run.result,meta:{fixtureCall:run.callId}},
        {surfaceOp:'append',sourceEventSeqs:[event.seq]});
      stored.set(run.callId,structuredClone(result));
    }
  }
  return {session,stored,appendTools};
}

function assertVisible(message, {shown=[],hidden=[]}={}) {
  for (const value of shown) assert.ok(message.includes(value),`expected ${value} in ${message}`);
  for (const value of hidden) assert.ok(!message.includes(value),`unexpected ${value} in ${message}`);
}

function assertRetry(message) {
  assert.match(message,/重新|重查|再查/,'a stale recall asks the model to retrieve the sources again');
  assertVisible(message,{hidden:[legacyText,firstMemory,secondMemory,noteMemory]});
}

test('common QQ adapter checks the latest source policy before dialogue and compaction', async t=>{
  const fixture=await setup(t);
  const host=hookHost();
  registerQqRecallReceipts(host.ctx,{stateDir:fixture.stateDir});
  const {success,legacy,error,privateHistory,groupHistory}=fixtureTools(fixture);
  await capture(fixture,host,success);
  const request=commonProvider(fixture);
  const history=transcript(fixture,success,legacy,error,privateHistory,groupHistory);
  const untouched=JSON.stringify(history);

  // The provider has no observed memory card yet. A receipt must not grant event access during that gap.
  const parkedCard=fixture.cardFile+'.parked';
  await fs.rename(fixture.cardFile,parkedCard);
  try {
    const afterColdStart=await request(history);
    assertVisible(capturedTool(afterColdStart,success),{shown:[noteMemory],hidden:[firstMemory,secondMemory]});
  } finally {
    await fs.rename(parkedCard,fixture.cardFile);
  }
  const baseline=await request(history);
  assert.equal(capturedTool(baseline,success),fixture.body);
  assertRetry(capturedTool(baseline,legacy));
  const tampered={...success.result,content:[text(`${fixture.body}\n与回执不符的额外正文`)]};
  const mismatched=history.map(message=>message===success.result ? tampered : message);
  const mismatchResult=capturedTool(await request(mismatched),success);
  assertRetry(mismatchResult);
  assertVisible(mismatchResult,{hidden:['与回执不符的额外正文']});

  await fixture.writeCard([fixture.eventRows[0].id]);
  for (const purpose of [undefined,'compaction']) {
    const partial=await request(history,{purpose});
    assertVisible(capturedTool(partial,success),{shown:[secondMemory,noteMemory],hidden:[firstMemory]});
    for (const [run,value] of [[error,errorText],[privateHistory,privateHistoryText],[groupHistory,groupHistoryText]]) {
      assert.equal(capturedTool(partial,run),value);
    }
    assert.equal(partial.find(message=>message.toolCallId===error.callId)?.isError,true);
    assertVisible(JSON.stringify(partial.filter(message=>message.role==='user')),{shown:[originalChat]});
    assert.ok(partial.flatMap(message=>message.content).some(part=>part.call===recallTool && part.id===success.callId));
  }
  const compactedRange=await request(history.slice(1),{purpose:'compaction'});
  assertVisible(capturedTool(compactedRange,success),{shown:[secondMemory,noteMemory],hidden:[firstMemory]});
  await fixture.writeNote('共享文档已经撤回原说明，替换成新版样张说明。');
  assertVisible(capturedTool(await request(history),success),{shown:[secondMemory],hidden:[firstMemory,noteMemory]});
  await fixture.writeEvents([fixture.eventRows[0],{...fixture.eventRows[1],text:'这条消息现存的样张信息已经改过。'}]);
  assertRetry(capturedTool(await request(history),success));
  await fixture.writeCard();
  await fixture.writeEvents(fixture.eventRows);
  await fixture.writeNote(noteMemory);
  assert.equal(capturedTool(await request(history),success),fixture.body,'common history can revalidate a still-original body');
  const config = JSON.parse(await fs.readFile(fixture.configFile,'utf8'));
  await fs.writeFile(fixture.configFile,JSON.stringify({...config,allow:{...config.allow,groups:['457']}}));
  assertRetry(capturedTool(await request(history),success));
  await fs.writeFile(fixture.configFile,JSON.stringify(config));
  const newEpoch=commonProvider(fixture,()=>({...fixture.h.character,epoch:fixture.h.character.epoch+1}));
  assertRetry(capturedTool(await newEpoch(history),success));
  const unbound=commonProvider(fixture,()=>null);
  assertRetry(capturedTool(await unbound(history),success));
  assert.equal(capturedTool(await unbound(history),legacy),legacyText,'an unbound installation keeps unsigned legacy history');
  assert.ok(JSON.stringify(history)===untouched,'model serialization leaves the original messages intact');
});

test('old owner credentials cannot keep using a private document after the configured owner changes', async t=>{
  const fixture=await setup(t,{key:'private:123'});
  const host=hookHost();
  registerQqRecallReceipts(host.ctx,{stateDir:fixture.stateDir});
  const {success}=fixtureTools(fixture);
  await capture(fixture,host,success);
  const request=commonProvider(fixture);
  const history=transcript(fixture,success);
  assertVisible(capturedTool(await request(history),success),{shown:[ownerNote]});

  const config=JSON.parse(await fs.readFile(fixture.configFile,'utf8'));
  await fs.writeFile(fixture.configFile,JSON.stringify({...config,ownerQQ:124}));
  assertVisible(capturedTool(await request(history),success),{
    shown:[firstMemory,secondMemory,noteMemory],hidden:[ownerNote],
  });
});

test('native QQ Surface preserves original journal events, tool IDs, and remaining approved spans', async t=>{
  const fixture=await setup(t,{engine:'deepseek'});
  const host=hookHost();
  const native=nativeSurface(fixture);
  let modelSelection;
  const agent={session:native.session,model:{current:()=>modelSelection,select:model=>{modelSelection=model;}}};
  const {success,legacy,error,privateHistory,groupHistory}=fixtureTools(fixture);
  const signal=new AbortController().signal;
  // SDK observers and contributors run before the host derives the next request from the Surface.
  registerQqModelRoute(host.ctx,{configFile:fixture.configFile,stateDir:fixture.stateDir,
    readRole:()=>fixture.h.character});
  for (const claim of host.handlers.get('agent/inbox/claimed')) claim({agent});
  assert.equal(modelSelection.provider,'deepseek-official');
  const messages=transcript(fixture);
  const payload={agent,signal,modelSelection,messages};
  const enter=next=>Promise.resolve({kind:'enter',messages:(next??payload).messages,startsRequestSeries:true});
  const prepare=host.handlers.get('agent/pre-step');
  assert.ok(prepare?.length,'registered host pre-step observer');
  const prepared=await prepare.reduceRight((next,handler)=>() => handler(payload,next),enter)();
  for (const message of prepared.messages) native.session.append('user/message',message,{surfaceOp:'append'});
  await capture(fixture,host,success,native.session);
  native.appendTools(success,legacy,error,privateHistory,groupHistory);
  const request=async () => {
    assert.ok(host.contributors.length,'registered host model context contributor');
    for (const contributor of host.contributors) await contributor.text({agent,scope:agent,signal,modelSelection});
    return native.session.deriveMessages();
  };

  const baseline=await request();
  assert.equal(capturedTool(baseline,success),fixture.body);
  assertRetry(capturedTool(baseline,legacy));

  await fixture.writeCard([fixture.eventRows[0].id]);
  const partial=await request();
  assertVisible(capturedTool(partial,success),{shown:[secondMemory,noteMemory],hidden:[firstMemory]});
  const original=native.stored.get(success.callId);
  assert.deepEqual(native.session.eventAt(original.seq),original,'raw successful recall remains in the journal');
  const visibleEvents=() => native.session.surface.nodes.map(seq=>native.session.eventAt(seq));
  const replacement=visibleEvents().find(event=>event.data.message?.toolCallId===success.callId);
  assert.equal(replacement.data.message.id,original.data.message.id);
  assert.deepEqual(replacement.data.message.source,original.data.message.source);
  assert.deepEqual(replacement.data.meta,original.data.meta);
  assert.ok(replacement.sourceEventSeqs.includes(original.seq));
  assert.ok(!native.session.surface.nodes.includes(original.seq));
  for (const run of [error,privateHistory,groupHistory]) {
    const stored=native.stored.get(run.callId);
    assert.ok(native.session.surface.nodes.includes(stored.seq));
    assert.deepEqual(native.session.eventAt(stored.seq),stored);
  }
  assertVisible(JSON.stringify(partial.filter(message=>message.role==='user')),{shown:[originalChat]});
  const generation=native.session.surface.contentGeneration;
  assert.ok(JSON.stringify(await request())===JSON.stringify(partial),'a second pass keeps the already validated snippets');
  assert.equal(native.session.surface.contentGeneration,generation,'an unchanged projection adds no journal event');
  await fixture.writeCard();
  assertVisible(capturedTool(await request(),success),{shown:[secondMemory,noteMemory],hidden:[firstMemory]});

  await fixture.writeNote('新的样张文档版本。');
  assertVisible(capturedTool(await request(),success),{shown:[secondMemory],hidden:[firstMemory,noteMemory]});
  await fixture.writeCard([fixture.eventRows[1].id]);
  assertRetry(capturedTool(await request(),success));
});
