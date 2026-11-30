import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { buildPurposePrompt } from '../src/purpose-engine.js';
import { createPurposeAttempt, readPurposeStateSnapshot, writePurposeStateSnapshot } from '../src/purpose-state-store.js';
import { createQqPurposeDispatch, isQqPurposeWake, qqPurposeWakeText, QQ_PURPOSE_CONTEXT_NAME,
  readQqPurposeForRequest, stripQqPurposeProjection, stripQqPurposeWake } from '../src/qq-purpose-request.js';
import { addQqGrowthScope, stripQqGrowthScope, stripVerifiedQqPurposeBody } from '../src/qq-growth-wake.js';
import { sealQqWake, stripWakeSeal } from '../src/qq-wake-checkpoint.js';

function fixture(t) {
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'surfcore-qq-purpose-request-'));
  t.after(() => {
    const resolved=fs.realpathSync(tmp);
    assert.equal(path.dirname(resolved),fs.realpathSync(os.tmpdir()));
    assert.match(path.basename(resolved),/^surfcore-qq-purpose-request-[\w-]+$/u);
    fs.rmSync(resolved,{recursive:true});
  });
  const dir=path.join(tmp,'repo','state');
  const role={id:'fixture',epoch:2,dir:path.join(tmp,'dsh','surfcore','characters','fixture')};
  const key='private:123', sid='fixture-qq-owner', token='a'.repeat(32);
  const cardFile=path.join(role.dir,'memory','memory-card.json');
  const stateFile=path.join(role.dir,'purpose-outreach.json');
  const configFile=path.resolve(dir,'..','config.json');
  const triggerFile=path.join(dir,'turn-triggers.json');
  const write=(file,value)=>{
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,typeof value==='string' ? value : JSON.stringify(value));
  };
  const config={ownerQQ:123,allow:{private:['123']},purpose:{enabled:true},biliBridge:{enabled:true}};
  write(configFile,config);
  write(triggerFile,{mode:'reserved2',sessions:{[sid]:{key}}});
  write(path.join(dir,'sessions.json'),{sessions:{[key]:sid}});
  write(path.join(dir,'social-v2.json'),{conversations:{[key]:{agentToken:token}}});
  write(path.join(role.dir,'persona.md'),'# 合成角色');
  write(path.resolve(role.dir,'..','..','config.json'),{memoryCard:{enabled:true}});
  write(cardFile,{records:[]});
  const seal=text=>sealQqWake({dir,write,key,sid,token,profile:{fixed:'',values:{}},text});
  return {role,key,sid,dir,token,cardFile,stateFile,configFile,triggerFile,write,config,seal};
}

test('a sealed purpose reference resolves only against its live, unchanged host admission and sources', t => {
  const f=fixture(t);
  const attempt=createPurposeAttempt();
  const requestId=randomUUID();
  const source='bv:BV11Purpose1';
  const canary='旧经历里的青铜纸镇';
  const dispatch=createQqPurposeDispatch({role:f.role,key:f.key,sid:f.sid,requestId,runId:attempt.id,
    sourceRefs:['bili|'+source],text:`${canary}\n合成旧令牌 ${f.token}`,now:attempt.at});
  const purpose=f.seal(qqPurposeWakeText(dispatch));
  let state=writePurposeStateSnapshot(readPurposeStateSnapshot(f.stateFile),{lastOutcome:'pending'},
    {attempt:{...attempt,dispatch}});
  const options={dir:f.dir,sid:f.sid,requestId,readRole:()=>f.role,now:attempt.at};
  const read=more=>readQqPurposeForRequest(purpose,{...options,...more});
  assert.ok(isQqPurposeWake(purpose,requestId));
  assert.doesNotMatch(stripQqPurposeWake(purpose),/【QQ主动任务|青铜纸镇/);
  assert.doesNotMatch(purpose,/青铜纸镇/);
  assert.equal(read().text,`${canary}\n合成旧令牌 ********`);
  assert.equal(read({credentialAlias:token => {
    assert.equal(token,f.token);
    return 'QQ_SESSION_TOKEN_1';
  }}).credentialAlias,'QQ_SESSION_TOKEN_1');
  assert.equal(read({credentialAlias:token=>token}).text,`${canary}\n合成旧令牌 ********`);
  assert.equal(read({requestId:randomUUID()}),null);
  assert.equal(read({sid:'another-session'}),null);
  assert.equal(read({readRole:()=>({...f.role,epoch:f.role.epoch+1})}),null);
  assert.equal(read({now:attempt.at+20*60_000+1}),null);
  assert.equal(readQqPurposeForRequest(qqPurposeWakeText(dispatch),options),null,'the unsigned stub has no authority');

  f.write(f.cardFile,{records:[],meta:{restrictedSourceRefs:[source]}});
  assert.equal(read({credentialAlias:()=>assert.fail('a denied grant cannot allocate a token alias')}),null);
  f.write(f.cardFile,{records:[]});
  assert.match(read().text,/青铜纸镇/);
  f.write(f.configFile,{...f.config,purpose:{enabled:false}});
  assert.equal(read(),null);
  f.write(f.configFile,{...f.config,allow:{}});
  assert.equal(read(),null,'removing the private allowlist must revoke a queued reference by default');
  f.write(f.configFile,{...f.config,allow:{private:[]},allowAllWhenEmpty:true});
  assert.match(read().text,/青铜纸镇/u);
  f.write(f.configFile,{...f.config,allow:{private:[' 123 ']}});
  assert.match(read().text,/青铜纸镇/u);
  f.write(f.configFile,{...f.config,deny:{privates:[' 123 ']}});
  assert.equal(read(),null);
  f.write(f.configFile,{...f.config,ownerQQ:'00123',biliBridge:undefined});
  assert.match(read().text,/青铜纸镇/u);
  f.write(f.configFile,{...f.config,biliBridge:{memory:{enabled:false}}});
  assert.equal(read(),null);
  f.write(f.configFile,f.config);
  f.write(f.triggerFile,{mode:'chat',sessions:{[f.sid]:{key:f.key}}});
  assert.equal(read(),null);
  f.write(f.triggerFile,{mode:'reserved2',sessions:{[f.sid]:{key:f.key}}});
  state=writePurposeStateSnapshot(state,state.state,{attempt:{...attempt,dispatch:{...dispatch,text:'mutated data'}}});
  assert.equal(read(),null,'a valid signature commits the private body, not only its request ID');
  state=writePurposeStateSnapshot(state,state.state,{attempt:{...attempt,dispatch}});
  assert.match(read().text,/青铜纸镇/);
  writePurposeStateSnapshot(state,{lastOutcome:'sent'},{attempt:null});
  assert.equal(read(),null);
});

test('authenticated old purpose bodies and our named runtime section can be removed independently', t => {
  const f=fixture(t);
  const ambient='【本轮】普通背景\n【本回合授权】这一轮没有主人消息触发。\n保留会话身份。';
  const prompt=buildPurposePrompt({ownerUin:'123',managedCredential:true});
  assert.doesNotMatch(prompt,/token 必填/);
  const old=f.seal(addQqGrowthScope(ambient+'\n'+prompt,{role:f.role,key:f.key}));
  const body=stripQqGrowthScope(stripWakeSeal(old));
  assert.equal(stripVerifiedQqPurposeBody(old,body,{dir:f.dir,sid:f.sid}),ambient);
  assert.equal(stripVerifiedQqPurposeBody(body,body,{dir:f.dir,sid:f.sid}),body,'the same title in an unsealed conversation stays verbatim');

  const retained={name:'other:context',text:'天气记忆仍然有效 <\\/system-reminder>'};
  const purpose={name:QQ_PURPOSE_CONTEXT_NAME,text:'旧目标中的青铜纸镇'};
  const message={role:'user',source:{kind:'runtime-context',form:'snapshot',sections:[retained,purpose]},
    content:[{type:'text',text:`<system-reminder>\n原宿主前缀\n\n${retained.text}\n\n${purpose.text}\n</system-reminder>`}]};
  const clean=stripQqPurposeProjection(message);
  assert.deepEqual(clean.source.sections,[retained]);
  assert.match(clean.content[0].text,/原宿主前缀/);
  assert.doesNotMatch(clean.content[0].text,/青铜纸镇/);
  assert.match(message.content[0].text,/青铜纸镇/);
  assert.equal(stripQqPurposeProjection({ ...message,source:{...message.source,sections:[purpose]} }),null);
});
