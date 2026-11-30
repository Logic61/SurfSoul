import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { isMainThread, Worker, workerData } from 'node:worker_threads';
import { evidenceScene, groupTimeline, preferencePoint } from './memory-timeline.js';
import { localOnlyMemory, restrictedMemorySourceRefs } from './memory-source-policy.js';
import { qqMemoryWithdrawalSnapshot } from './qq-memory-withdrawals.js';

const builtins = createRequire(import.meta.url);
const MAX_LINE = 1024 * 1024;
const FOREGROUND_INDEX_BYTES = 2 * 1024 * 1024;
const cardCache = new Map();
const archiveCache = new Map();
const warmupErrors = new Map();
let warmingArchive = '';

function fileStamp(file) {
  const stat = fs.statSync(file, {throwIfNoEntry:false});
  return stat ? [stat.dev,stat.ino,stat.birthtimeMs,stat.ctimeMs,stat.mtimeMs,stat.size].join('/') : '';
}

function remember(cache, file, entry) {
  cache.delete(file);
  cache.set(file,entry);
  if (cache.size > 4) cache.delete(cache.keys().next().value);
}

function activeSources(file, cardStamp, withdrawals) {
  const stamp = `${cardStamp}|${withdrawals.revision}`;
  const cached = cardCache.get(file);
  if (cached?.stamp === stamp) return cached.sources;
  const sources = new Map([...withdrawals.refs].map(ref=>[ref,null]));
  if (cardStamp) {
    const card = JSON.parse(fs.readFileSync(file,'utf8'));
    const {records} = card;
    if (!Array.isArray(records) || fileStamp(file) !== cardStamp) throw Error('记忆卡不可核验或正在更新');
    for (const ref of restrictedMemorySourceRefs(card,{qqWithdrawals:withdrawals.refs})) sources.set(ref,null);
    for (const record of records) {
      for (const ref of new Set([record?.sourceId,record?.id])) {
        if (!ref) continue;
        const previous = sources.get(ref);
        const conflict = sources.has(ref) && (!previous || evidenceScene(previous) !== evidenceScene(record));
        // A conflicting active record still claims the ID, so an older archive cannot rescue it.
        sources.set(ref,conflict ? null : record);
      }
    }
  }
  remember(cardCache,file,{stamp,sources});
  return sources;
}

function warmArchive(paths) {
  if (warmingArchive || Date.now() - (warmupErrors.get(paths.fullJsonl) ?? 0) < 30_000) return;
  const worker = new Worker(new URL(import.meta.url), {
    execArgv: [],
    workerData: {surfcoreArchiveIndex: paths},
  });
  warmingArchive = paths.fullJsonl;
  worker.on('error', () => {});
  worker.once('exit', code => {
    warmingArchive = '';
    if (code !== 0) remember(warmupErrors,paths.fullJsonl,Date.now());
  });
  worker.unref();
}

function archivedSources(paths, ids, boundedArchive) {
  const file = paths.fullJsonl;
  const stamp = fileStamp(file);
  if (!stamp) return new Map();
  const cached = archiveCache.get(file);
  const known = cached?.stamp === stamp ? cached.sources : new Map();
  const missing = new Set([...ids].filter(id => !known.has(id)));
  let fetched;
  try {
    if (boundedArchive && missing.size && warmingArchive === file) {
      return new Map([...ids].filter(id => known.has(id)).map(id => [id,known.get(id)]));
    }
    fetched = findArchivedRecords(paths,missing,{maxIndexBytes:boundedArchive ? FOREGROUND_INDEX_BYTES : Infinity});
  } catch (error) {
    if (!boundedArchive) throw error;
    if (error.code === 'MEMORY_INDEX_COLD') warmArchive(paths);
    if (fileStamp(file) !== stamp) throw error;
    return new Map([...ids].filter(id => known.has(id)).map(id => [id,known.get(id)]));
  }
  if (fileStamp(file) !== stamp) throw Error('核验时全量档发生变化');
  const result = new Map([...ids].map(id => [id,known.get(id) ?? fetched.get(id) ?? null]));
  for (const [id, record] of result) {
    known.delete(id);
    known.set(id,record);
    if (known.size > 128) known.delete(known.keys().next().value);
  }
  remember(archiveCache,file,{stamp,sources:known});
  return result;
}

export function findEffectiveMemorySources(paths, refs, {boundedArchive = false} = {}) {
  const result = new Map();
  if (!refs.length) return result;
  const stamp = fileStamp(paths.json);
  const withdrawals = qqMemoryWithdrawalSnapshot(paths.dir);
  const active = activeSources(paths.json,stamp,withdrawals);
  const missing = new Set();
  for (const id of refs) {
    if (active.has(id)) result.set(id,active.get(id));
    else missing.add(id);
  }
  if (missing.size) {
    try {
      for (const [id,record] of archivedSources(paths,missing,boundedArchive)) result.set(id,effectiveArchivedRecord(active,record));
    } catch (error) {
      if (!boundedArchive) throw error;
    }
    if (fileStamp(paths.json) !== stamp) throw Error('核验时记忆卡发生变化');
  }
  if (qqMemoryWithdrawalSnapshot(paths.dir).revision !== withdrawals.revision) throw Error('核验时 QQ 撤回记录发生变化');
  return result;
}

function effectiveArchivedRecord(active, record) {
  const current = [record?.sourceId,record?.id].filter(ref => active.has(ref)).map(ref => active.get(ref));
  const effective = current[0] ?? record;
  const blockedParent = Array.isArray(effective?.mergedFrom) && effective.mergedFrom.some(ref => active.get(ref) === null);
  return current.includes(null) || blockedParent ? null : effective;
}

function readAt(fd, start, length) {
  const buf = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const n = fs.readSync(fd, buf, offset, length - offset, start + offset);
    if (!n) break;
    offset += n;
  }
  return buf.subarray(0, offset);
}

function edge(fd, end) {
  const start = Math.max(0, end - 4096);
  return createHash('sha256').update(readAt(fd, start, end - start)).digest('hex');
}

// Byte offsets survive multibyte text. Read and verify the actual row on every hit.
// The source JSONL remains authoritative. Only the derived index is rewritten.
function withIndexTransaction(paths, maxIndexBytes, task) {
  const { DatabaseSync } = builtins('node:sqlite');
  const db = new DatabaseSync(path.join(paths.dir, 'memory-source-index.sqlite'));
  try {
    db.exec(`PRAGMA busy_timeout=${maxIndexBytes === Infinity ? 1000 : 40}; BEGIN IMMEDIATE`);
    return task(db);
  } finally { db.close(); }
}

function indexArchive(db, fd, maxIndexBytes) {
  db.exec('CREATE TABLE IF NOT EXISTS cursor(identity TEXT, scanned INTEGER, size INTEGER, modified REAL, edge TEXT); CREATE TABLE IF NOT EXISTS address(id TEXT PRIMARY KEY, source TEXT, start INTEGER, size INTEGER); CREATE INDEX IF NOT EXISTS by_source ON address(source)');
  db.exec('CREATE TABLE IF NOT EXISTS timeline(ref TEXT PRIMARY KEY, scene TEXT, entity TEXT, topic TEXT, stance TEXT, at INTEGER); CREATE INDEX IF NOT EXISTS lookup_timeline ON timeline(scene,entity,topic,at)');
  const stat = fs.fstatSync(fd);
  const identity = [stat.dev,stat.ino,stat.birthtimeMs].join('/');
  const old = db.prepare('SELECT * FROM cursor').get();
  const unchanged = old && old.identity === identity && old.size === stat.size && old.modified === stat.mtimeMs;
  if (!unchanged) {
    const resume = old && old.identity === identity && stat.size > old.size &&
      old.edge === edge(fd, old.scanned);
    let start = resume ? old.scanned : 0;
    if (stat.size - start > maxIndexBytes || (!resume && old?.size > maxIndexBytes)) {
      const error = Error('全量档索引需要后台准备');
      error.code = 'MEMORY_INDEX_COLD';
      throw error;
    }
    if (!resume) db.exec('DELETE FROM address; DELETE FROM timeline');
    const put = db.prepare('INSERT OR REPLACE INTO address VALUES(?,?,?,?)');
    const addPoint = db.prepare('INSERT OR REPLACE INTO timeline VALUES(?,?,?,?,?,?)');
    let pending = Buffer.alloc(0), skip = false;
    const indexLine = (buf, offset) => {
      try {
        const row = JSON.parse(buf.toString('utf8'));
        if (typeof row?.id === 'string') put.run(row.id, String(row.sourceId || ''), offset, buf.length);
        const point = row && preferencePoint(row);
        if (point) addPoint.run(point.ref,point.scene,point.entity,point.topic,point.stance,point.at);
      } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
    };
    for (let pos = start; pos < stat.size;) {
      const chunk = readAt(fd, pos, Math.min(256 * 1024, stat.size - pos));
      if (!chunk.length) throw Error('读取全量档时文件发生变化');
      let next = 0;
      for (;;) {
        const lf = chunk.indexOf(10, next);
        const piece = chunk.subarray(next, lf < 0 ? chunk.length : lf);
        if (!skip && pending.length + piece.length > MAX_LINE) { pending = Buffer.alloc(0); skip = true; }
        if (!skip && piece.length) pending = pending.length ? Buffer.concat([pending,piece]) : piece;
        if (lf < 0) break;
        if (!skip && pending.length) indexLine(pending, start);
        start = pos + lf + 1;
        pending = Buffer.alloc(0); skip = false; next = lf + 1;
      }
      pos += chunk.length;
    }
    if (!skip && pending.length) indexLine(pending, start);
    db.exec('DELETE FROM cursor');
    db.prepare('INSERT INTO cursor VALUES(?,?,?,?,?)').run(identity, start, stat.size, stat.mtimeMs, edge(fd, start));
  }
}

function withArchiveIndex(paths, read, maxIndexBytes = Infinity) {
  return withIndexTransaction(paths,maxIndexBytes,db => {
    const fd = fs.openSync(paths.fullJsonl,'r');
    try {
      indexArchive(db,fd,maxIndexBytes);
      db.exec('COMMIT');
      return read(db,fd);
    } finally { fs.closeSync(fd); }
  });
}

function archivedRecordReader(db, fd, exactId = false) {
  const query = exactId ? db.prepare('SELECT start,size FROM address WHERE id=?') :
    db.prepare('SELECT start,size FROM address WHERE id=? UNION ALL SELECT start,size FROM address WHERE source=? LIMIT 1');
  return id => {
    const addr = exactId ? query.get(id) : query.get(id,id);
    if (!addr) return;
    const record = JSON.parse(readAt(fd,addr.start,addr.size).toString('utf8'));
    if (record.id === id || (!exactId && record.sourceId === id)) return record;
  };
}

function readArchivedRecords(db, fd, ids, exactId = false) {
  const read=archivedRecordReader(db,fd,exactId);
  const result = new Map();
  for (const id of ids) {
    const record=read(id);
    if (record) result.set(id,record);
  }
  return result;
}

export function findArchivedRecords(paths, ids, {maxIndexBytes = Infinity} = {}) {
  if (!ids?.size || !fs.existsSync(paths.fullJsonl)) return new Map();
  return withArchiveIndex(paths,(db,fd) => readArchivedRecords(db,fd,ids),maxIndexBytes);
}

// Archive readers and writers share one SQLite lock. The JSONL is authoritative
// even if the process exits between the append and the index/card commit.
export function withFullArchiveMutation(paths, write) {
  fs.mkdirSync(paths.dir,{recursive:true});
  return withIndexTransaction(paths,Infinity,db => {
    const result = write(ids => {
      const fd = fs.openSync(paths.fullJsonl,'r');
      try {
        indexArchive(db,fd,Infinity);
        return readArchivedRecords(db,fd,ids,true);
      } finally { fs.closeSync(fd); }
    });
    db.exec('COMMIT');
    return result;
  });
}

export function effectivePreferencePoints(paths, records) {
  if (!records.some(row=>row.sourceId && preferencePoint(row))) return [];
  const stamp=fileStamp(paths.json), withdrawals=qqMemoryWithdrawalSnapshot(paths.dir);
  const active=activeSources(paths.json,stamp,withdrawals);
  const pointFor=record=>record && !localOnlyMemory(record) ? preferencePoint(record) : undefined;
  const points=records.flatMap(row=>{
    const point=pointFor(active.get(row.sourceId));
    return point && point.ref===row.sourceId ? [point] : [];
  });
  if (!points.length) return points;
  if (!fs.existsSync(paths.fullJsonl)) {
    if (fileStamp(paths.json)!==stamp || qqMemoryWithdrawalSnapshot(paths.dir).revision!==withdrawals.revision) throw Error('整理成长依据时来源发生变化');
    return points;
  }

  const archiveStamp=fileStamp(paths.fullJsonl);
  const edges=withArchiveIndex(paths,(db,fd)=>{
    const read=archivedRecordReader(db,fd);
    const earliest=db.prepare('SELECT * FROM timeline WHERE scene=? AND entity=? AND topic=? ORDER BY at,ref');
    const latest=db.prepare('SELECT * FROM timeline WHERE scene=? AND entity=? AND topic=? ORDER BY at DESC,ref DESC');
    function eligibleEdge(index, {scene,entity,topic}) {
      for (const candidate of index.iterate(scene,entity,topic)) {
        // The cursor only locates a candidate. Its original and current visibility decide use.
        if (active.get(candidate.ref) === null) continue;
        const current=active.has(candidate.ref) ? active.get(candidate.ref) : effectiveArchivedRecord(active,read(candidate.ref));
        const point=pointFor(current);
        if (point && point.ref===candidate.ref && point.scene===scene && point.entity===entity && point.topic===topic &&
            point.at===candidate.at && point.stance===candidate.stance) return point;
      }
    }
    return groupTimeline(points).flatMap(group=>[eligibleEdge(earliest,group),eligibleEdge(latest,group)].filter(Boolean));
  });
  if (fileStamp(paths.json)!==stamp || fileStamp(paths.fullJsonl)!==archiveStamp ||
      qqMemoryWithdrawalSnapshot(paths.dir).revision!==withdrawals.revision) throw Error('整理成长依据时记录发生变化');
  return [...edges,...points];
}

if (!isMainThread && workerData?.surfcoreArchiveIndex) {
  withArchiveIndex(workerData.surfcoreArchiveIndex, () => {});
}
