import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-role-'));
process.env.DSH_HOME = dir;
const qqRoot = path.join(dir, 'qq-root');
const ownerQQ = '875310045';
fs.mkdirSync(path.join(qqRoot, 'src'), {recursive:true});
fs.writeFileSync(path.join(qqRoot, 'src', 'bridge.js'), '');
fs.writeFileSync(path.join(qqRoot, 'config.json'), JSON.stringify({ownerQQ,allow:{groups:['12345','23456']}}));
process.env.SURFCORE_ROOT = qqRoot;
const { compactPersona, publicFacts, selectFacts, boundCharacter, sharedView, recordExperience } = await import('../lib/whale-memory.js');
const roles = await import('../../../src/character-persona.js');
const { runMemoryCardMaintenance } = await import('../lib/memory-card.js');
const { createEmptyCard, ingestInboxLines, renderMemoryCard } = await import('../lib/memory-engine.js');
const { evidenceScene } = await import('../../../src/memory-timeline.js');
const { recordQqMemoryWithdrawal } = await import('../../../src/qq-memory-withdrawals.js');

test('bounded role and public topics, no quoted QQ or private evidence in lookup', () => {
  const persona = compactPersona('# 角色卡：小舟\n## 你是谁\n我在博物馆整理展品。\n## 和主人的关系\nPRIVATE-CANARY\n## 表达方式\n说话简洁。');
  assert.match(persona,/小舟/); assert.match(persona,/简洁/); assert.doesNotMatch(persona,/CANARY/);
  const group = {scope:'qq', platform:'qq', groupId:'12345', conversationKey:'group:12345', createdAt:new Date().toISOString(),text:'一起玩游戏 UNIQUE-QUOTE'};
  const shared = {scope:'shared',text:'旧展品松果在西廊十七号。'};
  const rows = [group, shared, {...shared,private:true,text:'PRIVATE-CANARY'}, {...shared,audience:'private-only',text:'CANARY'}, {...group,groupId:'11111',text:'服务器'}, {...group,createdAt:'2000-01-01',text:'猫'}];
  const facts = publicFacts(rows,{topics:true,groups:['12345']});
  assert.deepEqual(facts,['群里聊过的话题：游戏。',shared.text]);
  assert.deepEqual(publicFacts(rows),[shared.text]);
  const owner = {...group, source:'qq-owner',evidence:{senderId:ownerQQ}};
  const prefs = publicFacts([{...owner,text:'我不喜欢听民谣。'}, {...owner,createdAt:new Date(Date.now()-86400000).toISOString(),text:'我喜欢民谣。'}, {...owner,text:'他说我喜欢纪录片。'}],{topics:true,groups:['12345'],ownerId:ownerQQ});
  assert.match(prefs.join('\n'),/偏好：不喜欢民谣。/); assert.doesNotMatch(prefs.join('\n'),/纪录片/);
  assert.equal(selectFacts(facts,'松果'),shared.text); assert.equal(selectFacts(facts,'CANARY'),'');
  assert.ok(selectFacts(Array(20).fill('字'.repeat(111))).length <= 380);
});

test('Bili shared view keeps a withdrawn newer preference from reviving an old one, with the active owner verified', () => {
  const {character}=roles.createCharacter({name:'改口夹具',personaText:'# 改口夹具'});
  roles.switchCharacter(character.id);
  const file=roles.activeMemoryPaths().json;
  const binding={character:character.id,topics:true};
  const now=Date.now();
  const statement=(age,ending,text,fields={})=>({scope:'qq',platform:'qq',source:'qq-owner',
    groupId:'12345',conversationKey:'group:12345',sourceId:`qq:group:12345:8100${ending}`,
    createdAt:new Date(now-age*60000).toISOString(),evidence:{senderId:ownerQQ},text,...fields});
  const older=statement(90,1,'我喜欢民谣。');
  const newer=statement(30,2,'我不喜欢听民谣。');
  const anotherTopic=statement(35,3,'我喜欢猫。');
  const former=statement(15,4,'我喜欢看民谣。',{evidence:{senderId:'875310046'}});
  const legacy=statement(12,5,'我喜欢游戏。',{evidence:undefined});
  const unrelatedGroup=statement(10,6,'我喜欢民谣。',{groupId:'62345',conversationKey:'group:62345'});
  const privateOne=statement(5,7,'我喜欢民谣。',{private:true});
  const shared={scope:'shared',text:'分享过的公开画面标记。'};
  const card=createEmptyCard();
  card.records=[shared,older,newer,anotherTopic,former,legacy,unrelatedGroup,privateOne];
  const preferences=(restricted=[])=>{
    card.meta.restrictedSourceRefs=restricted;
    fs.writeFileSync(file,JSON.stringify(card));
    return sharedView(binding).memory;
  };
  let output=preferences();
  assert.match(output,/主人在群里说过的偏好：不喜欢民谣、喜欢猫。/u);
  assert.doesNotMatch(output,/喜欢游戏/u);
  output=preferences([newer.sourceId]);
  assert.match(output,/主人在群里说过的偏好：喜欢猫。/u);
  assert.doesNotMatch(output,/(?:不)?喜欢民谣/u);
  assert.match(output,/分享过的公开画面标记/u);
  assert.match(preferences(),/不喜欢民谣/u);
  for (const audience of ['group-only','private-only','local-only']) {
    newer.audience=audience;
    assert.doesNotMatch(preferences(),/(?:不)?喜欢民谣/u);
  }
  newer.audience='any';
  newer.sensitive=true;
  assert.doesNotMatch(preferences(),/(?:不)?喜欢民谣/u);
  newer.sensitive=false;
  const sameTime=statement(30,8,'我喜欢听民谣。');
  card.records.push(sameTime);
  assert.doesNotMatch(preferences(),/(?:不)?喜欢民谣/u);
  card.records.push(statement(2,9,'我喜欢听民谣。'));
  assert.match(preferences([newer.sourceId]),/偏好：喜欢民谣、喜欢猫。/u);
  assert.equal(recordQqMemoryWithdrawal(roles.characterPaths(character.id).memoryDir,'group:12345','81009'),true);
  assert.doesNotMatch(preferences([newer.sourceId]),/(?:不)?喜欢民谣/u);
  assert.doesNotMatch(sharedView({character:character.id}).memory,/主人在群里说过的偏好/u);
});

test('Bili inbox restrictions survive ingestion and keep the text out of model views', () => {
  const card = createEmptyCard();
  const thought = {platform:'bili',kind:'shared-thought',isSelf:true,messageId:'BV1234567890'};
  const examples = [
    {text:'SENSITIVE-CANARY 来自受限制的画面。',sensitive:true},
    {text:'GROUP-CANARY 只能在指定场合使用。',audience:'group-only'},
    {text:'LOCAL-CANARY 仅供获准的本地读取。',localOnly:true},
    {text:'TEXT-CANARY 这条原话仅限本地留存。'},
    {text:'PUBLIC-CONTROL 这是可共用的画面笔记。'},
    {text:'PRIVATE-CANARY 这是不能摄取的记录。',audience:'private-only'},
  ];
  ingestInboxLines(card,examples.map(fields=>JSON.stringify({...thought,...fields})));
  assert.equal(card.records.length,5);
  assert.equal(card.records[0].sensitive,true);
  assert.equal(card.records[1].audience,'group-only');
  assert.equal(card.records[2].localOnly,true);
  assert.equal(card.records[3].localOnly,true);
  assert.deepEqual(card.records.map(evidenceScene),['','','','','bili']);
  assert.deepEqual(publicFacts(card.records),['感想原话「' + examples[4].text + '」']);
  const publicSource = card.records[4].sourceId;
  card.meta.restrictedSourceRefs = [publicSource];
  assert.deepEqual(publicFacts(card.records,{restrictedRefs:new Set([publicSource])}),[]);
  for (const platform of ['bili','qq','pet']) assert.doesNotMatch(renderMemoryCard(card,{platform}),/CANARY|PUBLIC-CONTROL/u);
  assert.match(renderMemoryCard(card,{platform:'all'}),/SENSITIVE-CANARY|LOCAL-CANARY/u);
});

test('standalone Bili reads provenance from raw shared card records without upgrading archived assertions to experience', () => {
  const {character} = roles.createCharacter({name:'旧复盘夹具',personaText:'# 旧复盘夹具'});
  roles.switchCharacter(character.id);
  const file=roles.activeMemoryPaths().json;
  const binding={character:character.id};
  const published='康康串词合集';
  const rawVideo={source:'bili-video',sourceId:'bv:BV1WhHT6DEin',scope:'bili',platform:'bili',
    title:'【视频复盘、收藏】《'+published+'》',
    text:'【视频复盘、收藏】《'+published+'》：我回看也起鸡皮疙瘩。'};
  const archivedFrames={...rawVideo,sourceId:'bv:BV1zbxZ6fEE4',title:'【已取分镜】《康神判断题》',
    text:'【已取分镜】《康神判断题》：公开评论原话「这题不一般。」'};
  const actual={...rawVideo,sourceId:'bili-frame:BV1WhHT6DEin',isSelf:true,title:'真实分镜',
    evidence:{messageId:'BV1WhHT6DEin',at:'2026-11-30T03:04:00Z',reason:'frames'},
    text:'在 B 站取过《康康串词合集》的画面样本。'};
  const manual={...rawVideo,sourceId:'bv:BV1d5Wd6CEFn',manual:true,title:'【视频复盘】《亲手登记》',
    text:'【视频复盘】《亲手登记》：人工记录，不属于自动投影。'};
  const card=createEmptyCard();
  card.records=[rawVideo,archivedFrames,actual,manual];
  const data=JSON.stringify(card);
  fs.writeFileSync(file,data);

  const old=sharedView(binding,'起鸡皮疙瘩').memory;
  assert.match(old,/【收藏】《康康串词合集》：旧资料摘录「我回看也起鸡皮疙瘩。」/u);
  assert.doesNotMatch(old,/视频复盘/u);
  assert.match(sharedView(binding,'不一般').memory,/【存档分镜记录】《康神判断题》：公开评论原话「这题不一般。」/u);
  assert.match(sharedView(binding,'画面样本').memory,/在 B 站取过《康康串词合集》的画面样本/u);
  assert.match(publicFacts([manual]).join('\n'),/【视频复盘】《亲手登记》/u);
  assert.equal(fs.readFileSync(file,'utf8'),data);
});

test('normal inbox maintenance makes Bili experiences available to QQ and the bounded Bili lookup', async () => {
  const {character:first} = roles.createCharacter({ name:'测试舟', personaText:'# 角色卡：测试舟\n## 表达方式\n言简意赅。' });
  const binding = {character:first.id};
  roles.switchCharacter(first.id);
  const start = boundCharacter(binding), paths = roles.activeMemoryPaths();
  const frames = {kind:'frames',bvid:'BV1234567890',text:'合成木版画'};
  assert.equal(recordExperience(binding,start,frames),true);
  assert.equal(recordExperience(binding,start,frames),true);
  const legacyText = '我喜欢展柜里木刻的纹理。';
  const anchoredText = '我想记住这块木板投下来的影子。';
  assert.equal(recordExperience(binding,start,{kind:'shared-thought',text:legacyText}),true);
  for (const bvid of [frames.bvid,'BV0987654321',frames.bvid]) {
    assert.equal(recordExperience(binding,start,{kind:'shared-thought',bvid,text:anchoredText}),true);
  }
  const localText = 'TRUNCATED-LOCAL ' + '记下各种纹理和短句。'.repeat(30) + ' 仅限本地。';
  assert.equal(recordExperience(binding,start,{kind:'shared-thought',text:localText}),true);
  assert.equal(recordExperience(binding,start,{kind:'frames',bvid:'invalid',text:'错误记录'}),false);
  await runMemoryCardMaintenance();
  const card=JSON.parse(fs.readFileSync(paths.json,'utf8'));
  assert.equal(card.records.filter(x=>x.sourceId==='bili-frame:BV1234567890').length,1);
  assert.equal(card.stats.fromBili,5);
  const frame = card.records.find(row=>row.sourceId==='bili-frame:BV1234567890');
  assert.equal(frame.evidence.messageId,frames.bvid);
  assert.equal(frame.evidence.reason,'frames');
  const oldId = 'whale-thought:' + createHash('sha1').update(legacyText).digest('hex').slice(0,20);
  assert.ok(card.records.some(row=>row.sourceId===oldId && !row.evidence.messageId));
  const anchored = card.records.filter(row=>row.text===anchoredText);
  assert.equal(new Set(anchored.map(row=>row.sourceId)).size,2);
  assert.deepEqual(anchored.map(row=>row.evidence.messageId).sort(),['BV0987654321',frames.bvid]);
  assert.ok(anchored.every(row=>row.conversationKey==='bili' && row.evidence.reason==='shared-thought' && evidenceScene(row)==='bili'));
  const local = card.records.find(row=>row.text.startsWith('TRUNCATED-LOCAL'));
  assert.equal(local.localOnly,true);
  assert.doesNotMatch(local.text,/仅限本地/u);
  assert.doesNotMatch(sharedView(binding,'TRUNCATED-LOCAL').memory,/TRUNCATED-LOCAL/u);
  const eventsDir=path.join(paths.dir,'events');
  const archived=fs.readdirSync(eventsDir).filter(name=>name.endsWith('.jsonl')).flatMap(name=>
    fs.readFileSync(path.join(eventsDir,name),'utf8').trim().split('\n').map(line=>JSON.parse(line)));
  assert.equal(archived.find(row=>row.sourceId===frame.sourceId).id,'bili::BV1234567890');
  assert.deepEqual(archived.filter(row=>row.text===anchoredText).map(row=>row.sourceId).sort(),anchored.map(row=>row.sourceId).sort());
  assert.match(fs.readFileSync(paths.promptQq,'utf8'),/木版画|木刻/);
  assert.match(sharedView(binding,'纹理').memory,/木刻/);
  assert.match(sharedView(binding,'影子').memory,/感想原话「我想记住这块木板投下来的影子。」/u);
  assert.match(sharedView(binding,'木版画').memory,/取过《合成木版画》的画面样本/u);
  assert.match(sharedView(binding).persona,/测试舟/);
  const {character:second}=roles.createCharacter({name:'测试新角色',personaText:'其他角色'});
  roles.switchCharacter(second.id);
  assert.throws(()=>sharedView(binding),/不一致/);
  roles.switchCharacter(first.id);
  assert.equal(recordExperience(binding,start,frames),false);
});

test('built-in diary shares only an explicit video thought owned by the active role', () => {
  const {character} = roles.createCharacter({name:'日记夹具',personaText:'公开感想夹具'});
  roles.switchCharacter(character.id);
  const start = roles.readCurrentCharacter();
  const inbox = roles.activeMemoryPaths().inbox;
  const diary = fileURLToPath(new URL('../tools/commands/diary.mjs',import.meta.url));
  const note = '这是合成的公开画面感想。';
  const run = (args, origin=`${start.id}:${start.epoch}`) => spawnSync(process.execPath,[diary,'log','thought',...args],{
    env:{...process.env,DSH_SESSION_ID:'',SURFCORE_BILI_WRITE_ORIGIN:origin},encoding:'utf8',timeout:4000,
  });
  const local = run(['--target','BV1234567890','--note','只记在本地日记']);
  assert.equal(local.status,0,local.stderr);
  assert.equal(fs.existsSync(inbox),false);
  const invalid = run(['--target','BV1234567890#reply1','--shared','--note',note]);
  assert.equal(invalid.status,2);
  const stale = run(['--target','BV1234567890','--shared','--note',note],`${start.id}:${start.epoch+1}`);
  assert.equal(stale.status,2);
  assert.equal(fs.existsSync(inbox),false);
  const shared = run(['--target','BV1234567890','--note',note,'--shared']);
  assert.equal(shared.status,0,shared.stderr);
  const entry=JSON.parse(fs.readFileSync(inbox,'utf8').trim());
  assert.deepEqual([entry.kind,entry.reason,entry.messageId,entry.text],['shared-thought','shared-thought','BV1234567890',note]);
});

test.after(() => fs.rmSync(dir,{recursive:true,force:true}));
