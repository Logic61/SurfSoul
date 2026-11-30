/**
 * 记忆卡插件侧集成测试（临时 DSH_HOME + 临时 QQBOT_ROOT，不碰真实数据）。
 *
 * 覆盖：
 *   · 维护器真的读 inbox / bili-memory.json 并写 4 份文件；
 *   · 控制台动作（pin / add / forget / compact / ack）能落盘；
 *   · B站 注入块可读、且不会把 QQ 私事带过去。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'surfcore-memory-card-'));
const dshHome = path.join(tempRoot, 'dsh');
const qqbotRoot = path.join(tempRoot, 'qqbot');
fs.mkdirSync(path.join(dshHome, 'surfcore', 'memory'), { recursive: true });
fs.mkdirSync(path.join(qqbotRoot, 'state'), { recursive: true });
fs.mkdirSync(path.join(qqbotRoot, 'src'), { recursive: true });
fs.writeFileSync(path.join(qqbotRoot, 'config.json'), '{"ownerQQ":10001}\n');
fs.writeFileSync(path.join(qqbotRoot, 'src', 'bridge.js'), '// fake root for test\n');
fs.writeFileSync(path.join(dshHome, 'surfcore', 'config.json'), `${JSON.stringify({
  admin: { qq: '10001', biliMid: '', biliName: '', displayName: '主人', gentle: true },
  memoryCard: { enabled: true, maxChars: 3000, injectMaxChars: { qq: 800, bili: 600 }, notifyOwner: false },
}, null, 2)}\n`);

process.env.DSH_HOME = dshHome;
process.env.SURFCORE_QQBOT_ROOT = qqbotRoot;
process.env.SURFCORE_DISABLE_MEMORY_TIMER = '1';
process.env.SURFCORE_SKIP_AUTOSTART = '1';
process.env.SURFCORE_DISABLE_CHARACTER_MIGRATION = '1';

const now = Date.now();
fs.writeFileSync(path.join(dshHome, 'surfcore', 'memory', 'memory-inbox.jsonl'), [
  JSON.stringify({ at: new Date(now - 60_000).toISOString(), kind: 'private', sender: '主人', senderId: '10001', isOwner: true,
    private: true, direct: true, conversationKey: 'private:10001', messageId: '901', text: '第一次跟角色说：以后就是一家人了' }),
  JSON.stringify({ at: new Date(now - 30_000).toISOString(), kind: 'group', sender: 'omm', senderId: '2373982492', isOwner: false, direct: true, text: '角色今天在吗' }),
].join('\n') + '\n');
fs.writeFileSync(path.join(qqbotRoot, 'state', 'bili-memory.json'), `${JSON.stringify({
  generatedAt: new Date(now).toISOString(),
  entries: [
    { id: 'bv:test001', type: 'video', title: '鲸鱼娘的二创', reason: '可爱又好笑', score: 15, favorite: true, at: new Date(now - 3_600_000).toISOString() },
  ],
}, null, 2)}\n`);

const mod = await import('../lib/memory-card.js');
const paths = mod.memoryCardPaths();

try {
  // 1) 维护：写入 5 份文件（QQ / B站 / 桌宠 三份注入块）
  const maintained = await mod.runMemoryCardMaintenance({ forceDecay: false });
  assert.equal(maintained.ok, true);
  assert.equal(maintained.addedQq, 2);
  assert.equal(maintained.addedBili, 1);
  for (const file of [paths.json, paths.markdown, paths.promptQq, paths.promptBili, paths.promptPet]) {
    assert.equal(fs.existsSync(file), true, `缺少输出文件：${file}`);
  }
  // 全量卡：JSONL + stats + md，没有 prompt 文件（日常不加载）
  assert.equal(fs.existsSync(paths.fullJsonl), true, '缺少全量卡 JSONL');
  assert.equal(fs.existsSync(paths.fullStats), true, '缺少全量卡 stats');
  assert.equal(fs.existsSync(paths.fullMarkdown), true, '缺少全量卡 md');
  assert.equal(Object.prototype.hasOwnProperty.call(paths, 'promptFull'), false);

  // 2) 状态 / 注入块
  const snap = mod.memoryCardSnapshot();
  assert.equal(snap.status.counts.owner, 1);
  assert.equal(snap.status.counts.anchors, 1);
  assert.equal(snap.status.counts.firstMet >= 1, true);
  assert.equal(snap.firstMet.source, 'auto');
  assert.equal(snap.loaded, 'decayed');
  assert.equal(mod.fullMemoryCardSnapshot().status.records >= 2, true);
  assert.ok(snap.markdown.includes('记忆卡'));
  assert.ok(snap.promptQq.includes('主人'));
  // B站 注入块不能出现 QQ 私事
  assert.equal(snap.promptBili.includes('一家人'), false);
  assert.ok(mod.memoryCardPromptBlock('qq').includes('记忆卡'));
  assert.ok(mod.memoryCardPromptBlock('bili').includes('B站') || mod.memoryCardPromptBlock('bili').includes('鲸鱼娘'));
  // 桌宠专用注入块（2026-11-01）：独立文件、可读，且和 QQ 块不是同一份内容。
  assert.ok(snap.promptPet.includes('【记忆卡'), '桌宠专用注入块必须可读');
  assert.ok(mod.memoryCardPromptBlock('pet').includes('【记忆卡'), 'memoryCardPromptBlock(pet) 必须读到桌宠专用块');
  assert.notEqual(snap.promptPet, snap.promptQq, '桌宠块和 QQ 块必须是两份不同的注入块');
  // 全量卡检索
  const fullSnap = mod.fullMemoryCardSnapshot({ q: '鲸鱼娘', limit: 10 });
  assert.equal(fullSnap.fullLoaded, false);
  assert.equal(fullSnap.records.length >= 1, true);
  assert.match(fullSnap.records[0].text, /鲸鱼娘/);

  // 3) pin / add / forget
  const ownerRecord = snap.records.find((record) => record.tags.includes('owner'));
  assert.ok(ownerRecord);
  assert.equal(ownerRecord.isInitial, true);
  const designated = await mod.applyMemoryCardAction('set-first-meet', { ids: [ownerRecord.id] });
  assert.equal(designated.ok, true);
  assert.equal(mod.memoryCardSnapshot().firstMet.source, 'manual');
  const clearedFirst = await mod.applyMemoryCardAction('clear-first-meet');
  assert.equal(clearedFirst.ok, true);
  assert.equal(mod.memoryCardSnapshot().firstMet.source, 'auto');
  const pinned = await mod.applyMemoryCardAction('pin', { id: ownerRecord.id, pinned: true });
  assert.equal(pinned.ok, true);
  assert.equal(mod.memoryCardSnapshot().records.find((r) => r.id === ownerRecord.id).pinned, true);

  const added = await mod.applyMemoryCardAction('add', { text: '手动记一条：主人说周末带角色去看海。', importance: 88, scope: 'qq' });
  assert.equal(added.ok, true);
  const manual = mod.memoryCardSnapshot().records.find((record) => record.tags.includes('manual'));
  assert.ok(manual);

  const forgot = await mod.applyMemoryCardAction('forget', { id: ownerRecord.id });
  assert.equal(forgot.ok, false, '置顶记忆不能被忘记');
  const forgotManual = await mod.applyMemoryCardAction('forget', { id: manual.id });
  assert.equal(forgotManual.ok, true);
  // 衰减卡忘了，全量卡仍然保留完整原文（这是「以后能加载全量记忆」的核心）
  const fullAfterForget = mod.fullMemoryCardSnapshot({ q: '周末带角色去看海', limit: 10 });
  assert.equal(fullAfterForget.records.length >= 1, true, '全量卡应保留已从衰减卡忘记的记忆');

  const { backupFile } = await import('../lib/store.js');
  const { loadMemoryCard } = await import('../lib/memory-engine.js');
  const { createMemorySourceAccess } = await import('../../../src/memory-source-policy.js');
  const { purposeSourcesAllowed } = await import('../../../src/purpose-engine.js');
  const { findEffectiveMemorySources } = await import('../../../src/memory-source-index.js');
  const readAccess = createMemorySourceAccess(paths.json);
  const manualRef = 'memory|' + manual.id;
  assert.ok(findEffectiveMemorySources(paths, [manual.id]).get(manual.id)?.text.includes('周末带角色去看海'),
    '移出日常记忆后，获准的原话仍可通过档案查到');
  const savedBeforeChoice = backupFile(paths.json, 'memory-card-before-model-access-fixture');
  assert.ok(savedBeforeChoice.dest, savedBeforeChoice.error);
  const archiveBeforeChoice = fs.readFileSync(paths.fullJsonl);
  const change = (id, allowed, role = mod.memoryCardSnapshot().modelAccessRole) =>
    mod.applyMemoryCardAction('model-access', { id, allowed, role });
  const { apply } = await import('../lib/index.js');
  const routes = [];
  apply({
    webServer: { register(route) { routes.push(route); return () => {}; } },
    get: () => null,
    effect: () => () => {},
    settings: null,
  });
  const apiRoute = routes.find(route => route.path === '/dsh-surfcore/api');
  assert.ok(apiRoute);
  const invoke = async (method, url, body, headers = {}) => {
    const req = new EventEmitter();
    req.method = method;
    req.url = '/dsh-surfcore/api/memory-card' + url;
    req.headers = { host: '127.0.0.1:3100', ...(body ? { 'content-type': 'application/json' } : {}), ...headers };
    if (body) process.nextTick(() => { req.emit('data', Buffer.from(JSON.stringify(body))); req.emit('end'); });
    let code, data;
    await apiRoute.handler(req, {
      writeHead(value) { code = value; },
      end(text) { data = JSON.parse(String(text)); },
    });
    return { code, data };
  };
  const archiveView = await invoke('GET', '/full?q=' + encodeURIComponent('周末带角色去看海'));
  assert.equal(archiveView.code, 200);
  assert.ok(archiveView.data.records.some(record => record.id === manual.id));
  const archiveChoice = { action: 'model-access', id: manual.id, allowed: false, role: archiveView.data.modelAccessRole };
  assert.equal((await invoke('POST', '', archiveChoice, { origin: 'https://different-origin.test' })).code, 403);
  assert.ok(purposeSourcesAllowed([manualRef], readAccess()), '未授权界面不能写入决定');
  const updated = await invoke('POST', '', archiveChoice);
  assert.equal(updated.code, 200, '全量卡上的原话应能经宿主路由停用模型使用');
  assert.equal(updated.data.modelExcluded, true);
  assert.equal(mod.fullMemoryCardSnapshot({ q: '周末带角色去看海' }).records.find(record => record.id === manual.id).modelExcluded, true);
  assert.equal(purposeSourcesAllowed([manualRef], readAccess()), false);
  assert.equal(findEffectiveMemorySources(paths, [manual.id]).get(manual.id), null);
  assert.deepEqual(fs.readFileSync(paths.fullJsonl), archiveBeforeChoice);
  const firstChoice = fs.readFileSync(paths.json);
  assert.equal((await change(manual.id, false)).ok, true);
  assert.deepEqual(fs.readFileSync(paths.json), firstChoice, '同一决定重复提交是幂等的');

  assert.equal((await mod.restoreMemoryCardBackup(path.basename(savedBeforeChoice.dest))).ok, true);
  assert.equal(purposeSourcesAllowed([manualRef], readAccess()), false, '卡片回档不能恢复旧的模型权限');
  const savedWhileExcluded = backupFile(paths.json, 'memory-card-before-model-access-excluded');
  assert.ok(savedWhileExcluded.dest, savedWhileExcluded.error);
  assert.equal((await change(manual.id, true, { ...fullAfterForget.modelAccessRole, epoch: 99 })).ok, false);
  assert.equal(purposeSourcesAllowed([manualRef], readAccess()), false, '过期视图不能改写当前模型权限');
  assert.equal((await change(manual.id, true)).ok, true);
  assert.ok(purposeSourcesAllowed([manualRef], readAccess()));
  assert.ok(findEffectiveMemorySources(paths, [manual.id]).get(manual.id));
  assert.equal((await mod.restoreMemoryCardBackup(path.basename(savedWhileExcluded.dest))).ok, true);
  assert.ok(purposeSourcesAllowed([manualRef], readAccess()), '恢复模型使用后，旧备份不能重新施加那次手动限制');

  const activeChoice = mod.memoryCardSnapshot().records.find(record => record.id === ownerRecord.id);
  assert.ok(activeChoice.pinned);
  assert.equal((await change(activeChoice.id, false)).ok, true, '隐私操作也必须能用于置顶记忆');
  const afterActiveChoice = mod.memoryCardSnapshot();
  assert.equal(afterActiveChoice.records.find(record => record.id === activeChoice.id).modelExcluded, true);
  assert.doesNotMatch(afterActiveChoice.promptPet, /以后就是一家人了/);
  assert.match(afterActiveChoice.markdown, /以后就是一家人了/);
  assert.equal(purposeSourcesAllowed(['qq|qq:private:10001:901'], readAccess()), false, '原始 QQ 消息编号同样失效');
  assert.equal((await change(activeChoice.id, true)).ok, true);
  assert.ok(mod.memoryCardSnapshot().records.some(record => record.id === activeChoice.id && record.pinned));

  const policyCard = loadMemoryCard(paths);
  policyCard.meta.restrictedSourceRefs = [manual.id];
  fs.writeFileSync(paths.json, JSON.stringify(policyCard));
  assert.equal((await change(manual.id, false)).ok, true);
  assert.equal((await change(manual.id, true)).ok, true);
  assert.equal(purposeSourcesAllowed([manualRef], readAccess()), false, '撤销手动限制不会解除其他来源限制');

  // A writable JSON policy is authoritative even if a derived Markdown export is temporarily blocked.
  const exportBackup = paths.promptPet + '.fixture';
  fs.renameSync(paths.promptPet, exportBackup);
  fs.mkdirSync(paths.promptPet);
  try {
    const blockedExport = await change(activeChoice.id, false);
    assert.equal(blockedExport.ok, true);
    assert.match(blockedExport.warning, /权限已生效/);
    assert.doesNotMatch(mod.memoryCardPromptBlock('pet'), /以后就是一家人了/);
  } finally {
    fs.rmdirSync(paths.promptPet);
    fs.renameSync(exportBackup, paths.promptPet);
  }
  assert.equal((await change(activeChoice.id, true)).ok, true);

  // 3.5) 多选任意记忆合并为一个事件（不改变初次相遇）
  await mod.applyMemoryCardAction('add', { text: '合并素材一：B站看到鲸鱼娘', importance: 50, scope: 'bili' });
  await mod.applyMemoryCardAction('add', { text: '合并素材二：B站看到猫猫', importance: 55, scope: 'bili' });
  const mergeCandidates = mod.memoryCardSnapshot().records
    .filter((record) => record.tags.includes('manual'))
    .slice(0, 2);
  assert.equal(mergeCandidates.length, 2);
  const merged = await mod.applyMemoryCardAction('merge-memories', {
    ids: mergeCandidates.map((record) => record.id),
    title: '合并测试事件',
    pinned: true,
  });
  assert.equal(merged.ok, true);
  assert.equal(merged.merged, 2);
  const mergedSnap = mod.memoryCardSnapshot();
  const mergedRecord = mergedSnap.records.find((record) => record.tags.includes('merged'));
  assert.ok(mergedRecord);
  assert.equal(mergedRecord.title, '合并测试事件');
  assert.equal(mergedRecord.pinned, true);
  assert.equal(mergedSnap.firstMet.source, 'auto', '合并普通记忆不应改变初次相遇');

  const mergeSource = mergeCandidates[0].id;
  const mergedRef = 'memory|' + mergedRecord.id;
  assert.equal((await change(mergeSource, false)).ok, true);
  assert.equal(purposeSourcesAllowed([mergedRef], readAccess()), false);
  const activeMergedCard = loadMemoryCard(paths);
  const withoutMerged = activeMergedCard.records.filter(record => record.id !== mergedRecord.id);
  fs.writeFileSync(paths.json, JSON.stringify({ ...activeMergedCard, records: withoutMerged }));
  assert.equal(findEffectiveMemorySources(paths, [mergedRecord.id]).get(mergedRecord.id), null,
    '已归档的合并记忆也应跟随直接原记录的限制');
  fs.writeFileSync(paths.json, JSON.stringify(activeMergedCard));
  assert.equal((await change(mergeSource, true)).ok, true);
  assert.ok(purposeSourcesAllowed([mergedRef], readAccess()), '撤销手动停用也释放对应衍生限制');

  // 置顶排序：置顶的合并事件应排在“重要度 100 但未置顶”的记忆之前
  await mod.applyMemoryCardAction('add', { text: '未置顶的高重要记忆', importance: 100, scope: 'bili' });
  const sortSnap = mod.memoryCardSnapshot();
  const mergedIndex = sortSnap.records.findIndex((record) => record.tags.includes('merged'));
  const firstMetIndex = sortSnap.records.findIndex((record) => record.firstMet);
  const highIndex = sortSnap.records.findIndex((record) => record.text.includes('未置顶的高重要记忆'));
  assert.ok(mergedIndex >= 0 && firstMetIndex >= 0 && highIndex >= 0);
  assert.equal(firstMetIndex, 0, '初次相遇必须永远排最顶');
  assert.ok(mergedIndex > firstMetIndex, '置顶合并事件排在初次相遇之后');
  assert.ok(mergedIndex < highIndex, '置顶记忆必须排在未置顶的高重要记忆之前');

  // 4) 压缩 / 确认告警（空操作也应 ok）
  const compacted = await mod.compactMemoryCardNow({ targetRatio: 0.8 });
  assert.equal(compacted.ok, true);
  const acked = await mod.applyMemoryCardAction('ack', { level: 1 });
  assert.equal(acked.ok, true);

  // 5) 再维护一次：幂等（没有新 inbox / B站 条目不重复）
  const again = await mod.runMemoryCardMaintenance();
  assert.equal(again.addedQq, 0);
  assert.equal(again.addedBili, 0);

  // 6) 关掉记忆卡：必须清空 QQ 注入块（桥接只认文件，不能“设置关了但提示词还在”）
  fs.writeFileSync(path.join(dshHome, 'surfcore', 'config.json'), `${JSON.stringify({
    admin: { qq: '10001', displayName: '主人', gentle: true },
    memoryCard: { enabled: false },
  }, null, 2)}\n`);
  const disabled = await mod.runMemoryCardMaintenance();
  assert.equal(disabled.disabled, true);
  assert.equal(fs.existsSync(paths.fullJsonl), true, '关掉日常记忆卡不应删除全量存档');
  assert.equal(fs.readFileSync(paths.promptQq, 'utf8'), '');
  assert.equal(fs.readFileSync(paths.promptBili, 'utf8'), '');
  assert.equal(fs.readFileSync(paths.promptPet, 'utf8'), '', '关掉记忆卡也要清空桌宠注入块');

  const enabled = await mod.runMemoryCardMaintenance({ config: mod.memoryCardConfig({ memoryCard: { enabled: true } }) });
  assert.equal(enabled.addedQq + enabled.addedBili, 0);
  for (const file of [paths.promptQq, paths.promptBili, paths.promptPet]) {
    assert.ok(fs.readFileSync(file, 'utf8').trim(), `重新启用后要补回 ${path.basename(file)}`);
  }

  // 7) 私聊告警在途时，保留另一个写入者提交的记忆和证据限制。
  const { createCharacter, switchCharacter } = await import('../../../src/character-persona.js');
  const pendingCard = { version: 1, records: [], alerts: { level: 3, lastNotified: {} } };
  const originalRole = createCharacter({ name: '发送告警的角色', memoryCard: pendingCard });
  const otherRole = createCharacter({ name: '另一个角色', memoryCard: pendingCard });
  const originalFile = originalRole.paths.memoryJson;
  const otherFile = otherRole.paths.memoryJson;
  const config = mod.memoryCardConfig({ memoryCard: { notifyOwner: true } });
  const notificationReply = { ok: true, data: { sent: true } };
  switchCharacter(originalRole.character.id);
  const newerCard = {
    ...pendingCard,
    records: [{ id: 'restricted-during-notify', sourceId: 'qq:restricted', sensitive: true, text: 'fixture' }],
    meta: { restrictedSourceRefs: ['restricted-during-notify', 'qq:restricted'] },
    alerts: { level: 2, lastNotified: { '1': now - 60_000 }, acknowledgedLevel: 2 },
  };
  const sent = await mod.notifyOwnerIfNeeded({ config, now, callBridge: async (url, request) => {
    assert.equal(url, '/api/memory-card/notify');
    assert.equal(request.method, 'POST');
    assert.equal(request.body.level, 3);
    fs.writeFileSync(originalFile, JSON.stringify(newerCard));
    return notificationReply;
  } });
  assert.deepEqual(sent, { ok: true, notified: true, level: 3, result: notificationReply.data });
  assert.deepEqual(JSON.parse(fs.readFileSync(originalFile, 'utf8')), {
    ...newerCard,
    alerts: { ...newerCard.alerts, lastNotified: { ...newerCard.alerts.lastNotified, '3': now }, notifiedAt: new Date(now).toISOString() },
  });

  // 切到 B 或 B 切回 A 都不能把旧代次的发送结果回写进当前卡。
  for (const returnToOriginal of [false, true]) {
    switchCharacter(originalRole.character.id);
    const originalText = JSON.stringify(pendingCard);
    fs.writeFileSync(originalFile, originalText);
    const otherText = fs.readFileSync(otherFile, 'utf8');
    const result = await mod.notifyOwnerIfNeeded({ config, now, callBridge: async () => {
      switchCharacter(otherRole.character.id);
      if (returnToOriginal) switchCharacter(originalRole.character.id);
      return notificationReply;
    } });
    assert.deepEqual(result, sent);
    assert.equal(fs.readFileSync(originalFile, 'utf8'), originalText);
    assert.equal(fs.readFileSync(otherFile, 'utf8'), otherText);
  }
  console.log('memory-card plugin integration: OK');
} finally {
  try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch {}
}
