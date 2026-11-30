import { createHash } from 'node:crypto';
import { withRoleGrowthStore } from './role-growth.js';

const DAY = 24 * 60 * 60 * 1000;
const FEEDBACK_WINDOW = 2 * DAY;
const USE_WINDOW = 30 * DAY;
const REPLAY_WINDOW = USE_WINDOW + FEEDBACK_WINDOW;
const PRUNE_BATCH = 128;
const MESSAGE_ID = /^-?[1-9]\d{0,19}$/u;
const PEER_ID = /^[1-9]\d{0,19}$/u;
const SCENE = /^(private|group):([1-9]\d{0,19})$/u;
const VAGUE_VALUE = /^(?:这个|那个|这样|那样|这件事|那件事|我说的|你说的|他说的|她说的)$/u;
const FORWARD_CORRECTION = /^不是([^，,。；;？！?!\[\]【】]{1,48})[，,]\s*是([^，,。；;？！?!\[\]【】]{1,48})$/u;
const REVERSE_CORRECTION = /^是([^，,。；;？！?!\[\]【】]{1,48})[，,]\s*不是([^，,。；;？！?!\[\]【】]{1,48})$/u;
const WITHDRAWAL = /^(?:(?:我)?(?:撤回|收回)(?:刚才(?:的|那条)?|那条|这条)更正|刚才(?:的|那条)更正(?:我)?(?:撤回|收回))$/u;
const HASH = /^[a-f0-9]{64}$/u;

function oneLine(text) {
  return typeof text === 'string' && !/[\u0000-\u001f]/u.test(text) ? text.trim().replace(/[。.!！]+$/u, '') : '';
}

export function matchQqFactCorrection(text) {
  const line = oneLine(text);
  const forward = FORWARD_CORRECTION.exec(line);
  const match = forward || REVERSE_CORRECTION.exec(line);
  if (!match) return false;
  const oldValue = match[forward ? 1 : 2].trim();
  const replacement = match[forward ? 2 : 1].trim();
  return /[\p{L}\p{N}]/u.test(oldValue) && /[\p{L}\p{N}]/u.test(replacement)
    && oldValue !== replacement && !VAGUE_VALUE.test(replacement);
}

export function matchQqFactWithdrawal(text) {
  return WITHDRAWAL.test(oneLine(text));
}

export function qqFactSourceHash(text) {
  return typeof text === 'string' && text ? createHash('sha256').update(text, 'utf8').digest('hex') : '';
}

function validSubject(scene, peer) {
  if (typeof scene !== 'string' || typeof peer !== 'string' || !PEER_ID.test(peer)) return false;
  const match = SCENE.exec(scene);
  return Boolean(match && (match[1] === 'group' || match[2] === peer));
}

const validMessage = value => typeof value === 'string' && MESSAGE_ID.test(value);
const validTime = value => Number.isSafeInteger(value) && value > 0;

function ensureTables(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS qq_correction_deliveries(
    role TEXT NOT NULL, base TEXT NOT NULL, epoch INTEGER NOT NULL, scene TEXT NOT NULL, peer TEXT NOT NULL,
    reply TEXT NOT NULL, trigger TEXT NOT NULL, sent_at INTEGER NOT NULL, PRIMARY KEY(role,scene,reply));
    CREATE TABLE IF NOT EXISTS qq_fact_corrections(
      role TEXT NOT NULL, base TEXT NOT NULL, epoch INTEGER NOT NULL, scene TEXT NOT NULL, peer TEXT NOT NULL,
      reply TEXT NOT NULL, feedback TEXT NOT NULL, at INTEGER NOT NULL, withdrawn INTEGER NOT NULL DEFAULT 0,
      source_hash TEXT, PRIMARY KEY(role,scene,feedback));
    CREATE INDEX IF NOT EXISTS qq_fact_corrections_chain ON qq_fact_corrections(role,scene,reply,base,epoch,peer,at DESC);
    CREATE INDEX IF NOT EXISTS qq_fact_corrections_expiry ON qq_fact_corrections(at);
    CREATE INDEX IF NOT EXISTS qq_correction_deliveries_replay ON qq_correction_deliveries(sent_at);
    CREATE INDEX IF NOT EXISTS qq_correction_deliveries_expiry ON qq_correction_deliveries(sent_at) WHERE trigger<>'';`);
  const columns = new Set(db.prepare('PRAGMA table_info(qq_fact_corrections)').all().map(item => item.name));
  if (!columns.has('withdrawn')) db.exec('ALTER TABLE qq_fact_corrections ADD COLUMN withdrawn INTEGER NOT NULL DEFAULT 0');
  if (!columns.has('source_hash')) db.exec('ALTER TABLE qq_fact_corrections ADD COLUMN source_hash TEXT');
}

function pruneExpired(db, now) {
  db.prepare(`DELETE FROM qq_correction_deliveries WHERE rowid IN (
    SELECT rowid FROM qq_correction_deliveries WHERE sent_at<? ORDER BY sent_at LIMIT ?)`).run(now - REPLAY_WINDOW, PRUNE_BATCH);
  // Remove binding data after the feedback window. Keep only the old ID, scene, role, and time for replay protection.
  db.prepare(`UPDATE qq_correction_deliveries SET base='',epoch=0,peer='',trigger='' WHERE rowid IN (
    SELECT rowid FROM qq_correction_deliveries WHERE trigger<>'' AND sent_at<? ORDER BY sent_at LIMIT ?)`)
    .run(now - FEEDBACK_WINDOW, PRUNE_BATCH);
  db.prepare(`DELETE FROM qq_fact_corrections WHERE rowid IN (
    SELECT rowid FROM qq_fact_corrections WHERE at<? ORDER BY at LIMIT ?)`).run(now - USE_WINDOW, PRUNE_BATCH);
}

const tableExists = (db, name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));

// Accept only gateway-confirmed sends bound by the caller to the accepted wake and its recipient.
export function recordQqCorrectionDelivery(dir, role, { scene, peer, replyId, triggerId } = {}, now = Date.now()) {
  if (!validSubject(scene, peer) || !validMessage(replyId) || !validMessage(triggerId)
    || replyId === triggerId || !validTime(now)) return false;
  try {
    return withRoleGrowthStore(dir, role, true, (db, base) => {
      ensureTables(db);
      pruneExpired(db, now);
      return db.prepare(`INSERT OR IGNORE INTO qq_correction_deliveries
        (role,base,epoch,scene,peer,reply,trigger,sent_at) SELECT ?,?,?,?,?,?,?,?
        WHERE NOT EXISTS (SELECT 1 FROM qq_fact_corrections WHERE role=? AND scene=? AND reply=? AND at>=?)`)
        .run(role.id, base, role.epoch, scene, peer, replyId, triggerId, now,
          role.id, scene, replyId, now - USE_WINDOW).changes === 1;
    });
  } catch { return false; }
}

function correctionChain(db, scope, anchorId, now) {
  const cutoff = now - USE_WINDOW;
  const referred = db.prepare(`SELECT reply,source_hash FROM qq_fact_corrections
    WHERE role=? AND scene=? AND base=? AND epoch=? AND peer=? AND feedback=? AND at BETWEEN ? AND ?`)
    .get(...scope, anchorId, cutoff, now);
  if (referred && !HASH.test(referred.source_hash || '')) return null;
  const reply = referred?.reply ?? anchorId;
  const rows = db.prepare(`SELECT reply,feedback,at,withdrawn,source_hash FROM qq_fact_corrections
    WHERE role=? AND scene=? AND base=? AND epoch=? AND peer=? AND reply=? AND at BETWEEN ? AND ?
    ORDER BY at DESC LIMIT 2`).all(...scope, reply, cutoff, now);
  return { reply, rows };
}

function recordQqChange(dir, role, { scene, peer, anchorId, feedbackId, text, sensitive, localOnly }, now, withdrawn) {
  if (!validSubject(scene, peer) || !validMessage(anchorId) || !validMessage(feedbackId)
    || feedbackId === anchorId || !validTime(now) || sensitive || localOnly) return false;
  try {
    return withRoleGrowthStore(dir, role, true, (db, base) => {
      if (!tableExists(db, 'qq_correction_deliveries')) return false;
      ensureTables(db);
      pruneExpired(db, now);
      const scope = [role.id, scene, base, role.epoch, peer];
      const chain = correctionChain(db, scope, anchorId, now);
      if (!chain || chain.reply === feedbackId) return false;
      const [latest] = chain.rows;
      const established = HASH.test(latest?.source_hash || '');
      if (withdrawn && (!established || latest.withdrawn)) return false;
      if (!withdrawn && !established) {
        const delivery = db.prepare(`SELECT trigger FROM qq_correction_deliveries
          WHERE role=? AND scene=? AND base=? AND epoch=? AND peer=? AND reply=? AND sent_at BETWEEN ? AND ?`)
          .get(...scope, chain.reply, now - FEEDBACK_WINDOW, now);
        if (!delivery || delivery.trigger === feedbackId) return false;
      }
      return db.prepare(`INSERT OR IGNORE INTO qq_fact_corrections
        (role,base,epoch,scene,peer,reply,feedback,at,withdrawn,source_hash) VALUES(?,?,?,?,?,?,?,?,?,?)`)
        .run(role.id, base, role.epoch, scene, peer, chain.reply, feedbackId, now, Number(withdrawn), qqFactSourceHash(text)).changes === 1;
    }, { existing:true }) ?? false;
  } catch { return false; }
}

// The inbox owns the text. The caller has verified the exact quoted ID and author before entry.
export function recordQqFactCorrection(dir, role, input = {}, now = Date.now()) {
  if (!matchQqFactCorrection(input.text)) return false;
  return recordQqChange(dir, role, { ...input, anchorId:input.anchorId ?? input.replyId }, now, false);
}

export function withdrawQqFactCorrection(dir, role, input = {}, now = Date.now()) {
  if (!matchQqFactWithdrawal(input.text)) return false;
  return recordQqChange(dir, role, input, now, true);
}

export function recallQqFactCorrection(dir, role, { scene, peer, feedbackId } = {}, now = Date.now()) {
  if (!validSubject(scene, peer) || !validMessage(feedbackId) || !validTime(now)) return false;
  const match = 'role=? AND scene=? AND feedback=? AND peer=? AND epoch<=? AND withdrawn=0 AND at BETWEEN ? AND ?';
  try {
    const scope = [role.id, scene, feedbackId, peer, role.epoch, now - USE_WINDOW, now];
    const known = withRoleGrowthStore(dir, role, false, db => tableExists(db, 'qq_fact_corrections') &&
      db.prepare(`SELECT 1 FROM qq_fact_corrections WHERE ${match}`).get(...scope), { existing:true });
    if (!known) return false;
    // Keep this revision at its original position so an older value cannot reappear.
    return withRoleGrowthStore(dir, role, true, db =>
      db.prepare(`UPDATE qq_fact_corrections SET withdrawn=1 WHERE ${match}`).run(...scope).changes === 1,
      { existing:true }) ?? false;
  } catch { return false; }
}

// An explicit quote of either an eligible bot reply or a correction reopens that reply's chain.
export function findQqFactCorrection(dir, role, { scene, peer, anchorId } = {}, now = Date.now()) {
  if (!validSubject(scene, peer) || !validMessage(anchorId) || !validTime(now)) return null;
  try {
    return withRoleGrowthStore(dir, role, false, (db, base) => {
      if (!tableExists(db, 'qq_fact_corrections')) return null;
      const scope = [role.id, scene, base, role.epoch, peer];
      const [newest, previous] = correctionChain(db, scope, anchorId, now)?.rows ?? [];
      if (!newest || newest.withdrawn || newest.at === previous?.at || !HASH.test(newest.source_hash || '')) return null;
      return { sourceId:`qq:${scene}:${newest.feedback}`, sourceHash:newest.source_hash, feedbackId:newest.feedback,
        replyId:newest.reply, at:newest.at };
    }) ?? null;
  } catch { return null; }
}
