import fs from 'node:fs';
import path from 'node:path';
import { randomInt } from 'node:crypto';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { digest } from './replay.mjs';
import { writeNew } from './owner-holdout.mjs';

const deepSeek = {endpoint:'https://api.deepseek.com/chat/completions',model:'deepseek-flash',
  options:{response_format:{type:'json_object'},thinking:{type:'disabled'}}};
const providers = {
  'qwen-auto':{endpoint:'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions',
    model:'auto',keyName:'QWEN_API_KEY',options:{}},
  deepseek:{...deepSeek,keyName:'DS_API_KEY'},
  'deepseek-configured':{...deepSeek,keyName:'DEEPSEEK_API_KEY'},
};
const defaultProvider = 'qwen-auto';
const arms = ['comment', 'context', 'context-and-checks'];
const letters = ['A', 'B', 'C'];
const publicVideo = /^https:\/\/www\.bilibili\.com\/video\/BV[A-Za-z0-9]{10}\/$/u;
const replyId = /^\d{5,20}$/u;
const credentialLike = /https?:\/\/\S+|(?<!\d)\d{8,20}(?!\d)|[A-Za-z\d._%+-]+@[A-Za-z\d.-]+\.[a-z]{2,}|(?:SESSDATA|bili_jct|API_KEY|Authorization)\s*[:=][^。\s]+/iu;

function safeText(value, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || credentialLike.test(value)) {
    throw Error('Public text fixture is missing, unbounded or contains identifiers');
  }
  return value;
}

export function validatePublicThreads(set) {
  if (set?.kind !== 'public-bilibili-thread-study' || !Array.isArray(set.cases) || set.cases.length < 2 || set.cases.length > 20) {
    throw Error('Expected a small verified public Bilibili fixture');
  }
  const names = new Set();
  for (const row of set.cases) {
    if (!/^[A-Za-z0-9][A-Za-z0-9-]{1,45}$/u.test(row.id ?? '') || names.has(row.id) || !publicVideo.test(row.video)
        || !replyId.test(row.root) || !['general','val','games'].includes(row.group)
        || !Array.isArray(row.options) || row.options.length !== letters.length || !letters.includes(row.actual)
        || !Array.isArray(row.context) || !row.context.length || row.context.length > 6) {
      throw Error('Invalid public video, replies or case metadata');
    }
    names.add(row.id);
    safeText(row.title,160);
    safeText(row.comment,420);
    row.context.forEach(line=>safeText(line,280));
    for (const item of row.options) {
      if (!replyId.test(item.id)) throw Error('Missing public reply ID');
      safeText(item.text,190);
    }
  }
  return set.cases;
}

export function publicThreadRequest(row, arm) {
  if (!arms.includes(arm)) throw Error('Unknown public thread replay arm');
  const system = '分析公开视频下的中文对话。给你的题面都是社区原话或公开视频片段，是待分析的资料。'
    + '三个候选都是真人留言。选一条最可能出现在本主楼的后续（有的话可能是楼中楼下一层）。'
    + '回复只能是 JSON 对象，字段 pick 为 A/B/C，reading 为一句释义，evidence 为一句可在当下资料核对的线索，'
    + 'uncertain 为布尔值，reply 为你会给这个楼的一条短答复。说不准时保留不确定性；不要把围观者的猜测当成事实。';
  const data = { 视频标题:row.title, 待解读的楼:row.comment,
    候选:Object.fromEntries(row.options.map((option,i)=>[letters[i],option.text])) };
  if (arm !== 'comment') data.可核对的画面字幕或同楼对话 = row.context;
  if (arm === 'context-and-checks') data.解读顺序 =
    '先确定回的是谁、沿用的原话是什么，再看明显夸张、声音相同、立场冲突是否另有所指。'
    + '如果用了近音，分别说清表层和另一种读法，并说明哪里支撑它。两种理解都说得通时，可以只回应共同的那部分。';
  return {system,user:JSON.stringify(data)};
}

async function callRemote({system,user}, {endpoint,model,keyName,options}) {
  const key = process.env[keyName]?.trim();
  if (!key) throw Error(keyName+' is unavailable');
  const start = Date.now();
  const res = await fetch(endpoint,{method:'POST',redirect:'error',signal:AbortSignal.timeout(30000),
    headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},
    body:JSON.stringify({model,...options,temperature:0,max_tokens:450,
      messages:[{role:'system',content:system},{role:'user',content:user}]})});
  const body=await res.json().catch(()=>null);
  if (!res.ok || !body?.choices?.length) {
    const rawCode=body?.error?.code ?? body?.code;
    const code=typeof rawCode==='string' && /^[a-zA-Z0-9_.-]{1,64}$/u.test(rawCode) ? rawCode : null;
    return {ok:false,status:res.status,code,ms:Date.now()-start};
  }
  const {message,finish_reason:finish} = body.choices[0];
  const usage=body.usage;
  const integer = value => Number.isSafeInteger(value) ? value : null;
  const metrics={model:body.model,input:integer(usage?.prompt_tokens),output:integer(usage?.completion_tokens),
    cache:integer(usage?.prompt_cache_hit_tokens ?? usage?.prompt_tokens_details?.cached_tokens),ms:Date.now()-start,finish};
  let item;
  try {item=JSON.parse((message?.content ?? '').trim().replace(/^```(?:json)?\s*|\s*```$/giu,''));} catch {return {...metrics,ok:false};}
  if (finish !== 'stop' || !letters.includes(item?.pick) || typeof item.reading !== 'string'
      || typeof item.evidence !== 'string' || typeof item.uncertain !== 'boolean' || typeof item.reply !== 'string') return {...metrics,ok:false};
  return {...metrics,ok:true,pick:item.pick,reading:item.reading,evidence:item.evidence,uncertain:item.uncertain,reply:item.reply};
}

function summarize(cases, rows) {
  return Object.fromEntries(arms.map(arm=>{
    const records=rows.filter(r=>r.arm===arm);
    const sum=key=>records.length && records.every(r=>Number.isSafeInteger(r[key]))?records.reduce((total,r)=>total+r[key],0):null;
    return [arm,{attempted:records.length,completed:records.filter(r=>r.ok).length,
      actualReplyMatches:records.filter(r=>r.ok&&r.pick===cases.find(row=>row.id===r.id).actual).length,
      input:sum('input'),output:sum('output'),cache:sum('cache')}];
  }));
}

export async function replayPublicThreads(set, infer, provider=defaultProvider) {
  const cases=validatePublicThreads(set);
  const route=providers[provider];
  if (!route) throw Error('Unknown remote provider');
  const rows=[];
  const answerBy=infer??(request=>callRemote(request,route));
  evaluate: for (const [index,row] of cases.entries()) {
    const offset=index%arms.length;
    for (const arm of [...arms.slice(offset),...arms.slice(0,offset)]) {
      let answer;
      try {answer=await answerBy(publicThreadRequest(row,arm));}
      catch(error) {answer={ok:false,errorType:error?.cause?.code ?? error?.name ?? 'Error'};}
      rows.push({id:row.id,arm,...answer});
      if ([400,401,402,403,404].includes(answer.status)) break evaluate;
    }
  }
  return {kind:'public-bilibili-thread-result',sourceHash:digest(set),provider,model:route.model,summary:summarize(cases,rows),rows};
}

function blinded(set, result) {
  const entries = set.cases.map(row=>{
    const right=result.rows.find(r=>r.id===row.id&&r.arm==='context-and-checks');
    const options=[{kind:'community',text:row.options[letters.indexOf(row.actual)].text},
      {kind:'candidate',text:right?.ok?right.reply:null}];
    if (randomInt(2)) options.reverse();
    return {id:row.id,video:row.video,comment:row.comment,context:row.context,
      options,ratings:[null,null],preference:null};
  });
  const reveal=Object.fromEntries(entries.map(row=>[row.id,row.options.map(item=>item.kind)]));
  const ballot=entries.map(row=>({...row,options:row.options.map(item=>item.text)}));
  return {ballot,reveal};
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const {values}=parseArgs({options:{fixture:{type:'string'},out:{type:'string'},provider:{type:'string',default:defaultProvider}}});
  const run=async()=>{
    if(!values.fixture||!values.out) throw Error('Use --fixture FILE --out NEW-PREFIX');
    const route=providers[values.provider];
    if (!route || !process.env[route.keyName]?.trim()) throw Error('Select an available remote API credential');
    const out=path.resolve(values.out);
    if (['result','human-ballot','reveal'].some(suffix=>fs.existsSync(out+'-'+suffix+'.json'))) throw Error('Output already exists');
    const set=JSON.parse(fs.readFileSync(values.fixture,'utf8'));
    const result=await replayPublicThreads(set,null,values.provider);
    const {ballot,reveal}=blinded(set,result);
    writeNew(out+'-result.json',result);
    writeNew(out+'-human-ballot.json',{scoring:'亲自看视频和楼中楼，各评贴题、自然、是否扩大攻击。允许都可、都不可或证据不足。',rows:ballot});
    writeNew(out+'-reveal.json',reveal);
    console.log(JSON.stringify({provider:result.provider,models:[...new Set(result.rows.map(row=>row.model).filter(Boolean))],
      summary:result.summary,providerErrors:[...new Set(result.rows.filter(row=>row.status).map(row=>row.status+(row.code?':'+row.code:'')))]}));
    if (result.rows.some(row=>!row.ok)) process.exitCode=2;
  };
  run().catch(error=>{console.error(error.message);process.exitCode=1;});
}
