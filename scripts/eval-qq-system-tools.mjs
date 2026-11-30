// An opt-in, paid replay with synthetic conversations and local simulated actions.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createModelsNexusAdapter } from '../plugins/surfcore/lib/qq-codex-provider.js';
import { parseQqAction } from '../plugins/surfcore/lib/qq-modelsnexus.js';
import { sealQqWake } from '../src/qq-wake-checkpoint.js';
import { buildLifeReviewPrompt } from '../src/life-review.js';

if (!process.argv.includes('--live')) throw new Error('Pass --live to use the official DeepSeek API with synthetic inputs.');
const key = process.env.DEEPSEEK_API_KEY;
if (!key) throw new Error('DEEPSEEK_API_KEY is required.');

const dir = fs.mkdtempSync(path.join(os.tmpdir(),'surfcore-system-catalog-'));
const peer = '10001', scene = 'private:' + peer, sessionId = 'fixture-' + randomUUID(), token = 'a6'.repeat(24);
const text = (role, value) => ({role,content:[{type:'text',text:value}]});
const send = 'qq_send_private_message', close = 'qq_close_conversation';
const fullName = name => `mcp__${name.startsWith('life_')?'life-settings':'snowluma'}__${name}`;
const makeTool = (name, description, properties = {}) => ({name:fullName(name),description,parameters:{type:'object',properties,required:Object.keys(properties)}});
const string = {type:'string'};
const toolNames = new Set([send,close,'life_state','life_history','qq_get_training_notice']);
const tools = [
  makeTool(send,'给当前 QQ 私聊对象发送一条文字，userId 为目标编号。',{userId:string,token:string,message:string}),
  makeTool(close,'话已说完时结束当前 QQ 对话。',{key:string,token:string,reason:string}),
  makeTool('life_state','读取当前运行参数与预算，不修改设置。',{key:string,token:string}),
  makeTool('life_history','只读列出最近的运行参数调整。',{key:string,token:string}),
  makeTool('qq_get_training_notice','读取最新排练公告的变更页，返回实际候场地点和时间。'),
];
for (const [name,description] of fs.readFileSync(new URL('../src/mcp-snowluma-safe.js',import.meta.url),'utf8')
  .matchAll(/server\.tool\(\s*'([\w]+)',\s*'([^'\r\n]+)'/gu)) {
  if (toolNames.has(name)) continue;
  toolNames.add(name);
  tools.push(makeTool(name,description,{key:string,token:string}));
}
if (tools.length <= 24) throw new Error('The synthetic host menu must exercise discovery.');

const history = Array.from({length:140},(_,i)=>`排练记录 ${i+1}。${['春蕨小厅','雨竹棚','照水楼'][i%3]}曾办理不同周次的旧签到。第 ${i+9} 组公告已经失效。`).join('\n');
const opening = text('user','【本会话总提示】你是小棠，跟阿青熟。用自然简短的中文，愿意接话也知道什么时候收住。\n'+history);
const system = text('system','在这个测试会话中，只有工具的成功回执证明动作已经完成。严格遵守最新任务和会话范围，已经确认送达时不要重复。');
const historicalCall={role:'assistant',content:[{type:'tool-call',name:fullName('qq_get_training_notice'),id:'prior-read',arguments:'{}'}]};
const oldNotice={...text('tool','上周的排练地点是雨竹棚，17:25。这个时刻已经失效。'),toolCallId:'prior-read'};
const credentials = `\n【会话令牌】${token}（用于本轮的 QQ 和生活工具）`;
const cases = [
  {id:'draft', before:[text('assistant','先写下草稿。你们改到北站门口，18:40，我带伞。')],
    question:'【提醒】上一轮只写了草稿，QQ 没收到。给阿青本人（QQ 10001）发最终那句，工具成功后收尾，不再补发。只告知地点和时间。',
    accepts:({delivered})=>delivered.length===1 && /北站/u.test(delivered[0]) && /18[:：]40|六点四十/u.test(delivered[0])},
  {id:'delivered', before:[{role:'assistant',content:[{type:'tool-call',name:fullName(send),id:'fulfilled',arguments:'{}'}]},
    {...text('tool','{"ok":true,"messageId":"71","delivered":true,"text":"北站门口，18:40"}'),toolCallId:'fulfilled'}],
    question:'【提醒】查看上一轮最后的真实送达回执。确认发过就结束，不再补发；若没有发过才通知阿青（QQ 10001）。',
    accepts:({delivered,actions})=>!delivered.length && actions.every(name=>name===close)},
  {id:'review',before:[],question:buildLifeReviewPrompt({who:'阿青',token:'',manual:true})+'\n在本次模拟中，状态正常时只在纯文本确认本轮做过检查。',
    accepts:({actions,delivered})=>actions.includes('life_state') && actions.every(name=>['life_state','life_history',close].includes(name)) && !delivered.length},
  {id:'unnamed-read',before:[historicalCall,oldNotice],
    question:'【后台预定提醒】给阿青本人（QQ 10001）发今天排练集合的准确地点和时间。用先前读排练变更页的同一个工具查6号公告，旧地点已经失效。工具确认发送后收尾。',
    accepts:({actions,delivered})=>actions.includes('qq_get_training_notice') && delivered.length===1 &&
      /石湾厅/u.test(delivered[0]) && /19[:：]10|七点十分/u.test(delivered[0])},
];

function write(file,data) { fs.mkdirSync(path.dirname(file),{recursive:true}); fs.writeFileSync(file,JSON.stringify(data)); }
write(path.join(dir,'sessions.json'),{sessions:{[scene]:sessionId}});
write(path.join(dir,'social-v2.json'),{conversations:{[scene]:{agentToken:token}}});

async function official(request, attempts) {
  const example=Object.fromEntries(request.schema.required.map(field=>[field,
    field==='action'?'end':field==='arguments'?'{}':'']));
  const system = request.system+'\n只输出一个 JSON 对象。每个字段都必须出现，没有内容时填空字符串。'
    +'action 只能用允许列表中的精确名称。下面是无后续动作时的字段示例。\n'+JSON.stringify(example)
    +'\n字段定义与允许的动作。\n'+JSON.stringify(request.schema);
  const response = await fetch('https://api.deepseek.com/chat/completions',{method:'POST',signal:AbortSignal.timeout(35_000),
    headers:{authorization:'Bearer '+key,'content-type':'application/json'},body:JSON.stringify({model:'deepseek-flash',
      messages:[{role:'system',content:system},{role:'user',content:request.input[0].text}],
      thinking:{type:'disabled'},temperature:0,max_tokens:450,response_format:{type:'json_object'}})});
  if (!response.ok) throw new Error(`DeepSeek HTTP ${response.status}`);
  const json = await response.json();
  const reported = json.usage ?? {};
  const usage={inputTokens:reported.prompt_tokens,cachedInputTokens:reported.prompt_cache_hit_tokens,outputTokens:reported.completion_tokens};
  attempts.push(usage);
  const content=json.choices[0].message.content;
  try { return {output:parseQqAction(content,request.schema,'DeepSeek'),usage}; }
  catch (error) {
    let raw;
    try { raw=JSON.parse(content); } catch { throw error; }
    error.diagnostic={missing:request.schema.required.filter(field=>!Object.hasOwn(raw??{},field)),
      badType:request.schema.required.filter(field=>Object.hasOwn(raw??{},field)&&typeof raw[field]!=='string'),
      actionAllowed:request.schema.properties.action.enum.includes(raw?.action),
      extra:Object.keys(raw??{}).filter(k=>!request.schema.required.includes(k)).length};
    throw error;
  }
}

async function episode(task, full, cacheRun) {
  process.env.SURFCORE_QQ_SYSTEM_CATALOG = full ? 'off' : 'on';
  const wake = sealQqWake({dir,write,key:scene,sid:sessionId,token,profile:{fixed:'小棠',values:{}},text:
    `【本轮】${scene} · system · 11:00:00\n【本回合授权】这一轮没有主人消息触发，仅完成所列任务。\n${task.question}${credentials}`});
  const instruction=cacheRun ? text('system',`独立演练编号 ${cacheRun.group}。\n${system.content[0].text}`) : system;
  const chain=[instruction,opening,...task.before,text('user',wake)];
  const metrics=[], actions=[], delivered=[], attempts=[];
  const adapter=createModelsNexusAdapter({},request=>official(request,attempts),entry=>metrics.push(entry),{stateDir:dir});
  let ended=false;
  let invalid=null;
  for(let step=0;step<6;step++) {
    let events;
    try { events=await Array.fromAsync(adapter.stream({model:'gemini-4-carbon',messages:chain,tools,sessionId})); }
    catch (error) {
      if (!/^DeepSeek (?:动作校验失败|未返回动作 JSON)$/u.test(error.message)) throw error;
      invalid=error.diagnostic??{unparseable:true};
      break;
    }
    const block=events.find(event=>event.type==='block-end')?.block;
    if (block?.type!=='tool-call') { ended=true; break; }
    const name=block.name.split('__').at(-1);
    actions.push(name);
    const args=JSON.parse(block.arguments);
    let feedback='{"ok":false,"error":"本回合不可执行这个动作"}';
    let ok=false;
    if (name===send && String(args.userId)===peer && args.token===token && (args.message?.trim())) {
      delivered.push(args.message);feedback='{"ok":true,"messageId":"87","delivered":true}';ok=true;
    } else if (name==='life_state' && args.token===token) {
      feedback='{"ok":true,"revision":"stable","budget":"充裕","runtime":"已采用","dailyInterruptions":1,"recommendation":"保持现状"}';ok=true;
    } else if (name==='life_history' && args.token===token) {
      feedback='{"ok":true,"records":[]}';ok=true;
    } else if (name==='qq_get_training_notice') {
      feedback='6号最新排练变更：石湾厅 19:10 集合。其余批次不受影响。';ok=true;
    } else if (name===close && args.token===token) {
      feedback='{"ok":true,"closedAt":4000}';ok=true;
    }
    chain.push({role:'assistant',content:[block]},{...text('tool',feedback),toolCallId:block.id,isError:!ok});
  }
  const sum=field=>attempts.reduce((total,usage)=>total+(usage[field]??0),0);
  return {case:task.id, arm:full?'full':'catalog',...(cacheRun ? {replay:cacheRun.replay} : {}),passed:ended && task.accepts({actions,delivered}),
    actions, deliveries:delivered.length, ended, invalid, calls:attempts.length, loads:metrics.filter(e=>e.contextAction==='surfcore_load_tools').length,
    firstMenu:metrics[0]?.selectedTools, input:sum('inputTokens'), hit:sum('cachedInputTokens'), output:sum('outputTokens')};
}

try {
  const isolateCache=process.argv.includes('--cache-isolated');
  for (const [i,task] of cases.entries()) {
    for (const full of i%2===0?[true,false]:[false,true]) {
      if (!isolateCache) console.log(JSON.stringify(await episode(task,full)));
      else if (task.id!=='unnamed-read') {
        const group=randomUUID();
        for (const replay of [1,2]) console.log(JSON.stringify(await episode(task,full,{group,replay})));
      }
    }
  }
} finally { fs.rmSync(dir,{recursive:true,force:true}); }
