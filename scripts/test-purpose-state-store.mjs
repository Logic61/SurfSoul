import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { createPurposeState, localDateKey } from '../src/purpose-engine.js';
import { createPurposeAttempt, isPurposeAttemptActive, readPurposeStateSnapshot, writePurposeStateSnapshot } from '../src/purpose-state-store.js';
import { growthBlock, ownerGrowthCommand } from '../src/role-growth.js';
import { currentGrowthContext } from '../plugins/surfcore/lib/growth-context.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'surfcore-purpose-state-'));
test.after(() => {
  assert.equal(path.dirname(temp), path.resolve(os.tmpdir()));
  fs.rmSync(temp, { recursive: true, force: true });
});
const bridgeRoot = path.join(temp, 'bridge');
const dshHome = path.join(temp, 'dsh');
fs.mkdirSync(path.join(bridgeRoot, 'src'), { recursive: true });
fs.mkdirSync(path.join(bridgeRoot, 'state'), { recursive: true });
fs.mkdirSync(path.join(dshHome, 'surfcore'), { recursive: true });
fs.writeFileSync(path.join(bridgeRoot, 'src', 'bridge.js'), '');
const configFile = path.join(bridgeRoot, 'config.json');
const switchCarrier = (carrier) => {
  fs.writeFileSync(configFile, JSON.stringify({
    purpose: { carrier, enabled: true, quietStart: '00:00', quietEnd: '00:00', dailyMax: 3 },
  }));
};
switchCarrier('pet');
process.env.DSH_HOME = dshHome;
process.env.SURFCORE_ROOT = bridgeRoot;
const { createPetPurposeService } = await import('../plugins/surfcore/lib/pet-purpose.js');
const { createPetChatService } = await import('../plugins/surfcore/lib/pet-chat.js');

function dueState(countToday = 0) {
  return {
    ...createPurposeState(),
    day: localDateKey(),
    countToday,
    nextFireAt: 1,
    pending: [{ id: 'fixture-pending', kind: 'share', need: 'share', text: '一起看看今天的云' }],
  };
}

function petFixture(file, overrides = {}) {
  let online = true;
  let deliveries = 0;
  let generationCount = 0;
  let role = { id: 'fixture', name: '角色', epoch: 1, persona: '' };
  return {
    chat: {
      purposeStateFile: () => file,
      llmReady: () => true,
      roleInfo: () => ({ ...role }),
      isRoleCurrent: (snapshot) => snapshot.epoch === role.epoch,
      ownerInfo: () => ({ name: '主人' }),
      memoryPrompt: (sourceRefs) => ({ text: '', sourceRefs }),
      purposeBackground: () => ({ pending: [] }),
      online: () => ({ online }),
      complete: async ({ promptForSubmit }) => {
        promptForSubmit();
        generationCount++;
        return { text: '云好像圆鼓鼓的。' };
      },
      recordUsage: () => {},
      proactive: async ({ text, role: captured }) => {
        assert.equal(captured.epoch, role.epoch);
        deliveries++;
        return { ok: true, historyCommitted: true, message: { text } };
      },
      ...overrides,
    },
    setOnline: (value) => { online = value; },
    switchRole: () => { role = { ...role, epoch: role.epoch + 1 }; },
    count: () => ({ deliveries, generationCount }),
  };
}

test('state CAS rejects an older snapshot even when another writer preserves mtime', () => {
  const file = path.join(temp, 'cas.json');
  fs.writeFileSync(file, JSON.stringify(dueState()));
  const stale = readPurposeStateSnapshot(file);
  const mtime = fs.statSync(file).mtime;
  const current = writePurposeStateSnapshot(readPurposeStateSnapshot(file), dueState(2));
  fs.utimesSync(file, mtime, mtime);
  assert.throws(() => writePurposeStateSnapshot(stale, dueState(1)), { code: 'PURPOSE_STATE_CONFLICT' });
  assert.equal(readPurposeStateSnapshot(file).revision, current.revision);
  assert.equal(readPurposeStateSnapshot(file).state.countToday, 2);
  const retried = writePurposeStateSnapshot(readPurposeStateSnapshot(file), dueState(3));
  assert.equal(retried.state.countToday, 3);
  fs.writeFileSync(file, 'broken fixture');
  assert.throws(() => writePurposeStateSnapshot(retried, dueState()), { code: 'PURPOSE_STATE_INVALID' });
  assert.equal(fs.readFileSync(file, 'utf8'), 'broken fixture');
});

test('SQLite releases the write lock when another writer process exits without cleanup', async () => {
  const file = path.join(temp, 'process-lock.json');
  const lock = `${file}.write-lock.sqlite`;
  const child = spawn(process.execPath, ['-e', [
    'const { DatabaseSync } = require("node:sqlite")',
    'const db = new DatabaseSync(process.argv[1])',
    'db.exec("BEGIN IMMEDIATE")',
    'process.stdout.write("locked")',
    'setInterval(() => {}, 60_000)',
  ].join('\n'), lock], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  const exited = once(child, 'exit');
  try {
    const ready = await Promise.race([once(child.stdout, 'data'), exited.then(() => null)]);
    assert.equal(String(ready?.[0]), 'locked');
    const snapshot = readPurposeStateSnapshot(file);
    assert.throws(() => writePurposeStateSnapshot(snapshot, dueState()), { code: 'PURPOSE_STATE_BUSY' });
    assert.equal(fs.existsSync(file), false);
  } finally {
    child.kill();
    await exited;
  }
  assert.equal(writePurposeStateSnapshot(readPurposeStateSnapshot(file), dueState()).state.countToday, 0);
});

test('pet sees QQ fallback changes on reconnect and does not use old allowance', async () => {
  const file = path.join(temp, 'fallback.json');
  fs.writeFileSync(file, JSON.stringify(dueState()));
  const pet = petFixture(file);
  const service = createPetPurposeService({
    chat: pet.chat,
    callBridge: async () => {
      writePurposeStateSnapshot(readPurposeStateSnapshot(file), dueState(3));
      return { data: { ok: true } };
    },
  });
  assert.equal(service.status().state.countToday, 0);
  pet.setOnline(false);
  assert.equal((await service.fallbackToQQ()).ok, true);
  pet.setOnline(true);
  assert.equal(service.status().state.countToday, 3);
  assert.equal((await service.run()).reason, 'daily-max');
  assert.deepEqual(pet.count(), { deliveries: 0, generationCount: 0 });
});

test('a concurrent role epoch cannot inherit a pet draft and active claims block another service', async () => {
  const file = path.join(temp, 'in-flight-role.json');
  fs.writeFileSync(file, JSON.stringify(dueState()));
  let begin;
  let release;
  const generating = new Promise((resolve) => { begin = resolve; });
  const pet = petFixture(file, {
    complete: () => new Promise((resolve) => {
      release = () => resolve({ text: '旧角色问候。' });
      begin();
    }),
  });
  const service = createPetPurposeService({ chat: pet.chat });
  const other = createPetPurposeService({ chat: pet.chat });
  const inFlight = service.run({ force: true });
  await Promise.race([generating, inFlight.then((result) => assert.fail(JSON.stringify(result)))]);
  assert.equal(isPurposeAttemptActive(readPurposeStateSnapshot(file)), true);
  assert.equal((await other.run({ force: true })).reason, 'state-busy');
  pet.switchRole();
  release();
  assert.equal((await inFlight).reason, 'role-changed');
  assert.equal(pet.count().deliveries, 0);
  const settled = readPurposeStateSnapshot(file);
  assert.equal(settled.attempt, null);
  assert.equal(settled.state.lastOutcome, 'interrupted');
  assert.equal(settled.state.countToday, 1);
});

test('a stale pet decision cannot overwrite a QQ update and a new decision can retry', async () => {
  const file = path.join(temp, 'stale-before-claim.json');
  fs.writeFileSync(file, JSON.stringify(dueState()));
  let begin;
  let release;
  const checking = new Promise((resolve) => { begin = resolve; });
  const pet = petFixture(file);
  const service = createPetPurposeService({
    chat: pet.chat,
    tokenBudget: {
      block: () => new Promise((resolve) => {
        release = () => resolve({ blocked: false });
        begin();
      }),
    },
  });
  const inFlight = service.run({ force: true });
  await checking;
  const newest = writePurposeStateSnapshot(readPurposeStateSnapshot(file), dueState(2));
  release();
  assert.equal((await inFlight).reason, 'state-conflict');
  assert.deepEqual(pet.count(), { deliveries: 0, generationCount: 0 });
  assert.equal(readPurposeStateSnapshot(file).revision, newest.revision);
  const retry = service.run({ force: true });
  release();
  assert.equal((await retry).ok, true);
  assert.equal(readPurposeStateSnapshot(file).state.countToday, 3);
});

test('桌宠在提交前、模型或语音等待中收到同一 QQ 目标的明确拒绝，旧结果不交付', async () => {
  const configBefore=fs.readFileSync(configFile);
  const ownerKey='private:123';
  const socialFile=path.join(bridgeRoot,'state','social-v2.json');
  try {
    const config=JSON.parse(configBefore);
    fs.writeFileSync(configFile,JSON.stringify({...config,ownerQQ:'123'}));
    for (const phase of ['before-submit','model','audio']) {
      fs.writeFileSync(socialFile,JSON.stringify({conversations:{}}));
      const now=Date.now(), id='g-pet-decline';
      const file=path.join(temp,`refusal-during-${phase}.json`);
      const state=dueState();
      state.goals=[{id,owner:'self',domain:'share',object:{name:'版画'},intent:'想聊上一份版画练习',status:'active',
        confidence:0.6,value:0.8,lastActionAt:now-60000,attempts:1}];
      state.pending=[{id:'pending-pet',goalId:id,text:'下次补一段透印流程',createdAt:now-50000}];
      state.history=[{at:now-60000,outcome:'sent',carrier:'qq',origin:'manual',goalId:id,purpose:'聊版画',
        deliveryReceipts:[{ref:'qq|qq:private:123:831',at:now-60000}]}];
      fs.writeFileSync(file,JSON.stringify(state));
      let reached, resume;
      const entered=new Promise(resolve=>{reached=resolve;});
      const pause=new Promise(resolve=>{resume=resolve;});
      let published=0, modelStarts=0;
      const pet=petFixture(file,{
        purposeSourceAccess:()=>({available:true,ownerKey,refs:new Set()}),
        complete:async ({promptForSubmit})=>{
          if (phase==='before-submit') { reached(); await pause; }
          promptForSubmit();
          modelStarts++;
          if (phase==='model') { reached(); await pause; }
          return {text:'我接着说一下刚才的话题。'};
        },
        proactive:async ({deliveryBlock})=>{
          if (phase==='audio') { reached(); await pause; }
          const code=deliveryBlock();
          if (code) return {ok:false,code};
          published++;
          return {ok:true,historyCommitted:true,message:{text:'不应送出的草稿'}};
        },
      });
      const attempt=createPetPurposeService({chat:pet.chat}).run({force:true});
      try {
        await Promise.race([entered,attempt.then(result=>assert.fail(JSON.stringify(result)))]);
        fs.writeFileSync(socialFile,JSON.stringify({conversations:{[ownerKey]:{recentMessages:[{
          time:Date.now(),isOwner:true,userId:'123',quoteTargetIsSelf:true,replyToMessageId:'831',messageId:'832',
          text:'以后别再提这件事',plain:'以后别再提这件事',
        }]}}}));
      } finally { resume(); }
      const result=await attempt;
      assert.equal(result.reason,'purpose-goal-refused',phase);
      assert.equal(modelStarts,phase==='before-submit' ? 0 : 1,phase);
      assert.equal(published,0,phase);
      assert.equal(readPurposeStateSnapshot(file).state.lastOutcome,'interrupted',phase);
    }
  } finally {
    fs.writeFileSync(configFile,configBefore);
    fs.rmSync(socialFile,{force:true});
  }
});

test('pet outreach uses the latest approved habits after its budget and screen gates', async () => {
  const file = path.join(temp, 'purpose-growth.json');
  fs.writeFileSync(file, JSON.stringify(dueState()));
  const role = { id: 'fixture', epoch: 1, name: '角色', dir: path.join(temp, 'growth-role'), persona: '# 角色' };
  fs.mkdirSync(role.dir);
  fs.writeFileSync(path.join(role.dir, 'persona.md'), role.persona);
  const memoryDir = path.join(role.dir, 'memory');
  let nextMessage = 0;
  const command = (input) => ownerGrowthCommand({
    dir: memoryDir, role, owner: '7', sender: '7', key: 'private:7', message: String(++nextMessage), command: `/growth ${input}`,
  });
  function approve(text) {
    const id = command(`propose shared ${text}`).match(/提案 (\w+)/u)[1];
    command(`approve ${id} ${command(`preview ${id}`).split(' ').at(-1)}`);
    command(`apply ${id}`);
    return id;
  }
  const old = approve('撤回前的话习惯');
  let checkingBudget, checkingScreen, allowBudget, allowScreen;
  const atBudget = new Promise((resolve) => { checkingBudget = resolve; });
  const atScreen = new Promise((resolve) => { checkingScreen = resolve; });
  const prompts = [];
  const usage = [];
  const pet = petFixture(file, {
    roleInfo: () => ({ ...role, growth: currentGrowthContext(growthBlock(memoryDir, 'pet')) }),
    complete: async ({ promptForSubmit }) => {
      prompts.push(promptForSubmit().system);
      return { text: '云好像圆鼓鼓的。', usage: { inputTokens: 14 }, model: 'fixture' };
    },
    recordUsage: (...args) => usage.push(args),
  });
  const service = createPetPurposeService({ chat: pet.chat,
    tokenBudget: { block: () => new Promise((resolve) => {
      allowBudget = () => resolve({ blocked: false });
      checkingBudget();
    }) },
    screen: { enabled: () => true, decide: () => new Promise((resolve) => {
      allowScreen = () => resolve({ allow: true });
      checkingScreen();
    }) },
  });
  assert.match(pet.chat.roleInfo().growth, /撤回前的话习惯/u);
  const run = service.run();
  await Promise.race([atBudget, run.then((result) => assert.fail(JSON.stringify(result)))]);
  command(`rollback ${old}`);
  const intermediate = approve('只在额度闸后有效的习惯');
  allowBudget();
  await Promise.race([atScreen, run.then((result) => assert.fail(JSON.stringify(result)))]);
  command(`rollback ${intermediate}`);
  approve('看屏幕结束前已批准的习惯');
  allowScreen();
  assert.equal((await run).ok, true);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /看屏幕结束前已批准的习惯/u);
  assert.doesNotMatch(prompts[0], /撤回前的话习惯|只在额度闸后有效的习惯/u);
  assert.deepEqual(usage, [[{ inputTokens: 14 }, 'fixture']]);
  assert.equal(pet.count().deliveries, 1);
  assert.equal(readPurposeStateSnapshot(file).state.lastOutcome, 'sent');
});

test('changing delivery carrier during model generation finishes without emitting a second message', async () => {
  const file = path.join(temp, 'in-flight-carrier.json');
  fs.writeFileSync(file, JSON.stringify(dueState()));
  const pet = petFixture(file, {
    complete: async () => {
      switchCarrier('qq');
      return { text: '这条应该留在 QQ。' };
    },
  });
  const service = createPetPurposeService({ chat: pet.chat });
  try {
    assert.equal((await service.run({ force: true })).reason, 'carrier-changed');
    assert.equal(pet.count().deliveries, 0);
    assert.equal(readPurposeStateSnapshot(file).attempt, null);
  } finally {
    switchCarrier('pet');
  }
});

test('focusing after the actual pet delivery starts still blocks history and event commit', async () => {
  const file = path.join(temp, 'focus-before-pet-history.json');
  fs.writeFileSync(file, JSON.stringify(dueState()));
  const realChat = createPetChatService({ ctx: { get: () => null }, stateDir: path.join(temp, 'pet-commit') });
  let focused = false;
  const pet = petFixture(file, {
    roleInfo: realChat.roleInfo,
    isRoleCurrent: realChat.isRoleCurrent,
    focusEnabled: () => focused,
    proactive: (args) => {
      const delivering = realChat.proactive(args);
      // proactive 已进入历史串行队列，下一次微任务才会写入。
      focused = true;
      return delivering;
    },
  });
  const service = createPetPurposeService({ chat: pet.chat });
  assert.equal((await service.run()).reason, 'focus');
  assert.equal(realChat.history().messages.length, 0);
  assert.equal(realChat.status().events.cursor, 0);
  assert.equal(readPurposeStateSnapshot(file).state.lastOutcome, 'interrupted');
});

test('an already accepted delivery retains its success and retries a temporary settlement lock', async () => {
  const file = path.join(temp, 'settlement-retry.json');
  fs.writeFileSync(file, JSON.stringify(dueState()));
  const { DatabaseSync } = await import('node:sqlite');
  const pet = petFixture(file, {
    proactive: async ({ text }) => {
      const lock = new DatabaseSync(`${file}.write-lock.sqlite`);
      lock.exec('BEGIN IMMEDIATE');
      setTimeout(() => lock.close(), 1);
      return { ok: true, historyCommitted: true, message: { text } };
    },
  });
  const service = createPetPurposeService({ chat: pet.chat });
  const result = await service.run({ force: true });
  assert.equal(result.ok, true);
  assert.notEqual(result.stateSaved, false);
  assert.equal(readPurposeStateSnapshot(file).state.lastOutcome, 'sent');
  assert.equal(readPurposeStateSnapshot(file).attempt, null);
});

test('the next tick settles a receipt that could not be saved in the delivering turn', async () => {
  const file = path.join(temp, 'receipt-next-tick.json');
  fs.writeFileSync(file, JSON.stringify(dueState()));
  const { DatabaseSync } = await import('node:sqlite');
  let lock;
  const pet = petFixture(file, {
    proactive: async ({ text }) => {
      lock = new DatabaseSync(`${file}.write-lock.sqlite`);
      lock.exec('BEGIN IMMEDIATE');
      return { ok: true, historyCommitted: true, message: { text } };
    },
  });
  const service = createPetPurposeService({ chat: pet.chat });
  try {
    const delivered = await service.run({ force: true });
    assert.equal(delivered.ok, true);
    assert.equal(delivered.stateSaved, false);
    assert.equal(readPurposeStateSnapshot(file).state.lastOutcome, 'pending');
  } finally {
    lock?.close();
  }
  await service.tick();
  assert.equal(readPurposeStateSnapshot(file).state.lastOutcome, 'sent');
  assert.equal(readPurposeStateSnapshot(file).state.countToday, 1);
  assert.equal(readPurposeStateSnapshot(file).attempt, null);
});

test('a malformed purpose file is reported without breaking pet status or overwriting evidence', async () => {
  const file = path.join(temp, 'invalid-pet-purpose.json');
  fs.writeFileSync(file, 'invalid fixture');
  const pet = petFixture(file);
  const service = createPetPurposeService({ chat: pet.chat });
  const status = service.status();
  assert.equal(status.ok, false);
  assert.equal(status.online, true);
  assert.equal(status.state, null);
  assert.equal((await service.run({ force: true })).ok, false);
  assert.equal(fs.readFileSync(file, 'utf8'), 'invalid fixture');
});

test('a terminated carrier leaves an interrupted claim that can be replaced safely', async () => {
  const file = path.join(temp, 'dead-attempt.json');
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true });
  const deadPid = child.pid;
  await once(child, 'exit');
  const attempt = { ...createPurposeAttempt(), pid: deadPid };
  const abandoned = writePurposeStateSnapshot(readPurposeStateSnapshot(file), {
    ...dueState(1), nextFireAt: 0, lastOutcome: 'pending',
  }, { attempt });
  assert.equal(isPurposeAttemptActive(abandoned), false);
  const pet = petFixture(file);
  const service = createPetPurposeService({ chat: pet.chat });
  assert.equal(service.status().state.lastOutcome, 'interrupted');
  assert.equal((await service.run({ force: true })).ok, true);
  assert.equal(readPurposeStateSnapshot(file).state.countToday, 2);
});
