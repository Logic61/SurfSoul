import fs from 'node:fs';
import path from 'node:path';

const name = 'qq-memory-withdrawals';
const scenePattern = /^(group|private):([1-9]\d{0,19})$/u;
const markPattern = /^(group|private)-([1-9]\d{0,19})_(-?[1-9]\d{0,19})$/u;
const empty = { revision:'absent', refs:new Set() };
const snapshots = new Map();

export function qqWithdrawalSource(scene, messageId) {
  if (typeof messageId !== 'string' && !Number.isSafeInteger(messageId)) return '';
  const id = String(messageId);
  return scenePattern.test(scene) && /^-?[1-9]\d{0,19}$/u.test(id) ? `qq:${scene}:${id}` : '';
}

// The platform receipt is independent of the card writer and survives a card
// restore. An exclusive create is atomic, including for replayed notices.
export function recordQqMemoryWithdrawal(memoryDir, scene, messageId) {
  if (!qqWithdrawalSource(scene,messageId)) return false;
  const dir = path.join(memoryDir,name);
  fs.mkdirSync(dir,{recursive:true});
  try {
    fs.writeFileSync(path.join(dir,`${scene.replace(':','-')}_${messageId}`),'',{flag:'wx',mode:0o600});
    return true;
  } catch(error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  }
}

function directoryRevision(dir) {
  const stat = fs.statSync(dir,{bigint:true});
  if (!stat.isDirectory()) throw Error('QQ 撤回记录目录不可读');
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

export function qqMemoryWithdrawalSnapshot(memoryDir) {
  const dir = path.join(memoryDir,name);
  let revision;
  try { revision = directoryRevision(dir); }
  catch(error) {
    if (error.code !== 'ENOENT' || snapshots.has(dir)) throw error;
    return empty;
  }
  const cached = snapshots.get(dir);
  if (cached?.revision === revision) return cached;
  const refs = new Set();
  for (const row of fs.readdirSync(dir,{withFileTypes:true})) {
    const key = markPattern.exec(row.name);
    if (key && row.isFile()) refs.add(`qq:${key[1]}:${key[2]}:${key[3]}`);
  }
  if (directoryRevision(dir) !== revision) throw Error('读取期间 QQ 撤回记录发生变化');
  const snapshot = {revision,refs};
  snapshots.set(dir,snapshot);
  if (snapshots.size > 8) snapshots.delete(snapshots.keys().next().value);
  return snapshot;
}
