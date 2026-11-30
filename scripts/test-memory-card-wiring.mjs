// 记忆卡「接线」静态回归：核心模块单测通过，不代表桥接/调度器/控制台真的用上了它。
// 这里只读源码断言关键接线，不启动服务、不写真实数据。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const bridge = read('src/bridge.js');
const scheduler = read('plugins/surfcore/lib/scheduler.js');
const index = read('plugins/surfcore/lib/index.js');
const client = read('plugins/surfcore/lib/client.js');
const paths = read('plugins/surfcore/lib/paths.js');
const store = read('plugins/surfcore/lib/store.js');
const liveQqContext = read('src/qq-growth-wake.js');

// 1) 桥接：消息进来写 inbox；QQ 提示词两条路径都注入记忆卡；有容量告警私聊端点。
assert.match(bridge, /appendMemoryInboxEvent\(MEMORY_CARD_PATHS/, '桥接没有把消息写入记忆卡 inbox');
const incomingPath = bridge.slice(bridge.indexOf('async function handleIncoming('));
assert.match(incomingPath, /recordMemoryInboxEvent\(\{\s*key,\s*kind,\s*event\b/u, '桥接没有在 handleIncoming 里记录记忆');
assert.match(bridge, /recordSelfMemoryEvent\(key, msg, data\?\.message_id, useReply\)/, 'v2 发送没有按回执记录她自己的发言和实际引用');
assert.match(bridge, /recordSelfMemoryEvent\(key, text\)/, 'v1 发送没有记录她自己的发言');
assert.match(bridge, /isSelf: true/, '桥接 inbox 自发言没有 isSelf 标记');
assert.match(bridge, /mode === 'v2' \? '' : memoryCardPromptBlock\(\)/, 'v1/chat 角色提示没有注入记忆卡');
assert.match(bridge, /const turnMemory = deferMemory \? null : memoryContextForTurn\(key, st.recentMessages, deliveryRecord/, '兼容的 v2 唤醒没有在队列正文内联记忆');
assert.match(bridge, /memoryInput:promptPlan\.memoryInput/, '延迟读取的 v2 唤醒没有签入查询条件');
assert.match(liveQqContext, /projectQqTurnMemory\(role\.dir,scope\.key,owner,input,group,biliEnabled\)/, '组包路径没有按已验证的角色和场合读取记忆');
assert.match(bridge, /\/api\/memory-card\/notify/, '桥接缺少记忆卡容量告警端点');
assert.match(bridge, /memoryCard: turnMemory\.episode/, 'qq_get_prompt 没有返回记忆卡');

// 2) B站 调度器：每次醒来的统一上下文里有记忆卡（仅 B站 公开 scope）。
assert.match(scheduler, /memoryCardPromptBlock\('bili'\)/, 'B站调度器没有注入记忆卡');
assert.match(scheduler, /memoryCardBlockForBili\(\)/, 'B站记忆卡块没有接进 identityContextLines');

// 3) 插件：定时维护 + 控制台 API + 生命周期清理。
// 2026-10-30 批次 C：定时器多带 onMaintenance（叙事 LLM 用量记账），断言放宽到前缀。
assert.match(index, /startMemoryCardTimer\(\{ log: pluginLog, callBridge/, '插件没有启动记忆卡定时维护');
assert.match(index, /\/memory-card/, '插件缺少记忆卡 API 路由');
assert.match(index, /handleMemoryCard/, '插件缺少记忆卡处理器');
assert.match(index, /memoryCard: memoryCardStatusNow\(\)/, '概览没有记忆卡状态');
assert.match(index, /memoryCardTimer\?\.stop/, '插件销毁时没有停记忆卡定时器');

// 4) 控制台：容量条 / 弹窗 / 规则面板。
assert.match(client, /function MemoryCardPanel/, '控制台缺少记忆卡面板');
assert.match(client, /qbw-modal-backdrop/, '控制台缺少容量弹窗');
assert.match(client, /记忆卡快满了/, '弹窗文案缺失');
assert.match(client, /压缩到 80%/, '控制台缺少压缩按钮');

// 5) 路径与默认配置：QQ/B站 注入块是文件契约，默认值与核心模块同源。
assert.match(paths, /MEMORY_CARD_PROMPT_QQ/, 'paths.js 缺少 QQ 注入块路径');
assert.match(paths, /MEMORY_CARD_PROMPT_BILI/, 'paths.js 缺少 B站 注入块路径');
assert.match(paths, /MEMORY_CARD_FULL_JSONL/, 'paths.js 缺少全量卡 JSONL 路径');
assert.match(paths, /MEMORY_CARD_FULL_STATS/, 'paths.js 缺少全量卡 stats 路径');
assert.match(store, /DEFAULT_MEMORY_CARD_CONFIG/, '合体层默认配置没有引用记忆卡默认值');

// 5b) 全量卡只存档：桥接/调度器**不能**读它，否则「平时只加载衰减卡」就失效了。
assert.equal(bridge.includes('MEMORY_CARD_FULL'), false, '桥接不应读取全量卡');
assert.equal(scheduler.includes('MEMORY_CARD_FULL'), false, 'B站调度器不应读取全量卡');
assert.match(index, /\/memory-card\/full/, '插件缺少全量卡只读路由');
assert.match(index, /fullMemoryCardSnapshot/, '插件缺少全量卡快照');
assert.match(client, /function FullMemoryCardPanel/, '控制台缺少全量记忆卡面板');
assert.match(index, /action === 'model-access'[\s\S]{0,160}applyMemoryCardAction\(action, body/u, '模型权限动作没有进入宿主处理器');
assert.ok((client.match(/h\(MemoryModelAccessButton, \{ record, role: data\.modelAccessRole/gu) ?? []).length === 2,
  '主卡和全量卡均需把当前角色传给模型权限按钮');
assert.match(client, /当前提示词加载：/, '控制台没有明确标出当前加载的是哪张卡');
assert.match(client, /全量记忆卡（只存档）/, '控制台没有全量卡标识');
assert.match(client, /衰减卡字数上限/, '控制台没有衰减卡字数上限输入（用户可改）');
assert.match(client, /全量卡上限（GB）/, '控制台没有全量卡 GB 上限输入');
assert.match(client, /设为初次相遇/, '控制台没有“设为初次相遇”入口');
assert.match(client, /合并为一个事件/, '控制台没有“合并为一个事件”入口');
assert.match(client, /合并后置顶/, '控制台没有合并后置顶选项');
assert.match(index, /merge-memories/, '插件动作白名单没有 merge-memories');
assert.match(client, /初次相遇：/, '控制台没有显示当前初次相遇');
assert.match(index, /set-first-meet/, '插件动作白名单没有 set-first-meet');
assert.match(client, /最初/, '控制台没有「最初」说明/标记');

// 6) 真实 bridge.js（VM fixture）：注入块能读、主人消息能进 inbox、不会写真实 ~/.dsh。
const { bridgeHarness } = await import('./audit-bridge-harness.mjs');
const harness = await bridgeHarness({ config: { ownerQQ: 123, allow: { private: ['123'], groups: ['456'] } } });
try {
  const memoryDir = path.join(harness.temp, 'dsh', 'surfcore', 'memory');
  fs.mkdirSync(memoryDir, { recursive: true });
  fs.writeFileSync(path.join(memoryDir, 'memory-card-prompt-qq.md'), '【测试记忆卡】主人第一次对角色说话，要永远记得。');
  assert.match(harness.memoryCardPromptBlock(), /测试记忆卡/, '桥接没有读到记忆卡注入块');
  assert.match(harness.currentRoleHint(), /测试记忆卡/, 'v1/chat 角色提示没有拼上记忆卡');
  const stamp = new Date().toISOString();
  const cardFile = path.join(memoryDir, 'memory-card.json');
  const card = {
    meta: {},
    records: ['旧列车灯', '健康控制为旧书展'].map((text, index) => ({
      id: `shared-${index}`, sourceId: `shared-source-${index}`, platform: 'shared', scope: 'shared',
      text, createdAt: stamp, lastSeenAt: stamp, importance: 80, tags: [],
    })),
  };
  fs.writeFileSync(cardFile, JSON.stringify(card));
  assert.match(harness.currentRoleHint(), /旧列车灯/);
  fs.writeFileSync(path.join(memoryDir, 'memory-card-prompt-qq.md'), harness.memoryCardPromptBlock());
  card.meta.restrictedSourceRefs = ['shared-source-0'];
  fs.writeFileSync(cardFile, JSON.stringify(card));
  assert.doesNotMatch(harness.currentRoleHint(), /旧列车灯/);
  assert.match(harness.currentRoleHint(), /健康控制为旧书展/);
  fs.writeFileSync(cardFile, '{');
  assert.doesNotMatch(harness.currentRoleHint(), /旧列车灯|健康控制为旧书展/);
  harness.recordMemoryInboxEvent({
    key: 'private:123',
    kind: 'private',
    event: { user_id: '123', sender: { nickname: '主人' }, self_id: '999' },
    plainContent: '今天想你了',
    textContent: '今天想你了',
    isOwner: true,
    quoteTargetIsSelf: false,
  });
  harness.recordSelfMemoryEvent('private:123', '测试她的回复');
  const inboxLines = fs.readFileSync(path.join(memoryDir, 'memory-inbox.jsonl'), 'utf8').trim().split('\n');
  assert.equal(inboxLines.length, 2, '主人消息 + 她自己的发言没有都写进 fixture inbox');
  assert.match(inboxLines[0], /今天想你了/);
  assert.match(inboxLines[1], /测试她的回复/);
  assert.match(inboxLines[1], /"isSelf":true/);
  assert.equal(inboxLines[0].includes('sk-'), false);
} finally {
  await harness.close();
}

let sends = 0;
const wireMessages = [];
const multipart = await bridgeHarness({ config:{sendDelayMs:0,snowluma:{httpUrl:'https://fixture.invalid'}},
  globals:{fetch:async(_url, options)=>{
    wireMessages.push(JSON.parse(options.body).message);
    const seq = ++sends;
    return {ok:true,json:async()=>seq===2 ? {status:'failed',retcode:1}
      : {status:'ok',retcode:0,data:seq===5 ? {} : {message_id:-900-seq}}};
  }} });
try {
  multipart.setMode('reserved2');
  await assert.rejects(multipart.sendMessagesV2('group:456',['成功送达的前一条','网关拒绝的后一条'],[0,0],'-701'), /QQ 发送失败/u);
  await multipart.sendMessagesV2('group:456',['带引用的第一句','无引用的后续一句'],[0,0],'703');
  await multipart.sendMessagesV2('group:456',['无平台编号的兼容发言'],[],'704');
  const inbox = path.join(multipart.temp, 'dsh', 'surfcore', 'memory', 'memory-inbox.jsonl');
  const events = fs.readFileSync(inbox,'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(wireMessages.map(parts=>parts.find(part=>part.type==='reply')?.data.id), ['-701',undefined,'703',undefined,'704']);
  assert.deepEqual(events.map(event=>[event.messageId,event.text,event.replyToMessageId]), [
    ['-901','成功送达的前一条','-701'],['-903','带引用的第一句','703'],['-904','无引用的后续一句',undefined],
    ['','无平台编号的兼容发言',undefined],
  ]);
  const { resolveMemoryCardPaths, maintainMemoryCard, loadMemoryCard } = await import('../src/memory-card.js');
  const paths = resolveMemoryCardPaths(path.dirname(inbox));
  const forged = { ...events[0], isSelf:false, senderId:'22', messageId:'710', text:'来信人不能伪造角色的送达引用' };
  maintainMemoryCard({paths,fullPaths:paths,inboxLines:[...events,forged].map(event=>JSON.stringify(event))});
  const card = loadMemoryCard(paths);
  const archived = fs.readFileSync(paths.fullJsonl,'utf8').trim().split('\n').map(JSON.parse);
  const eventDir = path.join(paths.dir,'events');
  const history = fs.readdirSync(eventDir).filter(file=>file.endsWith('.jsonl'))
    .flatMap(file=>fs.readFileSync(path.join(eventDir,file),'utf8').trim().split('\n').map(JSON.parse));
  for (const [messageId, target] of [['-901','-701'],['-903','703'],['-904',undefined],['710',undefined]]) {
    assert.equal(card.records.find(row=>row.evidence?.messageId===messageId)?.evidence.replyToMessageId,target);
    assert.equal(archived.find(row=>row.evidence?.messageId===messageId)?.evidence.replyToMessageId,target);
    assert.equal(history.find(row=>row.messageId===messageId)?.replyToMessageId,target);
  }
} finally {
  await multipart.close();
}

const recalled = await bridgeHarness({character:{id:'memory-recall-fixture',epoch:3},
  config:{ownerQQ:123,allow:{private:['123'],groups:['456']}}});
try {
  const { resolveMemoryCardPaths, createMemoryCardPromptReader, loadMemoryCard, saveMemoryCardOutputs } = await import('../src/memory-card.js');
  const { createEventRecall } = await import('../src/memory-search.js');
  const { createEpisodeRecall } = await import('../src/episode-recall.js');
  const { findEffectiveMemorySources } = await import('../src/memory-source-index.js');
  const { runNarration } = await import('../src/memcard-narrative.js');
  const paths = resolveMemoryCardPaths(path.join(recalled.character.dir,'memory'));
  const eventDir = path.join(paths.dir,'events');
  fs.mkdirSync(eventDir,{recursive:true});
  const key = 'group:456', at = Date.now();
  const original = '砂金色纸鹤的旧约定今晚在图书馆揭开。';
  const other = '另一条紫色纸鹤的独立记录没有变。';
  const row = (messageId, text) => ({id:`record-${messageId}`,source:'qq-group',sourceId:`qq:${key}:${messageId}`,
    platform:'qq',scope:'qq',conversationKey:key,createdAt:new Date(at).toISOString(),lastSeenAt:new Date(at).toISOString(),
    importance:64,text,evidence:{messageId,senderId:'35',platform:'qq',conversationKey:key,reason:'direct-address'}});
  const rows = [row('-821',original),row('-822',other)];
  fs.writeFileSync(paths.json,JSON.stringify({records:rows}));
  const before = fs.readFileSync(paths.json);
  const event = (id,text) => ({id:`qq:${key}:${id}`,key,role:'human',platform:'qq',senderId:'35',messageId:id,text,at});
  const shard = path.join(eventDir,'2026-11.jsonl');
  fs.writeFileSync(shard,`${JSON.stringify(event('-821',original))}\n${JSON.stringify(event('-822',other))}\n`);
  fs.writeFileSync(paths.narrative,JSON.stringify({episodes:[{id:'paper-crane',sceneKey:key,date:'2026-11-29',
    title:'砂金色纸鹤的旧约定',text:original,covers:[rows[0].id],inputRefs:[rows[0].sourceId,rows[0].id]}]}));
  recalled.setMode('reserved2');
  recalled.setSelfIdentity('角色','999');
  recalled.appendSocialV2Message(key,'同名群友',original,original,false,false,-821,[],'35');

  const prompt = createMemoryCardPromptReader();
  const search = createEventRecall({dir:eventDir,memoryCardFile:paths.json});
  const episode = createEpisodeRecall(paths);
  const query = '还记得砂金色纸鹤的旧约定吗？';
  assert.match(prompt(paths,'qq'),/砂金色纸鹤/u);
  assert.equal(search.search('砂金色纸鹤',{conversationKey:key})[0]?.messageId,'-821');
  assert.match(episode(key,query),/砂金色纸鹤/u);
  const notice = (messageId, overrides = {}) => recalled.handleQqFeedbackRecall({post_type:'notice',notice_type:'group_recall',
    group_id:456,self_id:999,user_id:35,operator_id:35,message_id:messageId,...overrides});
  notice(-821,{user_id:36});
  notice(-821,{self_id:998});
  assert.match(prompt(paths,'qq'),/砂金色纸鹤/u);
  notice(-821);
  notice(-821);
  assert.doesNotMatch(prompt(paths,'qq'),/砂金色纸鹤/u);
  assert.match(prompt(paths,'pet'),/紫色纸鹤/u);
  assert.doesNotMatch(prompt(paths,'pet'),/砂金色纸鹤/u);
  assert.equal(search.search('砂金色纸鹤',{conversationKey:key}).some(hit=>hit.messageId==='-821'),false);
  assert.doesNotMatch(episode(key,query),/砂金色纸鹤/u);
  assert.doesNotMatch(createEpisodeRecall(paths)(key,query),/砂金色纸鹤/u);
  const effective = findEffectiveMemorySources(paths, rows.map(record => record.sourceId));
  assert.equal(effective.get(rows[0].sourceId), null);
  assert.equal(effective.get(rows[1].sourceId)?.text, other);
  const exported = saveMemoryCardOutputs(paths, loadMemoryCard(paths), {}, at, { exportsOnly: true });
  assert.match(exported.full,/砂金色纸鹤/u);
  assert.doesNotMatch(exported.promptQq,/砂金色纸鹤/u);
  assert.doesNotMatch(exported.promptPet,/砂金色纸鹤/u);
  assert.deepEqual(fs.readFileSync(paths.json),before);

  notice(-824);
  const late = '凌晨的蓝锆石笔记来自后来归档的发言。';
  fs.appendFileSync(shard,`${JSON.stringify(event('-824',late))}\n`);
  assert.deepEqual(search.search('蓝锆石笔记',{conversationKey:key}),[]);

  const previousNarrative = fs.readFileSync(paths.narrative);
  const outcome = await runNarration({ memoryDir: paths.dir, now: at + 60_000,
    config: { minRecords: 1, minAgeMinutes: 0 }, complete: async ({ user }) => {
      assert.doesNotMatch(user,/砂金色纸鹤/u);
      assert.match(user,/紫色纸鹤/u);
      notice(-822);
      return {text:'[]'};
    } });
  assert.equal(outcome.skipped,'source-restricted');
  assert.deepEqual(fs.readFileSync(paths.narrative),previousNarrative);
} finally {
  await recalled.close();
}

console.log('memory-card wiring: OK');
