import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { normalizeSlangEntry, slangReceiptRevision } from '../src/slang-learner.js';
import { createOpenAiAdapter } from '../plugins/surfcore/lib/qq-codex-provider.js';
import { openAiQqTurn } from '../plugins/surfcore/lib/qq-openai-api.js';
import { createQqRecallProjector, registerQqRecallReceipts } from '../plugins/surfcore/lib/qq-recall-receipts.js';
import { QQ_PROMPT_TOOL, QQ_SLANG_QUERY_TOOL } from '../plugins/surfcore/lib/qq-slang-tool-projection.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const key = 'group:456';
const roleId = 'slang-tool-fixture';
const roleDir = `dsh/surfcore/characters/${roleId}`;
const scopeRef = id => `qq:${key}:${id}`;
const learned = {
  id:'tracked-term', content:'灰纸铃', meaning:'合成确认释义', status:'confirmed', source:'ai',
  scope:key, sourceRole:roleId, sourceRefs:[scopeRef(7501)], evidence:[{key,messageId:'7501',sourceId:scopeRef(7501)}],
};
const manual = {id:'manual-term',content:'蓝纸门',meaning:'旧人工公共释义',status:'confirmed',source:'manual'};
const pending = {...learned,id:'tracked-pending',content:'灰纸风',meaning:'',status:'candidate',
  sourceRefs:[scopeRef(7502)], evidence:[{key,messageId:'7502',sourceId:scopeRef(7502)}]};

test('QQ tools return revocable slang proof outside their ordinary model text', async t => {
  const rawEvent = {id:'usable-example', key, role:'human', sender:'合成群友', messageId:'7601',at:1_700_000_000_000,text:'这个纸字出现在有来源的例句。'};
  const legacyEvent = {key,role:'human',text:'纸字也能出现在不可追溯的旧行。'};
  const h = await bridgeHarness({ character:{id:roleId,epoch:7}, config:{slang:{enabled:true},
    socialV2:{interactionLearning:{register:true}}}, files:{
    'state/slang.json':[learned,manual,pending], [`${roleDir}/memory/memory-card.json`]:{records:[]},
    [`${roleDir}/memory/events/events.jsonl`]:[rawEvent,legacyEvent].map(row=>JSON.stringify(row)).join('\n'),
    [`${roleDir}/bili/语感本.md`]:'纸册只记夹具文档。',
  }});
  let fixture;
  let client;
  let server;
  t.after(async()=>{
    try { await client?.close(); }
    finally {
      if (server) {
        server.closeAllConnections();
        await new Promise(resolve=>server.close(resolve));
      }
      await h.close();
      if (fixture) {
        const target = await fs.realpath(fixture);
        assert.equal(path.dirname(target),await fs.realpath(root));
        assert.match(path.basename(target),/^\.tmp-slang-tool-[\w-]+$/u);
        await fs.rm(target,{recursive:true,force:true});
      }
    }
  });
  h.setMode('reserved2');
  const languageHint = '夹具独立语气提示。';
  h.interaction.profile = ()=>({hint:languageHint,weights:new Map()});
  h.appendSocialV2Message(key,'合成群友','这一句是独立来信。','这一句是独立来信。',false,false,'31',[],'28',[]);
  assert.equal((await h.deliverPrompt(key,'',{wakeReason:'question',silent:true})).ok,true);
  const dispatch=h.calls.prompts.at(-1);
  server = h.startConsoleServer();
  if (!server.listening) await once(server,'listening');

  fixture = await fs.mkdtemp(path.join(root,'.tmp-slang-tool-'));
  await fs.mkdir(path.join(fixture,'src'));
  await Promise.all(['mcp-snowluma-safe.js','qq-model-view.js','sensitive.js','sticker-semantics.js',
    'onebot-readonly.js','qwen-voice.js'].map(name=>fs.copyFile(path.join(root,'src',name),path.join(fixture,'src',name))));
  await fs.writeFile(path.join(fixture,'config.json'),JSON.stringify({
    consolePort:server.address().port, consoleToken:'fixture-console-token',
  }));
  const transport = new StdioClientTransport({command:process.execPath,args:[path.join(fixture,'src','mcp-snowluma-safe.js')],cwd:fixture,stderr:'pipe'});
  client = new Client({name:'slang-tool-fixture',version:'1.0.0'});
  await client.connect(transport);

  const args = {key,token:h.getSocialV2State(key).agentToken};
  const [lookup,prompt] = await Promise.all([
    client.callTool({name:'qq_slang_query',arguments:{...args,q:'纸'}}),
    client.callTool({name:'qq_get_prompt',arguments:args}),
  ]);
  for (const result of [lookup,prompt]) {
    assert.equal(Boolean(result.isError),false);
    assert.equal(result.content.length,1);
    assert.equal(result.content[0].type,'text');
    assert.doesNotMatch(result.content[0].text,/slangReceipt|surfcoreQqSlang|qq:group:456:750[12]/u);
  }
  const lookupData = JSON.parse(lookup.content[0].text);
  const promptData = JSON.parse(prompt.content[0].text);
  assert.deepEqual(new Set(lookupData.entries.map(entry=>entry.id)),new Set([learned.id,manual.id]));
  assert.deepEqual(lookupData.unconfirmed,[pending.content]);
  assert.deepEqual(new Set(promptData.slang.entries.map(entry=>entry.id)),new Set([learned.id,manual.id]));
  assert.equal(promptData.ok,true);
  const lookupProof = lookup.structuredContent?.surfcoreQqSlang;
  const promptProof = prompt.structuredContent?.surfcoreQqSlang;
  const identities = [learned,manual,pending].map(row=>[row.id,slangReceiptRevision(normalizeSlangEntry(row))]);
  const revisions = new Map(identities);
  for (const [proof,entries] of [[lookupProof,lookupData.entries],[promptProof,promptData.slang.entries]]) {
    assert.equal(proof?.version,1);
    assert.deepEqual([proof.scene,proof.characterId,proof.epoch],[key,roleId,7]);
    assert.deepEqual(proof.entries,entries.map(({id})=>({id,revision:revisions.get(id)})));
  }
  assert.deepEqual(lookupProof.unconfirmed,[{id:pending.id,revision:revisions.get(pending.id)}]);
  assert.deepEqual(promptProof.unconfirmed,[]);
  assert.equal(promptData.slang.block.slice(-promptProof.hintLength),languageHint);
  assert.deepEqual(lookupData.memory.examples,[legacyEvent.text,rawEvent.text]);
  assert.equal(lookupProof.memory.examples[0],null);
  assert.deepEqual(lookupProof.memory.examples[1],{
    kind:'event',id:rawEvent.id,key,messageId:rawEvent.messageId,at:rawEvent.at,shard:'events.jsonl',
    revision:lookupProof.memory.examples[1].revision,
  });
  assert.match(lookupProof.memory.examples[1].revision,/^[a-f0-9]{64}$/u);
  assert.equal(lookupProof.memory.docs[0]?.id,'yugan');

  const duplicate = await client.callTool({name:'qq_slang_submit',arguments:{...args,content:learned.content}});
  assert.deepEqual(JSON.parse(duplicate.content[0].text),{ok:true,duplicate:true,status:'confirmed'});

  const sessionId=dispatch.sessionId;
  const stateDir=path.join(h.temp,'state');
  const readRole=()=>h.character;
  const listeners=new Map();
  registerQqRecallReceipts({on:(name,receive)=>listeners.set(name,receive)},{stateDir});
  function history(toolName,result,{bind=true}={}) {
    const callId=randomUUID();
    const toolCall={type:'tool-call',name:toolName,id:callId,arguments:JSON.stringify({key})};
    if (bind) listeners.get('tools/result')({name:toolName,callId,agent:{session:{header:{id:sessionId}}}},
      {content:result.content,value:result});
    return [{role:'assistant',id:randomUUID(),content:[toolCall]},
      {role:'tool',id:randomUUID(),toolCallId:callId,source:{kind:'tool',callId},content:result.content}];
  }
  const lookupHistory=history(QQ_SLANG_QUERY_TOOL,lookup);
  const promptHistory=history(QQ_PROMPT_TOOL,prompt);
  const legacyHistory=history(QQ_PROMPT_TOOL,prompt,{bind:false});
  const ordinaryOutput='普通工具也可能引用相同的合成确认释义。';
  const ordinaryHistory=history('mcp__snowluma__qq_get_recent_messages',
    {content:[{type:'text',text:ordinaryOutput}]},{bind:false});
  const captured=[];
  const project=(message,name)=>createQqRecallProjector({stateDir,sessionId,readRole})(message,name);
  const initial=JSON.parse(project(lookupHistory[1],QQ_SLANG_QUERY_TOOL)[0].text);
  assert.deepEqual(initial.memory.examples,[rawEvent.text]);
  assert.deepEqual(initial.unconfirmed,[pending.content]);
  const original=JSON.stringify([lookupHistory,promptHistory,legacyHistory,ordinaryHistory]);
  const waiting=Promise.withResolvers();
  const resume=Promise.withResolvers();
  t.after(()=>resume.resolve());
  const adapter=createOpenAiAdapter({},request=>openAiQqTurn(request,{
    async readKey(){waiting.resolve(); await resume.promise; return 'fixture-key';},
    async fetchImpl(_url,options){
      const envelope=JSON.parse(JSON.parse(options.body).input[0].content[0].text);
      captured.push(envelope.messages);
      return Response.json({status:'completed',output:[{type:'message',role:'assistant',content:[{
        type:'output_text',text:JSON.stringify({action:'end',arguments:'{}',text:''}),
      }]}]});
    },
  }),undefined,{stateDir,readGrowthRole:readRole});
  const user={role:'user',source:{kind:'user',rpcId:dispatch.requestId},content:dispatch.content};
  const messages=[user,...lookupHistory,...promptHistory,...legacyHistory,...ordinaryHistory];
  const sent=Array.fromAsync(adapter.stream({model:'gpt-4o',tools:[],sessionId,messages}));
  await Promise.race([waiting.promise,sent.then(()=>assert.fail('expected to reach the credential wait'))]);
  await fs.writeFile(path.join(h.character.dir,'memory','memory-card.json'),JSON.stringify({records:[],meta:{
    restrictedSourceRefs:[scopeRef(7501),scopeRef(7502),scopeRef(7601)],
  }}));
  await fs.writeFile(path.join(h.character.dir,'bili','语感本.md'),'文档已被作者改写。');
  resume.resolve();
  await sent;
  const capturedResult=run=>captured[0].find(message=>message.toolCallId===run[1].toolCallId).content[0].text;
  const after=JSON.parse(capturedResult(lookupHistory));
  assert.deepEqual(after.entries.map(entry=>entry.id),[manual.id]);
  assert.match(after.block,new RegExp(manual.meaning,'u'));
  assert.ok(!Object.hasOwn(after,'unconfirmed'));
  assert.deepEqual(after.memory,{status:'empty',examples:[],docs:[]});
  const projectedPrompt=JSON.parse(capturedResult(promptHistory));
  assert.deepEqual(projectedPrompt.slang.entries.map(entry=>entry.id),[manual.id]);
  assert.ok(projectedPrompt.slang.block.endsWith(languageHint));
  const legacyPrompt=JSON.parse(capturedResult(legacyHistory));
  assert.deepEqual(legacyPrompt.slang.entries,[]);
  assert.equal(legacyPrompt.slang.block,'');
  const withoutSlang=value=>Object.fromEntries(Object.entries(value).filter(([name])=>name!=='slang'));
  assert.deepEqual(withoutSlang(legacyPrompt),withoutSlang(promptData));
  assert.equal(capturedResult(ordinaryHistory),ordinaryOutput);
  const repeat={...lookupHistory[1],content:[{type:'text',text:capturedResult(lookupHistory)}]};
  assert.deepEqual(project(repeat,QQ_SLANG_QUERY_TOOL),repeat.content);
  assert.equal(JSON.stringify([lookupHistory,promptHistory,legacyHistory,ordinaryHistory]),original);
  assert.deepEqual(h.calls.sent,[]);
});
