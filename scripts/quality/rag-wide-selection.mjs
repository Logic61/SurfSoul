// Only the fixed public fixtures are accepted. No production archive or conversation input.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { requestQwenSelection } from '../../src/memory-semantic.js';
import { inspectWindow, windowFixtures } from './rag-candidate-window.mjs';
import { digest } from './replay.mjs';

const phase = process.argv[2] ?? 'pilot';
if (!['pilot', 'all', 'unknown'].includes(phase)) throw Error('Specify pilot, all, or unknown');
const pilot = new Set(['paraphrase-01', 'paraphrase-07', 'update-01', 'update-08']);
const dir = fileURLToPath(new URL('../../_backups/rag-experiments/wide-flash-v1/', import.meta.url));
fs.mkdirSync(dir, {recursive:true});
const deadline = 11_500;
const capCny = 0.8;
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (file,data) => fs.writeFileSync(file, JSON.stringify(data,null,2)+'\n',{flag:'wx'});
const price = ({inputTokens,outputTokens,cachedInput=0}) =>
  ((inputTokens-cachedInput)*0.8+cachedInput*0.1+outputTokens*2.7)/1e6;
const receipts = () => fs.readdirSync(dir).filter(n=>n.endsWith('.result.json')).map(n=>read(path.join(dir,n)));
const percentile = (ns,p) => ns.length ? ns.toSorted((a,b)=>a-b)[Math.ceil(ns.length*p)-1] : null;

if (phase==='all' && [...pilot].some(id=>!fs.existsSync(path.join(dir,id+'.result.json')))) {
  throw Error('Complete and inspect the four pilot receipts first');
}
for (const {c,expanded} of windowFixtures({unknownOnly:phase==='unknown'})) {
  if (phase==='pilot' && !pilot.has(c.id)) continue;
  const file=path.join(dir,c.id+'.result.json'), started=path.join(dir,c.id+'.start.json');
  const {candidates,snapshotQuery,summary}=inspectWindow(c,expanded);
  if (candidates.length!==expanded.length || candidates.length<720) throw Error('Unexpected wide-window fixture');
  const sources=candidates.map(({id,text,at})=>({id,text,at}));
  const fixture=digest({id:c.id,query:snapshotQuery,sources,gold:c.goldIds,deadline});
  if (fs.existsSync(file)) {
    if (read(file).fixture!==fixture) throw Error('Cached fixture differs for '+c.id);
    continue;
  }
  if (fs.existsSync(started)) throw Error('Unresolved prior attempt for '+c.id);
  if (fs.readdirSync(dir).some(n=>n.endsWith('.start.json') && !fs.existsSync(path.join(dir,n.replace('.start.json','.result.json'))))) {
    throw Error('Unresolved prior attempt in run');
  }
  const spent=receipts().reduce((n,r)=>n+(r.estimatedCny??r.reserveCny),0);
  let reserveCny=0, receipt, selected=[], error=null;
  const t=performance.now();
  try {
    receipt=await requestQwenSelection({query:snapshotQuery,limit:3,candidates:sources.map(({text,at})=>({text,at})),
      signal:AbortSignal.timeout(deadline),fetchImpl:(url,init)=>{
        // Conservatively reserve one input token per UTF-8 byte plus protocol framing.
        reserveCny=price({inputTokens:Buffer.byteLength(init.body)+1024,outputTokens:96});
        if (spent+reserveCny>capCny) throw Error('Budget exceeded');
        write(started,{fixture,reserveCny});
        return fetch(url,init);
      }});
    selected=receipt.indices.map(i=>sources[i].id);
  } catch (e) {
    if (!fs.existsSync(started)) throw e;
    receipt=e.receipt;
    error=e.name==='TimeoutError' || e.name==='AbortError' ? 'timeout' :
      /^Qwen HTTP [0-9]{3}$/.test(e.message) ? e.message : 'provider_or_network_error';
  }
  const ms=receipt?.ms??Math.round(performance.now()-t);
  const usage={inputTokens:receipt?.inputTokens??null,outputTokens:receipt?.outputTokens??null,cachedInput:receipt?.cachedInput??null};
  const estimatedCny=usage.inputTokens!==null && usage.outputTokens!==null ? price(usage) : null;
  const result={id:c.id,category:c.category,query:c.query,fixture,deadline,model:receipt?.actualModel??null,
    gold:c.goldIds,goldPositionOldestFirst:summary.goldPositionOldestFirst,goldPositionInRequest:c.goldIds.map(id=>sources.findIndex(r=>r.id===id)+1),
    sourceIds:sources.map(r=>r.id),lexical:summary.lexical,selected,selectedTexts:sources.filter(r=>selected.includes(r.id)),
    hit:c.goldIds.length ? selected.some(id=>c.goldIds.includes(id)) : null,
    rank:c.goldIds.length ? selected.findIndex(id=>c.goldIds.includes(id))+1 : null,
    ms,...usage,estimatedCny,reserveCny,error};
  write(file,result);
  console.log(JSON.stringify({id:c.id,hit:result.hit,rank:result.rank,ms,...usage,estimatedCny,error}));
  if (error && !receipt) break;
}
const rows=receipts().filter(r=>phase==='unknown' ? r.category==='unknown' : r.category!=='unknown' && (phase==='all' || pilot.has(r.id)))
  .sort((a,b)=>a.id.localeCompare(b.id));
const measured=rows.filter(r=>r.estimatedCny!==null);
const groups=Object.fromEntries(['paraphrase','update'].map(k=>{
  const group=rows.filter(r=>r.category===k);
  return [k,{n:group.length,hit3:group.filter(r=>r.hit).length,hit1:group.filter(r=>r.rank===1).length}];
}));
const report={deadline,capCny,groups,pilot:[...pilot],attempts:rows.length,missingUsage:rows.length-measured.length,
  errors:rows.filter(r=>r.error).map(r=>({id:r.id,error:r.error})),models:[...new Set(rows.map(r=>r.model))],
  ms:{p50:percentile(rows.map(r=>r.ms),0.5),p95:percentile(rows.map(r=>r.ms),0.95)},
  usage:Object.fromEntries(['inputTokens','outputTokens','cachedInput','estimatedCny'].map(k=>[k,measured.reduce((n,r)=>n+(r[k]??0),0)])),
  rows:rows.map(r=>({id:r.id,fixture:r.fixture,rank:r.rank,ms:r.ms}))};
if (phase==='unknown') {
  // Separate directly documented absence from a related incident that omits the requested fact.
  const backgroundOnly={'unknown-07':'E037','unknown-09':'E039','unknown-10':'E040'};
  const classify = r => r.error ? 'error' : !r.selected.length ? 'empty' :
    r.id==='unknown-08' && r.selected.every(id=>id==='E038') ? 'explicit_absence' :
    r.id==='unknown-08' && r.selected.includes('E038') ? 'explicit_absence_with_other' :
    r.selected.every(id=>id===backgroundOnly[r.id]) ? 'related_missing_fact' : 'other_insufficient';
  report.groups=Object.fromEntries(Object.entries(Object.groupBy(rows,classify)).map(([k,v])=>[k,v.length]));
  report.rows=rows.map(r=>({id:r.id,fixture:r.fixture,selected:r.selected,judgment:classify(r),ms:r.ms}));
  delete report.pilot;
}
const reportFile=path.join(dir,'report-'+digest(report).slice(0,12)+'.json');
if (!fs.existsSync(reportFile)) write(reportFile,report);
console.log(JSON.stringify({...report,rows:undefined,reportFile}));
if (rows.length !== (phase==='pilot' ? 4 : phase==='all' ? 20 : 10)) process.exitCode=1;
