import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runNarration, loadNarrative, saveNarrative } from '../src/memcard-narrative.js';
import { readEpisodeEvidence } from '../src/memory-evidence.js';
import { createMemoryCardPromptReader, renderMemoryCard, resolveMemoryCardPaths, scanFullRecords } from '../src/memory-card.js';
import { createEpisodeRecall } from '../src/episode-recall.js';
import { narrativeSourceVersion } from '../src/memory-narrative-source.js';
import { createMemorySourceAccess } from '../src/memory-source-policy.js';
import { purposeSourcesAllowed } from '../src/purpose-engine.js';
import { projectQqTurnMemory } from '../src/qq-turn-memory.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';

test('300 existing episodes survive a new, idempotent, single-conversation batch', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'episode-growth-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const records = ['r1','r2','r3'].map((id,i) => ({id, text:'讨论如何保持聊天的连续性', scope:'qq',
    conversationKey:i===1?'group:8':'private:7', createdAt:'2026-01-01'}));
  fs.writeFileSync(path.join(dir,'memory-card.json'), JSON.stringify({records}));
  saveNarrative(dir,{episodes:Array.from({length:300}, (_,i)=>({id:'ep'+i,text:'旧经历',covers:['old'+i]}))});
  let calls=0;
  const complete=async ({user})=>{
    calls++;
    assert.ok(!user.includes('"r2"'));
    return {text:JSON.stringify([{title:'活人感',text:'我们说起活人感，希望我也会自己找话说。后来我想起昨天看的电影，就多聊了一会儿。',covers:['r1','r3']}])};
  };
  const options={memoryDir:dir, config:{minRecords:2},complete};
  assert.equal((await runNarration(options)).total,301);
  const episodes=loadNarrative(dir).episodes;
  assert.ok(episodes.some(ep=>ep.covers.includes('old0')));
  assert.equal(episodes.find(ep=>ep.covers.includes('r1')).sceneKey,'private:7');
  assert.equal((await runNarration(options)).skipped,'not-enough');
  assert.equal(calls,1);
});

test('narration keeps restricted sources out of completion and drops summaries revoked during inference', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'episode-private-'));
  const cardFile = path.join(dir, 'memory-card.json');
  const narrativeFile = path.join(dir, 'memory-card-narrative.json');
  t.after(() => {
    fs.rmSync(cardFile, {force:true});
    fs.rmSync(narrativeFile, {force:true});
    fs.rmdirSync(dir);
  });
  const record = (id, text, extra = {}) => ({id, sourceId:`qq:private:7:${id}`, text, scope:'qq',
    conversationKey:'private:7', createdAt:'2026-01-01', ...extra});
  const card = { records:[
    record('kite', '一起说到纸风筝的尾巴'),
    record('wind', '下次去草地上等侧风'),
    record('late', '还提到会转起来的纸螺旋'),
    record('local', '记录了水彩纸的背纹', {localOnly:true}),
    record('marker', '折纸色样仅限本地'),
    record('old', '旧副本保留紫色线轴'),
  ], meta:{restrictedSourceRefs:['qq:private:7:old']} };
  const writeCard = () => fs.writeFileSync(cardFile, JSON.stringify(card));
  writeCard();

  const options = {memoryDir:dir, config:{minRecords:2}};
  const summary = {text:JSON.stringify([{title:'纸风筝', text:'那天聊起纸风筝的尾巴，我们约好有侧风时再去草地看看。', covers:['kite','wind']}])};
  const revoked = await runNarration({...options, complete:async ({user}) => {
    assert.match(user,/纸风筝的尾巴/);
    assert.match(user,/会转起来的纸螺旋/);
    assert.doesNotMatch(user,/水彩纸的背纹|折纸色样|紫色线轴/);
    card.meta.restrictedSourceRefs.push('qq:private:7:late');
    writeCard();
    return summary;
  }});
  assert.equal(revoked.skipped, 'source-restricted');
  assert.equal(fs.existsSync(narrativeFile), false, 'the model may have used a revoked source without citing it');

  const allowed = await runNarration({...options, complete:async ({user}) => {
    assert.match(user,/纸风筝的尾巴/);
    assert.doesNotMatch(user,/纸螺旋|水彩纸的背纹|折纸色样|紫色线轴/);
    card.meta.restrictedSourceRefs.push('qq:private:7:unrelated');
    writeCard();
    return summary;
  }});
  assert.equal(allowed.added, 1, 'a source restriction outside the batch leaves the current summary valid');
  assert.deepEqual(loadNarrative(dir).episodes[0].covers, ['kite','wind']);
});

test('a saved narrative follows a borrowed input even when the model omitted it from covers', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'episode-batch-inputs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const paths = resolveMemoryCardPaths(dir);
  const now = Date.now();
  const at = new Date(now - 2 * 60 * 60_000).toISOString();
  const key = 'group:10001';
  const record = (id, messageId, text) => ({
    id, sourceId: 'qq:' + key + ':' + messageId, scope: 'qq', platform: 'qq', conversationKey: key,
    createdAt: at, lastSeenAt: at, tags: [], importance: 50, clarity: 'clear', text,
  });
  const covered = record('mem_stage', '1', '在小剧场一起聊过怎么保持聊天的连续性。');
  const borrowed = record('mem_score', '2', '后来提到箱子里有一份琥珀色的乐谱。');
  const origin = '那天我们在小剧场聊活人感和说完就跑的问题，我还记住了箱子里有琥珀色的乐谱。';
  const detail = '琥珀色的乐谱';
  const related = '怎么又说完就跑了，我希望咱俩聊天自然一点。';
  const card = { records: [covered, borrowed], meta: { restrictedSourceRefs: [] } };
  const writeCard = () => fs.writeFileSync(paths.json, JSON.stringify(card));
  writeCard();
  let modelCalls = 0;
  const outcome = await runNarration({ memoryDir: dir, config: { minRecords: 2, minAgeMinutes: 0 }, complete: async ({ user }) => {
    modelCalls++;
    assert.match(user, /聊天的连续性/);
    assert.ok(user.includes(detail));
    return { text: JSON.stringify([{ title: '活人感、说完就跑', text: origin, covers: [covered.id] }]) };
  } });
  assert.equal(outcome.added, 1);
  const narrative = loadNarrative(dir);
  const summary = narrative.episodes[0];
  assert.deepEqual(summary.covers, [covered.id]);
  assert.deepEqual(new Set(summary.inputRefs), new Set([covered.id, covered.sourceId, borrowed.id, borrowed.sourceId]));
  const ref = 'narrative|' + narrativeSourceVersion(summary);
  const readAccess = createMemorySourceAccess(paths.json);
  const recall = createEpisodeRecall(paths);
  assert.ok(purposeSourcesAllowed([ref], readAccess()));
  assert.match(recall.inspect(key, related).text, /琥珀色的乐谱/);

  card.meta.restrictedSourceRefs.push('qq:' + key + ':999');
  writeCard();
  assert.ok(purposeSourcesAllowed([ref], readAccess()), 'an unrelated restriction must leave the version usable');
  assert.ok(recall.inspect(key, related).text.includes(detail));

  // The non-covered input aged out. Its original source ID is still revocable.
  fs.writeFileSync(paths.fullJsonl, JSON.stringify(borrowed) + '\n');
  card.records = [covered];
  card.meta.restrictedSourceRefs.push(borrowed.sourceId);
  writeCard();
  for (const platform of ['pet', 'qq']) {
    const prompt = renderMemoryCard(card, { platform, maxChars: 4200, now, narrative });
    assert.doesNotMatch(prompt, /琥珀色的乐谱/, platform + ' still contains a detail from the revoked compression input');
    assert.ok(prompt.includes(covered.text), 'the independently permitted raw record returns to the card');
  }
  assert.equal(recall.inspect(key, related).text, '', 'QQ must omit the summary even when its covers are still visible');
  assert.equal(purposeSourcesAllowed([ref], readAccess()), false, 'an already issued summary reference must be rechecked');

  card.meta.restrictedSourceRefs = [];
  writeCard();
  saveNarrative(dir, { episodes: [{ ...summary, inputRefs: [borrowed.id] }] });
  const damaged = loadNarrative(dir);
  assert.equal(damaged.episodes[0].inputRefs, null);
  assert.equal(purposeSourcesAllowed(['narrative|' + narrativeSourceVersion(damaged.episodes[0])], readAccess()), false);
  assert.equal(recall.inspect(key, related).text, '');
  assert.doesNotMatch(renderMemoryCard(card, { platform: 'pet', maxChars: 4200, now, narrative: damaged }), /琥珀色的乐谱/);
  assert.equal(modelCalls, 1);
});

test('legacy narration uses authorized source excerpts in both model inputs', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'episode-legacy-excerpt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const paths = resolveMemoryCardPaths(dir);
  const key = 'group:10001';
  const raw = '上回说好尽量有活人感，别说完就跑，让话自然接下去。';
  const alternate = '当时原话说要接住对方话里的意思。';
  const oldText = '那时我们聊活人感，还约好下周去领金钥匙。';
  const source = 'qq:' + key + ':71';
  const archived = {
    id: 'mem_original', sourceId: source, platform: 'qq', scope: 'qq', conversationKey: key,
    text: raw, botReply: '那我回头去拿那串缺少依据的钥匙。', createdAt: '2026-10-24T07:00:00Z',
    clarity: 'clear', importance: 55, tags: [],
  };
  const card = { records: [], meta: { restrictedSourceRefs: [] } };
  const writeCard = () => fs.writeFileSync(paths.json, JSON.stringify(card));
  writeCard();
  const writeArchive = (record) => fs.writeFileSync(paths.fullJsonl, JSON.stringify(record) + '\n');
  writeArchive(archived);
  const narrative = { episodes: [{ id: 'ep_old', title: '金钥匙', text: oldText, covers: [archived.id], date: '2026-10-24' }] };
  saveNarrative(dir, narrative);

  const pet = createMemoryCardPromptReader({ withSources: true });
  const recall = createEpisodeRecall(paths);
  const related = '我们怎么又说完就跑了？';
  const explicit = '还记得上回怎么说活人感的吗？';
  const initial = pet(paths, 'pet');
  assert.doesNotMatch(initial.text, /金钥匙|缺少依据/);
  assert.ok(initial.text.includes(raw), 'the only copy of the authorized original is archived');
  assert.ok(initial.sourceRefs.includes('memory|' + source));
  const retiredVersion = 'narrative|' + narrativeSourceVersion(loadNarrative(dir).episodes[0]);
  assert.ok(!initial.sourceRefs.includes(retiredVersion));
  assert.equal(purposeSourcesAllowed([retiredVersion], createMemorySourceAccess(paths.json)()), false,
    'answers that received the unverified generated text cannot recycle it');
  const implicit = recall.inspect(key, related).text;
  assert.doesNotMatch(implicit, /金钥匙|缺少依据/);
  assert.ok(implicit.includes(raw));
  const explicitText = recall.inspect(key, explicit).text;
  assert.doesNotMatch(explicitText, /金钥匙|缺少依据/);
  assert.ok(explicitText.includes(raw));
  assert.equal(recall.inspect(key, '咱俩又为什么说起去领金钥匙？').text, '', 'unverified words do not steer implicit recall');
  assert.match(renderMemoryCard({ ...card, records: [] }, { full: true, narrative }), /金钥匙/, 'the original local narrative is retained');

  writeArchive({ ...archived, text: alternate });
  const refreshed = pet(paths, 'pet');
  assert.ok(refreshed.text.includes(alternate), 'archive-only changes refresh the source view');
  assert.ok(!refreshed.text.includes(raw));
  card.meta.restrictedSourceRefs = [source];
  writeCard();
  assert.ok(!pet(paths, 'pet').text.includes(alternate));
  assert.equal(recall.inspect(key, related).text, '');
});

test('explicit recall of a source-bound episode skips a QQ reply attached by the old time rule', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'episode-old-qq-reply-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const paths = resolveMemoryCardPaths(dir), key = 'group:31';
  const row = {id:'m1',sourceId:`qq:${key}:81`,source:'qq-owner',scope:'qq',platform:'qq',conversationKey:key,
    text:'上次聊图书馆的活人感要先听一听对方真正说了什么。', botReply:'我昨天在图书馆的密室藏了一串蓝钥匙。',createdAt:'2026-01-01'};
  fs.writeFileSync(paths.json,JSON.stringify({records:[row]}));
  saveNarrative(dir,{episodes:[{id:'episode',sceneKey:key,title:'图书馆活人感',text:'聊到图书馆和活人感，说先听对方真正说了什么。',
    covers:[row.id],inputRefs:[row.sourceId,row.id],date:'2026-01-01'}]});
  const output=createEpisodeRecall(paths).inspect(key,'还记得上次图书馆聊活人感怎么说吗？').text;
  assert.match(output,/对方真正说了什么/u);
  assert.doesNotMatch(output,/密室|蓝钥匙/u);
});

test('explicit recall reads the exact authorized QQ quote outside the episode covers', t => {
  const roleDir = fs.mkdtempSync(path.join(os.tmpdir(),'episode-verified-quote-'));
  t.after(()=>fs.rmSync(roleDir,{recursive:true,force:true}));
  const dir = path.join(roleDir,'memory');
  fs.mkdirSync(dir);
  const paths = resolveMemoryCardPaths(dir), key = 'group:31', at = '2026-01-01T12:00:00.000Z';
  const source = messageId => `qq:${key}:${messageId}`;
  const row = (id, messageId, text, isSelf) => ({id,sourceId:source(messageId),source:isSelf?'qq-self':'qq-group',
    scope:'qq',platform:'qq',conversationKey:key,createdAt:at,lastSeenAt:at,isSelf,text,
    evidence:{platform:'qq',conversationKey:key,reason:isSelf?'sent-reply':'direct-address',messageId,at}});
  const cited = row('original','-81','我说读书会想先借两本馆藏，明天再投票。',false);
  const sameWords = row('unrelated','-71','我在说图书馆的另一个读书会时间。',false);
  const self = row('reply','-90','读书会名单等馆藏到齐了再定。',true);
  self.evidence.replyToMessageId = '-81';
  fs.writeFileSync(paths.fullJsonl,`${JSON.stringify(cited)}\n`);
  const writeCard = (records, excluded = []) => fs.writeFileSync(paths.json,JSON.stringify({records,
    meta:{modelExcludedSources:excluded.map(ref=>[ref])}}));
  writeCard([self,sameWords]);
  saveNarrative(dir,{episodes:[{id:'ep-reply',sceneKey:key,title:'读书会名单',text:'角色回复了读书会名单怎么定。',
    covers:[self.id],inputRefs:[self.id,self.sourceId],date:'2026-01-01'}]});
  const recall = createEpisodeRecall(paths);
  const query = '你还记得上次读书会名单怎么回的吗？';
  const get = () => recall.inspect(key,query).text;
  const wake = () => projectQqTurnMemory(roleDir,key,'1',{query,nearby:[]},null);
  let text = get();
  assert.ok(text.includes(cited.text));
  assert.ok(text.includes(self.text));
  assert.match(text,/引用上一条原话/u);
  assert.doesNotMatch(text,/另一个读书会时间/u);
  assert.match(wake(),/引用上一条原话/u);

  writeCard([self,sameWords],[cited.sourceId]);
  text = get();
  assert.ok(text.includes(self.text));
  assert.doesNotMatch(text,/馆藏，明天|引用上一条原话/u);
  assert.doesNotMatch(wake(),/馆藏，明天|引用上一条原话/u);

  writeCard([self,sameWords,{...cited,conversationKey:'group:999',text:'来自错群，同号也不可用'}]);
  assert.doesNotMatch(get(),/来自错群|馆藏，明天|引用上一条原话/u);

  writeCard([self,sameWords]);
  fs.writeFileSync(paths.fullJsonl,`${JSON.stringify({...cited,createdAt:'2026-01-01T12:00:01.000Z'})}\n`);
  assert.doesNotMatch(get(),/馆藏，明天|引用上一条原话/u);
});

test('QQ wake selects an older episode by paraphrase and rejects unrelated or out-of-scene memories', async () => {
  const dir='dsh/surfcore/memory/';
  const records=[['p','private:7'],['g','group:8'],['g2','group:9']].map(([id,conversationKey])=>({
    id, conversationKey, text: id === 'p' ? '想聊活人感，也希望别说完就跑了。' : '别的场合谈过活人感。',
  }));
  const episodes=[['正确旧事',['p']],['别群旧事',['g2']],['混合旧事',['p','g']],['缺失来源',['missing']]].map(([title,covers])=>({title,covers,text:'我们聊到活人感，希望我有自己的事情。',date:'2024-01-02'}));
  const h=await bridgeHarness({files:{
    [dir+'memory-card.json']:JSON.stringify({records}),
    [dir+'memory-card-narrative.json']:JSON.stringify({episodes}),
    [dir+'memory-card-prompt-qq.md']:'【记忆卡】\n## 我们一起经历过的\n- 旧版混合内容\n## 其他\n- 保留'
  }});
  try {
    function wake(key,text,reason){
      h.appendSocialV2Message(key,'用户',text,text,false,true,'m'+Math.random(),[],'7',[]);
      return h.buildWakePromptV2(key,reason);
    }
    const prompt=wake('private:7','怎么又说完就跑了','question');
    assert.match(prompt,/希望别说完就跑了/);
    assert.doesNotMatch(prompt,/正确旧事|别群旧事|混合旧事|缺失来源|别的场合谈过活人感/);
    assert.doesNotMatch(wake('group:8','怎么又说完就跑了','bootstrap'),/正确旧事|别群旧事|混合旧事|旧版混合内容|缺失来源/);
    assert.doesNotMatch(wake('private:7','今天吃什么','question'),/相关经历·摘要/);
  } finally {await h.close();}
});


test('new turns use the speaker target, relevant sticker metadata and the current request', async () => {
  const rows = [
    {no:12, emotion:'speechless',content:'头顶铁锅，适合背锅、被甩锅、一脸无辜的时候',keywords:['背锅','被甩锅','铁锅']},
    {no:19, emotion:'wronged',content:'投降，适合认怂、放弃抵抗',keywords:['认怂','投降','放弃抵抗']},
  ].map(r=>({...r,id:'fixture-'+r.no,resId:'fixture-'+r.no}));
  const h=await bridgeHarness({files:{'state/stickers.json':rows},config:{socialV2:{sticker:{match:{minScore:0.6,topK:2}}}}});
  try {
    const key='private:123';
    const wake = (msg,keyArg=key,media=[]) => {
      h.appendSocialV2Message(keyArg,'伙伴',msg,msg,false,false,'f'+Math.random(),media,'7',[]);
      return h.buildWakePromptV2(keyArg,'question').split('【表情匹配】')[1]?.split('（qq_send_sticker）')[0] || '';
    };
    assert.match(wake('这口锅归你了'),/#12/);
    assert.match(wake('抓包，你又偷吃了'),/#19/);
    assert.equal(wake('换个事，帮我确认集合时间'), '');
    assert.equal(wake('[图片]',key,[{kind:'image',file:'x'}]), '');
    assert.doesNotMatch(wake('抓包，你又偷吃了','group:456'),/#19/);
  } finally {await h.close();}
});

test('archived references on either side of 5 MiB retain the same permitted evidence', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'archive-threshold-'));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  const paths = {dir,json:path.join(dir,'memory-card.json'),fullJsonl:path.join(dir,'memory-card-full.jsonl')};
  fs.writeFileSync(paths.json, JSON.stringify({records:[]}));
  const sources = ['arch','sensitive','other'].map(id => ({id,text:'中文证据',conversationKey:id==='other'?'group:9':'group:7',sensitive:id==='sensitive'}));
  fs.writeFileSync(paths.fullJsonl,sources.map(r=>JSON.stringify(r)).join('\n')+'\n');
  saveNarrative(dir,{episodes:[['yes',['arch']],['hidden',['sensitive']],['mixed',['arch','other']],['lost',['absent']]].map(([id,covers])=>({id,covers,text:'记得那天',title:id}))});
  const eligible = () => readEpisodeEvidence(paths).map(row=>row.ep.id);
  assert.deepEqual(eligible(), ['yes']);
  const first = sources[0];
  const scanned = [];
  scanFullRecords(paths, row=>scanned.push(row.text), {chunkBytes:7});
  assert.deepEqual(scanned, sources.map(r=>r.text));
  fs.appendFileSync(paths.fullJsonl, (' '.repeat(4095)+'\n').repeat(1281));
  fs.appendFileSync(paths.fullJsonl, JSON.stringify(first)+'\n');
  assert.ok(fs.statSync(paths.fullJsonl).size > 5 * 1024 * 1024);
  assert.deepEqual(eligible(), ['yes']);
  // The old episode uses the archive's record ID, while the policy uses a source ID.
  const alias = {...first,id:'old-archive-id',sourceId:'current-source-id'};
  fs.appendFileSync(paths.fullJsonl,JSON.stringify(alias)+'\n');
  saveNarrative(dir,{episodes:[{id:'old',covers:[alias.id],text:'记得那天',title:'旧回忆'}]});
  assert.deepEqual(eligible(), ['old']);
  fs.writeFileSync(paths.json,JSON.stringify({records:[],meta:{restrictedSourceRefs:[alias.sourceId]}}));
  assert.deepEqual(eligible(), []);
});
