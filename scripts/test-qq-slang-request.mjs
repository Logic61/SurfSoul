import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { createOpenAiAdapter } from '../plugins/surfcore/lib/qq-codex-provider.js';
import { openAiQqTurn } from '../plugins/surfcore/lib/qq-openai-api.js';
import { addQqGrowthScope, stripVerifiedQqSlangBody } from '../src/qq-growth-wake.js';
import { indexQqSessionContext } from '../src/qq-session-context.js';
import { sealQqWake } from '../src/qq-wake-checkpoint.js';
import { buildSlangContext, slangEntryVisible, upsertSlangEntry } from '../src/slang-learner.js';

const key='group:456';
const source='qq:group:456:731';
const learned={id:'bronze-term',content:'铜铃色',meaning:'暗红铜铃的特殊解释',scope:key,source:'ai',
  sourceRole:'slang-request',sourceRefs:[source],status:'confirmed'};
const publicTerm={id:'public-term',content:'纸面',meaning:'普通人工释义',source:'manual',status:'confirmed'};
const canary=learned.meaning;

async function fixture(t) {
  const h=await bridgeHarness({character:{id:'slang-request'},config:{
    dsh:{qqEngine:'openai-api'},slang:{enabled:true,autoResearch:false},
  },files:{'state/slang.json':[learned,publicTerm],
    'dsh/surfcore/characters/slang-request/memory/memory-card.json':{records:[]}}});
  t.after(()=>h.close());
  h.setMode('reserved2');
  const stateDir=path.join(h.temp,'state');
  const write=(file,value)=>fs.writeFileSync(file,JSON.stringify(value));
  const restrict=refs=>write(path.join(h.character.dir,'memory','memory-card.json'),{records:[],meta:{restrictedSourceRefs:refs}});
  const deliver=async()=>{
    assert.equal((await h.deliverPrompt(key,'',{wakeReason:'question',silent:true})).ok,true);
    const dispatch=h.calls.prompts.at(-1);
    return {sid:dispatch.sessionId,message:{role:'user',source:{kind:'user',rpcId:dispatch.requestId},content:dispatch.content}};
  };
  h.appendSocialV2Message(key,'合成群友','记得给我留这一页','记得给我留这一页',false,false,'4',[],'22',[]);
  return {h,stateDir,write,restrict,deliver};
}

test('source decisions and role binding survive the retained example window',()=>{
  const entries=[];
  const options={scope:key,sourceRole:'slang-request'};
  for(let i=0;i<24;i++) {
    const id=`qq:${key}:${731+i}`;
    upsertSlangEntry(entries,'铜铃色',{...options,evidence:[{key,sourceId:id,text:`第${i}条示例`}],sourceRefs:[id]});
  }
  const [entry]=entries;
  const access=refs=>({available:true,refs:new Set(refs)});
  assert.equal(entry.evidence.length,20);
  assert.equal(entry.sourceRefs.length,24);
  assert.equal(slangEntryVisible(entry,key,access([]),{roleId:'slang-request'}),true);
  assert.equal(slangEntryVisible(entry,key,access([source]),{roleId:'slang-request'}),false);
  assert.equal(slangEntryVisible(entry,key,access([]),{roleId:'other'}),false);
  assert.equal(slangEntryVisible({...entry,sourceRefsIncomplete:true},key,access([]),{roleId:'slang-request'}),false);
  assert.equal(slangEntryVisible(publicTerm,key,{available:false},{roleId:'other'}),true);
});

test('QQ reads live terms on the real HTTP submission after awaiting a key', {timeout:10_000}, async t=>{
  const {h,stateDir,restrict,deliver}=await fixture(t);
  const {sid,message}=await deliver();
  assert.ok(!JSON.stringify(message).includes(canary));
  const waiting=Promise.withResolvers();
  const resume=Promise.withResolvers();
  t.after(()=>resume.resolve());
  const captured=[];
  const adapter=createOpenAiAdapter({},request=>{
    assert.ok(request.input[0].text.includes(canary),'the source is authorized when the virtual transport starts');
    return openAiQqTurn(request,{
      async readKey(){waiting.resolve(); await resume.promise; return 'fixture-key';},
      async fetchImpl(_url,options){
        captured.push(options.body);
        return Response.json({status:'completed',output:[{type:'message',role:'assistant',content:[{
          type:'output_text',text:JSON.stringify({action:'end',arguments:'{}',text:''}),
        }]}]});
      },
    });
  },undefined,{stateDir,readGrowthRole:()=>h.character});
  const result=Array.fromAsync(adapter.stream({model:'gpt-4o',tools:[],sessionId:sid,messages:[message]}));
  await Promise.race([waiting.promise,result.then(()=>assert.fail('transport did not wait for a key'))]);
  restrict([source]);
  resume.resolve();
  await result;
  assert.equal(captured.length,1);
  assert.ok(!captured[0].includes(canary));
  assert.ok(captured[0].includes(publicTerm.meaning));
  assert.ok(!captured[0].includes('surfcore:qq-terms'));
  assert.deepEqual(h.calls.sent,[]);
});

test('a verified historical term section is removed while an identical manual quote is retained',async t=>{
  const {h,stateDir,write,deliver}=await fixture(t);
  const {sid}=await deliver();
  const termText=buildSlangContext([learned],1,true);
  const original='【本会话总提示】旧会话\n【本回合授权】这一轮没有主人消息触发。\n' + termText + '\n\n接下来处理新来信。';
  const indexed=indexQqSessionContext(original,key,{'黑话':termText});
  const text=addQqGrowthScope(indexed,{key,role:h.character});
  const signed=sealQqWake({dir:stateDir,write,key,sid,token:h.getSocialV2State(key).agentToken,
    profile:{fixed:'',values:{terms:termText}},text});
  assert.ok(!stripVerifiedQqSlangBody(signed,signed,{dir:stateDir,sid}).includes(canary));
  assert.ok(stripVerifiedQqSlangBody(signed,signed,{dir:stateDir,sid}).includes('接下来处理新来信'));
  assert.equal(stripVerifiedQqSlangBody(text,text,{dir:stateDir,sid}),text);
  const sent=[];
  const adapter=createOpenAiAdapter({},async ({input})=>{
    sent.push(input[0].text);
    return {output:'隔离摘要'};
  },undefined,{stateDir,readGrowthRole:()=>h.character});
  await Array.fromAsync(adapter.stream({model:'gpt-4o',tools:[],sessionId:sid,purpose:'compaction',messages:[
    {role:'user',source:{kind:'user'},content:[{type:'text',text:signed}]},
  ]}));
  assert.ok(!sent[0].includes(canary));
  assert.ok(sent[0].includes('接下来处理新来信'));
});
