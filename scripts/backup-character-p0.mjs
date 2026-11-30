import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {backup, DatabaseSync} from 'node:sqlite';
import {CHARACTER_VERSION, DSH_HOME, SURFCORE_DIR, characterPaths, isBiliBehaviorFile,
  isValidCharacterId, readCurrentCharacter, readIndex} from '../src/character-persona.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const format = 'surfcore-character-p0-v1';
const manifestName = 'backup-manifest.json';
const inside = (root,file) => {
  const rel=path.relative(root,file);
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..'+path.sep));
};
const validEpoch = value => Number.isSafeInteger(value) && value>=0 && value<Number.MAX_SAFE_INTEGER;
const epochOrZero = value => validEpoch(value) ? value : 0;
const epochFloor = () => Math.max(epochOrZero(readIndex().epoch),epochOrZero(readCurrentCharacter({fresh:true})?.epoch));
const allowedMemory = name => !name.startsWith('.') && name!=='index' && !name.includes('.tmp') &&
  !name.startsWith('memory-source-index.sqlite') && !name.endsWith('-shm') && !name.includes('.write-lock.sqlite');

function sha256(file) {
  const fd=fs.openSync(file,'r');
  try {
    const chunk=Buffer.allocUnsafe(512*1024), hash=createHash('sha256');
    let n;
    while ((n=fs.readSync(fd,chunk,0,chunk.length,null)) > 0) hash.update(chunk.subarray(0,n));
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}

function inventory(id,sharedSlang) {
  const paths=characterPaths(id), entries=[];
  const add=(file,name,optional=true)=>{
    const stat=fs.lstatSync(file,{throwIfNoEntry:false,bigint:true});
    if (!stat && optional) return;
    if (!stat?.isFile() || path.relative(fs.realpathSync(file),file) !== '') throw Error('源文件不是普通文件，已停止 '+name);
    const fp=[stat.dev,stat.ino,stat.size,stat.ctimeNs,stat.mtimeNs].join('/');
    entries.push({file,name,fp});
  };
  const visit=(dir,prefix,allow)=>{
    const st=fs.lstatSync(dir,{throwIfNoEntry:false});
    if (!st) return;
    if (!st.isDirectory() || path.relative(fs.realpathSync(dir),dir) !== '') throw Error('来源目录含链接，已停止 '+prefix);
    for (const entry of fs.readdirSync(dir,{withFileTypes:true})) {
      const name=entry.name;
      if (!allow(name,entry)) continue;
      const full=path.join(dir,name), key=prefix+'/'+name;
      if (entry.isDirectory()) visit(full,key,allow);
      else add(full,key,false);
    }
  };
  add(paths.persona,'role/persona.md',false);
  add(paths.manifest,'role/character.json',false);
  add(path.join(paths.dir,'style-notes.md'),'role/style-notes.md');
  // Cached indices, transient locks and SQLite shared-memory pages are reproducible.
  visit(paths.memoryDir,'role/memory',allowedMemory);
  for (const platform of ['qq','pet','bili']) visit(path.join(paths.dir,platform),'role/'+platform,(name,entry)=>
    !entry.isDirectory() && (/^interaction-outcome\.sqlite(?:-wal|-journal)?$/.test(name) || (platform === 'bili' && isBiliBehaviorFile(name))));
  const chatDir=path.join(SURFCORE_DIR,'pet','chat');
  for (const type of ['history','study']) add(path.join(chatDir,type+'-'+id+'.json'),'pet-chat/'+type+'-'+id+'.json');
  if (sharedSlang) add(path.join(repo,'state','slang.json'),'shared/slang.json');
  return entries.sort((a,b)=>a.name.localeCompare(b.name,'en'));
}

async function sqliteCopy(entry,target,entries,scratch,sourceHashes) {
  // Work on private copies, so even SQLite crash recovery cannot modify the source.
  const copy=path.join(scratch,'source.sqlite');
  for (const suffix of ['', '-wal','-journal']) {
    if (entries.has(entry.name+suffix)) {
      fs.copyFileSync(entry.file+suffix,copy+suffix,fs.constants.COPYFILE_EXCL);
      sourceHashes.set(entry.file+suffix,sha256(copy+suffix));
    }
  }
  const database=new DatabaseSync(copy);
  try { await backup(database,target); }
  finally { database.close(); }
  const snapshot=new DatabaseSync(target);
  try {
    snapshot.exec('PRAGMA journal_mode=DELETE');
    if (snapshot.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') throw Error('备份数据库未通过完整性检查 '+entry.name);
  } finally { snapshot.close(); }
  for (const suffix of ['','-wal','-shm','-journal']) {
    const tmp=copy+suffix;
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  }
}

export async function backupCharacterP0({id,destination,sharedSlang=false}) {
  if (!id || !destination) throw Error('需要角色 id 和一个全新的目标目录');
  const parent=fs.realpathSync(path.dirname(path.resolve(destination)));
  const target=path.join(parent,path.basename(path.resolve(destination)));
  if (inside(fs.realpathSync(SURFCORE_DIR),target) || inside(path.join(repo,'state'),target)) throw Error('备份目录必须在运行数据目录以外');
  const sourceEpoch=epochFloor();
  const before=inventory(id,sharedSlang);
  fs.mkdirSync(target,{mode:0o700}); // Atomic reservation. Existing backup destinations are never reused.
  const scratch=fs.mkdtempSync(path.join(target,'.sqlite-'));
  const indexed=new Map(before.map(e=>[e.name,e]));
  const sourceHashes=new Map();
  const files=[];
  for (const entry of before) {
    if (/\.sqlite-(?:wal|journal)$/.test(entry.name)) {
      if (!indexed.has(entry.name.replace(/-(?:wal|journal)$/,''))) throw Error('孤立的数据库边文件，未完成备份');
      continue;
    }
    const dest=path.join(target,entry.name);
    fs.mkdirSync(path.dirname(dest),{recursive:true,mode:0o700});
    if (entry.name.endsWith('.sqlite')) await sqliteCopy(entry,dest,indexed,scratch,sourceHashes);
    else fs.copyFileSync(entry.file,dest,fs.constants.COPYFILE_EXCL);
    fs.chmodSync(dest,0o600);
    files.push({name:entry.name,bytes:fs.statSync(dest).size,sha256:sha256(dest)});
  }
  fs.rmdirSync(scratch);
  const signature=items=>JSON.stringify(items.map(({name,fp})=>[name,fp]));
  if ([...sourceHashes].some(([file,hash])=>sha256(file)!==hash) || signature(before)!==signature(inventory(id,sharedSlang)) ||
      sourceEpoch!==epochFloor())
    throw Error('复制期间来源发生变化，当前目录未完成，请使用新目标重试');
  const manifest={format,character:id,at:new Date().toISOString(),sourceEpoch,sharedSlang,files};
  const pending=path.join(target,'.pending-manifest');
  fs.writeFileSync(pending,JSON.stringify(manifest,null,2)+'\n',{flag:'wx',mode:0o600});
  fs.renameSync(pending,path.join(target,manifestName));
  return {character:id,files:files.length,destination:target};
}

function safePathPart(part) {
  return part && !/[\\:*?"<>|\u0000-\u001f]/u.test(part) && !/[. ]$/u.test(part) &&
    !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(part);
}

function backupLayout(name,id,sharedSlang) {
  const parts=name.split('/');
  if (!parts.every(safePathPart)) return false;
  const [root,area,file]=parts;
  if (root==='pet-chat') return parts.length===2 && [
    `history-${id}.json`,`study-${id}.json`,
  ].includes(area);
  if (root==='shared') return sharedSlang===true && name==='shared/slang.json';
  if (root!=='role') return false;
  if (parts.length===2) return ['persona.md','character.json','style-notes.md'].includes(area);
  if (area==='memory') return parts.slice(2).every(allowedMemory) && !/\.sqlite-(?:wal|journal)$/u.test(name);
  return parts.length===3 && ((['qq','pet','bili'].includes(area) && file==='interaction-outcome.sqlite') ||
    (area==='bili' && isBiliBehaviorFile(file)));
}

function checkedFile(file, label, size) {
  const stat=fs.lstatSync(file,{throwIfNoEntry:false});
  if (!stat?.isFile() || path.relative(file,fs.realpathSync(file))!=='' || (size!==undefined && stat.size!==size)) {
    throw Error('备份文件未通过校验 '+label);
  }
  return file;
}

function readBackup(destination) {
  const root=fs.realpathSync(destination);
  const manifest=JSON.parse(fs.readFileSync(checkedFile(path.join(root,manifestName),manifestName),'utf8'));
  if (manifest?.format!==format || typeof manifest.character!=='string' || !isValidCharacterId(manifest.character) ||
      !Array.isArray(manifest.files) || (manifest.sourceEpoch!==undefined && !validEpoch(manifest.sourceEpoch))) {
    throw Error('备份清单格式无效');
  }
  const names=new Set();
  for (const entry of manifest.files) {
    if (typeof entry?.name!=='string' || !backupLayout(entry.name,manifest.character,manifest.sharedSlang) ||
        !Number.isSafeInteger(entry.bytes) || entry.bytes<0 || typeof entry.sha256!=='string' || !/^[a-f0-9]{64}$/u.test(entry.sha256)) {
      throw Error('备份清单条目无效');
    }
    const key=entry.name.normalize('NFC').toLowerCase();
    if (names.has(key)) throw Error('备份清单含同名路径');
    names.add(key);
  }
  if (!names.has('role/character.json') || !names.has('role/persona.md')) throw Error('角色基础文件缺失');
  return {root,manifest};
}

function backupEntry(root,entry) {
  return checkedFile(path.join(root,entry.name),entry.name,entry.bytes);
}

function verifyDigest(file,entry) {
  if (sha256(file)!==entry.sha256) throw Error('备份文件未通过校验 '+entry.name);
}

function readRoleManifest(file,id) {
  const role=JSON.parse(fs.readFileSync(file,'utf8'));
  if (role?.id!==id || role.version!==CHARACTER_VERSION || typeof role.name!=='string' || !role.name.trim()) {
    throw Error('备份中的角色清单与备份身份不符');
  }
  return role;
}

export function verifyCharacterBackup(destination) {
  const {root,manifest}=readBackup(destination);
  for (const entry of manifest.files) verifyDigest(backupEntry(root,entry),entry);
  readRoleManifest(path.join(root,'role','character.json'),manifest.character);
  return {character:manifest.character,files:manifest.files.length,verified:true};
}

function growthEpochFloor(roleDir,id) {
  const file=path.join(roleDir,'memory','role-growth.sqlite');
  if (!fs.existsSync(file)) return 0;
  const db=new DatabaseSync(file,{readOnly:true});
  try {
    const exists=db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
    const names=['proposals','expression_trials','qq_fact_corrections','qq_correction_deliveries'];
    return Math.max(0,...names.filter(name=>exists.get(name)).map(name=>{
      const value=db.prepare(`SELECT max(epoch) AS epoch FROM ${name} WHERE role=?`).get(id).epoch;
      if (value===null) return 0;
      if (!validEpoch(value)) throw Error('备份中的成长代次无效');
      return value;
    }));
  } finally { db.close(); }
}

export function restoreCharacterP0({backupDir,destination}) {
  if (!backupDir || !destination) throw Error('需要备份目录和全新的恢复目录');
  const {root,manifest}=readBackup(backupDir), id=manifest.character;
  const parent=fs.realpathSync(path.dirname(path.resolve(destination)));
  const target=path.join(parent,path.basename(path.resolve(destination)));
  const protectedRoots=[root,DSH_HOME,path.join(repo,'state')];
  if (protectedRoots.some(dir=>inside(path.resolve(dir),target) ||
      (fs.existsSync(dir) && inside(fs.realpathSync(dir),target)))) throw Error('恢复目录必须在原备份和运行数据目录以外');

  fs.mkdirSync(target,{mode:0o700});
  const stage=fs.mkdtempSync(path.join(target,'.restoring-'));
  const surfcore=path.join(stage,'dsh','surfcore');
  const characters=path.join(surfcore,'characters'), roleDir=path.join(characters,id);
  for (const entry of manifest.files) {
    const [area,...parts]=entry.name.split('/');
    const dest=path.join(area==='role' ? roleDir : area==='pet-chat' ? path.join(surfcore,'pet','chat') : path.join(stage,'shared'),...parts);
    fs.mkdirSync(path.dirname(dest),{recursive:true,mode:0o700});
    fs.copyFileSync(backupEntry(root,entry),dest,fs.constants.COPYFILE_EXCL);
    verifyDigest(checkedFile(dest,entry.name,entry.bytes),entry);
    fs.chmodSync(dest,0o600);
  }

  const role=readRoleManifest(path.join(roleDir,'character.json'),id);
  const epoch=Math.max(manifest.sourceEpoch ?? 0,growthEpochFloor(roleDir,id))+1;
  if (!validEpoch(epoch)) throw Error('无法分配新的角色代次');
  const write=(file,value)=>fs.writeFileSync(path.join(characters,file),JSON.stringify(value,null,2)+'\n',{flag:'wx',mode:0o600});
  write('current.json',{version:CHARACTER_VERSION,id,name:role.name,epoch,switchedAt:new Date().toISOString()});
  write('index.json',{version:CHARACTER_VERSION,currentId:id,epoch,characters:[role]});
  const recovered=path.join(target,'recovered');
  if (!inside(fs.realpathSync(target),fs.realpathSync(stage)) || fs.lstatSync(recovered,{throwIfNoEntry:false})) {
    throw Error('恢复目录发生变化，暂未发布');
  }
  fs.renameSync(stage,recovered);
  return {character:id,epoch,files:manifest.files.length,dshHome:path.join(recovered,'dsh')};
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [action,one,two,extra,...rest]=process.argv.slice(2);
    if (action==='verify' && one && !two) console.log(JSON.stringify(verifyCharacterBackup(one)));
    else if (action==='restore' && one && two && !extra) console.log(JSON.stringify(restoreCharacterP0({backupDir:one,destination:two})));
    else if (action==='create' && one && two && (!extra || extra==='--include-shared-slang') && !rest.length)
      console.log(JSON.stringify(await backupCharacterP0({id:one,destination:two,sharedSlang:Boolean(extra)})));
    else throw Error('用法：create <角色ID> <全新目录> [--include-shared-slang]、verify <备份目录> 或 restore <备份目录> <全新恢复目录>');
  } catch (error) { console.error(error.message); process.exitCode=1; }
}
