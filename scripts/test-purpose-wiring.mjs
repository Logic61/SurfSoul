// 目的机制接线：真实 bridge.js 的配置/预览/投递/发送回执/回合回执（VM 夹具，不连真 QQ）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { createPurposeAttempt, readPurposeStateSnapshot, writePurposeStateSnapshot } from '../src/purpose-state-store.js';
import * as qqPurposeRequest from '../src/qq-purpose-request.js';
import { isAuthenticatedQqWake, qqWakeId } from '../src/qq-wake-checkpoint.js';

let failures = 0;
async function test(name, run, options) {
  const h = await bridgeHarness({ ...options, config:{ ...options?.config,
    dsh:{ authToken:'fixture-only', qqEngine:'codex', ...options?.config?.dsh } } });
  try {
    h.setMode('reserved2');
    await run(h);
    console.log('PASS', name);
  } catch (error) {
    failures += 1;
    console.error('FAIL', name, error.message);
  } finally {
    await h.close();
  }
}

function readPurposeAdmission(h) {
  return readPurposeStateSnapshot(h.character ? path.join(h.character.dir,'purpose-outreach.json')
    : path.join(h.temp,'state','purpose-outreach.json')).attempt?.dispatch;
}

function seedOwner(h) {
  h.appendSocialV2Message('private:123', '主人', '明天面试有点紧张', '明天面试有点紧张', false, true, 'm1');
  h.appendSocialV2Message('private:123', '主人', '你最近在忙什么', '你最近在忙什么', false, true, 'm2');
}

const purposeVideoRef = 'bv:BV1111111111';
const purposeVideoText = '纸灯罩的蓝边折法很有意思，想和主人聊聊这次手工视频里的做法。';
function purposeSourceFixtures(now = Date.now()) {
  return {
    'state/bili-memory.json': { entries: [{id:purposeVideoRef,bvid:purposeVideoRef.slice(3),type:'video',
      title:'蓝边纸灯罩教程',text:purposeVideoText,at:new Date(now).toISOString(),score:16,favorite:true}] },
    'dsh/surfcore/memory/memory-card.json': { records:[] },
  };
}

function restrictPurposeVideo(h) {
  fs.writeFileSync(path.join(h.temp,'dsh','surfcore','memory','memory-card.json'),
    JSON.stringify({records:[],meta:{restrictedSourceRefs:[purposeVideoRef]}}));
}

await test('配置默认开、owner 回退到 config.ownerQQ', async (h) => {
  assert.equal(h.cfg.purpose.enabled, true);
  assert.equal(h.cfg.purpose.ownerUin, '123');
  assert.ok(h.cfg.purpose.quietStart);
  assert.ok(h.cfg.purpose.quietEnd);
});

await test('只读预览：会读素材/拼提示词，但不建会话、不投递、不改状态', async (h) => {
  seedOwner(h);
  const before = JSON.stringify(h.purposeState);
  const r = await h.runPurpose({ preview: true });
  assert.equal(r.ok, true);
  assert.equal(r.preview, true);
  assert.ok(r.materials.length >= 2);
  assert.ok(r.prompt.includes('【主动找主人 · 目的回合】'));
  assert.ok(r.prompt.includes('qq_send_private_message'));
  assert.ok(r.prompt.includes('明天面试有点紧张'));
  assert.equal(h.calls.prompts.length, 0);
  assert.equal(h.calls.created.length, 0);
  assert.equal(JSON.stringify(h.purposeState), before);
});

const desktopAttempt = createPurposeAttempt();
await test('桥接启动和强制投递都尊重桌宠的在途认领，回落预览读到最新次数', async (h) => {
  seedOwner(h);
  const file = path.join(h.temp, 'state', 'purpose-outreach.json');
  const before = readPurposeStateSnapshot(file);
  assert.equal(before.attempt.id, desktopAttempt.id);
  assert.equal((await h.runPurpose({ force: true })).reason, 'busy');
  assert.equal(h.calls.prompts.length, 0);
  assert.equal(readPurposeStateSnapshot(file).revision, before.revision);
  const settled = writePurposeStateSnapshot(before, { ...before.state, lastOutcome: 'sent', countToday: 3 });
  assert.equal((await h.runPurpose({ preview: true })).ok, true);
  assert.equal(h.purposeState.countToday, 3);
  assert.equal(readPurposeStateSnapshot(file).revision, settled.revision);
}, { files: {
  'state/purpose-outreach.json': { lastOutcome: 'pending', countToday: 2, purposeAttempt: desktopAttempt },
} });

await test('强制投递只给宿主留签名引用，完整正文只在本轮本地认领', async (h) => {
  seedOwner(h);
  const background = '# 角色卡：角色夹具';

  const r = await h.runPurpose({ force: true });
  assert.equal(r.ok, true);
  assert.equal(r.delivered, true);
  assert.equal(h.calls.prompts.length, 1);
  assert.equal(h.calls.prompts[0].sessionId, h.state.sessions['private:123']);
  assert.equal(h.purposeState.countToday, 1);
  assert.equal(h.purposeState.lastOutcome, 'pending');
  assert.equal(h.purposeState.nextFireAt, 0);
  assert.ok(r.selected?.text);
  const submission = h.calls.prompts[0];
  const text = submission.content[0].text;
  const admission = readPurposeAdmission(h);
  assert.equal(admission.requestId,submission.requestId);
  assert.equal(admission.sid,submission.sessionId);
  assert.equal(qqPurposeRequest.isQqPurposeWake(text),true);
  assert.equal(isAuthenticatedQqWake(path.join(h.temp,'state'),'private:123',text,submission.sessionId),true);
  assert.equal(admission.text.split(background).length-1,1);
  assert.equal(admission.text.includes('明天面试有点紧张'),true);
  assert.equal(text.includes(background) || text.includes('明天面试有点紧张'),false);
  const token = h.getSocialV2State('private:123').agentToken;
  assert.equal(text.includes(token) || admission.text.includes(token),false);
  const resolver = {dir:path.join(h.temp,'state'),sid:submission.sessionId,requestId:submission.requestId,readRole:()=>null};
  assert.equal(qqPurposeRequest.readQqPurposeForRequest(text,resolver)?.text,admission.text);
  assert.equal(qqPurposeRequest.readQqPurposeForRequest(text,{...resolver,sid:'another-session'}),null);
  assert.equal(qqPurposeRequest.readQqPurposeForRequest(text,{...resolver,now:admission.at+20*60_000+1}),null);
  await h.deliverPrompt('private:123','后台任务继续',{silent:true});
  assert.equal(h.calls.prompts.at(-1).content[0].text.includes(background),true);
  await h.deliverPrompt('private:123','后续普通任务',{silent:true});
  assert.equal(h.calls.prompts.at(-1).content[0].text.includes(background),false);
}, {files:{'dsh/surfcore/persona.md':'# 角色卡：角色夹具\n喜欢画画的测试角色'}});

await test('回合回执：真发了 = sent；内部备忘的「待续」进 pending', async (h) => {
  seedOwner(h);
  const r = await h.runPurpose({ force: true });
  assert.equal(r.ok, true);
  const sid = h.state.sessions['private:123'];
  h.alignTurnTriggerStart(sid,'private:123');
  await h.sendMessagesV2('private:123',['主人，明天面试的事……'],[],null,null,{purposeTool:true});
  h.notePurposeTurnEnded(sid, {
    reason: { kind: 'completed' },
    text: '【目的】关心一下面试\n【类型】关心\n【状态】待续\n【待续】面试结果出来再问一次',
  }, false, r.runId);
  assert.equal(h.purposeState.lastOutcome, 'sent');
  assert.equal(h.purposeState.attempts, 0);
  assert.ok(h.purposeState.lastSentAt > 0);
  assert.ok(h.purposeState.nextFireAt > Date.now());
  assert.equal(h.purposeState.history.at(-1).outcome, 'sent');
  assert.equal(h.purposeState.history.at(-1).origin, 'manual');
  assert.equal(h.purposeState.history.at(-1).carrier, 'qq');
  assert.equal(readPurposeAdmission(h),undefined);
  assert.equal(h.purposeState.pending.length, 1);
  assert.equal(h.purposeState.pending[0].text, '面试结果出来再问一次');
});

await test('同一私聊的外部发言和没有消息编号的宿主工具成功都不能给截图触发记送达', async h => {
  seedOwner(h);
  const key='private:123';
  const run=await h.runPurpose({screenTriggered:true,force:true});
  assert.equal(run.ok,true);
  const sid=h.state.sessions[key];
  h.alignTurnTriggerStart(sid,key);
  const outgoing=await h.sendMessagesV2(key,['操作者发出的普通消息'],[],null);
  assert.ok(outgoing[0].messageId);
  h.recordSentMessagesV2(key,outgoing);
  h.notePurposeTurnEnded(sid,{reason:{kind:'completed'}},true,'unrelated-run');
  assert.equal(h.purposeState.lastOutcome,'pending');
  h.notePurposeTurnEnded(sid,{reason:{kind:'completed'}},true,run.runId);
  assert.equal(h.purposeState.lastOutcome,'unconfirmed');
  assert.equal(h.purposeState.lastSentAt,0);
  assert.equal(h.purposeState.history.at(-1).carrier,'qq');
  assert.equal(h.purposeState.history.at(-1).origin,'screen');
});

await test('主动搭话只发图片时用实际图片网关回执结案', async h => {
  seedOwner(h);
  const key='private:123';
  const server=h.startConsoleServer();
  try {
    if (!server.listening) await new Promise(resolve=>server.once('listening',resolve));
    const run=await h.runPurpose({force:true});
    assert.equal(run.ok,true);
    const sid=h.state.sessions[key];
    h.alignTurnTriggerStart(sid,key);
    const image='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+k3ioAAAAASUVORK5CYII=';
    const response=await fetch(`http://127.0.0.1:${server.address().port}/api/socialV2/send-image`,{
      method:'POST',headers:{'content-type':'application/json','x-console-token':'fixture-console-token',
        'x-agent-token':h.getSocialV2State(key).agentToken},body:JSON.stringify({key,image}),
    });
    const result=await response.json();
    assert.equal(response.status,200,JSON.stringify(result));
    assert.equal(String(result.messageId),'9001');
    h.notePurposeTurnEnded(sid,{reason:{kind:'completed'}},false,run.runId);
    assert.equal(h.purposeState.lastOutcome,'sent');
    assert.equal(h.purposeState.history.at(-1).text,'[图片]');
  } finally {
    await new Promise(resolve=>server.close(resolve));
  }
});

const feedbackFixtureAt=Date.now()-60_000;
await test('真实桥接用已发编号处理明确引用，拒绝生效后待续仍保存在本地', async h => {
  const key='private:123';
  const run=await h.runPurpose({force:true});
  assert.equal(run.ok,true,JSON.stringify(run));
  assert.equal(run.selected.goalId,'g-feedback');
  const sid=h.state.sessions[key];
  h.alignTurnTriggerStart(sid,key);
  const [sent]=await h.sendMessagesV2(key,['要不要一起聊聊那张版画？'],[],null,null,{purposeTool:true});
  const followup='下次谈凹版墨水配方';
  h.notePurposeTurnEnded(sid,{reason:{kind:'completed'},text:`【目的】聊聊版画\n【状态】待续\n【待续】${followup}`},false,run.runId);
  const history=h.purposeState.history.at(-1);
  assert.equal(history.deliveryReceipts[0].ref,'qq|qq:'+key+':'+sent.messageId);
  assert.equal(h.purposeState.goals.find(g=>g.id==='g-feedback').confidence,0.5);
  assert.equal(h.purposeState.pending[0].goalId,'g-feedback');
  const quote='好啊，一起聊聊';
  h.appendSocialV2Message(key,'主人',quote,quote,true,true,'902',[],'123',[],false,[],[],sent.messageId);
  const preview=await h.runPurpose({preview:true});
  assert.equal(preview.ok,true,JSON.stringify(preview));
  assert.equal(preview.state.goals.find(g=>g.id==='g-feedback').status,'confirmed');
  assert.equal(h.purposeState.goals.find(g=>g.id==='g-feedback').status,'active','预览只读');
  assert.ok(preview.prompt.includes(followup));
  const decline='以后别再提这件事';
  h.appendSocialV2Message(key,'主人',decline,decline,true,true,'903',[],'123',[],false,[],[],sent.messageId);
  h.appendSocialV2Message(key,'主人','明天再说天气','明天再说天气',false,true,'904',[],'123');
  const after=await h.runPurpose({preview:true});
  assert.equal(after.goals.find(g=>g.id==='g-feedback').status,'rejected');
  assert.ok(!after.prompt?.includes(followup));
  assert.ok(!after.prompt?.includes('要不要一起聊聊那张版画'));
  assert.ok(!after.prompt?.includes(decline));
  assert.ok(after.prompt?.includes('明天再说天气'));
  assert.equal(h.purposeState.pending[0].text,followup);
},{
  config:{purpose:{minMaterials:0}},
  files:{'state/purpose-outreach.json':{goals:[{
    id:'g-feedback',owner:'self',domain:'share',object:{name:'版画练习'},intent:'想和主人聊聊版画练习',
    action:'share',confidence:0.5,value:0.9,status:'hypothesis',lastSeenAt:feedbackFixtureAt,
  }]}},
});

const persistedPurposeAt = Date.now() - 1000;
const refusalFixtureAt = Date.now()-60000;
const activeRefusalGoal={id:'g-live-refusal',owner:'self',domain:'share',object:{name:'版画'},intent:'想讲讲练习版画',
  status:'active',confidence:0.6,value:0.9,lastActionAt:refusalFixtureAt,attempts:1};
const refusalFixtureOptions={config:{purpose:{minMaterials:0}},files:{'state/purpose-outreach.json':{
  goals:[activeRefusalGoal],
  pending:[{id:'p-print',goalId:activeRefusalGoal.id,text:'下次补一段配墨流程',createdAt:refusalFixtureAt}],
  history:[{at:refusalFixtureAt,outcome:'sent',carrier:'qq',origin:'manual',purpose:'说说以前刻过的样张',
    goalId:activeRefusalGoal.id,deliveryReceipts:[{ref:'qq|qq:private:123:831',at:refusalFixtureAt}]}],
}}};

await test('目的已入箱后，主人拒绝引用旧平台回执，模型组包和发送都停止', async h => {
  const key='private:123';
  const run=await h.runPurpose({force:true});
  assert.equal(run.selected?.goalId,activeRefusalGoal.id);
  const dispatch=h.calls.prompts.at(-1);
  const text=dispatch.content[0].text;
  const resolve=()=>qqPurposeRequest.readQqPurposeForRequest(text,{dir:path.join(h.temp,'state'),sid:dispatch.sessionId,
    requestId:dispatch.requestId,readRole:()=>h.character});
  assert.ok(resolve()?.text);
  const decline='以后别再提这件事';
  h.appendSocialV2Message(key,'主人',decline,decline,true,true,'841',[],'123',[],false,[],[],'999');
  assert.ok(resolve()?.text,'另一条被引用的消息保持当前任务可用');
  h.alignTurnTriggerStart(dispatch.sessionId,key);
  h.appendSocialV2Message(key,'主人',decline,decline,true,true,'842',[],'123',[],false,[],[],'831');
  assert.equal(resolve(),null,'供应商组包不得再见已经拒绝的目的');
  const calls=h.calls.http.filter(row=>row.url.endsWith('/send_private_msg')).length;
  await assert.rejects(h.sendMessagesV2(key,['已失效的配墨草稿'],[],null,null,{purposeTool:true}),{statusCode:409});
  assert.equal(h.calls.http.filter(row=>row.url.endsWith('/send_private_msg')).length,calls);
  h.notePurposeTurnEnded(dispatch.sessionId,{reason:{kind:'completed'}},false,run.runId);
  assert.equal(h.purposeState.lastOutcome,'interrupted');
  assert.equal(h.purposeState.goals.find(goal=>goal.id===activeRefusalGoal.id).status,'rejected');
},refusalFixtureOptions);

await test('首条主动发言送达后被明确引用拒绝，余下草稿停止且首条保留回执', async h => {
  const key='private:123';
  const run=await h.runPurpose({force:true});
  assert.equal(run.selected?.goalId,activeRefusalGoal.id);
  const sid=h.state.sessions[key];
  h.alignTurnTriggerStart(sid,key);
  const [sent]=await h.sendMessagesV2(key,['这是该目标的第一条消息'],[],null,null,{purposeTool:true});
  let entered, release;
  const atGateway=new Promise(resolve=>{entered=resolve;});
  const wait=new Promise(resolve=>{release=resolve;});
  const block=h.queueQqSend(key,async()=>{entered();await wait;});
  await atGateway;
  const queued=h.sendMessagesV2(key,['这是同一目标已经排队的第二条消息'],[],null,null,{purposeTool:true});
  const stopped=queued.then(()=>null,error=>error);
  let providerView;
  try {
    const decline='以后别再提这件事';
    h.appendSocialV2Message(key,'主人',decline,decline,true,true,'843',[],'123',[],false,[],[],sent.messageId);
    const admitted=h.calls.prompts.at(-1);
    providerView=qqPurposeRequest.readQqPurposeForRequest(admitted.content[0].text,{
      dir:path.join(h.temp,'state'),sid,requestId:admitted.requestId,readRole:()=>h.character,
    });
  } finally {
    release();
    await block;
  }
  assert.equal(providerView===null,true,'首条已发回执在结案前向组包提供同一目标的证据');
  assert.equal((await stopped)?.statusCode,409);
  h.notePurposeTurnEnded(sid,{reason:{kind:'completed'},text:'【目的】继续配墨\n【状态】待续\n【待续】补一条配墨做法'},true,run.runId);
  assert.equal(h.purposeState.lastOutcome,'sent');
  assert.equal(h.purposeState.history.at(-1).deliveryReceipts.length,1);
  assert.equal(h.purposeState.goals.find(goal=>goal.id===activeRefusalGoal.id).status,'rejected');
  assert.ok(!h.purposeState.pending.some(row=>row.text==='补一条配墨做法'));
},refusalFixtureOptions);

const sourceBoundGoal = { id:'goal-paper', owner:'self', domain:'share', object:{name:'纸灯罩'},
  intent:'回头追问旧纸灯罩', evidence:[{id:`bili:${purposeVideoRef}`,source:'bili',text:purposeVideoText,at:persistedPurposeAt}],
  status:'confirmed', confidence:0.95, value:0.9, lastSeenAt:persistedPurposeAt, expiresAt:persistedPurposeAt+86400000 };
const sourceBoundHistory = {at:persistedPurposeAt,outcome:'sent',goalId:sourceBoundGoal.id,purpose:'旧纸灯罩已经发过'};
const sourceBoundPending = {id:'memo-paper',text:'旧纸灯罩别忘了问',source:'memo',kind:'curiosity',
  createdAt:persistedPurposeAt,expiresAt:persistedPurposeAt+86400000};
await test('已撤回的持久目标、待续、旧历史与新素材均不进入实际 QQ 目的；本地记录继续保留', async h => {
  seedOwner(h);
  restrictPurposeVideo(h);
  const denied = /纸灯罩|蓝边折法/;
  const preview = await h.runPurpose({preview:true});
  assert.equal(preview.ok,true);
  assert.equal(denied.test(JSON.stringify(preview)),false);
  assert.equal(denied.test(h.buildWakePromptV2('private:123','question')),false);
  const result = await h.runPurpose({force:true});
  assert.equal(result.ok,true);
  const captured = h.calls.prompts[0].content[0].text;
  assert.equal(denied.test(captured),false);
  assert.equal(denied.test(readPurposeAdmission(h).text),false);
  assert.equal(readPurposeAdmission(h).text.includes('明天面试有点紧张'),true);
  const disk = readPurposeStateSnapshot(path.join(h.temp,'state','purpose-outreach.json')).state;
  assert.equal(disk.goals.some(goal=>goal.id===sourceBoundGoal.id),true);
  assert.equal(disk.pending.some(pending=>pending.id===sourceBoundPending.id),true);
}, {config:{biliBridge:{enabled:true,memory:{enabled:true}}},files:{...purposeSourceFixtures(),
  'state/purpose-outreach.json':{goals:[sourceBoundGoal],pending:[sourceBoundPending],history:[sourceBoundHistory],lastPurpose:sourceBoundHistory.purpose}}});

await test('宿主离线的主动意图不进入普通补投，等待建立会话时撤回也不提交旧目的', async h => {
  seedOwner(h);
  h.setReady(false);
  assert.equal((await h.runPurpose({force:true})).reason,'purpose-deferred');
  h.setReady(true);
  await h.flushQueue();
  assert.equal(h.calls.prompts.length,0);
  const create = h.api.sessions.create;
  const entering = Promise.withResolvers();
  const resume = Promise.withResolvers();
  h.api.sessions.create = async params => {
    entering.resolve();
    await resume.promise;
    return create(params);
  };
  const pending = h.runPurpose({force:true});
  await Promise.race([entering.promise,pending.then(()=>{throw new Error('目的未等候会话创建');})]);
  restrictPurposeVideo(h);
  resume.resolve();
  const aborted = await pending;
  assert.equal(aborted.reason,'purpose-source-changed');
  assert.equal(h.calls.prompts.length,0);
  assert.equal(h.purposeState.countToday,0);
}, {config:{biliBridge:{enabled:true,memory:{enabled:true}}},files:purposeSourceFixtures()});

await test('实际 QQ 文本工具避免送出已撤回的目的草稿，晚到的备忘也不写入待续', async h => {
  seedOwner(h);
  const key='private:123';
  const run=await h.runPurpose({force:true});
  assert.equal(run.ok,true);
  assert.equal(readPurposeAdmission(h).text.includes('蓝边纸灯罩'),true);
  assert.equal(h.calls.prompts[0].content[0].text.includes('蓝边纸灯罩'),false);
  const sid=h.state.sessions[key];
  h.alignTurnTriggerStart(sid,key);
  restrictPurposeVideo(h);
  const server=h.startConsoleServer();
  try {
    if (!server.listening) await new Promise(resolve=>server.once('listening',resolve));
    const response=await fetch(`http://127.0.0.1:${server.address().port}/api/socialV2/send-message`,{
      method:'POST',headers:{'content-type':'application/json','x-console-token':'fixture-console-token',
        'x-agent-token':h.getSocialV2State(key).agentToken},body:JSON.stringify({key,messages:'问问蓝边纸灯罩怎么做'})});
    assert.equal(response.status,409);
    assert.equal(h.calls.sent.length,0);
    h.notePurposeTurnEnded(sid,{reason:{kind:'completed'},text:'【目的】旧纸灯罩\n【状态】待续\n【待续】再问旧纸灯罩'},false,run.runId);
    assert.equal(h.purposeState.pending.length,0);
  } finally {
    await new Promise(resolve=>server.close(resolve));
  }
}, {config:{biliBridge:{enabled:true,memory:{enabled:true}}},files:purposeSourceFixtures()});

await test('宿主先发回合回执再确认投递时也只结算一次', async h => {
  seedOwner(h);
  const accept = h.api.sessions.prompt;
  h.api.sessions.prompt = async request => {
    const admission=readPurposeAdmission(h);
    assert.equal(admission.requestId,request.requestId);
    h.alignTurnTriggerStart(request.sessionId,'private:123');
    h.notePurposeTurnEnded(request.sessionId,{reason:{kind:'completed'},text:''},false,h.activeTurnTriggers.get(request.sessionId).purposeRunId);
    return accept(request);
  };
  const result = await h.runPurpose({force:true});
  assert.equal(result.ok,true);
  assert.equal(result.delivered,true);
  assert.equal(h.purposeState.countToday,1);
  assert.equal(h.purposeState.lastOutcome,'silent');
  assert.equal(h.purposeState.history.length,1);
  assert.equal(readPurposeAdmission(h),undefined);
});

await test('原生 DeepSeek 的目的引用按实际宿主编号登记，拒收后依原尝试清除凭据', async h => {
  seedOwner(h);
  h.api.sessions.prompt = async request => {
    const admission = readPurposeAdmission(h);
    assert.equal(admission.requestId,request.requestId);
    assert.equal(admission.sid,request.sessionId);
    assert.deepEqual(admission.role.slice(0,2),[h.character.id,h.character.epoch]);
    assert.equal(admission.text.includes('明天面试有点紧张'),true);
    const resolver = {dir:path.join(h.temp,'state'),sid:request.sessionId,requestId:request.requestId,readRole:()=>h.character};
    assert.equal(qqPurposeRequest.readQqPurposeForRequest(request.content[0].text,resolver)?.text,admission.text);
    assert.equal(qqPurposeRequest.readQqPurposeForRequest(request.content[0].text,
      {...resolver,readRole:()=>({...h.character,epoch:h.character.epoch+1})}),null);
    const state = JSON.parse(fs.readFileSync(path.join(h.temp,'state','turn-triggers.json'),'utf8'));
    const ids = state.sessions[request.sessionId].nativeToolAdmissions;
    assert.equal(ids.some(record=>record.requestId===request.requestId && record.wakeId===qqWakeId(request.content[0].text)),true);
    return {result:{ok:false,error:{code:'fixture-reject',message:'fixture rejects this turn'}}};
  };
  const result = await h.runPurpose({force:true});
  assert.equal(result.reason,'delivery-failed');
  assert.equal(h.purposeState.countToday,0);
  assert.equal(readPurposeAdmission(h),undefined);
}, {config:{dsh:{qqEngine:'deepseek'}},character:{id:'purpose-fixture',epoch:7}});

await test('缺少支持该凭据的 QQ 接入时不认领、不降级投递正文', async h => {
  seedOwner(h);
  assert.equal((await h.runPurpose({force:true})).reason,'purpose-deferred');
  assert.equal(h.calls.created.length,0);
  assert.equal(h.calls.prompts.length,0);
  assert.equal(h.purposeState.countToday,0);
  assert.equal(readPurposeAdmission(h),undefined);
}, {config:{dsh:{qqEngine:''}}});

await test('总开关关闭时仅手动试一次的本轮凭据仍然可读', async h => {
  seedOwner(h);
  assert.equal((await h.runPurpose({})).reason,'disabled');
  assert.equal((await h.runPurpose({force:true})).ok,true);
  const submission=h.calls.prompts[0];
  const admission=readPurposeAdmission(h);
  assert.equal(admission.allowDisabled,true);
  const resolver = {dir:path.join(h.temp,'state'),sid:submission.sessionId,requestId:submission.requestId,readRole:()=>null};
  assert.equal(qqPurposeRequest.readQqPurposeForRequest(submission.content[0].text,resolver)?.text,admission.text);
}, {config:{purpose:{enabled:false}}});

await test('回合回执：没发消息且正常结束 = silent，不重试', async (h) => {
  seedOwner(h);
  const r = await h.runPurpose({ force: true });
  const sid = h.state.sessions['private:123'];
  h.notePurposeTurnEnded(sid, { reason: { kind: 'completed' }, text: '【目的】无【状态】跳过' }, false, r.runId);
  assert.equal(r.ok, true);
  assert.equal(h.purposeState.lastOutcome, 'silent');
  assert.equal(h.purposeState.attempts, 0);
  assert.ok(h.purposeState.nextFireAt > Date.now());
});

const pad2 = (n) => String(n).padStart(2, '0');
const clockOf = (ms) => {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};
await test('安静时段：非强制不投递；force 仍可手动试一次', async (h) => {
  seedOwner(h);
  h.purposeState.nextFireAt = 0;
  const quiet = await h.runPurpose({});
  assert.equal(quiet.ok, false);
  assert.equal(quiet.reason, 'quiet');
  assert.equal(h.calls.prompts.length, 0);
  const r = await h.runPurpose({ force: true });
  assert.equal(r.ok, true);
  assert.equal(h.calls.prompts.length, 1);
}, {
  config: {
    purpose: {
      quietStart: clockOf(Date.now() - 60 * 60 * 1000),
      quietEnd: clockOf(Date.now() + 60 * 60 * 1000),
    },
  },
});

await test('启动预热：不投递，但把人格/记忆/群聊素材变成 goals 写进状态', async (h) => {
  seedOwner(h);
  h.appendSocialV2Message('group:456', '群友', '那个养鱼游戏怎么玩啊', '那个养鱼游戏怎么玩啊', false, false, 'm3');
  await h.warmPurposeState();
  assert.ok(h.purposeState.goals.length >= 1, '预热后应有目标假设');
  assert.ok(h.purposeState.drives.connect >= 0, '预热后驱动应落盘');
  assert.ok(h.purposeState.observations.length >= 1, '预热后观察账本应有条目');
  assert.ok(h.purposeState.lastCandidateCount >= 1, '预热后应能算出候选');
  assert.equal(h.calls.prompts.length, 0, '预热不能投递');
});

await test('关掉总开关：非强制不投递；模式不对也不投递', async (h) => {
  seedOwner(h);
  h.cfg.purpose.enabled = false;
  const r = await h.runPurpose({});
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'disabled');
  h.cfg.purpose.enabled = true;
  h.setMode('chat');
  const r2 = await h.runPurpose({});
  assert.equal(r2.ok, false);
  assert.equal(r2.reason, 'mode');
});

// ── 看屏幕闸门（2026-11-07）：QQ 载体出发前通过 pet-api 问插件；拒绝就不投递，调不通 fail-open ──
// 为什么要有这几条：闸门挂在 bridge.js 的目的出发链路里，插件侧看屏幕/抽签再稳，桥接这一跳
// 断线（host.json 没写、pet-api 没起来、返回格式变了）都会让「QQ 载体不看屏幕」悄悄回退。
const PET_SCREEN_HOST = JSON.stringify({
  version: 1,
  baseUrl: 'http://127.0.0.1:5999',
  token: 'f'.repeat(48),
  api: '/dsh-surfcore/pet-api',
  pluginVersion: 'test',
  updatedAt: '2026-11-07T00:00:00.000Z',
});
const screenGateOptions = (fetchImpl, screen = { enabled: true, retryMin: 10 }) => ({
  config: {
    purpose: {
      enabled: true,
      // 不落安静时段、不等主人空闲：让「自动轮次」在任意运行时刻都能走到闸门。
      quietStart: '00:00', quietEnd: '00:00', idleThresholdMs: 0, dailyMax: 4,
      screen,
    },
  },
  files: { 'dsh/surfcore/pet/host.json': PET_SCREEN_HOST },
  globals: { fetch: fetchImpl },
});

const gateUrls = [];
const sourceGateReached = Promise.withResolvers();
const sourceGateResume = Promise.withResolvers();
const sourceGateFixture = screenGateOptions(async () => {
  sourceGateReached.resolve();
  await sourceGateResume.promise;
  return {ok:true,status:200,json:async()=>({ok:true,allow:true})};
});
await test('等待看屏幕判定时撤回来源，放行后也不创建 QQ 会话', async h => {
  seedOwner(h);
  h.purposeState.nextFireAt=0;
  const pending=h.runPurpose({});
  await Promise.race([sourceGateReached.promise,pending.then(()=>{throw new Error('目的未等候看屏幕判定');})]);
  restrictPurposeVideo(h);
  sourceGateResume.resolve();
  assert.equal((await pending).reason,'purpose-source-changed');
  assert.equal(h.calls.created.length,0);
  assert.equal(h.calls.prompts.length,0);
  assert.equal(h.purposeState.countToday,0);
}, {...sourceGateFixture,config:{...sourceGateFixture.config,biliBridge:{enabled:true,memory:{enabled:true}}},
  files:{...sourceGateFixture.files,...purposeSourceFixtures()}});

await test('看屏幕闸门：插件拒绝 → 不建会话/不投递，lastSkip 记 screen-lottery', async (h) => {
  seedOwner(h);
  h.purposeState.nextFireAt = 0;
  h.purposeState.countToday = 0;
  gateUrls.length = 0;
  const r = await h.runPurpose({});
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'screen-lottery');
  assert.equal(gateUrls.length, 1, '出发前应向 pet-api 要一次决定');
  assert.ok(gateUrls[0].endsWith('/dsh-surfcore/pet-api/purpose/screen/decide'), `闸门应走 pet-api：${gateUrls[0]}`);
  assert.equal(h.calls.created.length, 0, '被闸门拦下时不应创建会话');
  assert.equal(h.calls.prompts.length, 0, '被闸门拦下时不应投递提示词');
  assert.equal(h.purposeState.lastSkip?.reason, 'screen-lottery', '拒绝原因要落进状态，便于排障');
}, screenGateOptions(async (url) => {
  gateUrls.push(String(url));
  return {
    ok: true,
    status: 200,
    json: async () => ({ ok: true, allow: false, reason: 'screen-lottery', kind: 'deny', retryMs: 900000, at: Date.now(), p: 0.85, u: 0.93, x: 0.75, degraded: false }),
  };
}));

await test('看屏幕闸门：插件放行 → 返回决定对象（allow=true）', async (h) => {
  const decision = await h.purposeScreenGateDecision();
  assert.equal(decision?.allow, true);
  assert.equal(decision?.reason, 'screen-ok');
}, screenGateOptions(async () => ({
  ok: true,
  status: 200,
  json: async () => ({ ok: true, allow: true, reason: 'screen-ok', kind: 'ok', retryMs: 0, at: Date.now() }),
})));

await test('看屏幕闸门：pet-api 调不通 → null（fail-open，不阻断排程）', async (h) => {
  const decision = await h.purposeScreenGateDecision();
  assert.equal(decision, null);
}, screenGateOptions(async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:5999'); }));

let disabledFetchCalls = 0;
await test('看屏幕闸门：screen 关闭时根本不发请求（返回 null）', async (h) => {
  disabledFetchCalls = 0;
  const decision = await h.purposeScreenGateDecision();
  assert.equal(decision, null);
  assert.equal(disabledFetchCalls, 0);
}, screenGateOptions(async () => {
  disabledFetchCalls += 1;
  throw new Error('should not fetch');
}, { enabled: false }));

// ── perLook（2026-11-08）：每张截图抽签触发；定时器让位，screenTriggered 可越过 nextFireAt ──
const perLookPurposeConfig = {
  enabled: true,
  quietStart: '00:00', quietEnd: '00:00', idleThresholdMs: 0, dailyMax: 6,
  gapMinMs: 60 * 60 * 1000, gapMaxMs: 2 * 60 * 60 * 1000,
  screen: { enabled: true, interruptTrigger: 'perLook', targetPerDay: 6, triggerMinGapMin: 20 },
};

await test('perLook：截图管道健康时，定时器不再出发（只由每张截图抽中触发）', async (h) => {
  seedOwner(h);
  h.purposeState.nextFireAt = 0;
  h.purposeState.countToday = 0;
  const r = await h.runPurpose({});
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'screen-trigger-mode');
  assert.equal(h.calls.created.length, 0, '定时轮次不应创建会话');
  assert.equal(h.calls.prompts.length, 0, '定时轮次不应投递');
}, {
  config: { purpose: perLookPurposeConfig },
  files: { 'dsh/surfcore/pet/host.json': PET_SCREEN_HOST },
  globals: { fetch: async (url) => {
    if (String(url).endsWith('/purpose/screen')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, screen: { last: { ok: true, at: Date.now() } } }) };
    }
    throw new Error(`unexpected fetch ${url}`);
  } },
});

await test('perLook：截图管道坏了 → 定时器兜底出发（fail-open）', async (h) => {
  seedOwner(h);
  h.purposeState.nextFireAt = 0;
  h.purposeState.countToday = 0;
  const r = await h.runPurpose({});
  assert.equal(r.ok, true);
  assert.equal(r.delivered, true);
  assert.equal(h.calls.prompts.length, 1, '截图管道不可用时定时器应兜底投递');
}, {
  config: { purpose: perLookPurposeConfig },
  files: { 'dsh/surfcore/pet/host.json': PET_SCREEN_HOST },
  globals: { fetch: async (url) => {
    if (String(url).endsWith('/purpose/screen')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, screen: { last: { ok: false, at: Date.now() - 60 * 60 * 1000, error: 'boom' } } }) };
    }
    throw new Error(`unexpected fetch ${url}`);
  } },
});

await test('perLook：screenTriggered 触发越过 nextFireAt 并投递（不再重复抽签）', async (h) => {
  seedOwner(h);
  h.purposeState.nextFireAt = Date.now() + 60 * 60 * 1000; // 定时器还在等，但截图抽中可以直接出发
  h.purposeState.countToday = 0;
  const r = await h.runPurpose({ screenTriggered: true });
  assert.equal(r.ok, true);
  assert.equal(r.delivered, true);
  assert.equal(h.calls.prompts.length, 1, '截图触发应真的投递');
  assert.equal(h.purposeState.countToday, 1, '投递占用今日次数');
  const sid=h.state.sessions['private:123'];
  h.alignTurnTriggerStart(sid,'private:123');
  h.notePurposeOutbound('old-purpose','901','迟到的已发回执','text');
  h.notePurposeOutbound(r.runId,'0','当前回合只有空回执','text');
  h.notePurposeTurnEnded(sid,{reason:{kind:'completed'}},false,r.runId);
  assert.equal(h.purposeState.lastOutcome,'unconfirmed');
  assert.equal(h.purposeState.history.at(-1).origin,'screen');
}, {
  config: { purpose: perLookPurposeConfig },
  globals: { fetch: async () => { throw new Error('perLook 触发不应再调 pet-api 抽签'); } },
});

await test('perLook：screenTriggered 也受每日上限约束（越过排程不等于越过硬闸）', async (h) => {
  seedOwner(h);
  h.purposeState.nextFireAt = 0;
  h.purposeState.countToday = 6;
  const r = await h.runPurpose({ screenTriggered: true });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'daily-max');
  assert.equal(h.calls.prompts.length, 0);
}, { config: { purpose: perLookPurposeConfig } });

console.log(`\n${failures ? 'FAILED' : 'OK'}（purpose wiring）`);
process.exitCode = failures ? 1 : 0;


