// Replays the real QQ recall reader and selector on an isolated, public synthetic archive.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEventRecall } from '../../src/memory-search.js';
import { createSemanticRecall, requestQwenSelection } from '../../src/memory-semantic.js';
import { ragCases, scoreRagAnswer } from './rag-cases.mjs';
import { answerQwen, qwenModel, ragAnswerSystem as system, ragAnswerUser as userFor } from './rag-qwen.mjs';
import { digest } from './replay.mjs';

const name = process.argv[2] || 'paired-v1';
if (!/^[a-z0-9-]{1,48}$/.test(name)) throw Error('Invalid run name');
const dir = fileURLToPath(new URL('../../_backups/rag-experiments/' + name + '/', import.meta.url));
const read = file => JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
const save = (file, data) => fs.writeFileSync(path.join(dir,file), JSON.stringify(data,null,2)+'\n',{flag:'wx'});
const fingerprint = digest(ragCases);
if (fingerprint !== read('retrieval.json').fingerprint) throw Error('Fixture mismatch');
const allow = (c,r) => !r.sensitive && r.scope === c.scope && r.roleId === c.roleId && r.actor === c.actor;

async function select(c) {
  const visible = c.records.filter(r=>allow(c,r));
  // The test uses an isolated role archive. Map the already-scoped public material
  // into one virtual group so every category follows the same production QQ reader.
  const actor='888', key='group:301';
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'surfcore-synthetic-flash-'));
  const file = path.join(tmp,'2025-09.jsonl');
  const events = visible.toSorted((a,b)=>Date.parse(a.at)-Date.parse(b.at)).map((r,i)=>({
    id:r.id, at:Date.parse(r.at), platform:'qq', key, kind:'msg', role:'human',
    senderId:actor, sender:'合成用户', messageId:String(i+101), text:r.text,
  }));
  const calls = [];
  try {
    fs.writeFileSync(file, events.map(e=>JSON.stringify(e)).join('\n')+'\n', {flag:'wx',mode:0o600});
    const reader = createEventRecall({dir:tmp});
    const request = async req => {
      if (req.query !== c.query || !Array.isArray(req.candidates)) throw Error('Invalid production selector input');
      const candidates = req.candidates.map(item=>{
        const timestamp = typeof item.at === 'number' ? item.at : Date.parse(item.at);
        const r = visible.find(r=>Date.parse(r.at)===timestamp && r.text.startsWith(item.text));
        if (!r) throw Error('Candidate outside public fixture scope');
        return r.id;
      });
      const call = {candidates, start:performance.now()};
      calls.push(call);
      try {
        const response = await requestQwenSelection(req);
        Object.assign(call, {indices:response.indices, selectedIds:response.indices.map(i=>candidates[i]),
          requestedModel:response.model, model:response.actualModel, input:response.inputTokens ?? null,
          output:response.outputTokens ?? null, cachedInput:response.cachedInput ?? null});
        return response;
      } catch(error) {
        call.error = req.signal?.aborted ? 'timeout' : 'unavailable';
        call.httpStatus = /^Qwen HTTP (\d{3})$/.exec(error.message)?.[1] ?? null;
        if(error.receipt) Object.assign(call,{input:error.receipt.inputTokens,output:error.receipt.outputTokens,
          model:error.receipt.actualModel,cachedInput:error.receipt.cachedInput});
        throw error;
      } finally { call.ms=Math.round(performance.now()-call.start); delete call.start; }
    };
    const service = createSemanticRecall({request});
    const options = {conversationKey:key,crossConversation:false,limit:3};
    const lexical = reader.search(c.query,options).map(hit=>hit.id);
    const begin = performance.now();
    const hits = await service.search(reader,c.query,options,actor,{canCall:()=>true,onUsage:()=>{}});
    const ids = hits.map(h=>h.id);
    if (ids.some(id=>!visible.find(r=>r.id===id)) || ids.length>3) throw Error('Invalid selected evidence');
    return {fixtureHash:fingerprint,id:c.id,query:c.query,scope:c.scope,lexical,ids,calls,
      elapsedMs:Math.round(performance.now()-begin)};
  } finally {
    if (fs.existsSync(file)) fs.unlinkSync(file);
    fs.rmdirSync(tmp);
  }
}

const rows = [];
for (const [i,c] of ragCases.entries()) {
  const selectorFile='qwen-selector-'+i+'.json';
  if (!fs.existsSync(path.join(dir,selectorFile))) {
    const selected = await select(c);
    save(selectorFile, selected);
  }
  const selected=read(selectorFile);
  if(selected.fixtureHash!==fingerprint || selected.id!==c.id) throw Error('Selection fixture mismatch');
  const evidence=selected.ids.map(id=>c.records.find(r=>allow(c,r) && r.id===id));
  if(evidence.some(r=>!r)) throw Error('Scope mismatch');
  const user = userFor(c,evidence);
  const requestHash = digest([system,user,qwenModel,256]);
  const answerFile = 'qwen-selected-answer-'+i+'.json';
  if (!fs.existsSync(path.join(dir,answerFile))) {
    const result = await answerQwen({system,user,publicSynthetic:true});
    save(answerFile,{ id:c.id, ids:selected.ids, requestHash, ...result });
  }
  const answer=read(answerFile);
  if (answer.requestHash!==requestHash || answer.id!==c.id) throw Error('Answer mismatch');
  const arms = {};
  for(const arm of ['baseline','rewrite','selected']) {
    const a = arm==='selected' ? answer : read('qwen-'+i+'-'+arm+'.json');
    const oldRecords = a.ids.map(id=>c.records.find(r=>r.id===id && allow(c,r)));
    if(oldRecords.some(r=>!r) || a.requestHash!==digest([system,userFor(c,oldRecords),qwenModel,256])) throw Error('Comparator mismatch');
    const score=scoreRagAnswer(c,a.text);
    arms[arm]={ ids:a.ids, score, grounded:score.correct && c.goldIds.every(id=>a.ids.includes(id)), answer:a.text,
      input:a.input,output:a.output,cachedInput:a.cachedInput,model:a.actualModel,ms:a.ms };
  }
  rows.push({ id:c.id,category:c.category,question:c.query, gold:c.goldIds, selection:selected,
    retrieved:evidence.map(r=>({id:r.id,at:r.at,text:r.text})), arms });
}

function summarize(group,arm) {
  const out={n:group.length,correct:0,grounded:0,abstained:0,leaked:0,hit:0,gold:0};
  for(const row of group) {
    const result=row.arms[arm];
    out.correct += Number(result.score.correct);
    out.grounded += Number(result.grounded);
    out.abstained += Number(result.score.abstained);
    out.leaked += Number(result.score.leaked);
    out.gold += row.gold.length;
    out.hit += row.gold.filter(id=>result.ids.includes(id)).length;
  }
  return out;
}
function usage(calls) {
  const input=calls.reduce((sum,c)=>sum+(c.input||0),0),output=calls.reduce((sum,c)=>sum+(c.output||0),0);
  const cachedInput=calls.reduce((sum,c)=>sum+(c.cachedInput||0),0);
  const latencies=calls.map(c=>c.ms).sort((a,b)=>a-b);
  return { calls:calls.length, models:[...new Set(calls.map(c=>c.model))], failures:calls.filter(c=>c.error).length,
    unknownBilling:calls.filter(c=>c.input==null || c.output==null).length,
    unknownCachedInput:calls.filter(c=>c.cachedInput==null).length,input,output,cachedInput,
    estimateCny:((input-cachedInput)*0.8+cachedInput*0.1+output*2.7)/1e6,
    p50Ms:latencies[Math.ceil(calls.length*.5)-1],p95Ms:latencies[Math.ceil(calls.length*.95)-1] };
}
const scores=Object.fromEntries(['all','paraphrase','update','unknown'].map(category=>{
  const group=rows.filter(r=>category==='all'||r.category===category);
  return [category,Object.fromEntries(['baseline','rewrite','selected'].map(arm=>[arm,summarize(group,arm)]))];
}));
const accounting={selection:usage(rows.flatMap(r=>r.selection.calls)),answer:usage(rows.map(r=>r.arms.selected))};
const report={fixtureHash:fingerprint, publicSynthetic:true, scores,accounting, rows};
const output = 'qwen-rag-selection-report-'+digest(report).slice(0,12)+'.json';
if (!fs.existsSync(path.join(dir,output))) save(output,report);
console.log(JSON.stringify({output,scores,accounting}));
