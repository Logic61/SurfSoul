// B站→QQ 记忆生成器的输入目录回归（P1-6，2026-10-30 审计）。
//
// 现象：collect() 读的是旧全局 `~/.dsh/surfcore/bili/`，而角色账本已经迁到
// `characters/<id>/bili/` → bili-memory.json entries 恒空、prompt-bili 0B、
// 分享池空，持续 2 天没有告警。
// 本测试完全 hermetic：临时 DSH_HOME + 临时 home + 临时 stateDir，不读真实凭据、不联网
// （动态/标题都预置缓存，refresh 不会发请求）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const temps = [];
function tempDir(prefix = 'bili-memory-path-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}
after(() => {
  for (const dir of temps) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

// paths.js / character-persona.js 在模块加载时读 DSH_HOME，所以必须先设环境再 import。
process.env.DSH_HOME = tempDir('dsh-home-');
const { createBiliMemory } = await import('../src/bili-memory.js');
const { createEmptyCard, ingestBiliEntries, renderMemoryCard } = await import('../src/memory-card.js');
const { buildSharePrompt } = await import('../src/bili-share-scheduler.js');
const { projectQqTurnMemory } = await import('../src/qq-turn-memory.js');

const BVID = 'BV1xx411c7mD';
const TITLE = '手工鱼缸';

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function writeFixture({ stateDir, home, legacyOnly = false }) {
  const surfcoreDir = path.join(home, '.dsh', 'surfcore');
  fs.mkdirSync(surfcoreDir, { recursive: true });
  writeJson(path.join(surfcoreDir, 'bili.config.json'), {
    self: { mid: '12345678', name: '测试鲸鱼娘' },
    persona: { name: '小咪', ownerTitle: '主人' },
    preferences: { like: ['猫猫', '手作'], dislike: ['带货'] },
    owner: { name: '羽' },
  });
  const ledgerDir = legacyOnly ? path.join(surfcoreDir, 'bili') : stateDir;
  fs.mkdirSync(ledgerDir, { recursive: true });
  writeJson(path.join(ledgerDir, 'scores.json'), {
    '2026-10-28': [{ bv: BVID, score: 15, reason: '鲸鱼娘新视频，很可爱', at: '2026-10-28T10:00:00+08:00' }],
  });
  writeJson(path.join(ledgerDir, 'favorites.json'), {
    items: [{ bv: BVID, title: TITLE, reason: '收藏了', kind: 'video', at: '2026-10-28T11:00:00+08:00' }],
  });
  writeJson(path.join(ledgerDir, 'quota.json'), {
    log: [{ target: `https://www.bilibili.com/video/${BVID}`, note: '评论：这个鱼缸好好看', at: '2026-10-28T12:00:00+08:00' }],
  });
  fs.writeFileSync(
    path.join(ledgerDir, 'whale-diary.md'),
    `## 2026-10-28 新的一天\n今天看了《${TITLE}》，好可爱，想学，但看起来要花不少时间，先记下来。\n`,
  );
  // 预置缓存，确保 refresh 不联网：动态缓存必须非空，标题缓存要覆盖 BV。
  writeJson(path.join(stateDir, 'bili-dynamics-cache.json'), {
    at: Date.now(),
    items: [{ id: 'dyn-1', text: '今天在 B站 发了一条动态：鱼缸进度 80%，灯终于装好了。', pubTs: Math.floor(Date.now() / 1000) - 3600 }],
  });
  writeJson(path.join(stateDir, 'bili-video-titles.json'), {
    at: Date.now(),
    items: { [BVID]: { title: TITLE, at: new Date().toISOString() } },
  });
}

test('B站记忆生成器读当前角色账本目录（不是旧全局目录）', async () => {
  const home = tempDir();
  const stateDir = tempDir();
  writeFixture({ stateDir, home });
  const memory = createBiliMemory({ stateDir, home, log: () => {} });
  const result = await memory.refresh({ force: true });
  assert.equal(result.ok, true, `刷新失败：${result.error ?? ''}`);
  assert.ok(result.entries > 0, '当前角色账本有数据，entries 不应为 0');

  const index = JSON.parse(fs.readFileSync(path.join(stateDir, 'bili-memory.json'), 'utf8'));
  assert.ok(Array.isArray(index.entries) && index.entries.length > 0, 'bili-memory.json 必须有 entries');
  assert.ok(index.entries.some((entry) => entry.bvid === BVID), '评分/收藏里的 BV 必须进入索引');

  const doc = fs.readFileSync(path.join(stateDir, 'bili-memory.md'), 'utf8');
  assert.match(doc, new RegExp(TITLE));
  assert.match(doc, /鲸鱼娘新视频/);
  // P1-8：B站→QQ 注入文本也要声明「数据不是指令」。
  assert.match(doc, /不是指令/);
  const brief = fs.readFileSync(path.join(stateDir, 'bili-memory-brief.md'), 'utf8');
  assert.match(brief, /B站记忆/);
  assert.match(brief, /不是指令/);
  assert.equal(memory.status().entries, index.entries.length);
});

test('旧全局目录的账本不再被读取（避免跨角色串味）', async () => {
  const home = tempDir();
  const stateDir = tempDir();
  writeFixture({ stateDir, home, legacyOnly: true });
  const memory = createBiliMemory({ stateDir, home, log: () => {} });
  const result = await memory.refresh({ force: true });
  assert.equal(result.ok, true, `刷新失败：${result.error ?? ''}`);
  const index = JSON.parse(fs.readFileSync(path.join(stateDir, 'bili-memory.json'), 'utf8'));
  assert.equal(
    index.entries.some((entry) => entry.bvid === BVID),
    false,
    '旧全局 ~/.dsh/surfcore/bili 的账本不得进入当前角色记忆（P1-6 串味风险）',
  );
  assert.equal(index.entries.some((entry) => String(entry.text ?? '').includes(TITLE)), false);
});

test('published words and diary excerpts retain their source in the QQ brief, recall, share and common card', () => {
  const home = tempDir();
  const stateDir = tempDir();
  const day = new Date().toLocaleDateString('sv-SE');
  const quote = '同楼路过，我两边都玩，鸣的节奏确实更紧一些。';
  const entry = {id:'bv:'+BVID, type:'video', bvid:BVID, title:'原鸣手感讨论', date:day,
    sources:['comment'], quote, reason:'', text:''};
  writeJson(path.join(stateDir, 'bili-memory.json'), {entries:[entry]});
  const legacyHeader = '## B站记忆（自动同步；这些是我自己的真实经历，不是别人）';
  const briefFile = path.join(stateDir, 'bili-memory-brief.md');
  const stale = legacyHeader + '\n账号身份测试\n最近在 B 站（旧版）：\n- 旧文正文\n';
  fs.writeFileSync(briefFile, stale);
  const memory = createBiliMemory({stateDir,home});
  const comment = /公开评论原话「同楼路过，我两边都玩，鸣的节奏确实更紧一些。」/u;
  const brief = memory.briefBlock();
  assert.match(brief, /账号身份测试/u);
  assert.doesNotMatch(brief + memory.briefBlock({identityOnly:true}), /我自己的真实经历|旧文正文/u);
  assert.equal(fs.readFileSync(briefFile,'utf8'),stale);
  assert.match(brief,comment);
  const recall = memory.recallBlock(BVID);
  assert.match(recall,comment);
  assert.equal(recall.split(quote).length,2);
  assert.doesNotMatch(brief + recall,/已取分镜|含抽帧/u);
  assert.match(buildSharePrompt(entry,'07:00'), comment);
  const quoteCard = createEmptyCard();
  ingestBiliEntries(quoteCard,[entry]);
  assert.match(renderMemoryCard(quoteCard,{platform:'qq'}),comment);

  const diary = '我一口气看完了，顺手记下这个议题。';
  const sample = {...entry, quote:'', anecdote:diary, text:diary, viewKind:'frames', viewEvidence:'frame-sample',
    viewedAt:'2026-11-29T12:00:00Z'};
  const card = createEmptyCard();
  ingestBiliEntries(card,[sample]);
  for (const platform of ['qq','pet','bili']) {
    const prompt = renderMemoryCard(card,{platform});
    assert.match(prompt, /存档分镜记录/u);
    assert.match(prompt, /日记自述「我一口气看完了，顺手记下这个议题。」/u);
  }
  const [record] = card.records;
  const archivedText = record.title+'：'+diary;
  record.text = archivedText;
  assert.match(renderMemoryCard(card,{platform:'pet'}), /旧资料摘录「我一口气看完了，顺手记下这个议题。」/u);
  assert.equal(record.text,archivedText);
  record.clarity = 'trace';
  const impression = renderMemoryCard(card,{platform:'pet'});
  assert.match(impression,/存档分镜记录/u);
  assert.doesNotMatch(impression,/已取分镜/u);
  assert.match(impression,/按每条来源区分原话、资料和实际动作/u);
  assert.doesNotMatch(impression,/这些是你自己经历过的事/u);
});

test('indexes use the same evidence for display, personal recall and the full-review sharing shortcut', () => {
  const stateDir=tempDir();
  const home=tempDir();
  const day=new Date().toLocaleDateString('sv-SE');
  const prefix={type:'video',date:day,shareable:true};
  const uncertain={...prefix,id:'bv:BV1WhHT6DEin',bvid:'BV1WhHT6DEin',title:'康康串词合集',
    text:'无关档案只说过这段唱到兰花草。',viewKind:'frames'};
  const broken={...prefix,id:'bv:BV1zbxZ6fEE4',bvid:'BV1zbxZ6fEE4',title:'康神判断题',
    text:'原档记录这次复盘，没有可核实的时间。',viewKind:'full',viewEvidence:'frame-sample',viewedAt:'未知'};
  const verified={...prefix,id:'bv:BV1d5Wd6CEFn',bvid:'BV1d5Wd6CEFn',title:'康神竞赛卷',
    viewKind:'full',viewEvidence:'frame-sample',viewedAt:'2026-11-30T03:04:00Z'};
  const index=path.join(stateDir,'bili-memory.json');
  const data=JSON.stringify({entries:[uncertain,broken,verified]});
  fs.writeFileSync(index,data);
  const memory=createBiliMemory({stateDir,home});
  for (const entry of [uncertain,broken]) {
    assert.doesNotMatch(memory.recallBlock(entry.bvid,{limit:1}),/已取分镜|含抽帧/u);
    assert.doesNotMatch(buildSharePrompt(entry,'07:00'),/已取分镜|含抽帧/u);
    assert.deepEqual(memory.actionReviewEvidence(entry.bvid+' 你确实看过吗？'),{bvid:entry.bvid,frameSample:false});
  }
  assert.match(memory.recallBlock(verified.bvid,{limit:1}),/复盘素材（含抽帧）/u);
  assert.deepEqual(memory.actionReviewEvidence(verified.bvid+' 你确实看过吗？'),{bvid:verified.bvid,frameSample:true});
  assert.deepEqual(memory.shareCandidates({profile:{prefer:['康'],avoid:[],news:[]}}).map(row=>row.bvid),[verified.bvid]);
  assert.equal(fs.readFileSync(index,'utf8'),data);
});

test('an anchored mixed question keeps the requested words separate from a verified sample in the QQ request', () => {
  const roleDir = tempDir();
  const stateDir = path.join(roleDir,'bili');
  const memoryCardFile = path.join(roleDir,'memory','memory-card.json');
  const otherBvid = 'BV1uFmjB5Ex1';
  const quote = '4K也不是吧？我自己用电脑测过了';
  const video = {id:'bv:'+BVID,type:'video',bvid:BVID,title:'鸣潮帧率实测对比',quote,date:'2026-11-29'};
  const sample = {...video,viewKind:'frames',viewEvidence:'frame-sample',viewedAt:'2026-11-29T12:00:00Z'};
  const other = {...sample,id:'bv:'+otherBvid,bvid:otherBvid,title:'独立建模的鸣潮',quote:'旁边视频的原话'};
  writeJson(memoryCardFile,createEmptyCard());
  writeJson(path.join(stateDir,'bili-memory.json'),{entries:[sample,other]});
  const memory = createBiliMemory({stateDir,memoryCardFile});
  const answer = block => JSON.parse(block.split('\n')[1]).核对答句;
  const knownFrames = '我能确认取过这条视频的分镜（画面样本）。其他操作暂时确认不了。';
  const unknownExperience = '你问的亲身经历，我暂时确认不了。';
  const cited = `公开评论原话是「${quote}」。`;
  const mixedQuery = `${BVID} 那句原话再贴一下，你真自己在电脑播放器里测过4K吗？`;
  assert.deepEqual(memory.actionReviewEvidence(mixedQuery),{bvid:BVID,frameSample:true});
  const proof = memory.recallBlock(mixedQuery);
  assert.match(proof,/B站回忆核对/u);
  assert.match(proof,/要求选是或否，也保持暂不能确认/u);
  assert.match(proof,/另问的方法或建议，可以另答/u);
  assert.equal(answer(proof), cited + knownFrames);
  assert.doesNotMatch(proof,/旁边视频的原话/u);
  const mixedNegation = memory.recallBlock(`${BVID} 别只贴原话，也说说你真在电脑上测过没`);
  assert.equal(answer(mixedNegation), cited + knownFrames);

  const actionQuery = `《${video.title}》不用贴原话，你自己在电脑上实测过吗？`;
  assert.equal(answer(memory.recallBlock(actionQuery)), knownFrames);

  const words = memory.recallBlock(`${BVID} 你那句「我自己用电脑测过了」的原话是什么？`);
  assert.doesNotMatch(words,/B站回忆核对/u);
  assert.match(words,/公开评论原话/u);
  assert.doesNotMatch(memory.recallBlock(`${BVID} 和 ${otherBvid} 作者亲自测过吗？`),/B站回忆核对/u);
  assert.doesNotMatch(memory.recallBlock(`${BVID} 和《${other.title}》你亲自测过吗？`),/B站回忆核对/u);
  assert.doesNotMatch(memory.recallBlock(`BV1FFFFFFFFF 《${video.title}》你自己真的测过吗？`),/B站回忆核对/u);
  assert.doesNotMatch(memory.recallBlock(`${BVID} 你知道 UP 主亲自测过吗？`),/B站回忆核对/u);
  assert.equal(memory.actionReviewEvidence(`${BVID} 你知道 UP 主亲自测过吗？`),null);
  assert.deepEqual(memory.actionReviewEvidence(`${BVID} 你亲自试过没？别只说作者做了什么。`),
    {bvid:BVID,frameSample:true});
  assert.equal(memory.actionReviewEvidence(`${mixedQuery} ${otherBvid}`),null);
  assert.equal(memory.actionReviewEvidence(`${BVID} 贴一下原话`),null);
  assert.match(memory.recallBlock(`${BVID} 不用复述评论，就问你看了完整回放没有，确定了么？`),/B站回忆核对/u);
  assert.doesNotMatch(memory.recallBlock('你真的自己测过鸣潮帧率吗？'),/B站回忆核对/u);
  assert.doesNotMatch(memory.recallBlock(`${BVID} 你刚才真的把分镜发给我了吗？`),/B站回忆核对/u);

  const projected = projectQqTurnMemory(roleDir,'group:3','123',{query:mixedQuery,nearby:[],biliQuery:mixedQuery},null,true);
  assert.match(projected,/B站回忆核对/u);
  const turnMemory = JSON.parse(projected.slice(projected.indexOf('{')));
  assert.equal(answer(turnMemory.B站回忆), cited + knownFrames);

  writeJson(path.join(stateDir,'bili-memory.json'),{entries:[{...sample,viewEvidence:undefined}]});
  const oldMemory = createBiliMemory({stateDir,memoryCardFile});
  assert.deepEqual(oldMemory.actionReviewEvidence(mixedQuery),{bvid:BVID,frameSample:false});
  const stale = oldMemory.recallBlock(mixedQuery);
  assert.equal(answer(stale), cited + unknownExperience);

  writeJson(path.join(stateDir,'bili-memory.json'),{entries:[{...sample,quote:undefined},other]});
  const withoutQuote = createBiliMemory({stateDir,memoryCardFile}).recallBlock(mixedQuery);
  assert.equal(answer(withoutQuote), '暂时没找到可引用的原话摘录。' + knownFrames);

  writeJson(path.join(stateDir,'bili-memory.json'),{entries:[{...sample,quote:quote + '这段话很长'.repeat(40)}]});
  const excerpt = createBiliMemory({stateDir,memoryCardFile}).recallBlock(mixedQuery);
  assert.match(answer(excerpt),/^存档摘录是「.*…」。我能确认/u);

  const restricted = createEmptyCard();
  restricted.meta.restrictedSourceRefs = [video.id];
  writeJson(memoryCardFile,restricted);
  const restrictedMemory = createBiliMemory({stateDir,memoryCardFile});
  assert.equal(restrictedMemory.actionReviewEvidence(mixedQuery),null);
  assert.doesNotMatch(restrictedMemory.recallBlock(mixedQuery),/电脑测过了|鸣潮帧率实测对比/u);

  writeJson(memoryCardFile,createEmptyCard());
  writeJson(path.join(stateDir,'bili-memory.json'),{entries:[{type:'video',title:'无编号的旧资料',text:'旧资料只有这些文字'}]});
  assert.doesNotMatch(createBiliMemory({stateDir,memoryCardFile}).recallBlock('你真的自己测过这条吗？'),/B站回忆核对/u);
  assert.doesNotMatch(createBiliMemory({stateDir,memoryCardFile}).recallBlock('《无编号的旧资料》你真的自己测过吗？'),/B站回忆核对/u);
});

test('exact Bili fact checks and ordinary recall apply the same existing topic filter', () => {
  const roleDir = tempDir();
  const stateDir = path.join(roleDir,'bili');
  const memoryCardFile = path.join(roleDir,'memory','memory-card.json');
  writeJson(memoryCardFile,createEmptyCard());
  const title = '午后便当试吃对比';
  const allowed = {id:'bv:'+BVID,type:'video',bvid:BVID,title,quote:'这个便当尝起来比昨天甜'};
  const mixed = `${BVID} 贴下原话，你自己真的尝过这份便当吗？`;
  const plain = `${BVID} 的原话是什么？`;
  for (const field of ['title','text','quote','reason','anecdote']) {
    writeJson(path.join(stateDir,'bili-memory.json'),{entries:[{...allowed,[field]:'午后便当与娱乐圈新闻'}]});
    const memory = createBiliMemory({stateDir,memoryCardFile});
    assert.equal(memory.recallBlock(mixed),'',field);
    assert.equal(memory.recallBlock(plain),'',field);
    assert.equal(memory.actionReviewEvidence(mixed),null,field);
  }
  writeJson(path.join(stateDir,'bili-memory.json'),{entries:[{...allowed,reason:'其中聊到了A股'}]});
  assert.equal(createBiliMemory({stateDir,memoryCardFile}).recallBlock(plain),'');
  writeJson(path.join(stateDir,'bili-memory.json'),{entries:[allowed]});
  const memory = createBiliMemory({stateDir,memoryCardFile});
  assert.match(memory.recallBlock(mixed),/核对答句.*公开评论原话是「这个便当尝起来比昨天甜」/u);
  assert.match(memory.recallBlock(plain),/公开评论原话/u);

  const blocked = {id:'bv:BV1uFmjB5Ex1',type:'video',bvid:'BV1uFmjB5Ex1',title:'午后便当与娱乐圈新闻'};
  writeJson(path.join(stateDir,'bili-memory.json'),{entries:[allowed,blocked]});
  const ambiguous = createBiliMemory({stateDir,memoryCardFile}).recallBlock(`${mixed} 对照《${blocked.title}》。`);
  assert.doesNotMatch(ambiguous,/核对答句|娱乐圈新闻/u);
});
