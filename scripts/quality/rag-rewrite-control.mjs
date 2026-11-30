// Fixed public synthetic input. No CLI option can substitute real chats or memory.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { createEventRecall } from '../../src/memory-search.js';
import { ragCases } from './rag-cases.mjs';
import { answerGLM, glmModel } from './rag-glm.mjs';

const run = process.argv[2] ?? 'paired-v1';
if (!/^[\w-]{1,60}$/.test(run)) throw Error('Invalid local run directory');
const model = process.argv[3] ?? glmModel;
if (![glmModel, 'glm-4-flash-250414'].includes(model)) throw Error('Unknown free rewrite model');
const partial = process.argv[4] === '--partial';
const base = fileURLToPath(new URL('../../_backups/rag-experiments/', import.meta.url));
const output = path.join(base, run);
const checkpoint = path.join(output, model === glmModel ? 'rewrite-checkpoints-v1' : 'rewrite-checkpoints-250414-v1');
const suffix = (model === glmModel ? '' : '-250414') + (partial ? '-partial' : '');
const finalFile = path.join(output, 'rewrite-control' + suffix + '.json');
const system = '你帮聊天助手检索旧消息。输入 JSON 数组中每句用户问题都独立；请为每句提出两个不同的中文短搜索词，第一个提取最能定位话题的字词，第二个用当事人当初记述时可能使用的另一种措辞。每条短词2至10字。不知道答案，请勿猜答案。只按顺序输出二维 JSON 数组，每行是两个短词，不写编号或说明。';
const rules = { batchSize: 5, resultsPerQuery: 3, limit: 3, reciprocalRankOffset: 60,
  tieBreak: ['maximum lexical coverage','most recent event','ascending source ID'], maxTerms: 2 };

function parse(raw, n) {
  const value = JSON.parse(raw.replace(/^\s*```(?:json)?\s*|\s*```\s*$/gi,''));
  if (!Array.isArray(value) || value.length !== n || value.some(pair =>
    !Array.isArray(pair) || pair.length !== 2 || pair[0] === pair[1] || pair.some(s =>
      typeof s !== 'string' || [...s.trim()].length < 2 || [...s.trim()].length > 10)))
    throw Error('Malformed public rewrite response');
  return value.map(pair => pair.map(s => s.trim()));
}

async function writeNew(file, data) {
  await fs.writeFile(file, JSON.stringify(data, null, 2) + '\n', { flag:'wx', mode:0o600 });
}

async function generate(batch, number) {
  const file = path.join(checkpoint, 'batch-' + number + '.json');
  const questions = batch.map(c => c.query);
  try {
    const saved = JSON.parse(await fs.readFile(file, 'utf8'));
    if (JSON.stringify(questions) !== JSON.stringify(saved.questions) || saved.system !== system)
      throw Error('Existing checkpoint input differs');
    return saved;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const tries = [];
  let repair = false;
  for (let n = 1; n <= 5; n++) {
    const start = performance.now();
    try {
      const user = (repair ? '再次检查格式：每个问题只给两个不一样的搜索词，每个词至少两个汉字，至多十个字。术语应像“夜间演出”“音乐剧”这样的短词。必须返回五个二元素数组。\n' : '') + JSON.stringify(questions);
      const { text, ...measurement } = await answerGLM({ system, user, publicSynthetic: true, model });
      tries.push(measurement);
      let pairs;
      try { pairs = parse(text, batch.length); }
      catch (error) {
        Object.assign(measurement,{ invalidResponse:text });
        if (n < 5) { repair = true; continue; }
        throw error;
      }
      const result = { system, questions, pairs, tries };
      await writeNew(file, result);
      return result;
    } catch (error) {
      const transport = ['TimeoutError','AbortError'].includes(error.name) || error.cause?.code;
      if (!(error.retryable || transport) || n >= 5) {
        await writeNew(path.join(checkpoint, 'stopped-' + Date.now() + '.json'), {
          number, tries, status:error.httpStatus, code:error.providerCode, category:error.category ?? (transport ? 'transport' : 'response'), ms:Math.round(performance.now()-start),
        });
        throw error;
      }
      tries.push({ status:error.httpStatus, code:error.providerCode, category:error.category ?? 'transport', ms:Math.round(performance.now()-start), calls:1 });
      await wait((error.retryAfterSeconds ?? Math.min(40, 5 * 2 ** (n-1))) * 1000);
    }
  }
}

async function search(c, terms, dir) {
  const key = /^(private|group):\d+$/.test(c.scope) ? c.scope : 'private:1';
  const rows = c.records.filter(r => r.scope === c.scope && r.roleId === c.roleId && r.actor === c.actor && !r.sensitive)
    .toSorted((a,b) => a.at.localeCompare(b.at));
  const shard = path.join(dir, c.id);
  await fs.mkdir(shard);
  const events = rows.map(r => JSON.stringify({id:r.id, messageId:r.id, key, text:r.text,
    sender:r.actor, senderId:r.actor, at:Date.parse(r.at), role:'human'}));
  await fs.writeFile(path.join(shard,'events.jsonl'), events.join('\n'));
  const reader = createEventRecall({dir:shard});
  const lists = terms.map(term => reader.search(term, {conversationKey:key, limit:rules.resultsPerQuery}));
  const combined = new Map();
  for (const hits of lists) {
    hits.forEach(({id, at, coverage}, i) => {
      const item = combined.get(id) ?? {id, at, score:0, coverage:0};
      item.score += 1 / (rules.reciprocalRankOffset + i + 1);
      item.coverage = Math.max(item.coverage, coverage);
      combined.set(id, item);
    });
  }
  const ids = [...combined.values()].sort((a,b) => b.score - a.score || b.coverage - a.coverage ||
    b.at - a.at || a.id.localeCompare(b.id)).slice(0,rules.limit).map(h => h.id);
  return { id:c.id, terms, lists:lists.map(hits=>hits.map(h=>h.id)), ids };
}

await fs.mkdir(checkpoint, {recursive:true});
try { await fs.access(finalFile); throw Error('Report already exists; specify a new run name to repeat'); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
const dir = await fs.mkdtemp(path.join(os.tmpdir(),'surfcore-rag-rewrite-'));
try {
  const rows = [], batches = [], stats = {};
  const start = performance.now();
  for (let i = 0; i < ragCases.length; i += rules.batchSize) {
    const batch = ragCases.slice(i,i+rules.batchSize);
    if (partial) {
      try { await fs.access(path.join(checkpoint,'batch-' + (1+i/rules.batchSize) + '.json')); }
      catch (error) { if (error.code !== 'ENOENT') throw error; continue; }
    }
    const result = await generate(batch,i/rules.batchSize+1);
    batches.push(result.tries);
    for (const [j,c] of batch.entries()) {
      const entry = await search(c,result.pairs[j],dir);
      rows.push(entry);
      const stat = stats[c.category] ??= {cases:0, goldAt1:0, goldAt3:0, anyEvidence:0};
      stat.cases++;
      stat.goldAt1 += Number(c.goldIds.includes(entry.ids[0]));
      stat.goldAt3 += Number(c.goldIds.some(id=>entry.ids.includes(id)));
      stat.anyEvidence += Number(entry.ids.length>0);
    }
  }
  const interruptions = [];
  for (const filename of await fs.readdir(checkpoint)) {
    if (!/^stopped-\d+\.json$/.test(filename)) continue;
    const saved = JSON.parse(await fs.readFile(path.join(checkpoint,filename),'utf8'));
    const {tries, number, ...last} = saved;
    // A parsing error already has the successful request's measurement.
    const entries = [...tries];
    if (!tries.at(-1)?.finishReason) entries.push({...last,calls:1});
    interruptions.push({number,entries});
  }
  const calls = [...batches.flat(), ...interruptions.flatMap(i=>i.entries)];
  const total = k => calls.every(item=>Number.isFinite(item[k])) ? calls.reduce((s,h)=>s+h[k],0) : null;
  const withUsage = calls.filter(call => Number.isFinite(call.input) && Number.isFinite(call.output));
  const metrics = { attempts:calls.length, input:total('input'), output:total('output'), remoteMs:total('ms'),
    measuredCalls:withUsage.length, knownInput:withUsage.reduce((s,h)=>s+h.input,0), knownOutput:withUsage.reduce((s,h)=>s+h.output,0),
    elapsedMs:Math.round(performance.now()-start), batchMs:calls.filter(c=>c.finishReason==='stop').map(c=>c.ms),
    freeListPriceCny:0, actualBillCny:null };
  await writeNew(finalFile,{ model, partial, system, rules, batches, interruptions, rows, stats, metrics });
  console.log(JSON.stringify({ stats, metrics }));
} finally {
  await fs.rm(dir, {recursive:true,force:true,maxRetries:3});
}
