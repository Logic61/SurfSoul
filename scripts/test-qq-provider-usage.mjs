import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createModelsNexusAdapter } from '../plugins/surfcore/lib/qq-codex-provider.js';
import { createGeminiFirstTurn } from '../plugins/surfcore/lib/qq-gemini-official.js';
import { modelsNexusTurn } from '../plugins/surfcore/lib/qq-modelsnexus.js';
import { linkQqProviderRequest, readQqBudgetBreakdown, readQqProviderAttempts, recordQqProviderAttempts, summarizeQqProviderAttempts } from '../src/qq-provider-usage.js';
import { readUsageFacts,recordUsageFacts } from '../src/daily-usage-ledger.js';
import { localDayKey } from '../src/token-budget.js';

const route='surfcore-modelsnexus';
const selected='gemini-4-carbon';
const official='gemini-4-hydrogen';
const sessionId='qq-fixture-session';
const answer={action:'end',arguments:'{}',text:'fixture reply'};

function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'surfcore-provider-usage-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const day=localDayKey();
  const batches=[];
  const adapterFor=options=>createModelsNexusAdapter({},createGeminiFirstTurn({
    readKey:async()=> 'fixture-key',
    fetchImpl:async (_url,init)=>init.method==='POST' ? options.officialResponse() : Response.json({
      models:[{name:`models/${official}`,supportedGenerationMethods:['generateContent'],inputTokenLimit:100000}],
    }),
    fallback:request=>modelsNexusTurn(request,{readKey:async()=> 'fixture-gateway',fetchImpl:async()=>options.gatewayResponse()}),
  }),undefined,{onAttempts:batch=>{
    batches.push(batch);
    return recordQqProviderAttempts(dir,batch);
  }});
  const request={sessionId,model:selected,tools:[],messages:[{role:'user',content:[{type:'text',text:'fixture incoming'}]}]};
  return {dir,day,batches,adapterFor,request};
}

test('measures rejected official attempts and gateway success separately without reopening the budget total',async t=>{
  const f=fixture(t);
  recordUsageFacts(f.dir,f.day,[{id:['dsh',sessionId,6,0,0],source:'host',category:'qq',at:Date.now(),seq:30,tokens:51,cost:.02}]);
  const adapter=f.adapterFor({officialResponse:()=>Response.json({error:{}},{status:429}),gatewayResponse:()=>Response.json({
    model:'google/gemini-4-carbon',choices:[{finish_reason:'stop',message:{content:JSON.stringify(answer)}}],
    usage:{prompt_tokens:40,completion_tokens:11,prompt_tokens_details:{cached_tokens:10}},
  })});
  const chunks=await Array.fromAsync(adapter.stream(f.request));
  const requestId=chunks.at(-1).replayState.response.surfcoreQqUsageId;
  assert.equal(f.batches[0].requestId,requestId);
  assert.equal(linkQqProviderRequest(f.dir,{requestId,sessionId:'wrong-session',turn:6,step:0,seq:30}),false);
  assert.equal(linkQqProviderRequest(f.dir,{requestId,sessionId,turn:6,step:0,seq:30}),true);
  assert.equal(linkQqProviderRequest(f.dir,{requestId,sessionId,turn:6,step:0,seq:30}),false);
  assert.equal(recordQqProviderAttempts(f.dir,f.batches[0]),false);
  const rows=readQqProviderAttempts(f.dir,f.day);
  assert.deepEqual(rows.map(row=>[row.provider,row.status,row.turn,row.usage?.inputTokens??null]),[
    ['google-gemini-api','http_error',6,null], [route,'success',6,40],
  ]);
  assert.deepEqual(readUsageFacts(f.dir,f.day).qq,{tokens:51,cost:.02});
  assert.equal(summarizeQqProviderAttempts(rows).tariffEstimate,null);
  const rated=summarizeQqProviderAttempts(rows,{models:{[`${route}/google/gemini-4-carbon`]:{off:{cacheHit:1,cacheMiss:2,output:4}}}});
  assert.equal(rated.linkedDialogueTurns,1);
  assert.equal(rated.unlinkedDialogueAttempts,0);
  assert.equal(rated.unknownUsage,1);
  assert.equal(rated.pricedAttempts,1);
  assert.ok(Math.abs(rated.tariffEstimate-.000114)<1e-9);
  assert.ok(!JSON.stringify(rows).includes('fixture reply'));
});

test('keeps reported usage when action validation fails and leaves the failed host link unknown',async t=>{
  const f=fixture(t);
  const adapter=f.adapterFor({officialResponse:()=>Response.json({modelVersion:official,candidates:[{
    finishReason:'STOP',content:{parts:[{text:'not JSON'}]},
  }],usageMetadata:{promptTokenCount:31,candidatesTokenCount:5,thoughtsTokenCount:2}}),
  gatewayResponse:()=>{throw Error('must preserve the official response failure');}});
  await assert.rejects(Array.fromAsync(adapter.stream(f.request)),/JSON/);
  const rows=readQqProviderAttempts(f.dir,f.day);
  assert.equal(rows.length,1);
  assert.equal(rows[0].status,'invalid_response');
  assert.equal(rows[0].usage.inputTokens,31);
  assert.equal(rows[0].turn,null);
  assert.equal(summarizeQqProviderAttempts(rows).unlinkedDialogueAttempts,1);
  assert.equal(readUsageFacts(f.dir,f.day),null);
});

test('the usage report groups the existing QQ budget separately from API attempts',t=>{
  const f=fixture(t);
  const base={category:'qq',at:Date.now(),seq:0,tokens:10,cost:.001};
  recordUsageFacts(f.dir,f.day,[
    {...base,source:'bridge',id:['dsh',sessionId,5,0,0]},
    {...base,source:'host',id:['dsh',sessionId,5,0,0],tokens:12},
    {...base,source:'review',id:['review','review-1']},
    {...base,source:'qq-helper',id:['helper','jev','helper-1']},
    {...base,source:'qq-helper',id:['helper','dsh-compaction',sessionId,'compact-1']},
    {...base,source:'external',category:'other',id:['external','pet-fixture','receipt']},
  ]);
  const budget=readQqBudgetBreakdown(f.dir,f.day);
  assert.equal(budget.coversCanonicalDay,true);
  assert.deepEqual(budget.bySource.map(row=>[row.kind,row.receipts,row.tokens]),[
    ['dsh',1,12],['dsh-compaction',1,10],['jev',1,10],['review',1,10],
  ]);
  assert.equal(readQqProviderAttempts(f.dir,f.day).length,0);
});
