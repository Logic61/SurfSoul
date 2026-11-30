// Answer only. Selected IDs must already exist; no code path invokes a retriever.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { windowFixtures } from './rag-candidate-window.mjs';
import { scoreRagAnswer } from './rag-cases.mjs';
import { ragAnswerSystem as system, ragAnswerUser, answerQwen, qwenModel } from './rag-qwen.mjs';
import { digest } from './replay.mjs';

const dir=fileURLToPath(new URL('../../_backups/rag-experiments/wide-flash-v1/',import.meta.url));
const read = file => JSON.parse(fs.readFileSync(path.join(dir,file),'utf8'));
const save = (file,data) => fs.writeFileSync(path.join(dir,file),JSON.stringify(data,null,2)+'\n',{flag:'wx'});
const exists = file => fs.existsSync(path.join(dir,file));
const price = (input,output,cached=0) => ((input-cached)*0.8+cached*0.1+output*2.7)/1e6;
const first = ['unknown-01','unknown-09','unknown-10'];
const fixtures=[...windowFixtures(),...windowFixtures({unknownOnly:true})];
const priority = id => first.includes(id) ? first.indexOf(id) : first.length;
fixtures.sort((a,b)=>priority(a.c.id)-priority(b.c.id));
const selections=fixtures.map(({c})=>read(c.id+'.result.json'));
if (selections.length!==30 || selections.some(r=>r.error || r.estimatedCny==null)) throw Error('Complete selection receipts required');
let spent=selections.reduce((n,r)=>n+r.estimatedCny,0);
for (const {c} of fixtures) {
  if (exists(c.id+'.answer.json')) spent+=read(c.id+'.answer.json').estimatedCny;
  else if (exists(c.id+'.answer-start.json')) throw Error('Prior answer request unresolved for '+c.id);
}
const rows=[];
for (const [i,{c,expanded}] of fixtures.entries()) {
  const source=selections[i];
  const visible=new Map(expanded.map(r=>[r.id,r]));
  if (source.id!==c.id || source.query!==c.query || !Array.isArray(source.selected) || source.selected.length>3) throw Error('Invalid selection receipt');
  const evidence=source.selected.map(id=>{
    const item=visible.get(id);
    if (!item || !source.sourceIds.includes(id)) throw Error('Selection outside public scoped fixture');
    return item;
  });
  const user=ragAnswerUser(c,evidence);
  const requestHash=digest([system,user,qwenModel,256]), file=c.id+'.answer.json';
  if (!exists(file)) {
    const reserveCny=price(Buffer.byteLength(system+user)+1024,256);
    if (spent+reserveCny>0.8) throw Error('Combined budget exceeded');
    save(c.id+'.answer-start.json',{requestHash,reserveCny});
    const response=await answerQwen({system,user,publicSynthetic:true});
    if (response.input==null || response.output==null) throw Error('Usage unavailable');
    const estimatedCny=price(response.input,response.output,response.cachedInput);
    save(file,{requestHash,estimatedCny,...response});
    spent+=estimatedCny;
  }
  const answer=read(file);
  if (answer.requestHash!==requestHash) throw Error('Cached answer prompt differs');
  const score=scoreRagAnswer(c,answer.text);
  rows.push({id:c.id,category:c.category,question:c.query,selected:source.selected,
    evidence:evidence.map(({at,text,id})=>({id,at,text})),answer:answer.text,score,
    grounded:score.correct && c.goldIds.every(id=>source.selected.includes(id)),
    selectionMs:source.ms,answerMs:answer.ms,combinedMs:source.ms+answer.ms,
    input:answer.input,output:answer.output,cachedInput:answer.cachedInput,model:answer.actualModel,estimatedCny:answer.estimatedCny});
  if (first.includes(c.id)) console.log(JSON.stringify({id:c.id,answer:answer.text,score:score.reason}));
}
const pct = (arr,p) => arr.toSorted((a,b)=>a-b)[Math.ceil(arr.length*p)-1];
const groups=Object.fromEntries(['paraphrase','update','unknown'].map(k=>{
  const group=rows.filter(r=>r.category===k);
  return [k,{n:group.length,correct:group.filter(r=>r.score.correct).length,grounded:group.filter(r=>r.grounded).length,
    leaked:group.filter(r=>r.score.leaked).length}];
}));
const latency=Object.fromEntries(['selectionMs','answerMs','combinedMs'].map(k=>[k,{p50:pct(rows.map(r=>r[k]),.5),p95:pct(rows.map(r=>r[k]),.95)}]));
const answerUsage=Object.fromEntries(['input','output','cachedInput','estimatedCny'].map(k=>[k,rows.reduce((n,r)=>n+(r[k]??0),0)]));
const report={groups,latency,answerUsage,combinedEstimatedCny:spent,models:[...new Set(rows.map(r=>r.model))],rows};
const file='answers-report-'+digest(report).slice(0,12)+'.json';
if (!exists(file)) save(file,report);
console.log(JSON.stringify({...report,rows:undefined,file}));
