import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

const builtin = createRequire(import.meta.url);
const categories = ['qq', 'bili', 'other'];
const screenUses = ['tick', 'manual', 'chat', 'qq-private', 'purpose-gate', 'bridge-gate', 'other'];

export function screenUsageReceiptId(reason) {
  const use = screenUses.includes(reason) ? reason : 'other';
  return `${use}:${randomUUID()}`;
}

function filename(dir, day) {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(day)) throw new Error('invalid ledger day');
  return path.join(dir, 'budget-ledger.sqlite');
}

function checkExpectedLedger(dir, day) {
  let state;
  try { state = JSON.parse(fs.readFileSync(path.join(dir, 'token-usage-state.json'), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (state.version === 2 && state.day === day) {
    throw new Error('当日日用量账本缺失，恢复 budget-ledger.sqlite 后重试');
  }
}

// Old snapshots keep DSH and review accounting through local midnight.
export function startUsageDay(dir, day) {
  const file = filename(dir, day);
  fs.mkdirSync(dir, { recursive: true });
  const { DatabaseSync } = builtin('node:sqlite');
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=4000');
    db.exec(`CREATE TABLE IF NOT EXISTS days (day TEXT PRIMARY KEY, active INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS charges (
        receipt TEXT PRIMARY KEY, day TEXT NOT NULL, source TEXT NOT NULL, category TEXT NOT NULL,
        seq INTEGER NOT NULL, at INTEGER NOT NULL, tokens INTEGER NOT NULL, cost REAL NOT NULL, rank INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS charges_by_day ON charges(day)`);
    const get = db.prepare('SELECT active FROM days WHERE day=?');
    const existing = get.get(day);
    if (existing) return !!existing.active;
    checkExpectedLedger(dir, day);
    let active = 1;
    for (const name of ['token-usage-state.json', 'token-usage-daily.json', 'token-review-daily.json']) {
      try {
        const old = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
        if (old.day === day && categories.some(key => (old.categories ?? old)[key]?.tokens > 0 || (old.categories ?? old)[key]?.cost > 0)) active = 0;
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    db.prepare('INSERT OR IGNORE INTO days VALUES (?,?)').run(day, active);
    return !!get.get(day).active;
  } finally { db.close(); }
}

// DSH is observed by both the bridge and the host. Same logical request has the same receipt.
// A later seq can reduce the estimate of a streamed attempt. At equal seq the host owns classification.
export function recordUsageFacts(dir, day, rows) {
  if (!rows.length) return false;
  // These helper calls never enter the old snapshots. Regular host/bridge receipts would double-count.
  const eligible = startUsageDay(dir, day) ? rows : rows.filter(row => ['qq-helper','host-compaction'].includes(row.source));
  if (!eligible.length) return false;
  const { DatabaseSync } = builtin('node:sqlite');
  const db = new DatabaseSync(filename(dir, day));
  let changed = 0;
  try {
    db.exec('PRAGMA busy_timeout=4000; BEGIN IMMEDIATE');
    const add = db.prepare(`INSERT INTO charges VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(receipt) DO UPDATE SET day=excluded.day,source=excluded.source,category=excluded.category,
      seq=excluded.seq,at=excluded.at,tokens=excluded.tokens,cost=excluded.cost,rank=excluded.rank
      WHERE excluded.seq > charges.seq OR (excluded.seq = charges.seq AND excluded.rank > charges.rank)`);
    for (const row of eligible) {
      if (!Array.isArray(row.id) || !row.id.length || !categories.includes(row.category) ||
          !Number.isSafeInteger(row.tokens) || row.tokens < 0 || !Number.isFinite(row.cost) || row.cost < 0 ||
          !Number.isSafeInteger(row.at) || !Number.isSafeInteger(row.seq) ||
          !['host','bridge','external','review','qq-helper','host-compaction'].includes(row.source) ||
          (row.source === 'qq-helper' && (row.category !== 'qq' || row.id[0] !== 'helper')) ||
          (row.source === 'host-compaction' && (row.category === 'qq' || row.id[0] !== 'helper' || row.id[1] !== 'dsh-compaction'))) {
        throw new TypeError('invalid usage fact');
      }
      changed += add.run(JSON.stringify(row.id), day, row.source, row.category, row.seq, row.at,
        row.tokens, row.cost, row.source === 'host' ? 1 : 0).changes;
    }
    db.exec('COMMIT');
    return changed > 0;
  } finally { db.close(); }
}

function readDayUsage(dir, day, legacySupplemental) {
  const file = filename(dir, day);
  if (!fs.existsSync(file)) { checkExpectedLedger(dir, day); return null; }
  const { DatabaseSync } = builtin('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=4000');
    const hasDays = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='days'").get();
    const dayRow = hasDays && db.prepare('SELECT active FROM days WHERE day=?').get(day);
    if (!dayRow) { checkExpectedLedger(dir, day); return null; }
    if (legacySupplemental) {
      if (dayRow.active) return null;
      const result = Object.fromEntries(categories.map(key => [key, { tokens: 0, cost: 0 }]));
      for (const {category,tokens,cost} of db.prepare(`SELECT category, SUM(tokens) tokens, SUM(cost) cost FROM charges
        WHERE day=? AND source IN ('qq-helper','host-compaction') GROUP BY category`).all(day)) {
        result[category]={tokens,cost};
      }
      return result;
    }
    if (!dayRow.active) return null;
    const result = Object.fromEntries(categories.map(key => [key, { tokens: 0, cost: 0 }]));
    let at = 0;
    for (const row of db.prepare('SELECT category, SUM(tokens) tokens, SUM(cost) cost, MAX(at) at FROM charges WHERE day=? GROUP BY category').all(day)) {
      result[row.category] = { cost: row.cost, tokens: row.tokens };
      at = Math.max(at, row.at);
    }
    return { day, fileDay: day, at, ...result, total: {
      tokens: categories.reduce((sum, cat) => sum + result[cat].tokens, 0),
      cost: categories.reduce((sum, cat) => sum + result[cat].cost, 0),
    }, source: 'usage-ledger', stale: false };
  } finally { db.close(); }
}

export function readUsageFacts(dir, day) {
  return readDayUsage(dir, day, false);
}

export function readLegacyQqHelperUsage(dir, day) {
  return readLegacySupplementalUsage(dir,day)?.qq ?? null;
}

export function readLegacySupplementalUsage(dir, day) {
  return readDayUsage(dir, day, true);
}

export function readDailyUsageBreakdown(dir, day) {
  const file = filename(dir, day);
  if (!fs.existsSync(file)) { checkExpectedLedger(dir, day); return null; }
  const { DatabaseSync } = builtin('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=4000');
    const hasDays = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='days'").get();
    const entry = hasDays && db.prepare('SELECT active FROM days WHERE day=?').get(day);
    if (!entry) { checkExpectedLedger(dir, day); return null; }
    const uses = screenUses.map(() => '?').join(',');
    const byOperation = db.prepare(`WITH daily AS (
      SELECT category,source,tokens,cost,json_extract(receipt,'$[1]') session,
        json_extract(receipt,'$[2]') attempt FROM charges WHERE day=?
    ), classified AS (
      SELECT *, substr(attempt,1,instr(attempt,':')-1) screen_use FROM daily
    ) SELECT category, CASE
      WHEN source IN ('host','bridge') THEN 'dsh'
      WHEN source IN ('qq-helper','host-compaction') AND session='dsh-compaction' THEN 'dsh-compaction'
      WHEN source='external' AND session='pet-screen' THEN
        CASE WHEN screen_use IN (${uses}) THEN 'pet-screen:' || screen_use ELSE 'pet-screen:unattributed' END
      WHEN source='external' AND session IN ('pet-chat','memory-narrative') THEN session
      ELSE source END AS operation,
      COUNT(*) receipts,SUM(tokens) tokens,SUM(cost) budgetEstimate
      FROM classified GROUP BY category,operation ORDER BY category,operation`).all(day, ...screenUses);
    return { day, coversCanonicalDay: entry.active === 1, byOperation };
  } finally { db.close(); }
}
