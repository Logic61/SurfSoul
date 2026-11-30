import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

// Execute the checked-in independent plugin's shared prefix and acknowledgement
// code with a mock controller. This does not load or modify an external checkout.
function independentDeliveryFixture() {
  const patch = fs.readFileSync(new URL('../../../docs/patches/dsh-bili-whale-shared-memory.patch', import.meta.url), 'utf8').replaceAll('\r\n','\n');
  const from = patch.indexOf('+        let prefix\n');
  const to = patch.indexOf('\n         booted=true', from);
  assert.ok(from >= 0 && to > from, 'independent delivery code is available in the integration patch');
  const snippet = patch.slice(from,to).split('\n')
    .filter(line=>line.startsWith('+') || line.startsWith(' ')).map(line=>line.slice(1)).join('\n');
  const replay = new Function('shared','previous','submit',`return (async () => {
    const next = {id:'fixture-independent'}, state = next, cli = 'fixture-bili.mjs';
    const request = {content:[{type:'text',text:'本轮任务'}]}, signal = undefined;
    const include = false, block = '', recovery = '', reminder = '', bootFirst = false;
    let ready = true, generation = 0, sharedReceipt = previous;
    const controller = {prompt: args => submit(args, () => { generation++; sharedReceipt = null; })};
    ${snippet}
    return sharedReceipt;
  })()`);
  let receipt = null;
  return {
    reset() { receipt = null; },
    async send(view, submit) { receipt = await replay(view, receipt, submit); },
  };
}

test('same-session approval and withdrawal update pet model input and both Bili deliveries',async t=>{
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'growth-channels-'));
  t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
  process.env.DSH_HOME=path.join(temp,'dsh');
  process.env.DSH_NODE=process.execPath;
  process.env.SURFCORE_ROOT=process.env.SURFCORE_QQBOT_ROOT=path.join(temp,'project');
  const stateDir=path.join(process.env.DSH_HOME,'surfcore');
  process.env.SURFCORE_BILI_CONFIG=path.join(stateDir,'bili.config.json');
  fs.mkdirSync(stateDir,{recursive:true});
  fs.mkdirSync(path.join(process.env.SURFCORE_ROOT,'src'),{recursive:true});
  fs.writeFileSync(path.join(process.env.SURFCORE_ROOT,'src','bridge.js'),'');
  fs.writeFileSync(path.join(process.env.SURFCORE_ROOT,'config.json'),'{}');
  fs.writeFileSync(path.join(stateDir,'config.json'),JSON.stringify({version:1,pet:{chat:{enabled:true,remember:false}}}));
  fs.writeFileSync(process.env.SURFCORE_BILI_CONFIG,JSON.stringify({listen:{comment:false,dm:false,live:false}}));
  const stubPlanner = path.join(temp,'bili-fixture.mjs');
  fs.writeFileSync(stubPlanner,'process.stdout.write("{}");\n');
  const {createCharacter,switchCharacter,readCurrentCharacter,activeMemoryPaths,characterPaths}=await import('../../../src/character-persona.js');
  const {ownerGrowthCommand}=await import('../../../src/role-growth.js');
  const {sharedView}=await import('../lib/whale-memory.js');
  const {createPetChatService}=await import('../lib/pet-chat.js');
  const {startScheduler}=await import('../lib/scheduler.js');
  const {character}=createCharacter({name:'离线测试',personaText:'# 角色卡：离线测试\n## 表达方式\n说话简洁。'});
  const {character:other}=createCharacter({name:'另一位',personaText:'# 角色卡：另一位'});
  switchCharacter(character.id);
  const role=readCurrentCharacter(), dir=activeMemoryPaths().dir;
  let seq=10;
  function cmd(command) {
    return ownerGrowthCommand({dir,role,owner:'7',sender:'7',key:'private:7',message:String(++seq),command:'/growth '+command});
  }
  function apply(scope,text) {
    const id=cmd('propose '+scope+' '+text).match(/提案 (\w+)/)[1];
    cmd('approve '+id+' '+cmd('preview '+id).split(' ').at(-1));
    cmd('apply '+id); return id;
  }
  const habit='先问问对方是否想一起想办法';
  const shared=apply('shared',habit+'。');
  apply('here','合成私聊独有观察');
  const captured=[];
  const ctx={get(name) {
    if(name==='agentDefaultModel') return {currentSelection:()=>({provider:'mock',model:'fixture'})};
    if(name==='llm') return {async *stream(options) {
      captured.push(options.system); yield {type:'text-delta',text:'在呀'}; yield {type:'finish',reason:{kind:'stop'}};
    }};
  }};
  const approvedMarker = '【当前成长投影】';
  const emptyMarker = '当前无可用的已批准调整';
  const expectProjection = (text,present) => {
    assert.ok(text.includes(approvedMarker), '本轮用完整当前投影覆盖历史成长片段');
    assert.equal(text.includes(habit),present);
    assert.equal(text.includes(emptyMarker),!present);
    assert.doesNotMatch(text,/合成私聊独有观察/);
  };
  let pet=createPetChatService({ctx,stateDir});
  async function askPet() {
    assert.equal((await pet.chat({text:'在吗',modality:'text'})).ok,true);
    return captured.at(-1);
  }
  const independent=independentDeliveryFixture();
  const binding={character:role.id};
  let rejectIndependent=false;
  async function nextIndependent(options={}) {
    let delivered;
    await independent.send(sharedView(binding),(args,reset)=>{
      delivered=args.content[0].text;
      if (options.compact) reset();
      return {accepted:!rejectIndependent};
    });
    return delivered;
  }
  let scheduler;
  const listeners=new Map();
  const prompts=[];
  let rejectBuiltin=false;
  let budgetGate;
  function startBuiltin(id=role.id, { sessionId = 'fixture-' + id, growthAtRequest = false } = {}) {
    scheduler=startScheduler({
      on(name,listener) { listeners.set(name,listener); return ()=>listeners.delete(name); },
      sessions:{get:id=>({id})},
      permissionPresets:{current:()=> 'workspace-write',set:()=>{}},
      sessionController:{
        inspect:async()=>({id:sessionId}),create:async()=>({id:sessionId}),
        prompt:async args=>{ prompts.push(args); return {accepted:!rejectBuiltin}; },
      },
    },{dshHome:process.env.DSH_HOME,cwd:temp,biliMjs:stubPlanner,sessionId,growthAtRequest,tokenBudget:{
      async block() { if (budgetGate) await budgetGate(); return {blocked:false}; },
    }});
    return sessionId;
  }
  t.after(()=>scheduler?.stop());
  let builtinSlot = 0;
  async function nextBuiltin(id=role.id) {
    const previous=prompts.length;
    const file=path.join(characterPaths(id).biliDir,'whale-night.json');
    fs.writeFileSync(file,JSON.stringify({date:new Date().toLocaleDateString('sv-SE'),action:'wake',at:0,fired:false,done:false,wakes:0,window:`fixture-${++builtinSlot}`}));
    await scheduler.tick();
    return prompts.length > previous ? prompts.at(-1).content.map(part=>part.text).join('\n') : null;
  }

  const sessionId=startBuiltin();
  expectProjection(await askPet(),true);
  expectProjection(await nextBuiltin(),true);
  expectProjection(await nextIndependent(),true);
  assert.ok(!(await nextBuiltin()).includes(approvedMarker));
  assert.equal(await nextIndependent(),'本轮任务');

  const resumed = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const pendingPet=createPetChatService({ctx,stateDir,tokenBudget:{
    block:()=>{ entered.resolve(); return resumed.promise; },
  }});
  const pendingQuestion=pendingPet.chat({text:'等待额度结果'});
  await entered.promise;
  cmd('rollback '+shared);
  resumed.resolve({blocked:false});
  assert.equal((await pendingQuestion).ok,true);
  expectProjection(captured.at(-1),false);
  expectProjection(await askPet(),false);

  rejectBuiltin=true;
  rejectIndependent=true;
  expectProjection(await nextBuiltin(),false);
  await assert.rejects(nextIndependent(),/拒绝/);
  rejectBuiltin=false;
  rejectIndependent=false;
  expectProjection(await nextBuiltin(),false);
  expectProjection(await nextIndependent({compact:true}),false);
  expectProjection(await nextIndependent(),false);
  assert.equal(await nextIndependent(),'本轮任务');

  listeners.get('session/event')({id:sessionId},{type:'compaction/end'});
  expectProjection(await nextBuiltin(),false);
  scheduler.stop();
  assert.equal(startBuiltin(),sessionId);
  independent.reset();
  pet=createPetChatService({ctx,stateDir});
  expectProjection(await nextBuiltin(),false);
  expectProjection(await nextIndependent(),false);
  expectProjection(await askPet(),false);

  const allowedBudget = Promise.withResolvers();
  const dispatching = Promise.withResolvers();
  let budgetChecks=0;
  budgetGate=async()=>{
    if (++budgetChecks === 2) {
      dispatching.resolve();
      await allowedBudget.promise;
    }
  };
  const oldWake=nextBuiltin();
  await dispatching.promise;
  switchCharacter(other.id);
  allowedBudget.resolve();
  assert.equal(await oldWake,null,'旧角色调度器等待额度后不能提交新角色投影');
  budgetGate=null;
  await assert.rejects(nextIndependent(),/不一致/);
  expectProjection(await askPet(),false);
  scheduler.stop();
  startBuiltin(other.id);
  expectProjection(await nextBuiltin(other.id),false);
  scheduler.stop();
  switchCharacter(role.id);
  startBuiltin();
  expectProjection(await nextBuiltin(),false);
  expectProjection(await nextIndependent(),false);
  expectProjection(await askPet(),false);

  await t.test('derived approval follows live evidence in Pet model input and Bili runtime context', async (derived) => {
    const { appendMemoryInboxEvent, maintainMemoryCard } = await import('../../../src/memory-card.js');
    const { growthEvidence } = await import('../../../src/memory-use.js');
    const { stageObservations } = await import('../../../src/role-growth.js');
    const { registerBiliGrowthContext } = await import('../lib/bili-growth-context.js');
    const { biliSessionWorkspace } = await import('../lib/bili-session-workspace.js');
    const current = readCurrentCharacter();
    const paths = activeMemoryPaths();
    const messageId = 'derived-growth-source';
    const evidenceSource = 'pet:' + messageId;
    const evidenceText = '先别给建议。我想先讲清楚今天发生的事。';
    const derivedHabit = '先接住对方的感受，等对方愿意时再给建议。';
    assert.equal(appendMemoryInboxEvent(paths, {
      platform: 'pet', kind: 'private', conversationKey: 'pet', sender: '主人', isOwner: true, messageId, text: evidenceText,
    }), true);
    const { card } = maintainMemoryCard({ paths, inboxLines: fs.readFileSync(paths.inbox, 'utf8').trim().split('\n') });
    stageObservations(paths, current, card.records);
    assert.deepEqual(growthEvidence(paths, [evidenceSource], 'pet').map(({ text }) => text), [evidenceText]);
    const owner = (action) => ownerGrowthCommand({
      dir: paths.dir, role: current, owner: '7', sender: '7', key: 'private:7', message: String(++seq),
      command: '/growth ' + action, currentRole: readCurrentCharacter,
      resolveEvidence: (refs, scene) => growthEvidence(paths, refs, scene),
    });
    const candidate = owner('list').split('\n').find((line) => line.includes(derivedHabit));
    assert.ok(candidate?.includes(' pending [shared] '), 'desktop evidence produced a pending shared habit');
    const id = candidate.split(' ')[0];
    const preview = owner('preview ' + id);
    assert.match(preview, /1 条已核对的场合来源/u);
    assert.ok(!preview.includes(evidenceText), 'private desktop source stays in its original scene');
    owner('approve ' + id + ' ' + preview.split(' ').at(-1));
    owner('apply ' + id);

    const dshHome = process.env.DSH_HOME;
    const runtimeSession = biliSessionWorkspace(dshHome, current.id, current.epoch).sessionId;
    let runtime;
    const host = { get: (name) => name === 'systemPrompt' ? { context(entry) { runtime = entry; } } : undefined };
    const growthAtRequest = registerBiliGrowthContext(host, { dshHome, activeSessionId: () => runtimeSession });
    assert.equal(growthAtRequest, true);
    scheduler.stop();
    startBuiltin(current.id, { sessionId: runtimeSession, growthAtRequest });
    const agent = { session: { header: { id: runtimeSession } } };
    async function prepareBoth(visible, beforeModel = () => {}) {
      const queued = await nextBuiltin(current.id);
      assert.equal(prompts.at(-1).sessionId, runtimeSession);
      assert.doesNotMatch(queued, /当前成长投影|先接住对方的感受/u);
      beforeModel();
      const petSystem = await askPet();
      const biliSystem = runtime.text({ agent, scope: agent, signal: new AbortController().signal });
      for (const [carrier, system] of [['Pet', petSystem], ['Bili', biliSystem]]) {
        assert.ok(system.includes(approvedMarker), `${carrier} reads the current approved projection`);
      }
      assert.deepEqual({ pet: petSystem.includes(derivedHabit), bili: biliSystem.includes(derivedHabit) },
        { pet: visible, bili: visible }, 'both submitted projections follow the same authoritative evidence');
      assert.ok(!biliSystem.includes(evidenceText), 'Bili receives the approved habit without the private source');
    }

    await prepareBoth(true);
    const before = fs.readFileSync(paths.json, 'utf8');
    await prepareBoth(false, () => {
      const changed = JSON.parse(before);
      changed.records.find(({ sourceId }) => sourceId === evidenceSource).sensitive = true;
      fs.writeFileSync(paths.json, JSON.stringify(changed));
    });
    await prepareBoth(true, () => fs.writeFileSync(paths.json, before));

    await derived.test('study only replays assistant replies backed by the current applied growth', async () => {
      const { EventEmitter } = await import('node:events');
      const { Readable } = await import('node:stream');
      const { createPetApiService } = await import('../lib/pet-api.js');
      const base = 'http://127.0.0.1:57981';
      const prefix = '/dsh-surfcore/pet-api';
      const api = createPetApiService({ chat:pet, stateDir,
        screen:{resolveApiKey:async()=> 'fixture-key'}, currentDshUrl:() => base });
      async function call(endpoint, body) {
        const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
        req.method = body ? 'POST' : 'GET';
        req.headers = {host:new URL(base).host,'x-pet-token':pet.token(),'content-type':'application/json'};
        req.socket = {remoteAddress:'127.0.0.1'};
        const res = new EventEmitter();
        res.writeHead = code => { res.statusCode = code; };
        res.end = chunk => { res.body = chunk ? JSON.parse(String(chunk)) : null; };
        await api.handle(req,res,new URL(endpoint,base));
        return res;
      }
      const submitted = [];
      const previousFetch = globalThis.fetch;
      const available = enabled => {
        const next = JSON.parse(before);
        if (!enabled) next.records.find(({sourceId})=>sourceId===evidenceSource).sensitive = true;
        fs.writeFileSync(paths.json,JSON.stringify(next));
      };
      const cleanAnswer = '这条回答来自屏幕的第一行。';
      const derivedAnswer = '旧成长形成的具体接法：' + derivedHabit;
      const dependentAnswer = '刚才那种举例方式，可以用在下一节。';
      const independentHabit = '伴学解题用同一套符号标记。';
      const firstQuestion = '第一个问题请看第一行。';
      const sourcedQuestion = '第二个问题请解释划线内容。';
      const followQuestion = '第三个问题需要另一种说明。';
      const permittedQuestion = '规则仍有效时继续这个共享。';
      const lateQuestion = '在途模型正在回答这条问题。';
      const lateReply = '在途已待撤回的派生话。';
      const started = Promise.withResolvers();
      const release = Promise.withResolvers();
      let n = 0;
      const turn = () => 'abcdefab-cdef-1234-5678-' + String(++n).padStart(12,'0');
      const sourcedId = turn();
      const study = (question, options = {}) => call(prefix + '/study/frame',{
        provider:'deepseek',frame:'/9j/2Q==',id:'screen-fixture',recent:'仅作会话续接信号',
        question,turnId:turn(),...options,
      });
      try {
        globalThis.fetch = async (url,init) => {
          assert.equal(String(url),'https://api.deepseek.com/chat/completions','所有请求都进入合成伴学供应商');
          const prompt = JSON.parse(init.body).messages[0].content[0].text;
          submitted.push(prompt);
          let reply = cleanAnswer;
          if (prompt.endsWith(sourcedQuestion)) reply = derivedAnswer;
          if (prompt.endsWith(permittedQuestion)) reply = dependentAnswer;
          if (prompt.endsWith(lateQuestion)) {
            started.resolve(prompt);
            await release.promise;
            reply = lateReply;
          }
          return Response.json({choices:[{message:{content:JSON.stringify({privacy:'none',reply})}}],usage:{prompt_tokens:23,completion_tokens:5}});
        };
        available(false);
        assert.equal((await study(firstQuestion,{recent:''})).body.text,cleanAnswer);
        available(true);
        const approvedReply = await study(sourcedQuestion,{turnId:sourcedId,voice:'deepseek',progressiveAudio:true});
        assert.equal(approvedReply.body.reply.text,derivedAnswer);
        assert.ok(submitted.at(-1).includes(derivedHabit));
        const other = owner('propose shared '+independentHabit).match(/提案 (\w+)/u)[1];
        owner('approve '+other+' '+owner('preview '+other).split(' ').at(-1));
        owner('apply '+other);
        const permittedFollow = await study(permittedQuestion);
        assert.equal(permittedFollow.statusCode,200);
        assert.ok(submitted.at(-1).includes(derivedAnswer));
        assert.ok(submitted.at(-1).includes(independentHabit), '增加独立规则不剔除仍获准的同会话历史');
        assert.equal(permittedFollow.body.reply.text,dependentAnswer);

        available(false);
        const continued = await study(followQuestion);
        assert.equal(continued.statusCode,200);
        const current = submitted.at(-1);
        for (const allowed of [firstQuestion,sourcedQuestion,followQuestion,cleanAnswer,independentHabit]) assert.ok(current.includes(allowed));
        assert.ok(!current.includes(derivedHabit), '撤回的成长规则及已交付派生回复均不能重新进入实际请求');
        assert.ok(!current.includes(dependentAnswer), '不复用曾同时看到撤回规则、但未逐字复述的派生答复');
        const history = pet.history().messages;
        assert.ok(history.some(row=>row.text===derivedAnswer && row.growthRefs===undefined), '本地历史仍可回看，内部依据不外露');
        assert.ok(history.some(row=>row.text===dependentAnswer));
        const replay = await study(followQuestion,{turnId:sourcedId});
        assert.notEqual(replay.body.reply?.text,derivedAnswer, '重复使用消息号也不能返还旧派生回复');
        const play = await call(new URL(approvedReply.body.audio.url,base).pathname);
        assert.equal(play.statusCode,409,'撤回后，已签发的伴学云语音不能发起合成');

        available(true);
        const pending = study(lateQuestion);
        const sent = await Promise.race([started.promise,pending.then(result=>assert.fail(JSON.stringify(result.body)))]);
        assert.ok(sent.includes(derivedHabit));
        available(false);
        release.resolve();
        const rejected = await pending;
        assert.equal(rejected.statusCode,409);
        assert.equal(rejected.body.code,'study-growth-changed');
        assert.ok(!pet.history().messages.some(row=>row.text===lateReply));
        assert.ok(pet.history().messages.some(row=>row.text===lateQuestion));
      } finally {
        release.resolve();
        globalThis.fetch = previousFetch;
        available(true);
      }
    });
  });
});
