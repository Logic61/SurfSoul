import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { localDayKey } from './token-budget.js';
import { priceUsage, resolvePriceTable } from './model-prices.js';

const builtin=createRequire(import.meta.url);
const statuses=new Set(['success','http_error','invalid_response','blocked','timeout','aborted','transport_error']);
const usageFields=['inputTokens','cachedInputTokens','cacheWriteInputTokens','outputTokens','reasoningOutputTokens','visibleOutputTokens','totalTokens'];
const atom=value=>typeof value==='string' && /^[a-z0-9_./:@-]{1,180}$/iu.test(value);
const uuid=value=>typeof value==='string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/iu.test(value);
const count=value=>Number.isSafeInteger(value) && value>=0;
const filename=dir=>path.join(dir,'budget-ledger.sqlite');

function open(dir,readOnly=false) {
  const {DatabaseSync}=builtin('node:sqlite');
  const db=new DatabaseSync(filename(dir),{readOnly});
  db.exec('PRAGMA busy_timeout=50');
  return db;
}

function copyUsage(usage) {
  const selected=Object.fromEntries(usageFields.filter(key=>count(usage?.[key])).map(key=>[key,usage[key]]));
  return Object.keys(selected).length ? selected : null;
}

// These rows describe physical API attempts. The existing charges table owns the budget reserve.
export function recordQqProviderAttempts(dir, {requestId,sessionId,route,model,purpose,pass,attempts}={}) {
  if (!uuid(requestId) || !atom(sessionId) || !atom(route) || !atom(model) || !count(pass) || !attempts?.length) return false;
  fs.mkdirSync(dir,{recursive:true});
  const db=open(dir);
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS qq_provider_attempts (
      request TEXT NOT NULL, pass INTEGER NOT NULL, ordinal INTEGER NOT NULL, day TEXT NOT NULL,
      session TEXT NOT NULL, route TEXT NOT NULL, selected_model TEXT NOT NULL, purpose TEXT NOT NULL,
      provider TEXT NOT NULL, model TEXT NOT NULL, reported_model TEXT, status TEXT NOT NULL,
      http_status INTEGER, at INTEGER NOT NULL, elapsed_ms INTEGER NOT NULL, usage TEXT,
      PRIMARY KEY(request,pass,ordinal));
      CREATE INDEX IF NOT EXISTS qq_provider_attempts_day ON qq_provider_attempts(day);
      CREATE TABLE IF NOT EXISTS qq_provider_commits (
      request TEXT PRIMARY KEY, session TEXT NOT NULL, turn INTEGER NOT NULL, step INTEGER NOT NULL, seq INTEGER NOT NULL);`);
    db.exec('BEGIN IMMEDIATE');
    const insert=db.prepare('INSERT OR IGNORE INTO qq_provider_attempts VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
    let saved=0;
    for (const [ordinal,attempt] of attempts.entries()) {
      const {provider,status,httpStatus,at,elapsedMs,reportedModel}=attempt;
      if (!atom(provider) || !atom(attempt.model) || !statuses.has(status) || !count(at) || !count(elapsedMs)) continue;
      const usage=copyUsage(attempt.usage);
      saved+=insert.run(requestId,pass,ordinal,localDayKey(at),sessionId,route,model,purpose==='compaction'?'compaction':'dialogue',
        provider,attempt.model,atom(reportedModel)?reportedModel:null,status,
        count(httpStatus) && httpStatus>=100 && httpStatus<=599?httpStatus:null,at,elapsedMs,usage?JSON.stringify(usage):null).changes;
    }
    db.exec('COMMIT');
    return saved>0;
  } finally { db.close(); }
}

export function linkQqProviderRequest(dir, {requestId,sessionId,turn,step,seq}={}) {
  if (!uuid(requestId) || !atom(sessionId) || !count(turn) || !count(step) || !count(seq) || !fs.existsSync(filename(dir))) return false;
  const db=open(dir);
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='qq_provider_commits'").get()) return false;
    return db.prepare(`INSERT OR IGNORE INTO qq_provider_commits SELECT ?,?,?,?,? WHERE EXISTS
      (SELECT 1 FROM qq_provider_attempts WHERE request=? AND session=? AND purpose='dialogue')`)
      .run(requestId,sessionId,turn,step,seq,requestId,sessionId).changes>0;
  } finally { db.close(); }
}

export function readQqProviderAttempts(dir,day) {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(day)) throw TypeError('invalid usage day');
  if (!fs.existsSync(filename(dir))) return [];
  const db=open(dir,true);
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='qq_provider_attempts'").get()) return [];
    return db.prepare(`SELECT a.*, c.turn, c.step, c.seq FROM qq_provider_attempts a
      LEFT JOIN qq_provider_commits c ON c.request=a.request AND c.session=a.session WHERE a.day=?
      ORDER BY a.at,a.pass,a.ordinal`).all(day).map(row=>({...row,usage:row.usage===null?null:JSON.parse(row.usage)}));
  } finally { db.close(); }
}

export function readQqBudgetBreakdown(dir,day) {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(day)) throw TypeError('invalid usage day');
  if (!fs.existsSync(filename(dir))) return null;
  const db=open(dir,true);
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='days'").get()) return null;
    const entry=db.prepare('SELECT active FROM days WHERE day=?').get(day);
    if (!entry) return null;
    const bySource=db.prepare(`SELECT CASE WHEN source='qq-helper' THEN json_extract(receipt,'$[1]')
        WHEN source IN ('host','bridge') THEN 'dsh' ELSE source END AS kind,
        COUNT(*) AS receipts,SUM(tokens) AS tokens,SUM(cost) AS budgetEstimate FROM charges
      WHERE day=? AND category='qq' GROUP BY kind ORDER BY kind`).all(day);
    return {coversCanonicalDay:entry.active===1,bySource};
  } finally { db.close(); }
}

function scopedEstimate(row,{table,override}) {
  const {usage,provider,at}=row;
  const model=row.reported_model || row.model;
  const off=override?.models?.[`${provider}/${model}`]?.off;
  const validRate=value=>typeof value==='number' && Number.isFinite(value) && value>=0;
  if (!off || ![off.cacheHit,off.cacheMiss,off.output].every(validRate) ||
      (off.cacheWrite!==undefined && !validRate(off.cacheWrite))) return null;
  if (!count(usage?.inputTokens) || !count(usage?.outputTokens) ||
      (count(usage.totalTokens) && usage.totalTokens!==usage.inputTokens+usage.outputTokens)) return null;
  const {cachedInputTokens,cacheWriteInputTokens}=usage;
  if ((!count(cachedInputTokens) && off.cacheHit!==off.cacheMiss) ||
      (!count(cacheWriteInputTokens) && (off.cacheWrite ?? off.cacheMiss)!==off.cacheMiss)) return null;
  const cacheHit=cachedInputTokens ?? 0;
  const cacheWrite=cacheWriteInputTokens ?? 0;
  const cacheMiss=usage.inputTokens-cacheHit-cacheWrite;
  if (!count(cacheMiss)) return null;
  return priceUsage({cacheMiss,cacheHit,cacheWrite,output:usage.outputTokens},{model,provider,at,table}).cost.total;
}

export function summarizeQqProviderAttempts(rows,pricing) {
  const groups=new Map();
  const turns=new Set();
  const requests=new Set();
  let tariffEstimate=0, pricedAttempts=0, unknownUsage=0, unlinkedAttempts=0, compactionAttempts=0;
  const reading={table:resolvePriceTable(pricing),override:pricing};
  for (const row of rows) {
    const key=JSON.stringify([row.provider,row.reported_model??row.model]);
    if (!groups.has(key)) groups.set(key,{provider:row.provider,model:row.reported_model??row.model,submitted:0,succeeded:0,
      usageObserved:0,tokensObserved:0,attemptsWithTokenTotal:0,pricedAttempts:0,tariffEstimate:0,statuses:{},elapsed:[]});
    const group=groups.get(key);
    requests.add(row.request);
    if (row.purpose==='compaction') compactionAttempts++;
    else if (row.turn===null) unlinkedAttempts++;
    else turns.add(JSON.stringify([row.session,row.turn]));
    group.submitted++;
    if (row.status==='success') group.succeeded++;
    group.statuses[row.status]=(group.statuses[row.status]??0)+1;
    group.elapsed.push(row.elapsed_ms);
    if (row.usage) {
      group.usageObserved++;
      const {totalTokens,inputTokens,outputTokens}=row.usage;
      const total=count(totalTokens)?totalTokens:count(inputTokens)&&count(outputTokens)?inputTokens+outputTokens:null;
      if (total!==null) {
        group.tokensObserved+=total;
        group.attemptsWithTokenTotal++;
      }
    } else unknownUsage++;
    const estimate=scopedEstimate(row,reading);
    if (estimate!==null) {
      group.pricedAttempts++;
      group.tariffEstimate+=estimate;
      pricedAttempts++;
      tariffEstimate+=estimate;
    }
  }
  const providers=[...groups.values()].map(({elapsed,...group})=>{
    elapsed.sort((a,b)=>a-b);
    const percentile=p=>elapsed[Math.ceil(elapsed.length*p)-1];
    return {...group,tariffEstimate:group.pricedAttempts?group.tariffEstimate:null,p50Ms:percentile(.5),p95Ms:percentile(.95)};
  });
  return {attempts:rows.length,requests:requests.size,linkedDialogueTurns:turns.size,unlinkedDialogueAttempts:unlinkedAttempts,compactionAttempts,unknownUsage,
    pricedAttempts,tariffEstimate:pricedAttempts?tariffEstimate:null,currency:reading.table.currency,providers};
}
