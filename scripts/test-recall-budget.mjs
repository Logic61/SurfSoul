import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRecallBudget } from '../src/recall-budget.js';
import { localDayKey, readDailyUsage, writeBudget } from '../src/token-budget.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { createSemanticRecall } from '../src/memory-semantic.js';

const receipt = { requestId:'fixture-receipt-1', model:'qwen3.8-flash', inputTokens:800,
  outputTokens:20, cachedInput:300 };
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'surfcore-recall-budget-'));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  const at = Date.UTC(2026,10,27,2); // DeepSeek peak-hour rates do not apply.
  const day = localDayKey(at);
  const usage = () => readDailyUsage(dir,day);
  const options = { dir, usage, clock:() => at, limits:() => ({}) };
  return {dir,day,usage,options};
}

test('a repeated cloud receipt is counted once with Beijing Qwen cache price; the shared QQ and total caps apply', t => {
  const {dir,usage,options} = fixture(t);
  const budget = createRecallBudget(options);
  assert.equal(budget.canCall(),true);
  assert.throws(() => budget.onUsage({...receipt,inputTokens:undefined}));
  assert.equal(usage().qq.tokens,0);
  budget.onUsage(receipt);
  budget.onUsage(receipt);
  assert.equal(usage().qq.tokens,820);
  assert.equal(usage().total.tokens,820);
  assert.ok(Math.abs(usage().qq.cost - (500*0.8+300*0.1+20*2.7)/1e6) < 1e-12);
  for (const limits of [{qq:{tokens:820}}, {total:{cny:0.0004}}]) {
    assert.equal(createRecallBudget({...options,limits:() => limits}).canCall(),false);
  }
  assert.deepEqual(fs.readdirSync(path.join(dir,'qq-recall-pending')),[]);
  budget.onUsage({...receipt,requestId:'another-request',cachedInput:null});
  assert.ok(Math.abs(usage().qq.cost - (500*0.8+300*0.1+40*2.7+800*0.8)/1e6) < 1e-12);
});

test('a paid response survives a ledger failure, blocks new requests, and is settled after a fresh process starts', t => {
  const {dir,day,usage,options} = fixture(t);
  fs.writeFileSync(path.join(dir,'token-usage-daily.json'),JSON.stringify({day,at:options.clock(),qq:{tokens:10,cost:1}}));
  const writer = createRecallBudget({...options,write:() => { throw Error('database locked'); }});
  assert.throws(() => writer.onUsage(receipt),/locked/);
  assert.equal(writer.canCall(),false);
  const files = fs.readdirSync(path.join(dir,'qq-recall-pending'));
  assert.deepEqual(files.length,1);
  assert.ok(!fs.readFileSync(path.join(dir,'qq-recall-pending',files[0]),'utf8').includes(receipt.requestId));
  const restored = createRecallBudget(options);
  assert.equal(restored.canCall(),true);
  assert.equal(usage().qq.tokens,830); // Legacy DSH snapshot plus the direct QQ helper.
  restored.onUsage(receipt);
  assert.equal(usage().qq.tokens,830);
});

test('QQ agent HTTP records a real ledger receipt then skips the paid selector when that receipt reaches the daily cap', async t => {
  let calls = 0;
  const scope = 'group:456', actor = '321';
  const h = await bridgeHarness({character:{id:'budget-demo',epoch:1},globals:{
    createSemanticRecall:() => createSemanticRecall({request:async () => {
      calls++;
      return {...receipt,indices:[0]};
    }})
  }});
  t.after(() => h.close());
  const shared = path.join(h.temp, 'dsh', 'surfcore');
  const archives = path.join(h.character.dir,'memory','events');
  fs.mkdirSync(archives,{recursive:true});
  fs.writeFileSync(path.join(archives,'events.jsonl'),JSON.stringify({id:'source-one',at:Date.now()-10000,
    key:scope,role:'human',platform:'qq',senderId:actor, messageId:'001',text:'雨披一直放在车篮。'}));
  writeBudget(shared,{qq:{tokens:820}});
  h.setMode('reserved2');
  await h.deliverPrompt(scope,'',{wakeReason:'bootstrap',silent:true});
  const session = h.state.sessions[scope];
  h.alignTurnTriggerStart(session,scope);
  h.alignTurnTriggerEnd(session);
  h.appendSocialV2Message(scope,'群友','上次买的呢','上次买的呢',false,false,'17',[],actor);
  const wakeSeq = h.getSocialV2State(scope).lastUnreadSeq;
  await h.deliverPrompt(scope,'',{wakeReason:'question',wakeSeq,silent:true});
  h.alignTurnTriggerStart(session,scope);
  h.cfg.socialV2.recall.cloudHistory = true;
  const server = h.startConsoleServer();
  t.after(() => new Promise(resolve => server.close(resolve)));
  if (!server.listening) await once(server,'listening');
  function query(text) {
    const opts = {host:'127.0.0.1',port:server.address().port,
      path:'/api/socialV2/recall?' + new URLSearchParams({key:scope,q:text}),
      headers:{'x-console-token':'fixture-console-token','x-agent-call':'1','x-agent-token':h.getSocialV2State(scope).agentToken}};
    return new Promise((resolve,reject) => {
      http.get(opts,res => {
        let raw = ''; res.setEncoding('utf8');
        res.on('data',s => { raw += s; });
        res.on('end',() => resolve(JSON.parse(raw)));
      }).on('error',reject);
    });
  }
  assert.equal((await query('挡水的东西')).hits[0]?.id,'source-one');
  assert.equal(readDailyUsage(shared).qq.tokens,820);
  assert.deepEqual((await query('挡水的东西')).hits,[]);
  assert.equal((await query('雨披')).hits[0]?.id,'source-one');
  assert.equal(calls,1);
});
