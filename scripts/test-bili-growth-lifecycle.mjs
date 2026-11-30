import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

function write(file,value) {
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,typeof value==='string' ? value : JSON.stringify(value),'utf8');
}

const observations=[
  {bvid:'BV11Test0001',title:'合成片名青釉镜子'},
  {bvid:'BV11Test0002',title:'合成片名白棉钟表'},
];
const thought='我喜欢看纪录片。';
const expectedHabit='选片时可以自然提起自己喜欢看纪录片。';
const firstPersona='角色甲的纸鸢底稿';
const secondPersona='角色乙的树影底稿';
const privateHabit='私聊提醒时用金桂暗语。';
const ownerKey='private:123';
const groupKey='group:456';
const friendKey='private:8';
const day=24*60*60_000;

async function independentDelivery(candidate,scratch,dshHome,sharedView,registerWhaleSharedContext) {
  const root=path.resolve(candidate);
  const [{createSessionDelivery},{currentRoleKey,keyForIdentity,keyFromSessionId}]=await Promise.all([
    import(pathToFileURL(path.join(root,'lib','session-delivery.js')).href),
    import(pathToFileURL(path.join(root,'tools','lib','role-scope.mjs')).href),
  ]);
  const config=path.join(scratch,'independent-config.json');
  const task='本轮独立 B 站回放任务。';
  const requests=[];
  const personas=new Map();
  const roleKey=()=>currentRoleKey({home:dshHome,config});
  const readConfig=()=>JSON.parse(fs.readFileSync(config,'utf8'));
  let contributor;
  const delivery=createSessionDelivery({
    controller:{
      async create({sessionId}) { personas.set(sessionId,''); },
      async prompt(request) {
        assert.ok(personas.has(request.sessionId),'the candidate sends only to its mock-created DSH session');
        const body=request.content[0].text;
        const persona=/(?:^|\n)［当前人设］([\s\S]*?)(?=\n［可共享记忆，以此为准］|\n本轮独立 B 站回放任务。$)/u.exec(body)?.[1];
        if (delivery.activeSharedSession?.(request.sessionId)) {
          assert.equal(persona,undefined,'accepted queue text carries no copy of the mutable persona or facts');
          assert.doesNotMatch(body,/［可共享记忆/);
          const text=contributor.text({agent:{session:{header:{id:request.sessionId}}}});
          personas.set(request.sessionId,text.split('\n［可共享记忆')[0].replace(/^［当前人设］/u,''));
        } else if (persona!==undefined) personas.set(request.sessionId,persona);
        requests.push(request.sessionId);
        return {accepted:true};
      },
    },
    dshHome:path.join(scratch,'independent-session'),cwd:scratch,sessionId:'bili-whale',
    config:readConfig,sharedView,roleKey,
    sharedAtRequest:()=>typeof delivery.activeSharedSession==='function' && registerWhaleSharedContext({
      get:()=>({context(value){ if (value.name === 'surfcore:whale-shared') contributor=value; }}),
    },{
      readBinding:()=>readConfig().sharedMemory,
      recognizesSession:id=>!!keyFromSessionId(id),
      isCurrentSession:(id,identity)=>delivery.activeSharedSession(id) &&
        (!identity || keyFromSessionId(id)===keyForIdentity(identity)),
    }),
    cli:path.join(root,'tools','bili.mjs'),persona:()=>assert.fail('shared delivery cannot read a legacy persona'),
  });
  const send=()=>delivery.send({content:[{type:'text',text:task}]},new AbortController().signal);
  return {
    async view(active) {
      write(config,{sharedMemory:{character:active.id},personaOncePerSession:true});
      const count=requests.length;
      await send();
      assert.equal(requests.length,count+1);
      const sessionId=requests.at(-1);
      assert.equal(keyFromSessionId(sessionId),roleKey());
      assert.ok(delivery.allowsSession(sessionId));
      return personas.get(sessionId);
    },
    async assertStale() {
      const count=requests.length;
      assert.equal(delivery.allowsSession(requests.at(-1)),false);
      await assert.rejects(send(),{code:'BILI_ROLE_STALE'});
      assert.equal(requests.length,count,'a stale Bili role never reaches the host');
    },
  };
}

test('one approved Bili observation reaches the same role across QQ, Pet and Bili until its evidence changes', async t=>{
  const scratch=fs.mkdtempSync(path.join(os.tmpdir(),'surfcore-bili-lifecycle-'));
  const dshHome=path.join(scratch,'dsh');
  const state=path.join(dshHome,'surfcore');
  const configRoot=path.join(scratch,'repo');
  const previousEnv={DSH_HOME:process.env.DSH_HOME,SURFCORE_ROOT:process.env.SURFCORE_ROOT};
  const previousFetch=globalThis.fetch;
  const bridges=[];
  t.after(async()=>{
    try { await Promise.all(bridges.map(h=>h.close())); }
    finally {
      globalThis.fetch=previousFetch;
      for (const [name,value] of Object.entries(previousEnv)) {
        if (value===undefined) delete process.env[name];
        else process.env[name]=value;
      }
      const target=fs.realpathSync(scratch);
      assert.equal(path.dirname(target),fs.realpathSync(os.tmpdir()));
      assert.match(path.basename(target),/^surfcore-bili-lifecycle-[\w-]+$/u);
      fs.rmSync(target,{recursive:true});
    }
  });
  process.env.DSH_HOME=dshHome;
  process.env.SURFCORE_ROOT=configRoot;
  globalThis.fetch=()=>{throw Error('Fixture network is disabled');};
  write(path.join(configRoot,'src','bridge.js'),'// synthetic path marker');
  write(path.join(configRoot,'config.json'),{ownerQQ:123,allow:{private:['123','8'],groups:['456']}});
  write(path.join(state,'config.json'),{version:1,memoryCard:{enabled:true},pet:{chat:{enabled:true,remember:false}}});

  // These path-sensitive modules must all resolve through the same temporary role store.
  const [characters,{bridgeHarness},{createOpenAiAdapter},{createPetChatService},
    {boundCharacter,recordExperience,sharedView,registerWhaleSharedContext},{memoryCardPromptBlock,runMemoryCardMaintenance},
    {registerBiliGrowthContext},{biliSessionWorkspace},{registerNativeQqGrowth}] = await Promise.all([
    import('../src/character-persona.js'),import('./audit-bridge-harness.mjs'),
    import('../plugins/surfcore/lib/qq-codex-provider.js'),import('../plugins/surfcore/lib/pet-chat.js'),
    import('../plugins/surfcore/lib/whale-memory.js'),import('../plugins/surfcore/lib/memory-card.js'),
    import('../plugins/surfcore/lib/bili-growth-context.js'),import('../plugins/surfcore/lib/bili-session-workspace.js'),
    import('../plugins/surfcore/lib/qq-native-growth.js'),
  ]);
  const {createCharacter,switchCharacter,readCurrentCharacter,characterPaths,activePersonaFile,activeMemoryPaths,
    activeBiliDir,activePlatformStateDir,isCurrentEpoch}=characters;
  const globals={readCurrentCharacter,characterPaths,activePersonaFile,activeMemoryPaths,activeBiliDir,
    activePlatformStateDir,isCurrentEpoch};
  createCharacter({id:'role-a',name:'角色甲',personaText:'# '+firstPersona});
  createCharacter({id:'role-b',name:'角色乙',personaText:'# '+secondPersona});
  switchCharacter('role-a');
  const roleA=readCurrentCharacter();
  const bindingA={character:roleA.id};
  const paths=activeMemoryPaths();
  const start=boundCharacter(bindingA);
  const candidate=process.env.SURFCORE_BILI_WHALE_CANDIDATE;
  const delivery=candidate ? await independentDelivery(candidate,scratch,dshHome,sharedView,registerWhaleSharedContext) : null;
  let messageNumber=100;

  async function startQq(qqEngine='openai-api') {
    const dsh=qqEngine==='deepseek' ? {qqEngine,provider:'deepseek-official',model:'deepseek-flash'} : {qqEngine};
    const h=await bridgeHarness({globals,config:{ownerQQ:123,allow:{private:['123','8'],groups:['456']},dsh}});
    bridges.push(h);
    h.setMode('reserved2');
    return h;
  }

  async function command(h,action) {
    const before=h.calls.sent.length;
    await h.handleIncoming('private','123',{user_id:'123',self_id:'99',message_id:String(++messageNumber),
      message:[{type:'text',data:{text:'/growth '+action}}]},h.cfg);
    assert.equal(h.calls.sent.length,before+1,'the real QQ owner entry point sends one answer to its mock gateway');
    return String(h.calls.sent.at(-1).text);
  }

  async function approve(h,id) {
    const preview=await command(h,'preview '+id);
    const nonce=/确认请发 \/growth approve [a-f0-9]+ ([a-f0-9]+)$/u.exec(preview)?.[1];
    assert.ok(nonce,'the preview returns a fresh approval nonce');
    assert.match(await command(h,'approve '+id+' '+nonce),/已批准/u);
    return preview;
  }

  async function wake(h,key) {
    const isOwner=key===ownerKey;
    const incoming='先聊聊今天的见闻。';
    h.appendSocialV2Message(key,isOwner?'主人':'另一位来信者',incoming,incoming,false,isOwner,String(++messageNumber),[],
      isOwner?'123':'8',[]);
    const before=h.calls.prompts.length;
    assert.equal((await h.deliverPrompt(key,'',{wakeReason:'question',silent:true})).ok,true);
    assert.equal(h.calls.prompts.length,before+1);
    return h.calls.prompts.at(-1);
  }

  async function qqRequest(h,dispatch) {
    let captured;
    const adapter=createOpenAiAdapter({},async ({system,input})=>{
      const messages=JSON.parse(input[0].text).messages;
      captured=system+'\n'+messages.flatMap(message=>message.content.map(block=>block.text ?? '')).join('\n');
      return {output:{action:'end',arguments:'{}',text:''}};
    },undefined,{stateDir:path.join(h.temp,'state'),readGrowthRole:readCurrentCharacter});
    await Array.fromAsync(adapter.stream({model:'gpt-4o',sessionId:dispatch.sessionId,
      messages:[{role:'user',content:dispatch.content}],tools:[]}));
    assert.ok(captured,'the actual common adapter handed its request to the fixture provider');
    return captured;
  }

  async function nativeQq(h,dispatch) {
    let preStep,contributor;
    registerNativeQqGrowth({on:(name,handler)=>{if (name === 'agent/pre-step') preStep=handler;},
      get:()=>({context:entry=>{if (entry.name === 'surfcore:qq-native-growth') contributor=entry;}}),
    },{stateDir:path.join(h.temp,'state'),readRole:readCurrentCharacter});
    assert.ok(dispatch.requestId,'the real native bridge signs the host request identity');
    const agent={session:{header:{id:dispatch.sessionId},surface:{nodes:[]},eventAt(){},append(){}}};
    const modelSelection={provider:'deepseek-official',model:'deepseek-flash'};
    const signal=new AbortController().signal;
    const context={agent,modelSelection,signal};
    const messages=[{role:'user',id:'admitted-'+dispatch.requestId,source:{kind:'user',rpcId:dispatch.requestId},content:dispatch.content}];
    const decision=await preStep({...context,messages},async()=>({kind:'enter',messages}));
    assert.equal(decision.kind,'enter');
    return ()=>contributor.text(context);
  }

  let petRequest;
  const pet=createPetChatService({stateDir:state,ctx:{get(name) {
    if (name==='agentDefaultModel') return {currentSelection:()=>({provider:'fixture',model:'fixture'})};
    if (name==='llm') return {async *stream(options) {
      petRequest=options.system;
      yield {type:'text-delta',text:'嗯，坐一会儿。'};
      yield {type:'finish',reason:{kind:'stop'}};
    }};
  }}});
  async function askPet() {
    petRequest=undefined;
    assert.equal((await pet.chat({text:'先聊聊今天的见闻。',modality:'text',allowScreenLook:false})).ok,true);
    assert.ok(petRequest,'the real pet chat service called its fixture model');
    return petRequest;
  }

  let contributor;
  let biliSession;
  assert.equal(registerBiliGrowthContext({get:name=>name==='systemPrompt' ? {context:entry=>{contributor=entry;}} : undefined},
    {dshHome,activeSessionId:()=>biliSession}),true);
  function biliView(sessionId) {
    return contributor.text({agent:{session:{header:{id:sessionId}}},signal:new AbortController().signal});
  }

  function biliHostRequest(sessionId) {
    const journal = [];
    const session = {
      header: { id: sessionId },
      surface: { nodes: [], contentGeneration: 0 },
      eventAt(seq) { return journal[seq - 1]; },
      append(type, data, intent = {}) {
        const seq = journal.length + 1;
        const nodes = this.surface.nodes;
        const range = intent.surfaceOp;
        if (range) {
          assert.equal(range.op, 'replace');
          const index = nodes.indexOf(range.startSeq);
          assert.ok(index >= 0, 'the old contribution is on the host surface');
          assert.equal(range.endSeq, range.startSeq);
          assert.deepEqual(intent.sourceEventSeqs, [range.startSeq]);
          nodes.splice(index, 1, seq);
        } else nodes.push(seq);
        this.surface.contentGeneration++;
        journal.push(structuredClone({ seq, type, data }));
      },
    };
    const task = '当轮实际 B 站任务';
    const other = { name: 'fixture:life-context', text: '其他插件保留这句 </system-reminder>' };
    session.append('user/message', { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: task }] });
    const user = session.eventAt(1);
    return {
      other, session,
      async render() {
        const text = await contributor.text({ agent: { session }, signal: new AbortController().signal });
        const sections = journal.length === 1 ? [other] : [];
        if (text) sections.push({ name: contributor.name, text });
        if (sections.length) {
          const body = sections.map(section => section.text).join('\n\n')
            .replace(/<\/system-reminder\s*>/gi, tag => `<\\${tag.slice(1)}`);
          session.append('user/message', { role: 'user', source: { kind: 'runtime-context', form: 'snapshot', sections },
            content: [{ type: 'text', text: `<system-reminder>\n宿主追加的运行时上下文。\n\n${body}\n</system-reminder>` }] });
        }
        // The host sends the surface after contributing, including snapshots from earlier requests.
        const messages = session.surface.nodes.map(seq => session.eventAt(seq).data);
        assert.deepEqual(messages[0], user.data, 'the model still receives the original task');
        return messages;
      },
    };
  }

  function noSource(text,location) {
    for (const source of [thought,...observations.flatMap(({bvid,title})=>[bvid,title])]) {
      assert.ok(!text.includes(source),location+' must keep Bili evidence private');
    }
  }

  function growthText(value) {
    let collect=false;
    return value.split('\n').filter(line=>{
      if (line.startsWith('【本轮角色成长】')) return true;
      if (line.startsWith('【已确认的习惯与观察】')) { collect=true; return true; }
      if (!line.startsWith('· ')) collect=false;
      return collect;
    }).join('\n');
  }

  async function carrierViews(h,habit,visible,{allQq=false,persona,privateOwner=false}={}) {
    const active=readCurrentCharacter();
    biliSession=biliSessionWorkspace(dshHome,active.id,active.epoch).sessionId;
    const groupDispatch=await wake(h,groupKey);
    const qqGroup=await qqRequest(h,groupDispatch);
    const petInput=await askPet();
    const builtin=biliView(biliSession);
    const independent=sharedView({character:active.id}).persona;
    const readings=[['QQ 群聊',qqGroup],['桌宠',petInput],['内置 B 站',builtin],['独立 B 站',independent]];
    const delivered=delivery ? await delivery.view(active) : null;
    if (delivered!==null) readings.push(['独立 B 站候选投递',delivered]);
    if (allQq) {
      readings.push(['QQ 其他私聊',await qqRequest(h,await wake(h,friendKey))]);
      readings.push(['QQ 主人私聊',await qqRequest(h,await wake(h,ownerKey))]);
    }
    for (const [surface,text] of readings) {
      const projected=growthText(text);
      assert.equal(projected.includes(habit),visible,surface+' uses the current approved observation');
      noSource(projected,surface);
      assert.equal(projected.includes(privateHabit),privateOwner && surface==='QQ 主人私聊',surface+' keeps the QQ private rule scoped');
    }
    if (persona) for (const view of [qqGroup,petInput,independent,delivered].filter(Boolean)) {
      assert.ok(view.includes(persona),'carrier uses the active base persona');
    }
    return groupDispatch;
  }

  const qqA=await startQq();
  const now=Date.now();
  const biliIndex=path.join(activePlatformStateDir(),'bili-memory.json');
  const projections=observations.map(({bvid,title})=>({id:'bv:'+bvid,type:'video',bvid,title,
    favorite:true,at:new Date(now-3*day).toISOString(),reason:'在收藏夹留了条索引。'}));
  write(biliIndex,{entries:projections.slice(0,1)});
  assert.equal((await runMemoryCardMaintenance()).ok,true);
  assert.ok(JSON.parse(fs.readFileSync(paths.json)).records.some(r=>r.sourceId===projections[0].id && !r.evidence));
  function recordPair({bvid,title},at) {
    const date=t.mock.method(Date,'now',()=>at);
    try {
      assert.equal(recordExperience(bindingA,start,{kind:'frames',bvid,text:title}),true);
      assert.equal(recordExperience(bindingA,start,{kind:'shared-thought',bvid,text:thought}),true);
    } finally { date.mock.restore(); }
  }
  const pending=async ()=>(await command(qqA,'list')).split('\n').filter(line=>/ pending \[shared\] .*纪录片/u.test(line));
  recordPair(observations[0],now-2*day);
  recordPair(observations[0],now-2*day);
  assert.equal(recordExperience(bindingA,start,{kind:'shared-thought',bvid:'BV11Test0003',text:thought}),true);
  assert.equal((await runMemoryCardMaintenance()).ok,true);
  assert.deepEqual(await pending(),[],'retrying one video and an unmatched note do not make independent evidence');
  write(biliIndex,{entries:projections});
  recordPair(observations[1],now-day);
  recordPair(observations[1],now-day);
  assert.equal((await runMemoryCardMaintenance()).ok,true);
  const actual=JSON.parse(fs.readFileSync(paths.json)).records;
  for(const {bvid} of observations){
    assert.ok(actual.some(r=>r.sourceId==='bv:'+bvid && r.title.includes('收藏') && !r.evidence),'the ordinary video projection remains');
    assert.ok(actual.some(r=>r.sourceId==='bili-frame:'+bvid && r.evidence?.reason==='frames'),'the actual frame has a distinct source');
  }
  const candidates=await pending();
  assert.equal(candidates.length,1,'two observations stage one shared abstract habit');
  const [,candidateId,habit]=/^([a-f0-9]+) pending \[shared\] (.+)$/u.exec(candidates[0]);
  assert.equal(habit,expectedHabit);
  noSource(habit,'canonical habit');
  await carrierViews(qqA,habit,false,{persona:firstPersona});

  noSource(await approve(qqA,candidateId),'QQ owner preview');
  await carrierViews(qqA,habit,false);
  assert.match(await command(qqA,'apply '+candidateId),/已应用/u);
  const privateId=/提案 ([a-f0-9]+)/u.exec(await command(qqA,'propose here '+privateHabit))?.[1];
  assert.ok(privateId);
  await approve(qqA,privateId);
  assert.match(await command(qqA,'apply '+privateId),/已应用/u);
  const firstDispatch=await carrierViews(qqA,habit,true,{allQq:true,persona:firstPersona,privateOwner:true});
  const firstBiliSession=biliSession;

  switchCharacter('role-b');
  assert.throws(()=>sharedView(bindingA),/不一致/u);
  await delivery?.assertStale();
  assert.equal(biliView(firstBiliSession),'','the previous Bili session cannot read the new role');
  assert.ok(!(await qqRequest(qqA,firstDispatch)).includes(habit),'old queued QQ wake cannot carry A growth into B');
  const qqB=await startQq();
  await carrierViews(qqB,habit,false,{persona:secondPersona});

  switchCharacter('role-a');
  assert.equal(readCurrentCharacter().dir,roleA.dir);
  assert.ok(readCurrentCharacter().epoch>roleA.epoch);
  assert.ok(!(await qqRequest(qqA,firstDispatch)).includes(habit),'an old wake remains stale after switching back');
  const qqRestored=await startQq();
  await carrierViews(qqRestored,habit,true,{allQq:true,persona:firstPersona,privateOwner:true});
  const nativeBridge=await startQq('deepseek');
  const nativeInput=await nativeQq(nativeBridge,await wake(nativeBridge,groupKey));
  const nativeGrowth=growthText(nativeInput());
  assert.ok(nativeGrowth.includes(habit));
  assert.ok(!nativeGrowth.includes(privateHabit));
  noSource(nativeGrowth,'原生 QQ');

  const host = biliHostRequest(biliSession);
  assert.ok(JSON.stringify(await host.render()).includes(habit));
  const originalSnapshot = structuredClone(host.session.eventAt(2));

  const saved=fs.readFileSync(paths.json,'utf8');
  const oldBiliPrompt = fs.readFileSync(paths.promptBili, 'utf8');
  const retractedTitle = observations[0].title;
  const controlTitle = observations[1].title;
  assert.ok(oldBiliPrompt.includes(retractedTitle), 'the generated Bili Markdown starts with the public observation');
  assert.ok(memoryCardPromptBlock('bili').includes(retractedTitle), 'the current Bili prompt initially includes the public observation');
  const revised = JSON.parse(saved);
  const retractedFrame = revised.records.find(record => record.evidence?.reason === 'frames' && record.text.includes(retractedTitle));
  assert.ok(retractedFrame?.sourceId);
  revised.meta.restrictedSourceRefs = [...(revised.meta.restrictedSourceRefs ?? []), retractedFrame.sourceId];
  write(paths.json, revised);
  try {
    const prompt = memoryCardPromptBlock('bili');
    assert.ok(!prompt.includes(retractedTitle), 'the current Bili prompt follows the retained source restriction');
    assert.ok(prompt.includes(controlTitle), 'the other public observation is still available in the Bili prompt');
    assert.equal(fs.readFileSync(paths.promptBili, 'utf8'), oldBiliPrompt, 'the old generated Bili Markdown was left untouched');
  } finally { write(paths.json, saved); }

  const restricted=JSON.parse(saved);
  const evidence=restricted.records.find(record=>record.source==='bili-thought' && record.text===thought &&
    record.evidence?.messageId===observations[1].bvid);
  assert.ok(evidence,'the actual memory maintenance kept the role-owned source for later verification');
  evidence.sensitive=true;
  write(paths.json,restricted);
  try {
    assert.match(await command(qqRestored,'verify '+candidateId),/^inactive-evidence/u);
    await carrierViews(qqRestored,habit,false,{allQq:true,privateOwner:true});
    assert.ok(!growthText(nativeInput()).includes(habit),'the same authenticated native wake rechecks the withdrawn source');
    const request = await host.render();
    assert.ok(!JSON.stringify(request).includes(habit), 'the entire Bili model request drops the earlier approved projection');
    assert.deepEqual(request[1].source.sections, [host.other], 'only the Bili contribution is replaced');
    assert.ok(request[1].content[0].text.includes('其他插件保留这句 <\\/system-reminder>'));
    assert.deepEqual(host.session.eventAt(2), originalSnapshot, 'the original contribution remains in the journal');
  } finally { write(paths.json,saved); }
  await carrierViews(qqRestored,habit,true);
  assert.ok(JSON.stringify(await host.render()).includes(habit), 'an authorized Bili observation can return on a subsequent request');

  assert.match(await command(qqRestored,'rollback '+candidateId),/已撤回/u);
  switchCharacter('role-b');
  switchCharacter('role-a');
  const afterRollback=await startQq();
  await carrierViews(afterRollback,habit,false,{allQq:true,privateOwner:true});
  if (delivery) t.diagnostic('Independent candidate used the actual session delivery across the complete role lifecycle.');
});
