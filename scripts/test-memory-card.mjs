// 记忆卡（src/memory-card.js）的离线单测。
// 覆盖：重要度评分 / 主人锚点 / QQ inbox / B站摄取 / 清晰度衰减 / 压缩 / 容量告警 / 隐私边界。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import {
  DAY_MS, INITIAL_WINDOW_DAYS, addMemoryRecord, appendMemoryInboxEvent, applyDailyDecay,
  archiveDecayedToFull, clearFirstMeeting, compactMemoryCard, createEmptyCard, createMemoryCardPromptReader, designateFirstMeeting,
  fullMemoryCardStatus, ingestBiliEntries, ingestInboxLines, initialProbabilityForOffset, loadMemoryCard,
  maintainMemoryCard, memoryCardStatus, mergeMemories, normalizeMemoryCardConfig, readAllFullRecords,
  readInboxSince, recallFullMemory, redactForMemory, refreshInitialState, renderFullMemoryCard, renderMemoryCard,
  resolveMemoryCardPaths, saveMemoryCardOutputs, scoreMemory, shouldNotifyOwner, targetClarity,
  trimMemoryCard, safeSlice,
} from '../src/memory-card.js';
import { DEFAULT_NARRATIVE_CONFIG, loadNarrative, runNarration, saveNarrative } from '../src/memcard-narrative.js';
import { narrativeSourceVersion } from '../src/memory-narrative-source.js';
import { createMemorySourceAccess, setMemorySourceModelExcluded } from '../src/memory-source-policy.js';
import { biliPreferenceHasSources } from '../src/bili-growth-evidence.js';
import { findEffectiveMemorySources } from '../src/memory-source-index.js';
import { purposeSourcesAllowed } from '../src/purpose-engine.js';

const temps = [];
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-card-test-'));
  temps.push(dir);
  return dir;
}
after(() => {
  for (const dir of temps) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

const NOW = Date.parse('2026-10-22T12:00:00+08:00');
const CFG = normalizeMemoryCardConfig({ maxChars: 4000, injectMaxChars: { qq: 900, bili: 700 } });

test('重要度：和主人的情绪互动最重，第一次见面是永久锚点', () => {
  const first = scoreMemory({
    text: '主人第一次对wo说：以后就是一家人了，最喜欢角色',
    isOwner: true, isPrivate: true, direct: true, isFirst: true,
  });
  assert.equal(first.importance, 100);
  assert.equal(first.pinned, true);
  assert.equal(first.kind, 'first');
  assert.ok(first.reasons.some((r) => r.includes('主人')));
  assert.ok(first.reasons.some((r) => r.includes('情绪')));

  const ownerEmotion = scoreMemory({
    text: '主人说今天有点难过，想抱抱角色',
    isOwner: true, isPrivate: true, direct: true,
  });
  const ownerCasual = scoreMemory({
    text: '主人：在吗，帮我看看这个报错',
    isOwner: true, isPrivate: true, direct: true,
  });
  const groupChatter = scoreMemory({
    text: '哈哈哈这个视频好好笑',
    isOwner: false, isPrivate: false, direct: false,
  });
  assert.ok(ownerEmotion.importance > ownerCasual.importance);
  assert.ok(ownerCasual.importance > groupChatter.importance);
  assert.ok(ownerEmotion.importance >= CFG.minOwnerImportance);
});

test('QQ inbox：投递一次就入库；重复不重复占容量；第一句主人消息被钉成锚点', () => {
  const card = createEmptyCard(NOW);
  const lines = [
    JSON.stringify({ at: '2026-10-20T10:00:00+08:00', kind: 'group', sender: 'omm', senderId: '2373982492', text: '角色在吗', isOwner: false, direct: true }),
    JSON.stringify({ at: '2026-10-20T10:01:00+08:00', kind: 'private', sender: '主人', senderId: '10001', text: '角色，今天过得怎么样呀', isOwner: true, private: true, direct: true }),
    // 同一句话隔天重复：不重复占容量（同一段 2 天窗口内按文本去重）
    JSON.stringify({ at: '2026-10-21T10:01:00+08:00', kind: 'private', sender: '主人', senderId: '10001', text: '角色，今天过得怎么样呀', isOwner: true, private: true, direct: true }),
    JSON.stringify({ at: '2026-10-21T23:00:00+08:00', kind: 'private', sender: '主人', senderId: '10001', text: '晚安，角色', isOwner: true, private: true, direct: true }),
  ];
  const result = ingestInboxLines(card, lines, CFG, NOW);
  assert.equal(result.added, 3);
  const owners = card.records.filter((r) => r.tags.includes('owner'));
  assert.equal(owners.length, 2);
  const anchor = card.records.find((r) => r.pinned);
  assert.ok(anchor);
  assert.equal(anchor.kind, 'first');
  assert.equal(anchor.importance, 100);
  assert.equal(anchor.text, '角色，今天过得怎么样呀');
  // 再投一次同样的行 → inboxSeen 去重
  const again = ingestInboxLines(card, lines, CFG, NOW);
  assert.equal(again.added, 0);
});

test('B站摄取出模块，且 sourceId 去重；时政/八卦只留在本地不进提示词', () => {
  const card = createEmptyCard(NOW);
  const entries = [
    { id: 'bv:BV1aaa', type: 'video', title: '鲸鱼娘学黑话', text: '有趣', reason: 'AI 运营号自己学黑话，诚实又好笑', score: 14, favorite: false, at: '2026-10-21T20:00:00+08:00' },
    { id: 'bv:BV1bbb', type: 'dynamic', title: '午mer', text: '今天看到一条很好笑的二创', score: 12, favorite: true, at: '2026-10-22T09:00:00+08:00' },
    { id: 'bv:BV1ccc', type: 'video', title: '某国大选新闻', text: '时政', reason: '新闻', score: 3, at: '2026-10-22T08:00:00+08:00' },
  ];
  const result = ingestBiliEntries(card, entries, CFG, NOW);
  assert.equal(result.added, 3);
  assert.equal(card.records.filter((r) => r.platform === 'bili').length, 3);
  const again = ingestBiliEntries(card, entries, CFG, NOW);
  assert.equal(again.added, 0);
  const biliPrompt = renderMemoryCard(card, { config: CFG, platform: 'bili', maxChars: 2000, now: NOW });
  assert.match(biliPrompt, /鲸鱼娘学黑话/);
  assert.doesNotMatch(biliPrompt, /某国大选新闻/);
  const full = renderMemoryCard(card, { config: CFG, full: true, now: NOW + 10 * DAY_MS });
  assert.match(full, /B站（冲浪）/);
});

test('B 站入卡区分取样、复盘、旧观看证据和其他记录', () => {
  const card = createEmptyCard(NOW);
  const cases = [
    [{ title: '蓝纸折船', viewKind: 'frames', watched: true }, /分镜记录（取样待核）/u, /已取分镜|复盘|看过|在 B 站看了/u],
    [{ title: '古桥修复', viewKind: 'full', watched: true, viewEvidence:'frame-sample', viewedAt:new Date(NOW).toISOString() },
      /复盘素材（含抽帧）/u, /看过分镜|已取分镜/u],
    [{ title: '瓦片纹样', watched: true }, /B站资料记录/u, /看过|复盘/u],
    [{ title: '旧针织样', viewKind: 'full', watched: true, favorite:true }, /收藏/u, /看过|复盘/u],
    [{ title: '玻璃烛台', favorite: true, reason: '先收藏起来' }, /收藏/u, /看过|看了|视频复盘/u],
    [{ title: '竹编小篮', score: 14 }, /评分 14 分/u, /看过|看了|视频复盘/u],
    [{ title: '蓝印花布', sources: ['comment'] }, /评论记录/u, /看过|看了|视频复盘/u],
    [{ title: '贝壳图册', anecdote: '在日记里整理题材' }, /日记提及/u, /看过|看了|视频复盘/u],
    [{ title: '露台模型' }, /B站资料记录/u, /看过|看了|视频复盘/u],
  ];
  const entries = cases.map(([fields], index) => ({
    id: 'bv:BV111111111' + index, type: 'video', at: NOW, ...fields,
  }));
  assert.equal(ingestBiliEntries(card, entries, CFG, NOW).added, cases.length);
  for (const [index, [{ title }, expected, mistaken]] of cases.entries()) {
    const record = card.records.find(row => row.sourceId === entries[index].id);
    for (const text of [record.title, record.text]) {
      assert.ok(text.includes(title));
      assert.match(text, expected, title);
      assert.doesNotMatch(text, mistaken, title);
    }
  }
});

test('视频的收藏与取帧分别入档，两者继承原有的视频使用限制', () => {
  const paths=resolveMemoryCardPaths(tempDir());
  const now=Date.now();
  const bvid='BV1111111121';
  const entry={id:'bv:'+bvid,type:'video',title:'夹具青灯展',favorite:true,at:now-1000};
  const frame={platform:'bili',kind:'frames',isSelf:true,at:now,messageId:bvid,text:entry.title};
  const ingest=()=>maintainMemoryCard({paths,fullPaths:paths,config:CFG,now,
    biliEntries:[entry],inboxLines:[JSON.stringify(frame),JSON.stringify(frame)]});
  ingest();
  ingest();
  const card=loadMemoryCard(paths);
  assert.equal(card.records.filter(row=>row.source==='bili-video').length,2);
  const verified=card.records.find(row=>row.sourceId==='bili-frame:'+bvid);
  assert.equal(verified.evidence.reason,'frames');
  assert.equal(verified.recallCount,0);
  assert.match(card.records.find(row=>row.sourceId===entry.id).title,/收藏/u);
  assert.equal(readAllFullRecords(paths).filter(row=>row.evidence?.reason==='frames').length,1);
  const read=createMemoryCardPromptReader();
  for(const surface of ['qq','bili','pet']) {
    assert.match(read(paths,surface,CFG),/取过《夹具青灯展》的画面样本/u);
  }
  assert.equal(setMemorySourceModelExcluded(card,verified,true),true);
  saveMemoryCardOutputs(paths,card,CFG,now);
  for(const surface of ['qq','bili','pet']) assert.doesNotMatch(read(paths,surface,CFG),/夹具青灯展/u);
  assert.equal(findEffectiveMemorySources(paths,[verified.sourceId,entry.id]).get(entry.id),null);
  assert.equal(findEffectiveMemorySources(paths,[verified.sourceId,entry.id]).get(verified.sourceId),null);
  assert.equal(setMemorySourceModelExcluded(card,card.records.find(row=>row.sourceId===entry.id),false),true);
  saveMemoryCardOutputs(paths,card,CFG,now);
  assert.match(read(paths,'pet',CFG),/画面样本/u);
});

test('只找回仍有普通视频记忆的旧取帧回执，保持早期证据、限制和本机原档', () => {
  const paths=resolveMemoryCardPaths(tempDir());
  const card=createEmptyCard(NOW);
  const kept='BV1111111122',forgotten='BV1111111123';
  const generic={id:'bv:'+kept,type:'video',title:'夹具待查建筑',favorite:true,at:NOW-1000};
  ingestBiliEntries(card,[generic],CFG,NOW);
  card.meta.restrictedSourceRefs=[generic.id];
  saveMemoryCardOutputs(paths,card,CFG,NOW);
  const events=path.join(paths.dir,'events');
  fs.mkdirSync(events);
  const raw=[kept,forgotten].map(messageId=>JSON.stringify({id:'bili::'+messageId,sourceId:'bv:'+messageId,
    platform:'bili',isSelf:true,role:'ai',kind:'ai',reason:'frames',audience:'any',
    messageId,text:messageId===kept?'夹具待查建筑':'旧的冷门建筑',at:NOW-2000})).join('\n')+'\n';
  const file=path.join(events,'2026-10.jsonl');
  fs.writeFileSync(file,raw);
  // An already indexed old receipt is not appended again when a later capture arrives.
  fs.mkdirSync(path.join(events,'index'));
  fs.writeFileSync(path.join(events,'index','ids.txt'),[kept,forgotten].map(id=>'bili::'+id).join('\n')+'\n');
  const later={platform:'bili',kind:'frames',isSelf:true,messageId:kept,text:'新的夹具拍摄',at:NOW};
  maintainMemoryCard({paths,fullPaths:paths,config:CFG,now:NOW,inboxLines:[JSON.stringify(later)]});
  const migrated=loadMemoryCard(paths);
  const proof=migrated.records.find(row=>row.sourceId==='bili-frame:'+kept);
  assert.equal(proof.evidence.at,new Date(NOW-2000).toISOString(),'the older receipt precedes any later observation');
  assert.ok(!migrated.records.some(row=>row.sourceId==='bili-frame:'+forgotten));
  assert.equal(fs.readFileSync(file,'utf8'),raw);
  assert.doesNotMatch(createMemoryCardPromptReader()(paths,'bili',CFG),/夹具待查建筑/u);
  maintainMemoryCard({paths,fullPaths:paths,config:CFG,now:NOW});
  assert.equal(readAllFullRecords(paths).filter(row=>row.sourceId===proof.sourceId).length,1);
});

test('既有审批可继续使用原来的真实取帧编号，普通视频索引不能替代它', () => {
  const scope={scope:'bili',platform:'bili',conversationKey:'bili',isSelf:true,audience:'any'};
  const videos=['BV1111111124','BV1111111125'];
  const sources=videos.flatMap((bvid,index)=>[
    {...scope,source:'bili-video',sourceId:(index?'bili-frame:':'bv:')+bvid,
      evidence:{reason:'frames',messageId:bvid,at:new Date(NOW-1000).toISOString()}},
    {...scope,source:'bili-thought',sourceId:'whale-thought:'+index,text:'我喜欢看纪录片。',
      evidence:{reason:'shared-thought',messageId:bvid,at:new Date(NOW).toISOString()}},
  ]);
  const habit='选片时可以自然提起自己喜欢看纪录片。';
  assert.equal(biliPreferenceHasSources(habit,sources),true);
  assert.equal(biliPreferenceHasSources(habit,[{...sources[0],evidence:null},...sources.slice(1)]),false);
});

test('已有取帧全量档时，旧撞号修复不把已退出日常的取帧重新加入', () => {
  const paths=resolveMemoryCardPaths(tempDir());
  const card=createEmptyCard(NOW);
  const bvid='BV1111111126', sourceId='bv:'+bvid;
  addMemoryRecord(card,{source:'bili-video',sourceId,scope:'bili',platform:'bili',isSelf:true,conversationKey:'bili',
    evidence:{platform:'bili',conversationKey:'bili',reason:'frames',messageId:bvid,at:new Date(NOW-1000).toISOString()},
    text:'取过厂房的画面样本。',createdAt:NOW-1000},CFG,NOW);
  assert.equal(archiveDecayedToFull(paths,card,CFG,NOW),1);
  card.records=[];
  ingestBiliEntries(card,[{id:sourceId,type:'video',title:'待回访的厂房',favorite:true,at:NOW}],CFG,NOW);
  saveMemoryCardOutputs(paths,card,CFG,NOW);
  const events=path.join(paths.dir,'events');
  fs.mkdirSync(events);
  fs.writeFileSync(path.join(events,'2026-10.jsonl'),JSON.stringify({id:'bili::'+bvid,sourceId,
    platform:'bili',isSelf:true,reason:'frames',messageId:bvid,text:'厂房',at:NOW-1000})+'\n');
  maintainMemoryCard({paths,fullPaths:paths,config:CFG,now:NOW});
  assert.ok(!loadMemoryCard(paths).records.some(row=>row.evidence?.reason==='frames'));
  assert.equal(readAllFullRecords(paths).filter(row=>row.evidence?.reason==='frames').length,1);
});

test('维护时按同源索引修正旧 B 站生成标签并保留原记录和正文细节', () => {
  const paths = resolveMemoryCardPaths(tempDir());
  const card = createEmptyCard(NOW);
  const sourceId = 'bv:BV1111111120';
  const original = addMemoryRecord(card, {
    source: 'bili-video', sourceId, scope: 'bili', platform: 'bili', title: '看过《油纸灯罩》',
    text: '在 B 站看了《油纸灯罩》：记下了封面有四条花纹。', createdAt: NOW,
  }, CFG, NOW).record;
  original.recallCount = 3;
  card.meta.sourceSeen = [sourceId];
  saveMemoryCardOutputs(paths, card, CFG, NOW);
  maintainMemoryCard({ paths, config: CFG, now: NOW });

  const biliEntries = [{ id: sourceId, type: 'video', title: '灯罩的新标题', favorite: true }];
  const first = maintainMemoryCard({ paths, config: CFG, now: NOW, biliEntries });
  assert.equal(first.bili, 0, '只纠正同源标签，不重计一次摄取');
  assert.equal(first.changed, true);
  const updated = loadMemoryCard(paths).records;
  assert.equal(updated.length, 1);
  assert.equal(updated[0].id, original.id);
  assert.equal(updated[0].recallCount, 3);
  assert.match(updated[0].title, /收藏.*油纸灯罩/u);
  assert.match(updated[0].text, /收藏.*油纸灯罩.*封面有四条花纹/u);
  assert.doesNotMatch(updated[0].text, /在 B 站看了|灯罩的新标题/u);
  assert.equal(maintainMemoryCard({ paths, config: CFG, now: NOW, biliEntries }).changed, false);
});

test('旧复盘卡按凭据显示，桌宠和全量档不会拿到未证实的原标签', () => {
  const paths = resolveMemoryCardPaths(tempDir());
  const now = Date.now();
  const card = createEmptyCard(now);
  const sourceId = 'bv:BV1111111123';
  const record = addMemoryRecord(card, {
    source:'bili-video', sourceId, scope:'bili', platform:'bili',
    title:'【视频复盘、收藏】《试验灯塔》', text:'【视频复盘、收藏】《试验灯塔》：封面是蓝色。', createdAt:now,
  }, CFG, now).record;
  card.meta.sourceSeen = [sourceId];
  saveMemoryCardOutputs(paths, card, CFG, now);
  const oldFrame = {...record,id:'old-frame',sourceId:'bv:BV1111111124',
    title:'【看过分镜】《试验场景》',text:'【看过分镜】《试验场景》'};
  fs.writeFileSync(paths.fullJsonl, [record,oldFrame].map(row=>JSON.stringify(row)).join('\n')+'\n');
  const readPrompt = createMemoryCardPromptReader();
  const before = readPrompt(paths, 'pet', {...CFG, injectMaxChars:{pet:1500}});
  assert.match(before, /【收藏】《试验灯塔》/u);
  assert.doesNotMatch(before, /视频复盘/u);
  const [archived,archivedFrame] = readAllFullRecords(paths);
  assert.equal(archived.id, record.id);
  assert.equal(archived.text,'【收藏】《试验灯塔》：封面是蓝色。');
  assert.equal(archivedFrame.text,'【存档分镜记录】《试验场景》');
  const updated = maintainMemoryCard({paths, now, config:CFG, biliEntries:[
    {id:sourceId, title:'试验灯塔', viewKind:'full', viewEvidence:'frame-sample', viewedAt:new Date(now).toISOString(), favorite:true},
  ]});
  assert.equal(updated.bili,0);
  assert.equal(loadMemoryCard(paths).records[0].id,record.id);
  assert.match(readPrompt(paths, 'pet', {...CFG, injectMaxChars:{pet:1500}}), /存档复盘素材（索引标注抽帧）、收藏/u);
});

test('legacy prompt exports keep their text without telling the role to read all sources in the first person', () => {
  const paths=resolveMemoryCardPaths(tempDir());
  const legacy='历史例句仍应可读。\n\n（这些是你自己经历过的事，用「我」来读——「我回」后面那句话就是你自己当时说的；和主人的记忆最重要。）';
  fs.writeFileSync(paths.promptQq,legacy);
  const oldBili='旧公开资料保留。\n\n（这些只是你自己的公开经历；不要在 B 站公开提到 QQ 群、QQ 号或群昵称。）';
  fs.writeFileSync(paths.promptBili,oldBili);
  const read=createMemoryCardPromptReader();
  for (const platform of ['qq','pet','bili']) {
    const text=read(paths,platform);
    assert.match(text,/按每条来源区分原话、资料和实际动作/u);
    assert.doesNotMatch(text,/这些(?:只是|是)你自己的?(?:经历过的事|公开经历)/u);
    assert.match(text,platform==='bili'?/旧公开资料保留|QQ 群、QQ 号和群昵称/u:/历史例句仍应可读/u);
  }
  assert.equal(fs.readFileSync(paths.promptQq,'utf8'),legacy);
  assert.equal(fs.readFileSync(paths.promptBili,'utf8'),oldBili);
});

test('隐私：QQ 私事默认不进 B站 提示词；密钥/手机号在入库前被隐藏', () => {
  const card = createEmptyCard(NOW);
  ingestInboxLines(card, [
    JSON.stringify({
      at: '2026-10-22T10:00:00+08:00', kind: 'private', sender: '主人', senderId: '10001',
      text: '这个 token=sk-abcdefghijklmnop 和手机 13800138000 别发出去；今天想你了', isOwner: true, private: true, direct: true,
    }),
  ], CFG, NOW);
  const owner = card.records.find((r) => r.tags.includes('owner'));
  assert.ok(owner);
  assert.doesNotMatch(owner.text, /sk-abcdefghijklmnop/);
  assert.doesNotMatch(owner.text, /13800138000/);
  assert.match(owner.text, /\[已隐藏\]|\[手机号已隐藏\]/);
  const biliPrompt = renderMemoryCard(card, { config: CFG, platform: 'bili', maxChars: 2000, now: NOW });
  assert.doesNotMatch(biliPrompt, /今天想你了/);
  const qqPrompt = renderMemoryCard(card, { config: CFG, platform: 'qq', maxChars: 2000, now: NOW });
  assert.match(qqPrompt, /今天想你了/);
});

test('最近 QQ 原话只在可见时进入各端提示，受限原话仍可在本地检查', () => {
  const card = createEmptyCard(NOW);
  const config = normalizeMemoryCardConfig({ includeQqInBili: true });
  const conversationKey = 'group:20001';
  const visible = '周六的电影票已经买好了';
  const sensitive = '从老书柜里找出一封旧信';
  const localOnly = '这一页手稿留在桌面上';
  for (const [index, fields] of [
    { text: visible },
    { text: sensitive, sensitive: true },
    { text: localOnly, localOnly: true },
  ].entries()) {
    const added = addMemoryRecord(card, {
      source: 'qq-group', sourceId: `qq:${conversationKey}:${index + 1}`, conversationKey,
      direct: true, createdAt: NOW - (index + 1) * 60_000, ...fields,
    }, config, NOW);
    assert.equal(added.added, true);
  }

  const { promptQq, promptPet, promptBili, full } = saveMemoryCardOutputs(resolveMemoryCardPaths(tempDir()), card, config, NOW);
  for (const [platform, prompt] of [['qq', promptQq], ['pet', promptPet], ['bili', promptBili]]) {
    assert.ok(prompt.includes(visible), `${platform} 应保留可见原话`);
    if (platform !== 'bili') assert.match(prompt, /## 今天聊过的/);
    assert.deepEqual([sensitive, localOnly].filter(text => prompt.includes(text)), [], `${platform} 提示不应包含受限原话`);
  }
  assert.ok(full.includes(sensitive), '本地完整视图应保留敏感原话');
  assert.ok(full.includes(localOnly), '本地完整视图应保留本地专用原话');
});

test('可核摘要引到受限来源时从 QQ 和桌宠提示剔除，其余可见原话仍可单独出现', () => {
  const card = createEmptyCard(NOW);
  const conversationKey = 'group:20001';
  const restrictedSource = `qq:${conversationKey}:11`;
  card.meta.restrictedSourceRefs = [restrictedSource];
  const addLine = (sourceId, text) => addMemoryRecord(card, {
    source: 'qq-group', sourceId, conversationKey, direct: true, createdAt: NOW - 60_000, text,
  }, CFG, NOW).record;
  const hidden = addLine(restrictedSource, '这条带着受限来源编号的原话曾经重新入卡');
  const visible = addLine(`qq:${conversationKey}:12`, '周五散场以后约好一起走到地铁口');
  const blockedEpisode = '这段旧摘要混入了后来受限的来源';
  const archivedEpisode = '这是原始记录自然归档后的另一段回忆';
  const narrative = { episodes: [
    { id: 'ep-restricted', date: '2026-10-21', conv: '群里', text: blockedEpisode,
      covers: [restrictedSource, visible.id], inputRefs: [restrictedSource, visible.id] },
    { id: 'ep-archived', date: '2026-10-20', conv: '群里', text: archivedEpisode,
      covers: ['mem_archived'], inputRefs: ['mem_archived'] },
  ] };

  for (const platform of ['qq', 'pet']) {
    const prompt = renderMemoryCard(card, { platform, config: CFG, now: NOW, narrative });
    assert.deepEqual([blockedEpisode, hidden.text].filter(text => prompt.includes(text)), [], `${platform} 不应带入受限来源或其摘要`);
    assert.ok(prompt.includes(visible.text), `${platform} 应恢复混合摘要里的可见原话`);
    assert.ok(prompt.includes(archivedEpisode), `${platform} 应保留自然归档后的普通摘要`);
  }
});

test('遗忘：不重要的一天降一档，最后彻底忘掉；主人重要记忆和锚点不动', () => {
  const card = createEmptyCard(NOW - 90 * DAY_MS);
  const oldUnimportant = addMemoryRecord(card, {
    source: 'bili-video', sourceId: 'bili:old', text: '看过一个很普通的视频，没什么特别的',
    title: '很普通的视频', score: 2, scope: 'bili', platform: 'bili',
    createdAt: NOW - 80 * DAY_MS, lastSeenAt: NOW - 80 * DAY_MS,
  }, CFG, NOW - 80 * DAY_MS).record;
  const oldImportant = addMemoryRecord(card, {
    source: 'qq-owner', data: '', text: '主人：不管以后怎么样，我都会陪着你，别难过',
    isOwner: true, isPrivate: true, direct: true,
    createdAt: NOW - 80 * DAY_MS, lastSeenAt: NOW - 80 * DAY_MS,
  }, CFG, NOW - 80 * DAY_MS).record;
  const anchor = addMemoryRecord(card, {
    source: 'qq-owner', text: '最早的一句话', isOwner: true, isPrivate: true, direct: true, isFirst: true,
    createdAt: NOW - 100 * DAY_MS, lastSeenAt: NOW - 100 * DAY_MS,
  }, CFG, NOW - 100 * DAY_MS).record;
  assert.ok(oldUnimportant && oldImportant && anchor);
  // 逐日推进 12 天（每次 force 都算一天）
  for (let i = 0; i < 12; i += 1) {
    applyDailyDecay(card, CFG, NOW + i * DAY_MS, { force: true });
  }
  assert.equal(card.records.some((r) => r.id === anchor.id), true);
  assert.equal(card.records.find((r) => r.id === anchor.id).clarity, 'vivid');
  const ownerNow = card.records.find((r) => r.id === oldImportant.id);
  assert.ok(ownerNow);
  assert.ok(['vivid', 'clear'].includes(ownerNow.clarity), `主人重要记忆不应模糊，实际 ${ownerNow.clarity}`);
  const unimportantNow = card.records.find((r) => r.id === oldUnimportant.id);
  assert.equal(unimportantNow, undefined, '80 天前的不重要记忆最终应该被忘掉');
  assert.ok(card.stats.forgotten >= 1);
});

test('清晰度目标：最近的事至少清楚；pinned 永远清晰', () => {
  const recent = { pinned: false, importance: 5, createdAt: new Date(NOW - 1 * DAY_MS).toISOString(), lastSeenAt: new Date(NOW - 1 * DAY_MS).toISOString(), recallCount: 0, tags: [], clarity: 'clear' };
  assert.equal(targetClarity(recent, CFG, NOW), 'clear');
  const pinned = { ...recent, pinned: true, importance: 1 };
  assert.equal(targetClarity(pinned, CFG, NOW), 'vivid');
});

test('压缩：容量回到目标内，且不会动置顶 / 主人重要记忆', () => {
  const card = createEmptyCard(NOW);
  for (let i = 0; i < 90; i += 1) {
    addMemoryRecord(card, {
      source: 'bili-video', sourceId: `bili:${i}`, text: `第 ${i} 个普通视频，记录一点没什么重要的内容，只是为了把容量撑大一点。`,
      title: `普通视频 ${i}`, score: 1, scope: 'bili', platform: 'bili',
      createdAt: NOW - (i + 1) * DAY_MS, lastSeenAt: NOW - (i + 1) * DAY_MS,
    }, CFG, NOW);
  }
  const anchor = addMemoryRecord(card, {
    source: 'qq-owner', text: '最早和主人说话，这件事永远记得', isOwner: true, isPrivate: true, direct: true, isFirst: true,
    createdAt: NOW - 100 * DAY_MS,
  }, CFG, NOW).record;
  const ownerImportant = addMemoryRecord(card, {
    source: 'qq-owner', text: '主人说最喜欢角色了，抱抱', isOwner: true, isPrivate: true, direct: true,
    createdAt: NOW - 90 * DAY_MS,
  }, CFG, NOW).record;
  const before = renderMemoryCard(card, { config: CFG, full: true, now: NOW }).length;
  assert.ok(before > CFG.maxChars, `前置条件：压缩前应超容量，实际 ${before}`);
  const steps = compactMemoryCard(card, CFG, { targetRatio: 0.8, now: NOW });
  assert.ok(steps > 0);
  const afterChars = renderMemoryCard(card, { config: CFG, full: true, now: NOW }).length;
  assert.ok(afterChars < before);
  assert.ok(card.records.some((r) => r.id === anchor.id && r.pinned && r.clarity === 'vivid'));
  const owner = card.records.find((r) => r.id === ownerImportant.id);
  assert.ok(owner, '主人重要记忆不能被压缩删掉');
  assert.ok(owner.importance >= CFG.minOwnerImportance);
});

test('容量告警：80 / 90 / 100% 三档 + 通知节流', () => {
  const card = createEmptyCard(NOW);
  for (let i = 0; i < 40; i += 1) {
    addMemoryRecord(card, {
      source: 'bili-video', sourceId: `cap:${i}`,
      text: `用来测容量的记忆 ${i}：这是一段长度中等的文字，让它占掉一部分容量，重复多次后就能跨过阈值。`,
      title: `容量测试 ${i}`, score: 1, scope: 'bili', platform: 'bili',
      createdAt: NOW - i * 60_000, lastSeenAt: NOW - i * 60_000,
    }, normalizeMemoryCardConfig({ maxChars: 3000 }), NOW);
  }
  const small = normalizeMemoryCardConfig({ maxChars: 3000 });
  const status = memoryCardStatus(card, small, NOW);
  assert.ok(status.percent >= 80, `实际 ${status.percent}%`);
  assert.ok(status.level >= 1);
  assert.equal(shouldNotifyOwner({ alerts: { lastNotified: {} } }, 1, NOW), true);
  assert.equal(shouldNotifyOwner({ alerts: { lastNotified: { 1: NOW - 60_000 } } }, 1, NOW), false);
});

test('渲染：QQ / B站 注入块都不超过各自 maxChars，且带“记忆卡”标识', () => {
  const card = createEmptyCard(NOW);
  for (let i = 0; i < 30; i += 1) {
    addMemoryRecord(card, {
      source: 'qq-owner', text: `主人和角色的第 ${i} 次聊天，说了一些很长很长的话，用来测试提示词裁剪是否生效。`,
      isOwner: true, isPrivate: true, direct: true,
      createdAt: NOW - i * DAY_MS, lastSeenAt: NOW - i * DAY_MS,
    }, CFG, NOW);
  }
  for (const platform of ['qq', 'bili']) {
    const max = platform === 'qq' ? 900 : 700;
    const text = renderMemoryCard(card, { config: CFG, platform, maxChars: max, now: NOW });
    assert.ok(text.length <= max, `${platform} 注入 ${text.length} > ${max}`);
  }
  assert.match(renderMemoryCard(card, { config: CFG, platform: 'qq', maxChars: 900, now: NOW }), /记忆卡/);
});

test('脱敏：共享 scope 隐藏 5-12 位数字，QQ scope 保留；链接/长串被去掉', () => {
  const qq = redactForMemory('QQ 10001 在群里说 https://example.com/x token=abcdef123456', { scope: 'qq' });
  assert.match(qq, /10001/);
  assert.doesNotMatch(qq, /https:\/\//);
  const shared = redactForMemory('QQ 10001 和 mid 20003', { scope: 'shared' });
  assert.doesNotMatch(shared, /10001|20003/);
});

test('inbox 文件：只追加脱敏后的 JSON 行', () => {
  const dir = tempDir();
  const paths = resolveMemoryCardPaths(dir);
  appendMemoryInboxEvent(paths, {
    at: NOW, kind: 'private', sender: '主人', senderId: '10001', isOwner: true, private: true,
    text: '密码是 hunter2，手机 13800138000', direct: true,
  });
  const lines = fs.readFileSync(paths.inbox, 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  const item = JSON.parse(lines[0]);
  assert.equal(item.isOwner, true);
  assert.doesNotMatch(item.text, /hunter2|13800138000/);
});

test('维护：写 4 份文件；第二次维护幂等（不重复摄取）', () => {
  const dir = tempDir();
  const paths = resolveMemoryCardPaths(dir);
  const inboxLines = [JSON.stringify({ at: '2026-10-22T10:00:00+08:00', kind: 'private', sender: '主人', text: '今天也最喜欢角色了', isOwner: true, private: true, direct: true })];
  const biliEntries = [{ id: 'bv:keep', type: 'video', title: '一个视频', reason: '很好看', score: 15, at: '2026-10-21T20:00:00+08:00' }];
  const first = maintainMemoryCard({ paths, config: CFG, inboxLines, biliEntries, now: NOW });
  assert.equal(first.qq, 1);
  assert.equal(first.bili, 1);
  for (const file of [paths.json, paths.markdown, paths.promptQq, paths.promptBili]) {
    assert.equal(fs.existsSync(file), true, `缺少 ${file}`);
  }
  assert.ok(loadMemoryCard(paths));
  const second = maintainMemoryCard({ paths, config: CFG, inboxLines, biliEntries, now: NOW + 60_000 });
  assert.equal(second.qq, 0);
  assert.equal(second.bili, 0);
});

test('部分导出失败后，空闲维护从已提交的主卡及全量档补写', t => {
  for (const name of ['promptBili', 'fullMarkdown']) {
    const paths = resolveMemoryCardPaths(tempDir());
    const run = now => {
      const inbox = readInboxSince(paths, loadMemoryCard(paths)?.meta.inboxCursor);
      return maintainMemoryCard({ paths, fullPaths: paths, config: CFG, now,
        inboxLines: inbox.lines, inboxCursor: inbox.nextCursor });
    };
    run(NOW);
    const priorOutput = fs.readFileSync(paths[name], 'utf8');
    assert.ok(appendMemoryInboxEvent(paths, { platform: 'bili', kind: 'frames', isSelf: true,
      messageId: 'BV1f4411M7QC', at: NOW + 1000, text: '公开作品里看到了新做的纸桥实验' }));
    assert.ok(appendMemoryInboxEvent(paths, { platform: 'qq', kind: 'private', isOwner: true, direct: true,
      messageId: 'private-1', at: NOW + 1000, text: '主人私下约好了周末一起收拾旧书' }));
    const rename = fs.renameSync;
    const fault = t.mock.method(fs, 'renameSync', (from, to) => {
      if (to === paths[name]) throw Error('injected export interruption');
      return rename(from, to);
    });
    try { assert.throws(() => run(NOW + 1000), /injected export interruption/); }
    finally { fault.mock.restore(); }

    const committed = fs.readFileSync(paths.json, 'utf8');
    const archive = fs.readFileSync(paths.fullJsonl, 'utf8');
    const cursor = loadMemoryCard(paths).meta.inboxCursor;
    assert.equal(readInboxSince(paths, cursor).lines.length, 0);
    assert.equal(fs.readFileSync(paths[name], 'utf8'), priorOutput);
    const retry = run(NOW + 2000);
    assert.equal(retry.changed, false);
    assert.equal(retry.full.added, 0);
    assert.notEqual(retry.noop, true, name);
    assert.match(fs.readFileSync(paths[name], 'utf8'), /纸桥实验/);
    assert.doesNotMatch(fs.readFileSync(paths.promptBili, 'utf8'), /收拾旧书/);
    assert.equal(fs.readFileSync(paths.json, 'utf8'), committed);
    assert.equal(fs.readFileSync(paths.fullJsonl, 'utf8'), archive);
    assert.equal(run(NOW + 3000).noop, true);
  }
});

test('安静维护各自补齐缺失的 B 站提示和全量 Markdown', () => {
  const paths = resolveMemoryCardPaths(tempDir());
  const run = now => maintainMemoryCard({ paths, fullPaths: paths, config: CFG, now });
  run(NOW);
  for (const name of ['promptBili', 'fullMarkdown']) {
    const otherGroup = name === 'promptBili' ? paths.fullMarkdown : paths.promptQq;
    fs.utimesSync(otherGroup, new Date(NOW), new Date(NOW));
    const previousMtime = fs.statSync(otherGroup).mtimeMs;
    fs.renameSync(paths[name], `${paths[name]}.hold`);
    assert.notEqual(run(NOW + 1000).noop, true, name);
    assert.ok(fs.existsSync(paths[name]), name);
    assert.equal(fs.statSync(otherGroup).mtimeMs, previousMtime, '只补当前缺失的导出组');
    assert.equal(run(NOW + 2000).noop, true);
  }
});

test('旧目录可以回读提示，启用主卡并完成导出后缺卡不回读旧提示', () => {
  const paths = resolveMemoryCardPaths(tempDir());
  fs.writeFileSync(paths.promptBili, '旧布局的公开提示');
  assert.equal(createMemoryCardPromptReader()(paths, 'bili', CFG), '旧布局的公开提示');

  maintainMemoryCard({ paths, config: CFG, now: NOW });
  fs.renameSync(paths.json, `${paths.json}.hold`);
  fs.writeFileSync(paths.promptBili, '之前导出的公开提示');
  assert.equal(createMemoryCardPromptReader()(paths, 'bili', CFG), '');
});

test('桌宠投影按实际行收集来源，保留叙事所覆盖的记录和原消息编号', () => {
  const paths = resolveMemoryCardPaths(tempDir());
  const card = createEmptyCard(NOW);
  const add = (sourceId, text, options = {}) => addMemoryRecord(card, {
    source: 'qq-group', platform: 'qq', scope: 'shared', createdAt: NOW,
    sourceId, pinned: true, text, ...options,
  }, CFG, NOW).record;
  const anchor = add('qq:group:20001:10', '木制地球仪放在新书柜');
  const covered = add('qq:group:20001:11', '从展厅带回来了一张星图');
  const foreign = add('qq:private:20003:12', '另一个私聊收件人安排的行程', { private: true, conversationKey: 'private:20003' });
  const narrative = { episodes: [
    { id: 'ep-covered', date: '2026-10-21', text: '回程一起收好了星图', covers: [covered.id, 'mem_archived_chart'],
      inputRefs: [covered.id, covered.sourceId, 'mem_archived_chart'] },
  ] };
  saveNarrative(paths.dir, narrative);
  saveMemoryCardOutputs(paths, card, CFG, NOW);
  const readView = createMemoryCardPromptReader({ withSources: true });
  const plain = createMemoryCardPromptReader();
  const all = readView(paths, 'pet', CFG);
  const sourceOfSummary = 'narrative|' + narrativeSourceVersion(loadNarrative(paths.dir).episodes[0]);
  assert.equal(all.text, plain(paths, 'pet', CFG));
  assert.match(all.text, /回程一起收好了星图/);
  assert.doesNotMatch(all.text, /从展厅带回来了一张星图/);
  assert.deepEqual(new Set(all.sourceRefs), new Set([sourceOfSummary, ...[
    anchor.id, anchor.sourceId, covered.id, covered.sourceId, 'mem_archived_chart', foreign.id, foreign.sourceId,
  ].map(id => 'memory|' + id)]));

  const ownerOptions = { ownerKey: 'private:20001' };
  const owner = readView(paths, 'pet', CFG, ownerOptions);
  assert.doesNotMatch(owner.text, /另一个私聊收件人/);
  assert.ok(!owner.sourceRefs.includes('memory|' + foreign.id));
  card.meta.restrictedSourceRefs = [covered.sourceId];
  fs.writeFileSync(paths.json, JSON.stringify(card));
  const restricted = readView(paths, 'pet', CFG, ownerOptions);
  assert.doesNotMatch(restricted.text, /回程一起收好了星图/);
  assert.deepEqual(new Set(restricted.sourceRefs), new Set(['memory|' + anchor.sourceId, 'memory|' + anchor.id]));

  const readAccess = createMemorySourceAccess(paths.json);
  const anchorSource = 'memory|' + anchor.id;
  assert.equal(purposeSourcesAllowed([sourceOfSummary], readAccess()), false);
  card.meta.restrictedSourceRefs = [];
  fs.writeFileSync(paths.json, JSON.stringify(card));
  assert.ok(purposeSourcesAllowed([sourceOfSummary, anchorSource], readAccess()));
  fs.writeFileSync(paths.narrative, '{');
  assert.equal(purposeSourcesAllowed([sourceOfSummary], readAccess()), false);
  assert.ok(purposeSourcesAllowed([anchorSource], readAccess()));
});

test('桌宠投影的段落裁剪与硬截断均只保留进入请求的行来源', () => {
  const paths = resolveMemoryCardPaths(tempDir());
  const card = createEmptyCard(NOW);
  const rows = ['木梯和铜铃', '青砖和算盘', '皮箱和口琴'].map((text, index) => addMemoryRecord(card, {
    platform: 'qq', scope: 'shared', sourceId: 'qq:group:20001:' + index, source: 'qq-group',
    text: text.repeat(39), pinned: true, createdAt: NOW, importance: 99 - index,
  }, CFG, NOW).record);
  const narrative = { episodes: [
    { id: 'ep-over-budget', date: '2026-10-21', text: '湖边的回忆太长。'.repeat(26), covers: ['mem_long_episode'] },
  ] };
  saveNarrative(paths.dir, narrative);
  saveMemoryCardOutputs(paths, card, CFG, NOW);
  const readView = createMemoryCardPromptReader({ withSources: true });
  const projection = readView(paths, 'pet', { ...CFG, injectMaxChars: { pet: 400 } });
  assert.equal(projection.text.length, 400);
  assert.match(projection.text, /木梯和铜铃/);
  assert.doesNotMatch(projection.text, /皮箱和口琴|湖边的回忆/);
  assert.ok(projection.sourceRefs.every(ref => !ref.startsWith('narrative|') && ref !== 'memory|mem_long_episode'));
  assert.ok(projection.sourceRefs.includes('memory|' + rows[0].id));
  assert.ok(!projection.sourceRefs.includes('memory|' + rows[2].id));
  const fullText = readView(paths, 'pet', CFG).text;
  const secondLine = fullText.split('\n').find(line => line.includes('青砖和算盘'));
  assert.ok(secondLine);
  assert.equal(projection.sourceRefs.includes('memory|' + rows[1].id), fullText.indexOf(secondLine) < 399);
});

test('补跑：DSH 关了几天后，一次整理能按错过天数连续降档', () => {
  const card = createEmptyCard(NOW - 30 * DAY_MS);
  const record = addMemoryRecord(card, {
    source: 'bili-video', sourceId: 'bili:catchup', text: '一条不太重要的旧视频记录，用来测试补跑',
    title: '旧视频', score: 1, scope: 'bili', platform: 'bili',
    createdAt: NOW - 20 * DAY_MS, lastSeenAt: NOW - 20 * DAY_MS,
  }, CFG, NOW - 20 * DAY_MS).record;
  assert.ok(record);
  const before = record.clarity;
  applyDailyDecay(card, CFG, NOW, { force: true, steps: 4 });
  const after = card.records.find((item) => item.id === record.id);
  assert.ok(!after || ['fuzzy', 'trace'].includes(after.clarity), `补跑后应明显变模糊，实际 ${after?.clarity ?? '已遗忘'}（之前 ${before}）`);
});

test('全量卡：衰减卡遗忘后，JSONL 仍保留完整正文且永远清晰', () => {
  const dir = tempDir();
  const paths = resolveMemoryCardPaths(dir);
  const card = createEmptyCard(NOW - 30 * DAY_MS);
  const old = addMemoryRecord(card, {
    source: 'bili-video', sourceId: 'full:old', text: '这条记忆会被衰减卡忘掉，但全量卡必须保留：和老群友一起看过的冷门视频。',
    title: '冷门视频', score: 1, scope: 'bili', platform: 'bili',
    createdAt: NOW - 70 * DAY_MS, lastSeenAt: NOW - 70 * DAY_MS,
  }, CFG, NOW).record;
  assert.equal(archiveDecayedToFull(paths, card, CFG, NOW), 1);
  let fullRecords = readAllFullRecords(paths);
  assert.equal(fullRecords.length, 1);
  assert.equal(fullRecords[0].clarity, 'vivid');
  // 反复衰减直到衰减卡忘掉这条
  for (let i = 0; i < 10; i += 1) applyDailyDecay(card, CFG, NOW + i * DAY_MS, { force: true, steps: 1 });
  assert.equal(card.records.find((r) => r.id === old.id), undefined, '衰减卡应最终遗忘');
  fullRecords = readAllFullRecords(paths);
  assert.equal(fullRecords.find((r) => r.id === old.id)?.text.includes('冷门视频'), true);
  const fullText = renderFullMemoryCard(fullRecords, { now: NOW });
  assert.match(fullText, /冷门视频/);
  assert.match(fullText, /全量存档/);
  // 衰减卡的提示词不能再出现已忘内容
  assert.doesNotMatch(renderMemoryCard(card, { config: CFG, platform: 'qq', maxChars: 2000, now: NOW }), /冷门视频/);
  // 全量卡没有 prompt 注入文件
  assert.equal(Object.prototype.hasOwnProperty.call(paths, 'promptFull'), false);
});

test('全量记忆的部分落盘和主卡提交失败都可跨三端重试', t => {
  for (const failure of ['card', 'stats', 'partial-archive']) {
    const paths = resolveMemoryCardPaths(tempDir());
    const run = (now = NOW) => {
      const inbox = readInboxSince(paths, loadMemoryCard(paths)?.meta.inboxCursor);
      return maintainMemoryCard({paths, fullPaths:paths, config:CFG, inboxLines:inbox.lines, inboxCursor:inbox.nextCursor, now});
    };
    run();
    for (const event of [
      {platform:'qq', kind:'private', messageId:'qq-1', isOwner:true, direct:true, conversationKey:'private:112233',
        text:'主人第一次跟角色谈到在窗边养罗勒草的办法'},
      {platform:'bili', kind:'frames', isSelf:true, messageId:'BV1f4411M7QC', text:'在公开作品看到了科普演示的画面'},
      {platform:'pet', isOwner:true, isSelf:false, messageId:'pet-1', conversationKey:'pet', text:'桌宠这边约好周三一起做阅读笔记'},
    ]) assert.ok(appendMemoryInboxEvent(paths, {...event, at:NOW+1000}));
    const before = loadMemoryCard(paths).meta.inboxCursor;
    const originalRename = fs.renameSync;
    const originalAppend = fs.appendFileSync;
    const fault = failure !== 'partial-archive'
      ? t.mock.method(fs, 'renameSync', (src,dest) => {
        if (dest === (failure === 'stats' ? paths.fullStats : paths.json)) throw Error('injected interruption');
        return originalRename(src,dest);
      })
      : t.mock.method(fs, 'appendFileSync', (file,text,options) => {
        if (file !== paths.fullJsonl) return originalAppend(file,text,options);
        const lines = String(text).split('\n');
        const next = Buffer.from(lines[1]);
        const han = next.findIndex(byte=>byte>=0xe0 && byte<=0xef);
        assert.ok(han>=0);
        originalAppend(file,Buffer.concat([Buffer.from(lines[0]+'\n'),next.subarray(0,han+1)]),options);
        throw Error('injected interruption');
      });
    try { assert.throws(() => run(NOW+1000), /injected interruption/); }
    finally { fault.mock.restore(); }
    assert.deepEqual(loadMemoryCard(paths).meta.inboxCursor, before);
    const retry = run(NOW+2000);
    const raw = fs.readFileSync(paths.fullJsonl,'utf8');
    const archived = raw.split('\n').flatMap(line => {
      try { return [JSON.parse(line)]; } catch { return []; }
    });
    assert.deepEqual(archived.map(row=>row.platform).sort(),['bili','pet','qq'],failure);
    assert.equal(new Set(archived.map(row=>row.id)).size,3);
    assert.ok(retry.card.records.every(row=>row.fullArchivedAt));
    assert.equal(readInboxSince(paths,retry.card.meta.inboxCursor).lines.length,0);
    assert.equal(fullMemoryCardStatus(paths,CFG).records,3);
    assert.equal(fullMemoryCardStatus(paths,CFG).counts.pet,1);
    run(NOW+3000);
    assert.equal(fs.readFileSync(paths.fullJsonl,'utf8'),raw);
  }
});

test('没有新来信时也提交恢复出的全量归档标记', () => {
  const paths = resolveMemoryCardPaths(tempDir());
  const card = createEmptyCard(NOW);
  addMemoryRecord(card,{text:'已保存的桌宠临时承诺需要在恢复后保留',platform:'pet',scope:'pet'},CFG,NOW);
  saveMemoryCardOutputs(paths,card,CFG,NOW);
  assert.equal(archiveDecayedToFull(paths,card,CFG,NOW+1000),1);
  assert.equal(loadMemoryCard(paths).records[0].fullArchivedAt,'');
  maintainMemoryCard({paths,fullPaths:paths,config:CFG,now:NOW+2000});
  assert.equal(loadMemoryCard(paths).records[0].fullArchivedAt,new Date(NOW+1000).toISOString());
  assert.equal(fullMemoryCardStatus(paths,CFG).records,1);
});

test('旧版全量统计中的桌宠空计数从归档复核，查询保持只读', () => {
  const paths = resolveMemoryCardPaths(tempDir());
  const card = createEmptyCard(NOW);
  addMemoryRecord(card,{text:'桌宠期间关于读书和写作的完整回忆',platform:'pet',scope:'pet'},CFG,NOW);
  archiveDecayedToFull(paths,card,CFG,NOW);
  const stats = JSON.parse(fs.readFileSync(paths.fullStats,'utf8'));
  stats.counts.pet = null;
  const legacy = JSON.stringify(stats);
  fs.writeFileSync(paths.fullStats,legacy);
  assert.equal(fullMemoryCardStatus(paths,CFG).counts.pet,1);
  assert.equal(fs.readFileSync(paths.fullStats,'utf8'),legacy);
  archiveDecayedToFull(paths,card,CFG,NOW+1000);
  assert.equal(JSON.parse(fs.readFileSync(paths.fullStats,'utf8')).counts.pet,1);
});

test('全量卡：归档在衰减之前；补跑也不会漏档', () => {
  const dir = tempDir();
  const paths = resolveMemoryCardPaths(dir);
  const oldAt = new Date(NOW - 90 * DAY_MS).toISOString();
  const result = maintainMemoryCard({
    paths,
    config: CFG,
    inboxLines: [JSON.stringify({ at: oldAt, kind: 'private', sender: '主人', isOwner: true, private: true, direct: true, text: '很久以前第一次说的话，不能被补跑忘掉' })],
    biliEntries: [{ id: 'bv:catch', type: 'video', title: '一条很老的视频', reason: '普通', score: 1, at: oldAt }],
    now: NOW,
    forceDecay: false,
    fullPaths: paths,
    fullConfig: CFG,
  });
  assert.ok(result.full);
  assert.ok(result.full.added >= 2);
  assert.equal(readAllFullRecords(paths).length >= 2, true);
  assert.equal(loadMemoryCard(paths).records.length >= 2, true);
  // 衰减卡里的记录已被标记 fullArchivedAt，二次维护不重复追加
  const again = maintainMemoryCard({ paths, config: CFG, now: NOW + 60_000, fullPaths: paths, fullConfig: CFG });
  assert.equal(again.full.added, 0);
});

test('全量卡：按关键词召回，容量按 JSONL 字节数算', () => {
  const dir = tempDir();
  const paths = resolveMemoryCardPaths(dir);
  const card = createEmptyCard(NOW);
  addMemoryRecord(card, {
    source: 'qq-owner', text: '主人说：第一次见到你的时候，你还在 B站 刷视频', isOwner: true, isPrivate: true, direct: true,
    createdAt: NOW - 2 * DAY_MS,
  }, CFG, NOW);
  addMemoryRecord(card, {
    source: 'bili-video', sourceId: 'bili:recall', text: '在 B站 看了《鲸鱼娘学黑话》，很好笑', title: '鲸鱼娘学黑话', score: 12, scope: 'bili', platform: 'bili',
    createdAt: NOW - DAY_MS,
  }, CFG, NOW);
  assert.equal(archiveDecayedToFull(paths, card, CFG, NOW), 2);
  const owner = recallFullMemory(paths, '第一次', { limit: 5 });
  assert.ok(owner.length >= 1);
  assert.match(owner[0].text, /第一次见到你/);
  const bili = recallFullMemory(paths, '鲸鱼娘', { limit: 5 });
  assert.ok(bili.length >= 1);
  assert.match(bili[0].text, /鲸鱼娘/);
  const status = fullMemoryCardStatus(paths, normalizeMemoryCardConfig({ fullMaxBytes: 10 * 1024 * 1024 }), NOW);
  assert.equal(status.records, 2);
  assert.ok(status.bytes > 0);
  assert.equal(status.level, 0);
  assert.equal(status.unlimited, false);
  const unlimited = fullMemoryCardStatus(paths, normalizeMemoryCardConfig({ fullMaxBytes: 0 }), NOW);
  assert.equal(unlimited.unlimited, true);
  assert.equal(unlimited.percent, 0);
});

const FIRST_CONTACT_AT = NOW - 60 * DAY_MS;
function addOwnerRecord(card, offsetDays, text) {
  const at = FIRST_CONTACT_AT + offsetDays * DAY_MS;
  return addMemoryRecord(card, {
    source: 'qq-owner',
    text,
    isOwner: true,
    isPrivate: true,
    direct: true,
    createdAt: at,
    lastSeenAt: at,
  }, CFG, NOW).record;
}

test('最初：仅主人互动，前10/中10/后10/30天后概率递减', () => {
  assert.equal(INITIAL_WINDOW_DAYS, 30);
  assert.equal(initialProbabilityForOffset(0), 0.9);
  assert.equal(initialProbabilityForOffset(9), 0.9);
  assert.equal(initialProbabilityForOffset(10), 0.55);
  assert.equal(initialProbabilityForOffset(19), 0.55);
  assert.equal(initialProbabilityForOffset(20), 0.3);
  assert.equal(initialProbabilityForOffset(29), 0.3);
  assert.equal(initialProbabilityForOffset(30), 0.03);
  assert.equal(initialProbabilityForOffset(365), 0.03);

  const card = createEmptyCard(NOW - 60 * DAY_MS);
  const day0 = addOwnerRecord(card, 0, '第一次和主人说话');
  const day5 = addOwnerRecord(card, 5, '和主人聊了喜欢的东西');
  const day15 = addOwnerRecord(card, 15, '主人说今天有点累');
  const day25 = addOwnerRecord(card, 25, '和主人约好周末看电影');
  const day40 = addOwnerRecord(card, 40, '很久以后又一次聊天');
  const bili = addMemoryRecord(card, {
    source: 'bili-video', sourceId: 'bili:not-owner', text: '在 B 站看了一个视频', title: '视频',
    score: 5, scope: 'bili', platform: 'bili', createdAt: NOW - 2 * DAY_MS, lastSeenAt: NOW - 2 * DAY_MS,
  }, CFG, NOW).record;
  card.meta.firstOwnerAt = day0.createdAt;
  refreshInitialState(card);

  assert.equal(day0.firstMet, true, '最早的主人互动自动成为初次相遇');
  assert.equal(day0.initialTier, 'first-meet');
  assert.equal(day0.initialProbability, 1);
  assert.equal(day5.initialTier, 'first10');
  assert.equal(day5.initialProbability, 0.9);
  assert.equal(day15.initialTier, 'mid10');
  assert.equal(day15.initialProbability, 0.55);
  assert.equal(day25.initialTier, 'late10');
  assert.equal(day25.initialProbability, 0.3);
  assert.equal(day40.initialTier, 'after');
  assert.equal(day40.initialProbability, 0.03);
  // 非主人互动永远不参与「最初」
  assert.equal(bili.isInitial, false);
  assert.equal(bili.initialTier, '');
});

test('初次相遇：可单条指定、也可多条合并为一个事件；可恢复自动', () => {
  const card = createEmptyCard(NOW - 50 * DAY_MS);
  const a = addOwnerRecord(card, 0, '最早认识的那天');
  const b = addOwnerRecord(card, 3, '一起在群里聊到很晚');
  const c = addOwnerRecord(card, 8, '主人夸了我');
  refreshInitialState(card);
  assert.equal(a.firstMet, true, '默认自动取最早一条');

  const single = designateFirstMeeting(card, [b.id], { now: NOW });
  assert.equal(single.ok, true);
  assert.equal(b.firstMet, true);
  assert.equal(b.importance, 100);
  assert.equal(b.pinned, true);
  assert.equal(card.meta.firstMetSource, 'manual');
  assert.equal(card.meta.firstMetEventId, b.id);
  assert.equal(a.firstMet, false, '改指定后旧的最早一条不再是初次相遇');

  const cleared = clearFirstMeeting(card);
  assert.equal(cleared.ok, true);
  assert.equal(card.meta.firstMetSource, 'auto');
  assert.equal(a.firstMet, true, '恢复自动后回到最早一条');

  const merged = designateFirstMeeting(card, [a.id, b.id, c.id], { now: NOW });
  assert.equal(merged.ok, true);
  assert.equal(merged.merged, 3);
  assert.equal(card.records.length, 1, '三条原始互动合并成一个事件');
  const event = card.records[0];
  assert.equal(event.firstMet, true);
  assert.equal(event.kind, 'firstMeet');
  assert.equal(event.pinned, true);
  assert.equal(event.mergedFrom.length, 3);
  assert.match(event.text, /最早认识的那天/);
  assert.match(event.text, /一起在群里聊到很晚/);
  assert.equal(card.meta.firstMetRecordIds.length, 3);
  assert.equal(card.meta.firstMetEventId, event.id);
});

test('最初：渲染独立分区，且不会被彻底遗忘', () => {
  const card = createEmptyCard(NOW - 40 * DAY_MS);
  const first = addOwnerRecord(card, 0, '初次见面');
  const early = addOwnerRecord(card, 5, '最初那几天常聊天');
  refreshInitialState(card);
  early.isInitial = true;
  early.tags = [...new Set([...early.tags, 'initial'])];
  const text = renderMemoryCard(card, { config: CFG, full: true, now: NOW });
  assert.match(text, /## 初次相遇/);
  assert.match(text, /## 最初的日子/);
  assert.match(text, /初次见面/);
  assert.match(text, /最初那几天常聊天/);

  const oldInitial = {
    ...early,
    pinned: false,
    importance: 10,
    createdAt: new Date(NOW - 200 * DAY_MS).toISOString(),
    lastSeenAt: new Date(NOW - 200 * DAY_MS).toISOString(),
    isInitial: true,
    clarity: 'clear',
  };
  assert.equal(targetClarity(oldInitial, CFG, NOW), 'clear', '最初记忆最差保持清楚，不会遗忘');
  assert.equal(first.firstMet, true);
});

test('合并事件：任意多条记忆可合并为一个，默认置顶，不改变初次相遇', () => {
  const card = createEmptyCard(NOW - 40 * DAY_MS);
  const owner = addOwnerRecord(card, 0, '最初的主人互动');
  const b1 = addMemoryRecord(card, {
    source: 'bili-video', sourceId: 'merge:b1', text: '在 B 站看了《鲸鱼娘》', title: '鲸鱼娘',
    score: 10, scope: 'bili', platform: 'bili', createdAt: NOW - 10 * DAY_MS, lastSeenAt: NOW - 10 * DAY_MS,
  }, CFG, NOW).record;
  const b2 = addMemoryRecord(card, {
    source: 'bili-video', sourceId: 'merge:b2', text: '在 B 站看了《猫猫》', title: '猫猫',
    score: 8, scope: 'bili', platform: 'bili', createdAt: NOW - 9 * DAY_MS, lastSeenAt: NOW - 9 * DAY_MS,
  }, CFG, NOW).record;
  refreshInitialState(card);
  const firstBefore = card.meta.firstMetEventId;

  const merged = mergeMemories(card, [b1.id, b2.id], { title: '周末刷到的两个视频', pinned: true, now: NOW });
  assert.equal(merged.ok, true);
  assert.equal(merged.merged, 2);
  assert.equal(merged.removed, 2);
  assert.equal(card.records.length, 2, '两条原始 B站记忆替换为一个事件 + 保留主人记录');
  const event = card.records.find((record) => record.id === merged.event.id);
  assert.equal(event.title, '周末刷到的两个视频');
  assert.equal(event.pinned, true);
  assert.equal(event.tags.includes('merged'), true);
  assert.equal(event.scope, 'bili');
  assert.match(event.text, /鲸鱼娘/);
  assert.match(event.text, /猫猫/);
  assert.equal(card.meta.firstMetEventId, firstBefore, '合并普通记忆不应改变初次相遇');
  assert.equal(owner.firstMet, true);

  // 非主人 + 主人混合：scope 收紧为 QQ，且不自动继承 owner 标签
  const mixed = mergeMemories(card, [owner.id, event.id], { title: '混合事件', pinned: false, now: NOW });
  assert.equal(mixed.ok, false, '初次相遇记录不能合并');
  // 先恢复自动会重新把最早 owner 设成初次相遇，仍不能选；用普通 B站+手动记忆测试混合
  const manual = addMemoryRecord(card, {
    source: 'manual', text: '手动记的一条 QQ 事', title: 'QQ 手动', scope: 'qq', platform: 'qq',
    createdAt: NOW - 2 * DAY_MS, lastSeenAt: NOW - 2 * DAY_MS,
  }, CFG, NOW).record;
  const mixed2 = mergeMemories(card, [event.id, manual.id], { title: '混合', pinned: false, now: NOW });
  assert.equal(mixed2.ok, true);
  assert.equal(mixed2.event.scope, 'qq');
  assert.equal(mixed2.event.tags.includes('owner'), false, '混合事件不应继承 owner 标签');
  assert.equal(mixed2.event.pinned, false);
});

test('QQ 记忆逐条保留角色发言和送达编号，旧卡按时间配的答复只留在本机', () => {
  const card = createEmptyCard(NOW - 10 * DAY_MS);
  const ownerLine = JSON.stringify({
    at: new Date(NOW - 5 * 60_000).toISOString(), kind: 'private', sender: '主人', senderId: '1',
    isOwner: true, private: true, direct: true, conversationKey: 'private:1', text: '今天有点想你了',
  });
  const selfLine = JSON.stringify({
    at: new Date(NOW - 4 * 60_000).toISOString(), kind: 'private', sender: '角色', senderId: '2',
    isSelf: true, private: true, conversationKey: 'private:1', messageId:'88', text: 'wo也想你，抱抱',
  });
  const first = ingestInboxLines(card, [ownerLine, selfLine], CFG, NOW);
  assert.equal(first.added, 2);
  const owner = card.records.find((record) => record.tags.includes('owner'));
  assert.ok(owner);
  assert.equal(owner.botReply, '');
  assert.equal(owner.conversationKey, 'private:1');
  assert.equal(card.records.find(record=>record.isSelf).sourceId,'qq:private:1:88');
  assert.equal(ingestInboxLines(card,[selfLine],CFG,NOW).added,0);

  const selfOnly = ingestInboxLines(card, [JSON.stringify({
    at: new Date(NOW - 60_000).toISOString(), kind: 'group', sender: '角色', senderId: '2',
    isSelf: true, private: false, conversationKey: 'group:9', text: '这个视频好可爱呀',
  })], CFG, NOW);
  assert.equal(selfOnly.added, 1);
  const selfRecord = card.records.find((record) => record.isSelf && record.conversationKey === 'group:9');
  assert.ok(selfRecord);
  assert.equal(selfRecord.source, 'qq-self');
  assert.equal(selfRecord.scope, 'qq');
  owner.botReply = '旧卡根据相距几分钟猜了一条回复';
  const rendered = renderMemoryCard(card, { config: CFG, platform:'qq', now: NOW });
  assert.match(rendered,/wo也想你/);
  assert.doesNotMatch(rendered,/我回：wo也想你|旧卡根据相距几分钟猜了一条回复/);
  assert.match(rendered, /这个视频好可爱呀/);
  assert.match(renderMemoryCard(card,{config:CFG,platform:'all',full:true,now:NOW}),/关联未核实.*旧卡根据相距几分钟/);
});

test('配置收敛：坏值回默认/夹到安全范围，不产生 NaN', () => {
  const cfg = normalizeMemoryCardConfig({ maxChars: -1, recentDays: 'x', injectMaxChars: { qq: 0 }, dailyHour: 999 });
  assert.equal(cfg.maxChars, 0); // 非法值回默认「无上限」
  assert.equal(cfg.warnChars, 60000);
  assert.equal(cfg.recentDays, 7);
  assert.equal(cfg.injectMaxChars.qq, 400);
  assert.equal(cfg.dailyHour, 23);
  // 衰减卡字数：0 = 无上限；正数不设硬上限；只有警告值
  assert.equal(normalizeMemoryCardConfig({ maxChars: 5000 }).maxChars, 5000);
  assert.equal(normalizeMemoryCardConfig({ maxChars: 999999 }).maxChars, 999999);
  assert.equal(normalizeMemoryCardConfig({ maxChars: 0 }).maxChars, 0);
  assert.equal(normalizeMemoryCardConfig({ maxChars: 0, warnChars: 30000 }).warnChars, 30000);
  // 全量卡默认 10GB，0 = 不限制
  assert.equal(normalizeMemoryCardConfig({}).fullMaxBytes, 10 * 1024 ** 3);
  assert.equal(normalizeMemoryCardConfig({ fullMaxBytes: 0 }).fullMaxBytes, 0);
});

test('衰减卡无上限：以警告值为百分比，不自动压缩/删除', () => {
  const card = createEmptyCard();
  const cfg = normalizeMemoryCardConfig({ maxChars: 0, warnChars: 2000 });
  const status = memoryCardStatus(card, cfg, NOW);
  assert.equal(status.unlimited, true);
  assert.equal(status.maxChars, 0);
  assert.equal(status.warnChars, 2000);
  assert.equal(status.ratio, 0);
  assert.ok(status.percent >= 0);
  assert.match(renderMemoryCard(card, { config: cfg, full: true, now: NOW }), /上限不限（警告 2000 字）/);
});

test('桌宠对话：同一张记忆卡、platform/scope 独立，默认不进 B站 注入块', () => {
  const card = createEmptyCard(NOW);
  const t0 = NOW;
  const lines = [
    JSON.stringify({ at: new Date(t0).toISOString(), platform: 'pet', kind: 'private', sender: '主人', isOwner: true, private: true, direct: true, conversationKey: 'pet', text: '今天桌面上陪我一会儿好不好呀' }),
    JSON.stringify({ at: new Date(t0 + 30_000).toISOString(), platform: 'pet', kind: 'private', sender: '小咪', isSelf: true, private: true, conversationKey: 'pet', text: 'hao呀，wo就在桌面上陪你 mer' }),
    JSON.stringify({ at: new Date(t0 + 60 * 60_000).toISOString(), platform: 'pet', kind: 'private', sender: '小咪', isSelf: true, private: true, conversationKey: 'pet', text: '咪…突然想跟你说句话，今天有点想黏你' }),
  ];
  const res = ingestInboxLines(card, lines, CFG, t0 + 2 * 60 * 60_000);
  assert.equal(res.added, 2, '主人一条 + 主动搭话一条；她的回复并进主人记录');

  const owner = card.records.find((record) => record.source === 'pet-owner');
  assert.ok(owner, '应该有 pet-owner 记录');
  assert.equal(owner.platform, 'pet');
  assert.equal(owner.scope, 'pet');
  assert.match(owner.botReply, /陪你/);

  const self = card.records.find((record) => record.source === 'pet-self');
  assert.ok(self, '主动搭话应该单独记一条 pet-self');
  assert.equal(self.platform, 'pet');

  const cfg = normalizeMemoryCardConfig({ maxChars: 4000, injectMaxChars: { qq: 2000, bili: 1200 } });
  const qqPrompt = renderMemoryCard(card, { platform: 'qq', config: cfg, now: t0 + 3 * 60 * 60_000 });
  assert.match(qqPrompt, /桌宠（私下相处）/);
  assert.match(qqPrompt, /陪你/);
  const biliPrompt = renderMemoryCard(card, { platform: 'bili', config: cfg, now: t0 + 3 * 60 * 60_000 });
  assert.doesNotMatch(biliPrompt, /桌宠（私下相处）/, '桌宠私事默认不进 B站 注入块');
  const full = renderFullMemoryCard(card.records, { now: t0 + 3 * 60 * 60_000 });
  assert.match(full, /桌宠（私下相处）/);

  // inbox 追加也要带 platform，否则维护器会按 QQ 语义入库。
  const paths = resolveMemoryCardPaths(tempDir());
  assert.equal(appendMemoryInboxEvent(paths, { platform: 'pet', text: '桌宠 inbox 测试', isOwner: true, private: true, conversationKey: 'pet' }), true);
  const line = JSON.parse(fs.readFileSync(paths.inbox, 'utf8').trim());
  assert.equal(line.platform, 'pet');
});

test('桌宠答复按原消息绑定，插入的主动提醒不占另一个问题', () => {
  const early = 'u-00000000-0000-4000-8000-000000000001';
  const late = 'u-00000000-0000-4000-8000-000000000002';
  const hint = 'p-00000000-0000-4000-8000-000000000003';
  const owner = {platform:'pet',kind:'private',conversationKey:'pet',senderId:'local-client',isOwner:true};
  const assistant = {platform:'pet',kind:'private',conversationKey:'pet',isSelf:true};
  const events = [
    {...owner,messageId:early,text:'先问窗边那盆绿植怎么浇水。',at:NOW},
    {...owner,messageId:late,text:'再问下午的阅读材料在哪里。',at:NOW+1},
    {...assistant,messageId:hint,replyToMessageId:'',text:'这个时间可以休息一下。',at:NOW+2},
    {...assistant,messageId:'a-00000000-0000-4000-8000-000000000004',replyToMessageId:early,
      text:'等表土干一些再浇水。',at:NOW+3},
    {...assistant,messageId:'a-00000000-0000-4000-8000-000000000005',replyToMessageId:late,
      text:'下午的材料在书桌左边。',at:NOW+4},
  ];
  const card = createEmptyCard(NOW);
  ingestInboxLines(card, events.map(item=>JSON.stringify(item)), CFG, NOW+10);
  assert.equal(card.records.find(row=>row.sourceId==='pet:'+early)?.botReply, events[3].text);
  assert.equal(card.records.find(row=>row.sourceId==='pet:'+late)?.botReply, events[4].text);
  assert.equal(card.records.find(row=>row.sourceId==='pet:'+hint)?.text, events[2].text);
  assert.equal(card.records.filter(row=>row.source==='pet-self').length,1);
});

test('桌宠记忆在提示词预算里不会被普通最近记忆挤掉', () => {  const card = createEmptyCard(NOW);
  for (let i = 0; i < 30; i += 1) {
    addMemoryRecord(card, {
      source: 'qq-owner',
      text: `普通主人记忆第 ${i} 条：今天聊了很多工作上的事情，内容比较长，占预算，占预算。`,
      isOwner: true,
      isPrivate: true,
      direct: true,
      createdAt: NOW - i * 60_000,
      lastSeenAt: NOW - i * 60_000,
    }, CFG, NOW);
  }
  for (let i = 0; i < 20; i += 1) {
    addMemoryRecord(card, {
      source: 'qq-group',
      text: `群里的普通消息第 ${i} 条，也很长很长，用来把提示词预算占满。`,
      createdAt: NOW - i * 60_000,
      lastSeenAt: NOW - i * 60_000,
    }, CFG, NOW);
  }
  ingestInboxLines(card, [JSON.stringify({
    at: new Date(NOW).toISOString(), platform: 'pet', kind: 'private', sender: '主人',
    isOwner: true, private: true, direct: true, conversationKey: 'pet',
    text: '桌宠预算验证：这句话必须留在提示词里',
  })], CFG, NOW);
  const cfg = normalizeMemoryCardConfig({ maxChars: 0, injectMaxChars: { qq: 900, bili: 600 }, recentDays: 7 });
  const out = renderMemoryCard(card, { platform: 'qq', config: cfg, maxChars: 900, now: NOW + 60_000 });
  assert.match(out, /桌宠（私下相处）/, '桌宠小节必须出现在 QQ 注入块里');
  assert.match(out, /桌宠预算验证/, '预算紧张时也不能先砍掉桌宠记忆');
});

test('桌宠注入块：桌宠/今天在前、叙事当尾巴，预算内不丢最近记忆（2026-11-01）', () => {
  const dir = tempDir();
  const paths = resolveMemoryCardPaths(dir);
  const card = createEmptyCard(NOW);
  addMemoryRecord(card, {
    source: 'qq-owner',
    text: '今天在 QQ 里说：晚上一起看那部片子，别忘了。',
    isOwner: true, isPrivate: true, direct: true,
    createdAt: NOW - 60_000, lastSeenAt: NOW - 60_000,
  }, CFG, NOW);
  ingestInboxLines(card, [JSON.stringify({
    at: new Date(NOW - 30_000).toISOString(), platform: 'pet', kind: 'private', sender: '主人',
    isOwner: true, private: true, direct: true, conversationKey: 'pet',
    text: '桌宠专用块验证：这句话必须排在叙事前面',
  })], CFG, NOW);
  const episodes = [];
  for (let i = 0; i < 10; i += 1) {
    episodes.push({
      id: `ep_pet_${i}`, date: '2026-09-01', conv: '私聊', title: `旧回忆 ${i}`,
      text: `很久以前我们一起经历过的一件小事，第 ${i} 条，专门占叙事预算。`,
      covers: [], at: NOW - DAY_MS * (30 + i),
    });
  }
  saveNarrative(dir, { episodes });
  const cfg = normalizeMemoryCardConfig({ maxChars: 0, injectMaxChars: { qq: 900, bili: 700, pet: 900 } });
  const narrative = loadNarrative(dir);
  const out = renderMemoryCard(card, { platform: 'pet', config: cfg, maxChars: cfg.injectMaxChars.pet, now: NOW + 60_000, narrative });
  assert.ok(out.length <= cfg.injectMaxChars.pet, `桌宠注入块不能超过预算：${out.length}`);
  const petIndex = out.indexOf('## 桌宠（私下相处）');
  const todayIndex = out.indexOf('## 今天聊过的');
  const episodeIndex = out.indexOf('## 我们一起经历过的');
  assert.ok(petIndex >= 0, '桌宠小节必须在桌宠注入块里');
  assert.ok(todayIndex > petIndex, `今天聊过的应排在桌宠小节之后：pet=${petIndex} today=${todayIndex}`);
  assert.ok(episodeIndex < 0 || episodeIndex > todayIndex, '叙事尾巴必须排在原始事实之后（或预算不足时不出现）');
  assert.match(out, /桌宠专用块验证/, '桌宠记忆内容要进桌宠注入块');
  assert.match(out, /晚上一起看那部片子/, '最近 QQ 记忆要进桌宠注入块');
  assert.doesNotMatch(out, /B站 冲浪/, '桌宠块不放 B站 大模块');
  const saved = saveMemoryCardOutputs(paths, card, cfg, NOW + 60_000);
  assert.ok(saved.promptPet.length > 0, '维护写盘要生成 promptPet');
  assert.equal(fs.readFileSync(paths.promptPet, 'utf8').trim(), saved.promptPet);
  assert.match(saved.promptPet, /桌宠（私下相处）/);
  assert.equal(saved.status.promptChars.pet, saved.promptPet.length);
});

test('叙事层：回忆上限 120→300，到顶不再永久停更（2026-11-01）', async () => {
  const dir = tempDir();
  const paths = resolveMemoryCardPaths(dir);
  const card = createEmptyCard(NOW);
  for (let i = 0; i < 12; i += 1) {
    addMemoryRecord(card, {
      source: 'qq-group',
      text: `旧记录 ${i}：很早以前发生的一件事，内容足够长，可以被叙事层压缩成回忆。`,
      createdAt: NOW - (200 + i) * 60_000,
      lastSeenAt: NOW - (200 + i) * 60_000,
    }, CFG, NOW);
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(paths.json, `${JSON.stringify(card, null, 2)}\n`);
  const episodes = [];
  for (let i = 0; i < 121; i += 1) {
    episodes.push({ id: `ep_cap_${i}`, date: '2026-09-01', conv: '群里', title: `回忆 ${i}`, text: `第 ${i} 条旧回忆，专门用来撞旧上限。`, covers: [], at: i });
  }
  saveNarrative(dir, { episodes });
  const calls = [];
  const res = await runNarration({
    memoryDir: dir,
    dryRun: true,
    complete: async (args) => { calls.push(args); return { text: '不是 JSON', usage: null }; },
  });
  assert.equal(DEFAULT_NARRATIVE_CONFIG.maxEpisodes, 300, '叙事层默认上限应为 300（旧值 120 会永久停更）');
  assert.notEqual(res.skipped, 'full', '121 条回忆时不应再被旧上限 120 挡住');
  assert.equal(calls.length, 1, '过了上限检查后应该真的挑记录并调模型');
});

test('容量口径唯一：状态/写盘/注入按同一份「含叙事」渲染算（P1-1）', () => {
  const dir = tempDir();
  const paths = resolveMemoryCardPaths(dir);
  const card = createEmptyCard(NOW);
  const records = [];
  for (let i = 0; i < 6; i += 1) {
    records.push(addMemoryRecord(card, {
      source: 'qq-group',
      text: `普通群聊记忆第 ${i} 条：今天聊了很多事情，内容不短也不长，用来占一点容量。`,
      createdAt: NOW - (30 + i) * DAY_MS,
      lastSeenAt: NOW - (30 + i) * DAY_MS,
    }, CFG, NOW).record);
  }
  saveNarrative(dir, {
    episodes: [{
      id: 'ep_capacity', date: '2026-09-20', conv: '群里', title: '容量口径测试',
      text: '这些天的事被压成了一段回忆，所以被覆盖的记录不该再逐条出现在卡片里。',
      covers: records.slice(0, 3).map((record) => record.id),
      at: NOW,
    }],
  });
  const cfg = normalizeMemoryCardConfig({ maxChars: 4000, injectMaxChars: { qq: 900, bili: 700 } });
  const narrative = loadNarrative(dir);
  const statusWithNarrative = memoryCardStatus(card, cfg, NOW, { narrative });
  const statusWithout = memoryCardStatus(card, cfg, NOW);
  assert.equal(statusWithNarrative.narrative.has, true);
  assert.ok(statusWithNarrative.chars < statusWithout.chars, '含叙事的状态必须比不含叙事小（被覆盖的记录不再逐条渲染）');

  const saved = saveMemoryCardOutputs(paths, card, cfg, NOW); // 内部按同一入口读叙事文件
  const md = fs.readFileSync(paths.markdown, 'utf8');
  const mdChars = md.endsWith('\n') ? md.length - 1 : md.length;
  assert.equal(statusWithNarrative.chars, mdChars, 'status.chars 必须等于磁盘 memory-card.md 的字符数');
  assert.equal(saved.status.chars, mdChars, '保存返回的 status 必须和磁盘同口径');
  assert.equal(saved.full, renderMemoryCard(card, { config: cfg, full: true, now: NOW, narrative }));

  const promptQq = fs.readFileSync(paths.promptQq, 'utf8');
  const promptChars = promptQq.endsWith('\n') ? promptQq.length - 1 : promptQq.length;
  assert.equal(statusWithNarrative.promptChars.qq, promptChars, 'promptChars.qq 必须等于磁盘注入块字符数');
  assert.equal(saved.promptQq, renderMemoryCard(card, { config: cfg, platform: 'qq', maxChars: cfg.injectMaxChars.qq, now: NOW, narrative }));
});

test('归档先于淘汰：卡满时新记忆不会同时从衰减卡和全量档消失（P1-4）', () => {
  const dir = tempDir();
  const paths = resolveMemoryCardPaths(dir);
  const cfg = normalizeMemoryCardConfig({ maxRecords: 100, maxChars: 0, warnChars: 0 });
  const old = createEmptyCard(NOW - 200 * DAY_MS);
  for (let i = 0; i < 100; i += 1) {
    addMemoryRecord(old, {
      source: 'qq-group',
      text: `旧记忆 ${i}：这是卡满之前就存在的一条普通群聊记录，用来把卡撑到上限。`,
      createdAt: NOW - (150 - i) * DAY_MS,
      lastSeenAt: NOW - (150 - i) * DAY_MS,
    }, cfg, NOW - 100 * DAY_MS);
  }
  archiveDecayedToFull(paths, old, cfg, NOW - 100 * DAY_MS);
  assert.equal(old.records.filter((record) => record.fullArchivedAt).length, 100, '测试前提：100 条旧记忆已归档');

  const added = [];
  for (let i = 0; i < 10; i += 1) {
    const result = addMemoryRecord(old, {
      source: 'qq-group',
      text: `卡满后的新记忆 ${i}：这条绝不能因为淘汰发生在归档之前而消失。`,
      createdAt: NOW - i * 60_000,
      lastSeenAt: NOW - i * 60_000,
    }, cfg, NOW);
    assert.equal(result.added, true);
    added.push(result.record);
  }
  assert.equal(old.records.length, 100, '淘汰后仍回到上限');
  for (const record of added) {
    assert.ok(old.records.some((item) => item.id === record.id), `新记忆 ${record.title} 必须留在衰减卡里`);
  }
  assert.equal(fullMemoryCardStatus(paths, cfg, NOW).records, 100, '淘汰只删已归档记录，全量档此时仍是 100');

  // 下一次维护把新 10 条补进全量档；衰减卡仍是 100。
  saveMemoryCardOutputs(paths, old, cfg, NOW);
  const maintained = maintainMemoryCard({ paths, config: cfg, now: NOW, fullPaths: paths, fullConfig: cfg });
  assert.equal(maintained.full.added, 10, '新记忆必须被补进全量档');
  assert.equal(fullMemoryCardStatus(paths, cfg, NOW).records, 110);
  assert.equal(maintained.card.records.length, 100);

  // 另一条路径：未归档就超限（旧卡/大导入），maintain 归档后必须把条数收回上限。
  const dir2 = tempDir();
  const paths2 = resolveMemoryCardPaths(dir2);
  const cfg2 = normalizeMemoryCardConfig({ maxRecords: 100, maxChars: 0, warnChars: 0 });
  const big = createEmptyCard(NOW);
  for (let i = 0; i < 120; i += 1) {
    addMemoryRecord(big, {
      source: 'qq-group',
      text: `大导入记忆 ${i}：还没归档，条数已经超过上限。`,
      createdAt: NOW - (200 - i) * DAY_MS,
      lastSeenAt: NOW - (200 - i) * DAY_MS,
    }, cfg2, NOW);
  }
  saveMemoryCardOutputs(paths2, big, cfg2, NOW);
  const trimmedRun = maintainMemoryCard({ paths: paths2, config: cfg2, now: NOW, fullPaths: paths2, fullConfig: cfg2 });
  assert.equal(trimmedRun.trimmed, 20, '归档后应淘汰 20 条');
  assert.equal(trimmedRun.card.records.length, 100);
  assert.equal(fullMemoryCardStatus(paths2, cfg2, NOW).records, 120, '被淘汰的 20 条必须已在全量档里');
});

test('inbox 水位：只消费新行、轮转不丢未读、重读不抬高 recall（P1-5）', () => {
  const dir = tempDir();
  const paths = resolveMemoryCardPaths(dir);
  const cfg = normalizeMemoryCardConfig({});
  for (let i = 0; i < 5; i += 1) {
    appendMemoryInboxEvent(paths, {
      at: NOW - (5 - i) * 60_000,
      kind: 'group',
      sender: '群友',
      senderId: '10001',
      text: `inbox 水位消息 ${i}：这是一条用来验证增量读取的群聊内容。`,
    });
  }
  const first = readInboxSince(paths, null);
  assert.equal(first.lines.length, 5);
  const card = createEmptyCard(NOW);
  const ingested = ingestInboxLines(card, first.lines, cfg, NOW, { inboxCursor: first.nextCursor });
  assert.equal(ingested.added, 5);
  assert.ok(card.meta.inboxCursor.offset > 0, '摄取成功后必须记录字节水位');

  // 同一个水位再读：0 行（旧实现会把同样的行再读一遍）。
  const second = readInboxSince(paths, card.meta.inboxCursor);
  assert.equal(second.lines.length, 0);
  assert.equal(second.nextCursor.offset, card.meta.inboxCursor.offset);

  // 追加两条：只读新的两条。
  appendMemoryInboxEvent(paths, { at: NOW, kind: 'group', sender: '群友', senderId: '10002', text: '水位之后的新消息一：这条必须被读到。' });
  appendMemoryInboxEvent(paths, { at: NOW + 1000, kind: 'group', sender: '群友', senderId: '10003', text: '水位之后的新消息二：这条也必须被读到。' });
  const third = readInboxSince(paths, card.meta.inboxCursor);
  assert.equal(third.lines.length, 2);
  assert.match(third.lines.join('\n'), /新消息一/);
  assert.match(third.lines.join('\n'), /新消息二/);
  ingestInboxLines(card, third.lines, cfg, NOW + 2000, { inboxCursor: third.nextCursor });
  assert.equal(readInboxSince(paths, card.meta.inboxCursor).lines.length, 0);

  // 重放旧行（模拟水位丢失 + inboxSeen 被挤出）：不得抬高 recallCount，也不得把 lastSeenAt 推到现在。
  const anchor = card.records.find((record) => record.text.includes('inbox 水位消息 0'));
  assert.ok(anchor);
  const recallBefore = anchor.recallCount;
  const seenBefore = anchor.lastSeenAt;
  card.meta.inboxSeen = [];
  ingestInboxLines(card, first.lines, cfg, NOW + 60 * 60_000);
  assert.equal(anchor.recallCount, recallBefore, '重读旧 inbox 不是复习，不能 +recall');
  assert.equal(anchor.lastSeenAt, seenBefore, '重读旧 inbox 不能把 lastSeenAt 推到当前时间');

  // 轮转：当前文件 rename 成 .1 并写标记，旧游标必须能读到新旧两段。
  const cursorBeforeRotate = card.meta.inboxCursor;
  fs.renameSync(paths.inbox, `${paths.inbox}.1`);
  fs.writeFileSync(`${paths.inbox}.rotated`, JSON.stringify({ at: Date.now(), size: 0 }));
  appendMemoryInboxEvent(paths, { at: NOW + 2 * 60_000, kind: 'group', sender: '群友', senderId: '10004', text: '轮转后的新消息：游标还在旧文件里，这条不能丢。' });
  const rotated = readInboxSince(paths, cursorBeforeRotate);
  assert.equal(rotated.rotated, true);
  assert.match(rotated.lines.join('\n'), /轮转后的新消息/);
  assert.equal(readInboxSince(paths, rotated.nextCursor).lines.length, 0);
});

test('inbox 有多代积压时分批持久化水位，旧 .1 和未写完的 UTF-8 行都保留', () => {
  const paths = resolveMemoryCardPaths(tempDir());
  const event = (id) => ({
    at: NOW + id, text: `第 ${id} 条中文原话🎬`, senderId: '10001', direct: true,
    conversationKey: 'group:20001', messageId: String(id),
  });
  fs.writeFileSync(`${paths.inbox}.1`, `${JSON.stringify(event(0))}\n`);
  for (let i = 1; i < 6; i++) assert.equal(appendMemoryInboxEvent(paths, event(i), { maxBytes: 1 }), true);
  const partial = Buffer.from(`${JSON.stringify(event(6))}\n`);
  const split = partial.indexOf(Buffer.from('🎬')) + 1;
  fs.appendFileSync(paths.inbox, partial.subarray(0, split));

  const seen = [];
  for (let i = 0; i < 3; i++) {
    const batch = readInboxSince(paths, loadMemoryCard(paths)?.meta?.inboxCursor, { maxLines: 2 });
    seen.push(...batch.lines.map(line => Number(JSON.parse(line).messageId)));
    maintainMemoryCard({ paths, now: NOW, inboxLines: batch.lines, inboxCursor: batch.nextCursor });
  }
  assert.deepEqual(seen, [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(readInboxSince(paths, loadMemoryCard(paths).meta.inboxCursor).lines, []);
  fs.appendFileSync(paths.inbox, partial.subarray(split));
  const final = readInboxSince(paths, loadMemoryCard(paths).meta.inboxCursor);
  assert.deepEqual(final.lines.map(line => JSON.parse(line)), [event(6)]);
});

test('原文归档部分成功后，失败不会提交 inbox 水位，重试每条证据只归档一次', () => {
  const paths = resolveMemoryCardPaths(tempDir());
  const now = new Date(2026, 9, 12, 12).getTime();
  const future = new Date(2026, 10, 12, 12).getTime();
  const append = (at, id) => appendMemoryInboxEvent(paths, {
    at, text: `这条月档案要可恢复 ${id}`, direct: true, conversationKey: 'group:20001', messageId: id,
  });
  assert.equal(append(now, '1'), true);
  const first = readInboxSince(paths);
  maintainMemoryCard({ paths, now, inboxLines: first.lines, inboxCursor: first.nextCursor });
  assert.equal(append(now + 60_000, '2'), true);
  assert.equal(append(future, '3'), true);
  const events = path.join(paths.dir, 'events');
  const inaccessible = path.join(events, '2026-11.jsonl');
  fs.mkdirSync(inaccessible);

  const committed = loadMemoryCard(paths).meta.inboxCursor;
  const batch = readInboxSince(paths, committed);
  assert.throws(() => maintainMemoryCard({
    paths, now, inboxLines: batch.lines, inboxCursor: batch.nextCursor,
  }), /保留 inbox 水位/);
  assert.deepEqual(loadMemoryCard(paths).meta.inboxCursor, committed);
  fs.rmdirSync(inaccessible);
  const retried = readInboxSince(paths, loadMemoryCard(paths).meta.inboxCursor);
  assert.deepEqual(retried.lines, batch.lines);
  maintainMemoryCard({ paths, now, inboxLines: retried.lines, inboxCursor: retried.nextCursor });
  assert.deepEqual(readInboxSince(paths, loadMemoryCard(paths).meta.inboxCursor).lines, []);
  const archived = ['2026-10.jsonl','2026-11.jsonl'].flatMap(file =>
    fs.readFileSync(path.join(events, file), 'utf8').trim().split('\n').map(line => JSON.parse(line).messageId));
  assert.deepEqual(archived, ['1', '2', '3']);
});

test('注入预算分层：叙事 ≤40%，今天/桌宠的原始事实保底（P1-3）', () => {
  const card = createEmptyCard(NOW);
  const old = [];
  for (let i = 0; i < 20; i += 1) {
    old.push(addMemoryRecord(card, {
      source: 'qq-group',
      text: `老记录 ${i}：很久以前群里聊过的事情，内容不短也不长，足够占一点空间。`,
      createdAt: NOW - (30 + i) * DAY_MS,
      lastSeenAt: NOW - (30 + i) * DAY_MS,
    }, CFG, NOW).record);
  }
  for (let i = 0; i < 5; i += 1) {
    addMemoryRecord(card, {
      source: 'qq-group',
      text: `今天新聊的 ${i}：这是今天真实发生、必须保留的事。`,
      createdAt: NOW - i * 60_000,
      lastSeenAt: NOW - i * 60_000,
    }, CFG, NOW);
  }
  ingestInboxLines(card, [JSON.stringify({
    at: new Date(NOW).toISOString(), platform: 'pet', kind: 'private', sender: '主人',
    isOwner: true, private: true, direct: true, conversationKey: 'pet',
    text: '桌宠预算分层验证：这句话必须留下',
  })], CFG, NOW);

  const narrative = {
    episodes: old.map((record, i) => ({
      id: `ep_budget_${i}`, date: '2026-09-01', conv: '群里', title: `旧事 ${i}`,
      text: `旧事回忆正文 ${i}，写得比较长，用来把叙事预算占满。`,
      covers: [record.id], inputRefs: [record.id], at: NOW - i * 1000,
    })),
  };
  const out = renderMemoryCard(card, { config: CFG, platform: 'qq', maxChars: 900, now: NOW, narrative });
  assert.match(out, /## 今天聊过的/, '今天栏必须还在');
  assert.match(out, /今天新聊的 0/, '今天的原始事实不能被叙事挤掉');
  assert.match(out, /桌宠预算分层验证/, '桌宠原始事实不能被叙事挤掉');
  assert.ok(out.length <= 900, `注入块超预算：${out.length} > 900`);

  // 叙事块字符数 ≤ 40% 预算（标题另算，留 40 字余量）。
  const start = out.indexOf('## 我们一起经历过的');
  assert.ok(start >= 0, '叙事段应出现');
  const next = out.indexOf('\n## ', start + 1);
  const narrativeBlock = next > 0 ? out.slice(start, next) : out.slice(start);
  assert.ok(narrativeBlock.length <= Math.floor(900 * 0.4) + 40, `叙事块 ${narrativeBlock.length} 字，超过 40% 预算`);
  // 旧记录被回忆覆盖，不应再逐条出现。
  assert.doesNotMatch(out, /老记录 3：/);
});

test('维护幂等：没有新输入时不重写输出（P2-19）', () => {
  const dir = tempDir();
  const paths = resolveMemoryCardPaths(dir);
  const cfg = normalizeMemoryCardConfig({ maxChars: 0, warnChars: 60000 });
  const now = Date.parse('2026-10-30T12:00:00+08:00');
  appendMemoryInboxEvent(paths, { at: now - 60_000, kind: 'group', sender: '群友', senderId: '1', text: '幂等测试消息：这条只应被写入一次。' });
  const inbox1 = readInboxSince(paths, null);
  const first = maintainMemoryCard({ paths, config: cfg, now, inboxLines: inbox1.lines, inboxCursor: inbox1.nextCursor, fullPaths: paths, fullConfig: cfg });
  assert.equal(first.changed, true);
  const mtime1 = fs.statSync(paths.markdown).mtimeMs;

  const second = maintainMemoryCard({ paths, config: cfg, now: now + 10 * 60_000, inboxLines: [], inboxCursor: null, fullPaths: paths, fullConfig: cfg });
  assert.equal(second.changed, false);
  assert.equal(second.noop, true);
  assert.equal(fs.statSync(paths.markdown).mtimeMs, mtime1, '无变化不应重写 memory-card.md');

  // 新消息进来必须恢复写入。
  appendMemoryInboxEvent(paths, { at: now, kind: 'group', sender: '群友', senderId: '2', text: '幂等测试的新消息：这条必须触发一次写出。' });
  const inbox2 = readInboxSince(paths, second.card.meta.inboxCursor);
  const third = maintainMemoryCard({ paths, config: cfg, now: now + 20 * 60_000, inboxLines: inbox2.lines, inboxCursor: inbox2.nextCursor, fullPaths: paths, fullConfig: cfg });
  assert.equal(third.changed, true);
  assert.ok(third.qq >= 1);
});

test('压缩性能：600 条卡不再按「渲染×档位」跑（P2-18）', () => {  const card = createEmptyCard(NOW);
  const bigCfg = normalizeMemoryCardConfig({ maxChars: 30000, warnChars: 60000, maxRecords: 2000, autoCompact: false });
  for (let i = 0; i < 600; i += 1) {
    addMemoryRecord(card, {
      source: 'qq-group',
      text: `压缩性能记录 ${i}：这是一条长度适中的普通群聊记忆，用来把卡撑到需要压缩的规模。`,
      createdAt: NOW - (i % 60) * DAY_MS,
      lastSeenAt: NOW - (i % 60) * DAY_MS,
    }, bigCfg, NOW);
  }
  const before = renderMemoryCard(card, { config: bigCfg, full: true, now: NOW }).length;
  assert.ok(before > 30000, `测试前提：压缩前 ${before} > 30000`);
  const started = performance.now();
  const steps = compactMemoryCard(card, bigCfg, { targetRatio: 0.8, now: NOW });
  const elapsed = performance.now() - started;
  const after = renderMemoryCard(card, { config: bigCfg, full: true, now: NOW }).length;
  assert.ok(steps > 0, '应该有压缩动作');
  assert.ok(after <= Math.floor(30000 * 0.8) + 100, `压缩后 ${after} 应回到 80% 附近`);
  assert.ok(elapsed < 1500, `600 条压缩耗时 ${elapsed.toFixed(0)}ms（旧实现 7.9s；>1.5s 视为回归）`);
});

test('称呼可配置 + UTF-16 安全截断（P2-16/P2-17）', () => {
  const card = createEmptyCard(NOW);
  addMemoryRecord(card, {
    source: 'qq-owner',
    text: '主人今天说了句话，让卡里有一条记录。',
    isOwner: true,
    isPrivate: true,
    direct: true,
    createdAt: NOW - DAY_MS,
    lastSeenAt: NOW - DAY_MS,
  }, CFG, NOW);
  const cfg = normalizeMemoryCardConfig({ ownerName: '阿羽' });
  const out = renderMemoryCard(card, { config: cfg, platform: 'qq', maxChars: 900, now: NOW });
  assert.match(out, /阿羽/, '提示词应使用配置的称呼');
  assert.doesNotMatch(out, /「羽」/, '不能再硬编码「羽」');

  // 代理对不能被切开（否则 emoji 变 �）。
  assert.equal(safeSlice('😀x', 1), '');
  assert.equal(safeSlice('😀x', 2), '😀');
  assert.equal(safeSlice('abc', 2), 'ab');
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(safeSlice('😀😀', 3)), false);
});





