import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createQqCompactionEngine } from '../plugins/surfcore/lib/qq-native-compaction.js';
import { rememberQqRecallReceipt } from '../plugins/surfcore/lib/qq-recall-receipts.js';
import { readMemoryDocs } from '../src/memory-docs.js';
import { recallEventRevision } from '../src/qq-recall-evidence.js';

const recallName = 'mcp__snowluma__qq_recall';
const historyName = 'mcp__snowluma__qq_get_recent_messages';
const scene = 'group:456';
const sessionId = 'fixture-qq-session';
const blocked = '旧群档中的封存地点：🚧 烧蓝样张柜。';
const approved = '仍有权限的证人记录：样张登记用灰棉册。';
const shared = '共享日记仍可查看，写的是样张的编号格式。';
const legacy = '未保存来源的旧查档成功正文。';
const recent = '群聊来信的实际聊天原文。';
const failure = '召回工具超时，尚没有返回结果。';

function frozen(value) {
  if (!value || typeof value!=='object') return value;
  for (const field of Object.values(value)) frozen(field);
  return Object.freeze(value);
}

const text = value => ({type:'text',text:value});

async function writeJson(file,data) {
  await fs.mkdir(path.dirname(file),{recursive:true});
  await fs.writeFile(file,JSON.stringify(data),'utf8');
}

async function setup(t) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(),'surfcore-qq-native-compaction-'));
  t.after(async ()=>{
    const target = await fs.realpath(temp);
    assert.equal(path.dirname(target),await fs.realpath(os.tmpdir()));
    assert.match(path.basename(target),/^surfcore-qq-native-compaction-[\w-]+$/u);
    await fs.rm(target,{recursive:true});
  });
  const stateDir = path.join(temp,'state');
  const role = {id:'compaction-fixture',epoch:3,dir:path.join(temp,'profile','characters','compaction-fixture')};
  const memoryDir = path.join(role.dir,'memory');
  const at = Date.now()-60_000;
  const rows = [blocked,approved].map((body,index)=>{
    const messageId = String(index+101);
    return {id:`qq:${scene}:${messageId}`,messageId,key:scene,at:at+index,platform:'qq',role:'human',sender:'群友',senderId:'8',text:body};
  });
  const shard = 'events.jsonl';
  const file = path.join(memoryDir,'events',shard);
  const note = path.join(role.dir,'bili','whale-diary.md');
  await Promise.all([
    writeJson(path.join(temp,'config.json'),{ownerQQ:123,allow:{groups:['456']}}),
    writeJson(path.join(stateDir,'sessions.json'),{sessions:{[scene]:sessionId}}),
    writeJson(path.join(stateDir,'social-v2.json'),{conversations:{[scene]:{}}}),
    writeJson(path.join(stateDir,'turn-triggers.json'),{mode:'reserved2',ownerKey:'private:123'}),
    writeJson(path.join(memoryDir,'memory-card.json'),{records:[],meta:{restrictedSourceRefs:[rows[0].id]}}),
    fs.mkdir(path.dirname(file),{recursive:true}).then(()=>fs.writeFile(file,rows.map(row=>JSON.stringify(row)).join('\n')+'\n')),
    fs.mkdir(path.dirname(note),{recursive:true}).then(()=>fs.writeFile(note,'## 样张\n'+shared+'\n')),
  ]);

  const doc = readMemoryDocs({memoryDir}).docs.find(item=>item.id==='diary');
  assert.equal(doc.exists,true);
  const intro = '曾返回的原文片段';
  const body = [intro,blocked,approved,shared].join('\n');
  let cursor = intro.length+1;
  const spans = rows.map(row=>{
    const {id,key,messageId,at} = row;
    const start = cursor;
    const end = start+row.text.length;
    cursor = end+1;
    return {start,end,kind:'event',id,key,messageId,at,shard,revision:recallEventRevision(row)};
  });
  spans.push({start:cursor,end:body.length,kind:'doc',id:doc.id,scope:doc.scope,revision:doc.rev});
  const metadata = {version:1,scene,characterId:role.id,epoch:role.epoch,spans};
  assert.equal(rememberQqRecallReceipt(stateDir,{sessionId,callId:'verified',content:[text(body)],metadata}),true);
  return {stateDir,role,body};
}

const system = frozen({role:'system',id:'system-message',source:{kind:'system-prompt'},content:[text('摘要重放使用的原系统提示。')]});
const chat = frozen({role:'user',id:'user-message',source:{kind:'user',rpcId:'chat-001'},content:[text('进行下一次印刷前看一下昨天的讨论。')]});
const tools = frozen([{name:recallName,description:'根据查询找原始证据',parameters:{type:'object',properties:{}}}]);
const otherCall = {callId:'recent-chat',name:historyName,body:recent};
const qqCalls = body => [
  {callId:'verified',name:recallName,body},
  {callId:'legacy',name:recallName,body:legacy},
  otherCall,
  {callId:'failed',name:recallName,body:failure,isError:true},
];

function rawMessages(binding, commands, target={provider:'deepseek-official',model:'deepseek-flash'}) {
  const events = [];
  const nodes = [];
  const add = (type,data,intent={})=>{
    const event = frozen({seq:events.length+1,type,data,...intent});
    events.push(event);
    if (intent.surfaceOp==='append') nodes.push(event.seq);
    return event;
  };
  add('system/message',{turn:1,step:1,message:system},{surfaceOp:'append'});
  const args = JSON.stringify({key:scene,query:'样张'});
  add('assistant/message',{turn:1,step:2,message:{role:'assistant',id:'assistant-message',source:{kind:'model',...target},
    content:commands.map(({callId,name})=>({type:'tool-call',id:callId,name,arguments:args}))}},{surfaceOp:'append'});
  const results = commands.map(({callId,name,body,isError=false})=>{
    const call = add('tool/call',{turn:1,step:2,callId,name,arguments:args});
    const message = {role:'tool',id:'result-'+callId,source:{kind:'tool',callId},toolCallId:callId,content:[text(body)],isError};
    add('tool/result',{turn:1,step:2,message,meta:{fixtureCall:callId}},
      {surfaceOp:'append',sourceEventSeqs:[call.seq]});
    return message;
  });
  add('user/message',chat,{surfaceOp:'append'});
  // The assistant that made these calls is outside the selected region. The system head is prepended by DSH.
  const input = frozen({messages:[system,...results,chat],tools});
  const header = frozen({config:{...target,reasoningEffort:'low'},tools});
  const session = {
    id:binding,header:frozen({id:binding}),surface:frozen({nodes}),
    requestHeader:()=>header,
    eventAt:seq=>events[seq-1],
    append:()=>assert.fail('the summary projection must not append or replace a journal event'),
  };
  const agent = frozen({session,options:target,model:{current:()=>target}});
  return {input,agent,events,results};
}

function baseEngine(fixture) {
  const config = frozen({summarizationProvider:'other-summary-provider',summarizationModel:'other-summary-model'});
  const ctx = frozen({fixture:true});
  const calls = [];
  const reply = frozen({summary:[text('隔离摘要')],provider:config.summarizationProvider,model:config.summarizationModel});
  class CapturingCompactionEngine {
    static inject = ['fixture'];
    static Config = {marker:'base schema'};
    constructor(givenCtx,givenConfig) {
      this.ctx = givenCtx;
      this.config = givenConfig;
    }
    async summarize(input,agent,signal) {
      calls.push({input,agent,signal,ctx:this.ctx,config:this.config});
      return reply;
    }
  }
  const Engine = createQqCompactionEngine(CapturingCompactionEngine,{stateDir:fixture.stateDir,readRole:()=>fixture.role});
  assert.equal(Engine.Config,CapturingCompactionEngine.Config);
  assert.equal(Engine.inject,CapturingCompactionEngine.inject);
  const engine = new Engine(ctx,config);
  return async (input,agent,signal) => {
    const count = calls.length;
    assert.equal(await engine.summarize(input,agent,signal),reply);
    assert.equal(calls.length,count+1);
    const forwarded = calls.at(-1);
    assert.equal(forwarded.agent,agent);
    assert.equal(forwarded.signal,signal);
    assert.equal(forwarded.ctx,ctx);
    assert.equal(forwarded.config,config);
    assert.equal(forwarded.input.tools,input.tools);
    return forwarded.input;
  };
}

const bodyOf = message => message.content.map(part=>part.text).join('\n');

test('native compaction rechecks QQ tool evidence when its call is outside the selected replay range', async t=>{
  const fixture = await setup(t);
  const summarize = baseEngine(fixture);
  const targets = [{provider:'deepseek-official',model:'deepseek-flash'},
    {provider:'other-conversation-provider',model:'other-conversation-model'}];
  for (const target of targets) {
    const {input,agent,events,results:[verified,bare,unrelated,failed]} = rawMessages(sessionId,qqCalls(fixture.body),target);
    const original = JSON.stringify({input,events});
    const projected = await summarize(input,agent,new AbortController().signal);
    assert.equal(projected.messages[0],system);
    assert.equal(projected.messages.at(-1),chat);
    const result = id=>projected.messages.find(message=>message.id===id);
    assert.match(bodyOf(result(verified.id)),/灰棉册/u);
    assert.match(bodyOf(result(verified.id)),/共享日记仍可查看/u);
    assert.doesNotMatch(bodyOf(result(verified.id)),/烧蓝样张柜/u);
    assert.deepEqual({...result(verified.id),content:verified.content},verified);
    assert.match(bodyOf(result(bare.id)),/重新调用 qq_recall/u);
    assert.doesNotMatch(bodyOf(result(bare.id)),/未保存来源/u);
    assert.equal(result(unrelated.id),unrelated);
    assert.equal(result(failed.id),failed);
    assert.equal(JSON.stringify({input,events}),original);
  }
});

test('native compaction delegates unrelated sessions with their original replay input', async t=>{
  const fixture = await setup(t);
  const summarize = baseEngine(fixture);
  const {input,agent} = rawMessages('fixture-non-qq-session',[otherCall]);
  assert.equal(await summarize(input,agent,undefined),input);
});

test('native compaction cannot revive a verified QQ receipt after its session is detached', async t=>{
  const fixture = await setup(t);
  const summarize = baseEngine(fixture);
  await writeJson(path.join(fixture.stateDir,'sessions.json'),{sessions:{}});
  const {input,agent,results:[verified]} = rawMessages(sessionId,qqCalls(fixture.body));
  const projected = await summarize(input,agent,undefined);
  const result = projected.messages.find(message=>message.id===verified.id);
  assert.match(bodyOf(result),/重新调用 qq_recall/u);
  assert.doesNotMatch(bodyOf(result),/烧蓝样张柜|灰棉册|共享日记仍可查看/u);
});

test('native compaction drops a labeled bearer when the selected range contains only text', async t=>{
  const fixture = await setup(t);
  const summarize = baseEngine(fixture);
  const {agent} = rawMessages(sessionId,[]);
  const token = 'a10b'.repeat(12);
  const imageId = '6cd1'.repeat(8);
  const wake = {...chat,content:[text(`【会话令牌更新】${token}\n昨天登记了灰棉册。`)]};
  const response = {role:'assistant',id:'continued-dialogue',content:[text(`确认灰棉册。标记 ${token}，图片 ${imageId}。`)]};
  const input = frozen({messages:[system,wake,response],tools});
  const original = JSON.stringify(input);
  const projected = await summarize(input,agent,undefined);
  assert.ok(!JSON.stringify(projected).includes(token));
  assert.match(bodyOf(projected.messages[1]),/昨天登记了灰棉册/u);
  assert.ok(bodyOf(projected.messages[2]).includes(imageId));
  assert.equal(projected.messages[0],system);
  assert.equal(JSON.stringify(input),original);
});

test('native compaction masks legacy QQ tool arguments and known echoes without rewriting unrelated token fields', async t=>{
  const fixture = await setup(t);
  const summarize = baseEngine(fixture);
  const {agent} = rawMessages(sessionId,[]);
  const legacyToken = 'b207'.repeat(8);
  const unrelatedToken = 'c37d'.repeat(8);
  const makeCall = (id,name,token)=>({type:'tool-call',id,name,arguments:JSON.stringify({key:scene,token,query:'灰棉册'})});
  const toolRequest = {role:'assistant',id:'two-calls',content:[
    makeCall('qq-call',historyName,legacyToken), makeCall('other-call','mcp__public_reader__continue',unrelatedToken),
  ]};
  const answer = {role:'tool',toolCallId:'qq-call',id:'tool-error',isError:true,
    content:[text(`只读历史未返回，本机请求带有 ${legacyToken}。`)]};
  const input = frozen({messages:[system,toolRequest,answer],tools});
  const projected = await summarize(input,agent,undefined);
  const [qqCall,unrelatedCall] = projected.messages[1].content;
  assert.equal(JSON.parse(qqCall.arguments).query,'灰棉册');
  assert.equal(unrelatedCall,toolRequest.content[1]);
  assert.ok(!JSON.stringify(projected).includes(legacyToken));
  assert.ok(JSON.stringify(projected).includes(unrelatedToken));
  assert.equal(JSON.parse(input.messages[1].content[0].arguments).token,legacyToken);
  assert.equal(projected.messages[2].isError,true);
  assert.match(bodyOf(projected.messages[2]),/只读历史未返回/u);
});

test('a tail-only selection can redact the current credential for its bound scene only', async t=>{
  const fixture = await setup(t);
  const summarize = baseEngine(fixture);
  const token = 'defa'.repeat(12);
  const otherScene = 'private:789';
  const otherToken = 'bac3'.repeat(12);
  await writeJson(path.join(fixture.stateDir,'sessions.json'),{sessions:{[scene]:sessionId,[otherScene]:'other-host-session'}});
  await writeJson(path.join(fixture.stateDir,'social-v2.json'),{conversations:{
    [scene]:{agentToken:token},[otherScene]:{agentToken:otherToken},
  }});
  const tail = {role:'assistant',id:'tail-echo',content:[text(`对话继续，当前回执 ${token}，另有标识 ${otherToken}。`)]};
  const input = frozen({messages:[system,tail],tools});
  const {agent} = rawMessages(sessionId,[]);
  const projected = await summarize(input,agent,undefined);
  assert.ok(!bodyOf(projected.messages[1]).includes(token));
  assert.ok(bodyOf(projected.messages[1]).includes(otherToken));
  const {agent:unbound} = rawMessages('not-bound',[]);
  assert.equal(await summarize(input,unbound,undefined),input);
});
