// 黑话学习模块新增功能自检：sources 字段、深度研究 prompt、解析。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import {
  normalizeSlangEntry,
  createSlangEntry,
  parseResearchJson,
  buildResearchPrompt,
  buildSlangContext,
  SLANG_STATUS,
} from '../src/slang-learner.js';

let passed = 0;
function ok(name) {
  passed += 1;
  console.log(`✅ ${name}`);
}

// 1. normalize 保留合法 sources，过滤空串并限长
{
  const e = normalizeSlangEntry({
    content: 'yyds',
    sources: ['https://example.com/a', '', ' https://example.com/b '],
  });
  assert.deepEqual(e.sources, ['https://example.com/a', 'https://example.com/b']);
  ok('normalizeSlangEntry 保留/清洗 sources');
}

// 2. createSlangEntry 支持 sources
{
  const e = createSlangEntry({ content: 'xswl', sources: ['https://example.com'] });
  assert.deepEqual(e.sources, ['https://example.com']);
  ok('createSlangEntry 支持 sources');
}

// 3. parseResearchJson 解析 sources
{
  const out = parseResearchJson('[{"content":"yyds","meaning":"永远的神","sources":["https://a",""]}]');
  assert.equal(out.length, 1);
  assert.deepEqual(out[0].sources, ['https://a']);
  ok('parseResearchJson 解析 sources');
}

// 4. buildResearchPrompt 要求深度联网与 sources
{
  const prompt = buildResearchPrompt([{ content: 'yyds', evidence: [{ text: '这波 yyds' }] }]);
  assert.ok(prompt.includes('web_fetch'), 'prompt 应要求 web_fetch 抓正文');
  assert.ok(prompt.includes('"sources"'), 'prompt 应要求输出 sources');
  assert.ok(prompt.includes('深度联网考究'), 'prompt 应强调深度联网考究');
  ok('buildResearchPrompt 深度研究指令');
}

// 5. buildSlangContext 只注入已确认且有含义的词条
{
  const ctx = buildSlangContext([
    { content: 'a', meaning: '甲', status: SLANG_STATUS.CONFIRMED, count: 2 },
    { content: 'b', meaning: '', status: SLANG_STATUS.CONFIRMED, count: 1 },
    { content: 'c', meaning: '丙', status: SLANG_STATUS.CANDIDATE, count: 9 },
  ], 8);
  assert.ok(ctx.includes('a：甲'));
  assert.ok(!ctx.includes('b：'));
  assert.ok(!ctx.includes('c：丙'));
  ok('buildSlangContext 只注入已确认且有含义词条');
}

const groupKey = 'group:456';
const writeRestrictions = (h, ids) => fs.writeFileSync(path.join(h.temp,'dsh','surfcore','memory','memory-card.json'),
  JSON.stringify({records:[],meta:{restrictedSourceRefs:ids.map(id=>`qq:${groupKey}:${id}`)}}));

async function withLearner(mode, run) {
  const h=await bridgeHarness({config:{fishGuard:{enabled:false},slang:{enabled:true,learnerPreset:'qq-chat',
    autoResearch:false,extractMinMessages:2}},files:{'dsh/surfcore/memory/memory-card.json':{records:[]}}});
  try {
    h.setMode(mode);
    h.socialV2.paused=true;
    await run(h);
  } finally { await h.close(); }
}

async function incoming(h, id, text, viaSequence = false) {
  h.setReady(false);
  try {
    await h.handleIncoming('group','456',{post_type:'message',message_type:'group',group_id:456,user_id:777,
      ...(viaSequence ? {message_seq:id} : {message_id:id}), sender:{user_id:777,nickname:'夹具群友'},
      message:[{type:'text',data:{text}}]},h.cfg);
  } finally { h.setReady(true); }
}

async function startSlangTurn(h, start = () => h.runSlangExtraction(groupKey)) {
  const captured=Promise.withResolvers();
  h.api.sessions.prompt=async request=>{
    captured.resolve(request);
    return {result:{ok:true,value:{}}};
  };
  const run=start();
  const request=await Promise.race([captured.promise,run.then(()=>{throw new Error('黑话夹具未进入模型入口');})]);
  await new Promise(resolve=>setImmediate(resolve));
  return {prompt:request.content[0].text,async finish(items){
    assert.equal(h.completeSlangTurn(request.sessionId,JSON.stringify(items)),true);
    await run;
  }};
}

function storedSlang(h) {
  const file=path.join(h.temp,'state','slang.json');
  if (!fs.existsSync(file)) return [];
  const data=JSON.parse(fs.readFileSync(file,'utf8'));
  return Array.isArray(data) ? data : data.entries;
}

for (const mode of ['reserved2','chat']) {
  await withLearner(mode,async h=>{
    writeRestrictions(h,[7001]);
    await incoming(h,7001,'撤回纸条这个称呼只属于旧记录');
    await incoming(h,7002,'长条私稿'+'笔'.repeat(205)+'仅限本地');
    await incoming(h,7003,'量纸碟是这群的说法',mode==='chat');
    await incoming(h,7004,'纸盘到站是另外一句');
    const batch=await startSlangTurn(h);
    await batch.finish([{content:'量纸碟',source_id:'1'}]);
    assert.equal(/撤回纸条|长条私稿/.test(batch.prompt),false,mode);
    assert.equal(batch.prompt.includes('量纸碟') && batch.prompt.includes('纸盘到站'),true,mode);
    const entry=storedSlang(h).find(record=>record.content==='量纸碟');
    assert.equal(entry?.evidence?.[0]?.messageId,'7003',mode);
    assert.equal(entry?.evidence?.[0]?.sourceId,`qq:${groupKey}:7003`,mode);
    assert.equal(JSON.stringify(h.publicSlangEntry(entry)).includes('7003'),false,mode);
    assert.deepEqual(entry?.sourceRefs,[`qq:${groupKey}:7003`,`qq:${groupKey}:7004`],mode);
  });
}
ok('同一真实提取入口的两种 QQ 模式按当前权限过滤，并保留原消息来源');

await withLearner('reserved2',async h=>{
  await incoming(h,7101,'折纸门签是一句本群玩笑');
  await incoming(h,7102,'旧风铃名额只出现在上一段里');
  const first=await startSlangTurn(h);
  writeRestrictions(h,[7102]);
  await incoming(h,7103,'翻一张新纸是这轮后来收到的来信');
  await first.finish([{content:'折纸门签',source_id:'1'}]);
  assert.equal(storedSlang(h).length,0,'同批另一来源撤回，整个产物都暂不落盘');
  const second=await startSlangTurn(h);
  await second.finish([{content:'折纸门签',source_id:'1'},{content:'翻一张新纸',source_id:'2'}]);
  assert.equal(second.prompt.includes('旧风铃名额'),false);
  assert.equal(second.prompt.includes('折纸门签') && second.prompt.includes('翻一张新纸'),true);
  assert.deepEqual(storedSlang(h).map(entry=>entry.evidence[0].messageId).sort(),['7101','7103']);
});
ok('生成期间撤回任一已见来源丢弃整批候选，保留合法旧条和随后到达的消息');

await withLearner('reserved2',async h=>{
  await incoming(h,7151,'折纸天井是新词');
  await incoming(h,undefined,'没有可核消息号的合成来信');
  const batch = await startSlangTurn(h);
  await batch.finish([{content:'折纸天井',source_id:'1'}]);
  const saved = storedSlang(h)[0];
  assert.deepEqual(saved?.sourceRefs,[`qq:${groupKey}:7151`]);
  assert.equal(saved?.sourceRefsIncomplete,true);
});
ok('词面虽有来信证据，同批匿名来源仍标记依赖不完整');

const source = id => ({key:groupKey,messageId:String(id),sourceId:`qq:${groupKey}:${id}`});
const confirmed = { id:'paper-known', content:'灰纸铃', meaning:'合成确认释义', usage:'合成用法',
  source:'ai', scope:groupKey, status:SLANG_STATUS.CONFIRMED, evidence:[source(7201)], sourceRefs:[source(7201).sourceId] };
const pending = { id:'paper-pending', content:'灰纸风', meaning:'合成未确认释义',
  source:'ai', scope:groupKey, status:SLANG_STATUS.CANDIDATE, evidence:[source(7202)], sourceRefs:[source(7202).sourceId] };
const manual = { id:'paper-public', content:'蓝纸门', meaning:'人工公共释义', source:'manual', status:SLANG_STATUS.CONFIRMED };

const researchPending = {...pending,meaning:''};
const researchManual = {...manual,meaning:'',status:SLANG_STATUS.CANDIDATE};
const researchUnlinked = {...researchPending,id:'unlinked-term',content:'浮纸牌',evidence:[{key:groupKey}],sourceRefs:[]};
const researchResult = entry => ({content:entry.content,meaning:`合成查证${entry.content}`,confirmed:true});

async function withSlangResearch(run) {
  const entries = [researchPending,researchManual,researchUnlinked];
  const h = await bridgeHarness({ config:{slang:{enabled:true,learnerPreset:'qq-chat',autoResearch:false}}, files:{
    'state/slang.json':entries, 'dsh/surfcore/memory/memory-card.json':{records:[]},
  }});
  try { await run(h,entries); }
  finally { await h.close(); }
}

await withSlangResearch(async (h,entries)=>{
  const createWorkspace = h.api.workspace.create;
  h.api.workspace.create = async params=>{
    writeRestrictions(h,[7202]);
    return createWorkspace(params);
  };
  const batch = await startSlangTurn(h,()=>h.runSlangResearch(entries));
  await batch.finish(entries.map(researchResult));
  assert.equal(batch.prompt.includes(researchManual.content),true);
  assert.equal(/灰纸风|浮纸牌/u.test(batch.prompt),false,'会话准备之后不得提交撤回及无来源词面');
  assert.deepEqual(storedSlang(h).map(entry=>entry.meaning),['',researchResult(researchManual).meaning,'']);
});
ok('公开词义研究在宿主接受之前按当前来源过滤，仍可研究人工公共词');

await withSlangResearch(async (h,entries)=>{
  const batch = await startSlangTurn(h,()=>h.runSlangResearch(entries));
  assert.equal(batch.prompt.includes(researchPending.content),true);
  writeRestrictions(h,[7202]);
  await batch.finish(entries.map(researchResult));
  assert.deepEqual(storedSlang(h).map(entry=>entry.meaning),['','',''],'已发词面在等待中撤回后不得写回整批结果');
  const retry = await startSlangTurn(h,()=>h.runSlangResearch([researchManual]));
  await retry.finish([researchResult(researchManual)]);
  assert.deepEqual(storedSlang(h).map(entry=>entry.meaning),['',researchResult(researchManual).meaning,'']);
});
ok('公开词义研究结果在等待期间撤回后作废，合法词可以重试');

await (async () => {
  const h = await bridgeHarness({ config:{slang:{enabled:true,autoResearch:false}}, files:{
    'state/slang.json':[confirmed,pending,manual], 'dsh/surfcore/memory/memory-card.json':{records:[]},
  }});
  let server;
  try {
    h.setMode('reserved2');
    server = h.startConsoleServer();
    if (!server.listening) await new Promise(resolve=>server.once('listening',resolve));
    const headers = {'x-console-token':'fixture-console-token','x-agent-token':h.getSocialV2State(groupKey).agentToken};
    async function request(endpoint, params = {}, body) {
      const query = new URLSearchParams({key:groupKey,...params});
      const url = `http://127.0.0.1:${server.address().port}/api/socialV2/${endpoint}?${query}`;
      const result = await fetch(url, body ? {
        method:'POST', headers:{...headers,'content-type':'application/json'}, body:JSON.stringify({key:groupKey,...body}),
      } : {headers});
      assert.equal(result.status,200);
      return result.json();
    }
    const before = await request('slang/query',{q:'灰纸'});
    assert.equal(before.entries[0]?.content,confirmed.content);
    assert.deepEqual(before.unconfirmed,[pending.content]);
    assert.doesNotMatch(JSON.stringify(before),/qq:group:456:720[12]/u);
    assert.deepEqual(Array.from(h.observedTerms(groupKey,`${confirmed.content} ${manual.content}`)),[confirmed.content,manual.content]);

    writeRestrictions(h,[7201,7202]);
    const after = await request('slang/query',{q:'灰纸'});
    assert.equal(after.entries.length,0,'实时查词应隐去已撤回的确认项');
    assert.equal(after.unconfirmed,undefined,'实时查词应隐去已撤回的候选词面');
    const context = await request('prompt');
    assert.deepEqual(context.slang.entries.map(entry=>entry.content),[manual.content]);
    assert.doesNotMatch(context.slang.block,/灰纸铃|合成确认释义/u);
    assert.deepEqual(Array.from(h.observedTerms(groupKey,`${confirmed.content} ${manual.content}`)),[manual.content]);
    const repeated = await request('slang/submit',{}, {content:confirmed.content});
    const fresh = await request('slang/submit',{}, {content:'新纸舟'});
    assert.deepEqual(repeated,fresh,'提交回复不应让已撤回词条的存在及状态可探测');
    assert.equal(storedSlang(h).find(entry=>entry.id===confirmed.id).status,SLANG_STATUS.CONFIRMED);

    fs.writeFileSync(path.join(h.temp,'dsh','surfcore','memory','memory-card.json'),'{');
    assert.deepEqual((await request('slang/query')).entries.map(entry=>entry.content),[manual.content]);
    writeRestrictions(h,[]);
    assert.equal((await request('slang/query',{q:confirmed.content})).entries[0]?.meaning,confirmed.meaning);
    h.setMode('chat');
    writeRestrictions(h,[7201,7202]);
    assert.equal((await h.deliverPrompt(groupKey,'带上本地用词',{silent:true})).ok,true);
    const legacy = h.calls.prompts.at(-1)?.content[0]?.text;
    assert.match(legacy,/人工公共释义/u);
    assert.doesNotMatch(legacy,/灰纸铃|合成确认释义/u);
  } finally {
    if (server) await new Promise(resolve=>server.close(resolve));
    await h.close();
  }
})();
ok('真实 QQ 查词、会话工具、重复提交和旧式投递使用当前来源');

for (const engine of ['openai-api','deepseek']) {
  const roleId = `slang-${engine}`;
  const otherRole = {...confirmed,id:'other-role-term',content:'异角色词面',sourceRole:'other-role'};
  const h = await bridgeHarness({ character:{id:roleId},
    config:{dsh:engine==='deepseek' ? {qqEngine:engine,provider:'deepseek-official',model:'deepseek-flash'} : {qqEngine:engine},
      slang:{enabled:true,autoResearch:false}}, files:{'state/slang.json':[{...confirmed,sourceRole:roleId},manual,otherRole],
      [`dsh/surfcore/characters/${roleId}/memory/memory-card.json`]:{records:[]}},
  });
  try {
    h.setMode('reserved2');
    const currentTerms = () => {
      const text = h.calls.prompts.at(-1)?.content[0]?.text;
      assert.equal(/【QQ会话校验 v1】/u.test(text),true,engine);
      assert.equal(/灰纸铃|合成确认释义|蓝纸门|人工公共释义|异角色词面/u.test(text),false,engine);
      return JSON.parse(text.match(/^【QQ成长范围 v1】([^\r\n]+)$/mu)?.[1]).terms;
    };
    assert.equal((await h.deliverPrompt(groupKey,'',{silent:true,wakeReason:'question'})).ok,true,engine);
    assert.deepEqual(currentTerms().sort(),[confirmed.id,manual.id].sort(),engine);
    h.cfg.slang.enabled = false;
    assert.equal((await h.deliverPrompt(groupKey,'普通任务',{silent:true})).ok,true,engine);
    assert.deepEqual(currentTerms(),[],engine);
  } finally { await h.close(); }
}
ok('二代原生和通用宿主入箱只保存当前角色的词条编号与显式空清单');

console.log(`\n🎉 黑话学习新增逻辑测试通过（${passed} 项）`);
