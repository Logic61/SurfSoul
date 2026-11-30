import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';

const temp=fs.mkdtempSync(path.join(os.tmpdir(),'char-p0-'));
process.env.DSH_HOME=path.join(temp,'dsh');
const {bumpEpoch,createCharacter,readCurrentCharacter,snapshotCharacter,restoreSnapshot,switchCharacter}=await import('../src/character-persona.js');
const {ownerGrowthCommand}=await import('../src/role-growth.js');
const {recordQqMemoryWithdrawal}=await import('../src/qq-memory-withdrawals.js');
const {backupCharacterP0,verifyCharacterBackup,restoreCharacterP0}=await import('./backup-character-p0.mjs');
test.after(()=>fs.rmSync(temp,{recursive:true,force:true}));

test('explicit P0 backup includes committed WAL, independent raw files, role pet history and a verified inventory',async ()=>{
  const {paths,character}=createCharacter({name:'Source',id:'source'}), id=character.id;
  const qq=path.join(paths.dir,'qq');
  const history=path.join(process.env.DSH_HOME,'surfcore','pet','chat');
  fs.mkdirSync(qq); fs.mkdirSync(history,{recursive:true});
  fs.mkdirSync(path.join(paths.memoryDir,'events'));
  fs.writeFileSync(path.join(paths.memoryDir,'events','2026-11.jsonl'),'{"id":"raw"}\n');
  fs.writeFileSync(path.join(history,'history-'+id+'.json'),'{"messages":[]}');
  fs.writeFileSync(paths.memoryFullJsonl,'{"id":"old"}\n');
  fs.writeFileSync(path.join(paths.biliDir,'credentials.json'),'{"unrelated":"fixture"}');
  const file=path.join(qq,'interaction-outcome.sqlite');
  const db=new DatabaseSync(file);
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE facts(id INTEGER PRIMARY KEY, ack TEXT); INSERT INTO facts VALUES(9,'confirmed')");
    assert.ok(fs.statSync(file+'-wal').size>0);
    const dest=path.join(temp,'complete');
    await backupCharacterP0({id,destination:dest});
    assert.equal(verifyCharacterBackup(dest).verified,true);
    const copied=new DatabaseSync(path.join(dest,'role','qq','interaction-outcome.sqlite'),{readOnly:true});
    try { assert.equal(copied.prepare('SELECT ack FROM facts WHERE id=9').get().ack,'confirmed'); }
    finally { copied.close(); }
    assert.ok(fs.existsSync(path.join(dest,'pet-chat','history-'+id+'.json')));
    assert.ok(fs.existsSync(path.join(dest,'role','memory','events','2026-11.jsonl')));
    assert.equal(fs.existsSync(path.join(dest,'role','bili','credentials.json')),false);
    fs.appendFileSync(paths.memoryFullJsonl,'{"id":"after"}\n');
    assert.equal(fs.readFileSync(path.join(dest,'role','memory','memory-card-full.jsonl'),'utf8'),'{"id":"old"}\n');
    db.exec("INSERT INTO facts VALUES(10,'later')");
    assert.equal(verifyCharacterBackup(dest).verified,true);
    await assert.rejects(backupCharacterP0({id,destination:dest}),{code:'EEXIST'});
    await assert.rejects(backupCharacterP0({id,destination:path.join(paths.dir,'backup')}),/以外/);
    fs.appendFileSync(path.join(dest,'role','persona.md'),'tamper');
    assert.throws(()=>verifyCharacterBackup(dest),/未通过/);
  } finally { db.close(); }
});

test('a source append during copy leaves only an unfinished new destination',async ()=>{
  const {paths,character}=createCharacter({name:'Moving',id:'moving'});
  fs.writeFileSync(paths.memoryFullJsonl,'{"id":1}\n');
  const dest=path.join(temp,'incomplete');
  const original=fs.copyFileSync;
  fs.copyFileSync=(src,target,flags)=>{
    original(src,target,flags);
    if (src===paths.memoryFullJsonl) fs.appendFileSync(src,'{"id":2}\n');
  };
  try { await assert.rejects(backupCharacterP0({id:character.id,destination:dest}),/发生变化/); }
  finally { fs.copyFileSync=original; }
  assert.equal(fs.existsSync(path.join(dest,'backup-manifest.json')),false);
  assert.throws(()=>verifyCharacterBackup(dest));
});

test('a verified character backup can publish a new isolated DSH profile without touching the source',async ()=>{
  const {paths,character}=createCharacter({name:'Restore baseline',id:'restore-baseline'});
  const input=path.join(temp,'restore-baseline-backup');
  await backupCharacterP0({id:character.id,destination:input});
  const output=path.join(temp,'restore-baseline-output');
  const emptyHost=path.join(temp,'never-initialized-host');
  const result=JSON.parse(execFileSync(process.execPath,[path.join(import.meta.dirname,'backup-character-p0.mjs'),'restore',input,output],{
    env:{...process.env,DSH_HOME:emptyHost},encoding:'utf8',stdio:['ignore','pipe','pipe'],
  }));
  const characters=path.join(result.dshHome,'surfcore','characters');
  assert.equal(JSON.parse(fs.readFileSync(path.join(characters,'current.json'),'utf8')).id,character.id);
  assert.equal(fs.readFileSync(path.join(characters,character.id,'persona.md'),'utf8'),fs.readFileSync(paths.persona,'utf8'));
  assert.equal(fs.existsSync(path.join(output,'recovered','dsh','config.json')),false);
  assert.equal(fs.existsSync(emptyHost),false);
  assert.throws(()=>restoreCharacterP0({backupDir:input,destination:output}),{code:'EEXIST'});
  assert.equal(verifyCharacterBackup(input).verified,true);
});

test('the restored role has the same approved habits and history on QQ, Bili and Pet in a fresh process',async ()=>{
  const date=new Date().toISOString();
  const fact='资料室的橙色书签留作下次找书用。';
  const withdrawn='已经撤回的旧钥匙在纸袋里。';
  const makeRecord=(id,sourceId,text)=>({id,sourceId,text,scope:'shared',platform:'qq',conversationKey:'group:456',
    createdAt:date,lastSeenAt:date,importance:85,clarity:'vivid',tags:[]});
  const {paths,character}=createCharacter({name:'档案回放角色',id:'three-carrier',personaText:'# 角色\n档案回放角色',
    memoryCard:{meta:{},records:[makeRecord('visible','qq:group:456:-981',fact),makeRecord('hidden','qq:group:456:-982',withdrawn)]}});
  switchCharacter(character.id);
  bumpEpoch(character.id);
  const role=readCurrentCharacter({fresh:true});
  const rule='解释选书理由时先说自己实际看见的细节。';
  let incoming=100;
  const command=(value)=>ownerGrowthCommand({dir:paths.memoryDir,role,owner:'12',sender:'12',key:'private:12',
    message:String(++incoming),command:'/growth '+value,currentRole:readCurrentCharacter});
  const proposal=text=>/^提案 ([a-f\d]+)，/u.exec(command('propose shared '+text))[1];
  const approve=id=>command(`approve ${id} ${command('preview '+id).split(' ').at(-1)}`);
  const applied=proposal(rule);
  approve(applied);
  assert.match(command('apply '+applied),/已应用/u);
  const revoked=proposal('旧习惯曾要求报出资料室地址。');
  approve(revoked);
  command('apply '+revoked);
  assert.match(command('rollback '+revoked),/已撤回/u);
  const pending=proposal('旧代次尚未应用的习惯。');
  approve(pending);
  assert.ok(recordQqMemoryWithdrawal(paths.memoryDir,'group:456',-982));

  const petHistory=path.join(process.env.DSH_HOME,'surfcore','pet','chat');
  fs.mkdirSync(petHistory,{recursive:true});
  fs.writeFileSync(path.join(petHistory,`history-${character.id}.json`),JSON.stringify({messages:[
    {id:'pet-fact',role:'user',text:'桌宠窗口原有一句独立来信。',at:Date.now()},
  ]}));
  const biliFile=path.join(paths.biliDir,'watch-history.jsonl');
  const biliRaw='{"id":"fixture-watch","bvid":"BV1xx411c7mD","time":"'+date+'"}\n';
  fs.writeFileSync(biliFile,biliRaw);
  const backup=path.join(temp,'multichannel-backup');
  const output=path.join(temp,'multichannel-restore');
  await backupCharacterP0({id:character.id,destination:backup});
  const result=restoreCharacterP0({backupDir:backup,destination:output});
  const meta=path.join(backup,'backup-manifest.json');
  const currentManifest=JSON.parse(fs.readFileSync(meta,'utf8'));
  assert.equal(currentManifest.sourceEpoch,role.epoch);
  assert.equal(result.epoch,role.epoch+1);
  const probe=`
    import fs from 'node:fs';
    import path from 'node:path';
    import assert from 'node:assert/strict';
    import {readCurrentCharacter, activeMemoryPaths, characterPaths, SURFCORE_DIR} from './src/character-persona.js';
    import {createMemoryCardPromptReader} from './src/memory-card.js';
    import {growthBlock, ownerGrowthCommand} from './src/role-growth.js';
    import {qqMemoryWithdrawalSnapshot} from './src/qq-memory-withdrawals.js';
    import {sharedView} from './plugins/surfcore/lib/whale-memory.js';
    import {createPetChatService} from './plugins/surfcore/lib/pet-chat.js';

    const role=readCurrentCharacter({fresh:true});
    const paths=activeMemoryPaths();
    const read=createMemoryCardPromptReader();
    const qq=read(paths,'qq');
    const pet=read(paths,'pet');
    const bili=sharedView({character:role.id});
    const history=createPetChatService({ctx:{get:()=>undefined},stateDir:SURFCORE_DIR}).history();
    const habits=growthBlock(paths.dir,'group:456',{role});
    assert.throws(()=>ownerGrowthCommand({dir:paths.dir,role,owner:'12',sender:'12',key:'private:12',
      message:'1001',command:'/growth apply ${pending}'}),/角色代次/u);
    console.log(JSON.stringify({role,qq,pet,bili,habits,history,withdrawals:[...qqMemoryWithdrawalSnapshot(paths.dir).refs],
      biliRaw:fs.readFileSync(path.join(characterPaths(role.id).biliDir,'watch-history.jsonl'),'utf8')}));
  `;
  function inspect(dshHome) {
    return JSON.parse(execFileSync(process.execPath,['--input-type=module','-e',probe],{
      cwd:path.resolve(import.meta.dirname,'..'),env:{...process.env,DSH_HOME:dshHome},encoding:'utf8',stdio:['ignore','pipe','pipe'],
    }));
  }
  const restored=inspect(result.dshHome);
  assert.equal(restored.role.id,character.id);
  assert.equal(restored.role.name,role.name);
  assert.equal(restored.role.epoch,result.epoch);
  assert.equal(restored.bili.identity,character.id+'/'+result.epoch);
  assert.ok([restored.qq,restored.pet,restored.bili.memory].every(value=>value.includes(fact)));
  assert.ok([restored.habits,restored.bili.persona].every(value=>value.includes(rule)));
  assert.doesNotMatch(JSON.stringify(restored),/旧钥匙|曾要求报出资料室地址|尚未应用的习惯/u);
  assert.match(restored.history.messages[0].text,/桌宠窗口原有一句/u);
  assert.equal(restored.biliRaw,biliRaw);
  assert.deepEqual(restored.withdrawals,['qq:group:456:-982']);
  assert.equal(verifyCharacterBackup(backup).verified,true);

  delete currentManifest.sourceEpoch;
  fs.writeFileSync(meta,JSON.stringify(currentManifest)); // The pre-restore P0 format had no generation field.
  const legacy=restoreCharacterP0({backupDir:backup,destination:path.join(temp,'legacy-multichannel-restore')});
  assert.equal(inspect(legacy.dshHome).role.epoch,result.epoch);
  assert.equal(readCurrentCharacter({fresh:true}).epoch,role.epoch);
});

test('a changed copied file stays in staging and a colliding manifest never reserves a destination',async ()=>{
  const {character}=createCharacter({name:'Recovery faults',id:'recovery-faults'});
  const input=path.join(temp,'fault-backup');
  await backupCharacterP0({id:character.id,destination:input});
  const target=path.join(temp,'fault-output');
  const source=path.join(input,'role','persona.md');
  const original=fs.copyFileSync;
  fs.copyFileSync=(src,dest,flags)=>{
    original(src,dest,flags);
    if (src===source) {
      const bytes=fs.readFileSync(dest);
      bytes[0]^=1;
      fs.writeFileSync(dest,bytes);
    }
  };
  try { assert.throws(()=>restoreCharacterP0({backupDir:input,destination:target}),/未通过校验/u); }
  finally { fs.copyFileSync=original; }
  assert.equal(fs.existsSync(path.join(target,'recovered')),false);
  assert.equal(verifyCharacterBackup(input).verified,true);
  assert.throws(()=>restoreCharacterP0({backupDir:input,destination:path.join(input,'nested')}),/目录以外/u);
  assert.throws(()=>restoreCharacterP0({backupDir:input,destination:path.join(process.env.DSH_HOME,'restore')}),/目录以外/u);

  const locked=path.join(temp,'locked-output');
  const originalRename=fs.renameSync;
  fs.renameSync=(src,dest)=>{
    if (dest===path.join(locked,'recovered')) throw Object.assign(new Error('simulated Windows lock'),{code:'EBUSY'});
    return originalRename(src,dest);
  };
  try { assert.throws(()=>restoreCharacterP0({backupDir:input,destination:locked}),{code:'EBUSY'}); }
  finally { fs.renameSync=originalRename; }
  assert.equal(fs.existsSync(path.join(locked,'recovered')),false);
  assert.equal(verifyCharacterBackup(input).verified,true);

  const file=path.join(input,'backup-manifest.json');
  const manifest=JSON.parse(fs.readFileSync(file,'utf8'));
  const memoryEntry={bytes:0,sha256:'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'};
  manifest.files.push({...memoryEntry,name:'role/memory/Notes.md'},{...memoryEntry,name:'role/memory/notes.md'});
  fs.writeFileSync(file,JSON.stringify(manifest));
  const next=path.join(temp,'collision-output');
  assert.throws(()=>restoreCharacterP0({backupDir:input,destination:next}),/同名路径/u);
  assert.equal(fs.existsSync(next),false);
});

test('optional shared slang stays beside the recovery profile as a separate archive',async ()=>{
  const {character}=createCharacter({name:'Shared language backup',id:'language-backup'});
  const input=path.join(temp,'language-backup');
  await backupCharacterP0({id:character.id,destination:input});
  const extra=path.join(input,'shared','slang.json');
  fs.mkdirSync(path.dirname(extra));
  const glossary=JSON.stringify({terms:[{term:'纸上盖章',text:'合看原话以后确认。'}]});
  fs.writeFileSync(extra,glossary);
  const file=path.join(input,'backup-manifest.json');
  const manifest=JSON.parse(fs.readFileSync(file,'utf8'));
  manifest.sharedSlang=true;
  manifest.files.push({name:'shared/slang.json',bytes:Buffer.byteLength(glossary),sha256:createHash('sha256').update(glossary).digest('hex')});
  fs.writeFileSync(file,JSON.stringify(manifest));
  const result=restoreCharacterP0({backupDir:input,destination:path.join(temp,'language-restore')});
  assert.equal(fs.readFileSync(path.join(result.dshHome,'..','shared','slang.json'),'utf8'),glossary);
  assert.equal(fs.existsSync(path.join(result.dshHome,'surfcore','shared')),false);
});

test('an existing slot survives either Windows rename failure, and ordinary restore preserves live facts and revocation',()=>{
  const {paths,character}=createCharacter({name:'Swap',id:'swap'}),id=character.id;
  fs.writeFileSync(paths.memoryInbox,'{"before":1}\n');
  fs.writeFileSync(path.join(paths.biliDir,'pending-replies.json'),'{"old":true}');
  fs.writeFileSync(path.join(paths.biliDir,'replied.json'),'["old"]');
  const growth=path.join(paths.memoryDir,'role-growth.sqlite'),db=new DatabaseSync(growth);
  db.exec("CREATE TABLE grants(status TEXT); INSERT INTO grants VALUES('applied')"); db.close();
  const old=snapshotCharacter(id,{slot:'before-switch'});
  const snapPersona=fs.readFileSync(path.join(old.dir,'persona.md'),'utf8');
  fs.writeFileSync(paths.persona,'new persona');
  fs.appendFileSync(paths.memoryInbox,'{"after":2}\n');
  fs.writeFileSync(path.join(paths.biliDir,'pending-replies.json'),'{}');
  fs.writeFileSync(path.join(paths.biliDir,'replied.json'),'["old","new"]');
  const revoked=new DatabaseSync(growth); revoked.exec("UPDATE grants SET status='reverted'"); revoked.close();
  for (const failure of ['move-old','promote-new']) {
    const rename=fs.renameSync;
    fs.renameSync=(src,dest)=>{
      if ((failure==='move-old'&&src===old.dir) || (failure==='promote-new'&&dest===old.dir&&path.basename(src).startsWith('.building-'))) throw Error('simulated Windows file lock');
      return rename(src,dest);
    };
    try { assert.throws(()=>snapshotCharacter(id,{slot:'before-switch'})); }
    finally { fs.renameSync=rename; }
    assert.equal(fs.readFileSync(path.join(old.dir,'persona.md'),'utf8'),snapPersona);
  }
  restoreSnapshot(id,'before-switch');
  assert.equal(fs.readFileSync(paths.persona,'utf8'),snapPersona);
  assert.match(fs.readFileSync(paths.memoryInbox,'utf8'),/after/);
  assert.equal(fs.readFileSync(path.join(paths.biliDir,'pending-replies.json'),'utf8'),'{}');
  assert.equal(fs.readFileSync(path.join(paths.biliDir,'replied.json'),'utf8'),'["old","new"]');
  const retained=new DatabaseSync(growth,{readOnly:true});
  try {assert.equal(retained.prepare('SELECT status FROM grants').get().status,'reverted');} finally {retained.close();}
  assert.throws(()=>snapshotCharacter(id,{slot:'..'}),/槽名/);
});
