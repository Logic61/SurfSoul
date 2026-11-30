/**
 * 记忆卡（插件宿主侧）—— 唯一维护者。
 *
 * 分工：
 *   · QQ 桥接（独立进程）只做两件事：把「主人消息 / 直接对她说的话 / 有情绪的公开发言」
 *     追加到 `memory-inbox.jsonl`；旧版角色提示按当前卡生成。
 *   · 本插件（DSH 宿主进程）定时摄取 inbox + `state/bili-memory.json`，跑每日遗忘整理、
 *     容量压缩，写 memory-card.json / .md / 三份 prompt 文件（QQ / B站 / 桌宠），并在 80/90/100% 时告警。
 *   · B站调度器和桌宠按当前卡生成各自的提示块。
 *
 * 只有本模块写记忆卡（单进程内用 promise 链串行化）；桥接只 append 不写卡，避免并发覆盖。
 */
import fs from 'node:fs';
import path from 'node:path';
import { stageObservations } from '../../../src/role-growth.js';
import { BACKUP_DIR, QQ_STATE_DIR, maskPath } from './paths.js';
import {
  activeMemoryPaths, activePlatformStateDir, readCurrentCharacter,
} from '../../../src/character-persona.js';
import { backupFile, listBackups, readUnified, saveUnified, writeJsonAtomic, writeTextAtomic } from './store.js';
import {
  DEFAULT_MEMORY_CARD_CONFIG, addManualMemory, archiveDecayedToFull, clearFirstMeeting,
  compactMemoryCard, createEmptyCard, createMemoryCardPromptReader, designateFirstMeeting, fullMemoryCardStatus, loadMemoryCard,
  maintainMemoryCard, markOwnerNotified, memoryCardStatus, memoryNarrativeSummary, mergeMemories, normalizeCard, normalizeMemoryCardConfig,
  readAllFullRecords, readInboxSince, readMemoryNarrative, recallFullMemory, renderFullMemoryCard, renderMemoryCard,
  saveFullMemoryCard, saveMemoryCardOutputs, saveMemoryNarrative, setMemoryExportState, shouldNotifyOwner,
  writeMemoryCardSnapshot,
} from './memory-engine.js';
import { isMemorySourceModelExcluded, modelExcludedMemorySourceRefs, retainMemorySourceRestrictions,
  setMemorySourceModelExcluded } from '../../../src/memory-source-policy.js';
import { findArchivedRecords } from '../../../src/memory-source-index.js';
import { purposeSourceRefs, purposeSourcesAllowed, purposeSourcesComplete } from '../../../src/purpose-engine.js';

const EMPTY_CONFIG = normalizeMemoryCardConfig({});
const TICK_MS = 10 * 60 * 1000;

/** 当前角色的记忆路径；没有角色系统时回退旧布局。每次调用都重新解析（切换角色后立即生效）。 */
function pathsNow() {
  return activeMemoryPaths();
}

/** 当前角色的 B站 行为目录；旧布局回退到仓库 state/。 */
function biliStateDir() {
  return activePlatformStateDir(QQ_STATE_DIR);
}

function biliMemoryFile() {
  return path.join(biliStateDir(), 'bili-memory.json');
}

/**
 * 备份名里的角色 id（P1-10，2026-10-30）。
 * 旧备份名不含角色 → 多角色用户点错「恢复」会用别的角色的卡覆盖当前角色（隔离实验 ok:true）。
 * 新备份统一带 `-<charId>`；旧格式（memory-card-<iso>）仍可识别/恢复，因为它们是角色系统之前的同一份数据。
 */
function currentCharacterTag() {
  try {
    return String(readCurrentCharacter()?.id ?? '').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 40);
  } catch {
    return '';
  }
}

function memoryBackupLabel(kind) {
  const tag = currentCharacterTag();
  return tag ? `${kind}-${tag}` : kind;
}

/** 这份备份名是否属于当前角色（空角色系统/旧格式一并放行）。 */
function backupBelongsToCurrentCharacter(name) {
  const base = String(name ?? '');
  if (!base.startsWith('memory-card-')) return false;
  const tag = currentCharacterTag();
  if (!tag) return true;
  if (base.startsWith(`memory-card-${tag}-`)) return true;
  // 旧格式：没有角色 tag，时间戳紧跟 memory-card-；以及旧的手动备份前缀。
  return /^memory-card-\d{4}-\d{2}-\d{2}T/.test(base) || /^memory-card-(before-|corrupt-)/.test(base);
}

let chain = Promise.resolve();
const readPrompt = createMemoryCardPromptReader();
const readPromptWithSources = createMemoryCardPromptReader({ withSources: true });

function serialize(task) {
  const next = chain.then(task, task);
  chain = next.catch(() => {});
  return next;
}

/** 切换角色前等这里清空：保证没有半截维护/压缩正在写旧角色的卡。 */
export function memoryCardIdle() {
  return chain.catch(() => {});
}

export function memoryCardConfig(unified = readUnified().config) {
  const cfg = normalizeMemoryCardConfig(unified?.memoryCard ?? EMPTY_CONFIG);
  // P2-16：主人称呼优先用合体层 admin.displayName（UI 里配的），不再硬编码「羽」。
  const ownerName = String(unified?.admin?.displayName ?? '').trim();
  if (!cfg.ownerName && ownerName) cfg.ownerName = ownerName.slice(0, 20);
  return cfg;
}

export function memoryCardPaths() {
  return { ...pathsNow() };
}

function todayKey(now = Date.now()) {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function readBiliEntries() {
  try {
    const raw = JSON.parse(fs.readFileSync(biliMemoryFile(), 'utf8'));
    return Array.isArray(raw?.entries) ? raw.entries : [];
  } catch {
    return [];
  }
}

/** 读 inbox 增量（P1-5）：按记忆卡里的字节水位读，不再「只取最后 4000 行」。 */
function readInboxSinceCursor(card) {
  return readInboxSince(pathsNow(), card?.meta?.inboxCursor ?? null);
}

function readCardSafe() {
  return loadMemoryCard(pathsNow()) || createEmptyCard();
}

function fullPathsSummary() {
  return {
    jsonl: maskPath(pathsNow().fullJsonl),
    stats: maskPath(pathsNow().fullStats),
    markdown: maskPath(pathsNow().fullMarkdown),
    legacyJson: maskPath(pathsNow().fullJson),
  };
}

/** 读盘 + 状态（只读，不写）。 */
export function memoryCardStatusNow(config = memoryCardConfig()) {
  const card = readCardSafe();
  // P1-1：状态必须含叙事（和磁盘 md / 注入块同一口径）；否则容量条/告警按幽灵尺寸报警。
  const narrative = readMemoryNarrative(pathsNow().dir);
  const status = memoryCardStatus(card, config, Date.now(), { narrative });
  status.promptChars.pet = readPrompt(pathsNow(), 'pet', config).length;
  // 全量卡状态按 JSONL 文件大小/统计计数算，不渲染整份档案（否则 10GB 档案会直接卡死）。
  const full = fullMemoryCardStatus(pathsNow(), config);
  return {
    ...status,
    enabled: config.enabled !== false,
    alertLevel: Math.max(status.level, Number(card.alerts?.level) || 0),
    acknowledgedLevel: Number(card.alerts?.acknowledgedLevel) || 0,
    // 明确告诉界面：日常加载的是衰减卡；全量卡只存档。
    loaded: 'decayed',
    loadedLabel: '衰减记忆卡（日常加载）',
    full,
    paths: {
      json: maskPath(pathsNow().json),
      markdown: maskPath(pathsNow().markdown),
      promptQq: maskPath(pathsNow().promptQq),
      promptBili: maskPath(pathsNow().promptBili),
      promptPet: maskPath(pathsNow().promptPet),
      inbox: maskPath(pathsNow().inbox),
      ...fullPathsSummary(),
    },
  };
}

/** 给控制台：状态 + 全文 + 最近记录 + 备份。 */
export function memoryCardSnapshot(config = memoryCardConfig()) {
  const modelAccessRole = currentMemoryAccessRole();
  const card = readCardSafe();
  const exclusions = modelExcludedMemorySourceRefs(card);
  const now = Date.now();
  const narrative = readMemoryNarrative(pathsNow().dir);
  const status = memoryCardStatus(card, config, now, { narrative });
  const promptPet = readPrompt(pathsNow(), 'pet', config);
  status.promptChars.pet = promptPet.length;
  const records = [...card.records]
    // 初次相遇永远第一；其次置顶；同为置顶按最近活动/重要度排。
    .sort((a, b) => {
      const first = (b.firstMet ? 1 : 0) - (a.firstMet ? 1 : 0);
      if (first) return first;
      const pin = (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0);
      if (pin) return pin;
      if (a.pinned && b.pinned) {
        const seen = (Date.parse(b.lastSeenAt) || 0) - (Date.parse(a.lastSeenAt) || 0);
        if (seen) return seen;
      }
      return (b.importance - a.importance) || (Date.parse(b.createdAt) - Date.parse(a.createdAt));
    })
    .slice(0, 80)
    .map((record) => ({
      id: record.id,
      date: record.createdAt,
      platform: record.platform,
      scope: record.scope,
      kind: record.kind,
      title: record.title,
      text: record.text.slice(0, 240),
      importance: record.importance,
      clarity: record.clarity,
      pinned: record.pinned,
      modelExcluded: isMemorySourceModelExcluded(exclusions, record),
      tags: record.tags,
      speaker: record.speaker,
      botReply: record.botReply || '',
      legacyReplyAssociation: Boolean(record.botReply && record.source === 'qq-owner'),
      isSelf: record.isSelf === true,
      conversationKey: record.conversationKey || '',
      isInitial: record.isInitial === true,
      initialTier: record.initialTier || '',
      initialProbability: record.initialProbability || 0,
      firstMet: record.firstMet === true,
    }));
  return {
    ok: true,
    modelAccessRole,
    enabled: config.enabled !== false,
    config,
    // 「现在提示词里加载的是哪张卡」——控制台顶部要一眼看到。
    loaded: 'decayed',
    loadedLabel: '衰减记忆卡（日常加载）',
    status: {
      ...status,
      enabled: config.enabled !== false,
      alertLevel: status.level > 0 ? Math.max(status.level, Number(card.alerts?.level) || 0) : 0,
      acknowledgedLevel: Number(card.alerts?.acknowledgedLevel) || 0,
      loaded: 'decayed',
      loadedLabel: '衰减记忆卡（日常加载）',
      paths: {
        json: maskPath(pathsNow().json),
        markdown: maskPath(pathsNow().markdown),
        promptQq: maskPath(pathsNow().promptQq),
        promptBili: maskPath(pathsNow().promptBili),
        promptPet: maskPath(pathsNow().promptPet),
        inbox: maskPath(pathsNow().inbox),
        ...fullPathsSummary(),
      },
    },
    markdown: renderMemoryCard(card, { config, full: true, now, narrative }),
    promptQq: renderMemoryCard(card, { config, platform: 'qq', maxChars: config.injectMaxChars.qq, now, narrative }),
    promptBili: renderMemoryCard(card, { config, platform: 'bili', maxChars: config.injectMaxChars.bili, now, narrative }),
    promptPet,
    firstMet: (() => {
      const record = card.records.find((item) => item.id === String(card.meta.firstMetEventId ?? ''))
        ?? card.records.find((item) => item.firstMet)
        ?? null;
      return {
        source: card.meta.firstMetSource || 'auto',
        at: card.meta.firstMetAt || card.meta.firstOwnerAt || null,
        recordIds: Array.isArray(card.meta.firstMetRecordIds) ? card.meta.firstMetRecordIds : [],
        eventId: card.meta.firstMetEventId || null,
        title: record?.title || '（自动：最早一条主人互动）',
        preview: record?.text?.slice(0, 200) || '',
        mergedCount: Array.isArray(card.meta.firstMetRecordIds) ? card.meta.firstMetRecordIds.length : 0,
      };
    })(),
    records,
    // 叙事层只读面板 + 开关状态（B4，2026-10-30）：用户能看见「我们一起经历过的」、
    // 删除某条回忆（释放它覆盖的原记录），也能关掉整层。
    narrative: {
      ...memoryNarrativeSummary(narrative),
      enabled: readUnified().config.memoryNarrative?.enabled !== false,
    },
    backups: listBackups(200).filter((item) => backupBelongsToCurrentCharacter(item.name)
      && !item.name.startsWith('memory-card-full')
      && !item.name.startsWith('memory-card-prompt')).slice(0, 80),
  };
}

/** 全量卡专用快照：状态 + md 预览（小档案）+ 关键词召回结果。 */
export function fullMemoryCardSnapshot({ q = '', limit = 40, config = memoryCardConfig(), now = Date.now() } = {}) {
  const modelAccessRole = currentMemoryAccessRole();
  const exclusions = modelExcludedMemorySourceRefs(readCardSafe());
  const status = fullMemoryCardStatus(pathsNow(), config, now);
  const recalled = recallFullMemory(pathsNow(), q, { limit });
  let markdown = '';
  let truncated = false;
  if (status.bytes <= config.fullMarkdownMaxBytes) {
    const records = readAllFullRecords(pathsNow(), { maxBytes: config.fullMarkdownMaxBytes }) ?? [];
    markdown = renderFullMemoryCard(records, { now });
  } else {
    markdown = [
      '# 记忆卡（全量存档）',
      '',
      `> 档案 ${(status.bytes / 1024 / 1024).toFixed(1)} MB，超过 md 预览阈值；完整内容见 memory-card-full.jsonl。`,
      '> 用关键词搜索或 recallFullMemory() 读取，不要一次加载整份档案。',
    ].join('\n');
    truncated = true;
  }
  return {
    ok: true,
    modelAccessRole,
    loaded: 'decayed',
    loadedLabel: '衰减记忆卡（日常加载）',
    fullLoaded: false,
    note: '全量记忆卡只存档，不参与 QQ / B站 的日常提示词；需要时可按关键词召回。',
    status,
    markdownPreview: markdown.length > 60_000 ? `${markdown.slice(0, 60_000)}\n\n（已截断）` : markdown,
    markdownChars: status.chars,
    markdownTruncated: truncated,
    query: String(q ?? ''),
    records: recalled.map((record) => ({
      id: record.id,
      date: record.createdAt,
      platform: record.platform,
      scope: record.scope,
      kind: record.kind,
      title: record.title,
      text: record.text,
      speaker: record.speaker,
      importance: record.importance,
      tags: record.tags,
      archivedAt: record.archivedAt,
      matchScore: record.matchScore,
      botReply: record.botReply || '',
      legacyReplyAssociation: Boolean(record.botReply && record.source === 'qq-owner'),
      isSelf: record.isSelf === true,
      modelExcluded: isMemorySourceModelExcluded(exclusions, record),
      isInitial: record.isInitial === true,
      firstMet: record.firstMet === true,
    })),
    corrupt: false,
    paths: fullPathsSummary(),
  };
}

/** 跨进程维护器锁（P2-10，2026-10-30 批次 C）。 */
const MAINTENANCE_LOCK_STALE_MS = 30 * 60 * 1000;
function acquireMaintenanceLock(file) {
  const payload = JSON.stringify({ pid: process.pid, at: Date.now() });
  try {
    fs.writeFileSync(file, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    return { ok: true };
  } catch (error) {
    if (error?.code !== 'EEXIST') return { ok: true }; // 权限/磁盘异常不阻塞维护；锁只是防并发覆盖
    try {
      const stat = fs.statSync(file);
      if (Date.now() - stat.mtimeMs > MAINTENANCE_LOCK_STALE_MS) {
        fs.rmSync(file, { force: true });
        fs.writeFileSync(file, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        return { ok: true, stolen: true };
      }
    } catch {}
    return { ok: false };
  }
}
function releaseMaintenanceLock(file) {
  try { fs.rmSync(file, { force: true }); } catch {}
}

/** 真正跑一次维护；并发调用会排队，不会互相覆盖。 */
export function runMemoryCardMaintenance({ forceDecay = false, config = memoryCardConfig(), now = Date.now() } = {}) {
  return serialize(async () => {
    if (config.enabled === false) {
      // 旧布局读文件。记下待写，重新启用时即使没有新来信也会补齐。
      const paths = pathsNow();
      try { setMemoryExportState(paths.markdown, false); } catch {}
      for (const file of [paths.promptQq, paths.promptBili, paths.promptPet]) {
        try { writeTextAtomic(file, ''); } catch {}
      }
      return { ok: true, disabled: true, status: memoryCardStatusNow(config) };
    }
    fs.mkdirSync(pathsNow().dir, { recursive: true });
    // P2-10：多 DSH 实例/热重载叠加时，两个维护器整卡读改写会互相覆盖；用 wx 锁文件串行化。
    const lockFile = path.join(pathsNow().dir, '.memory-maintain.lock');
    const lock = acquireMaintenanceLock(lockFile);
    if (!lock.ok) return { ok: true, skipped: 'locked', status: memoryCardStatusNow(config) };
    try {
      const before = loadMemoryCard(pathsNow());
    // P1-5：inbox 按字节水位增量读；水位在成功维护并落盘后才推进（坏卡时从头读，靠去重兜底）。
    const inbox = readInboxSinceCursor(before);
    const warnings = [];
    // 坏卡不能静默覆盖：先留一份原始文件（load 失败时 before=null）。
    if (!before && fs.existsSync(pathsNow().json)) {
      const corruptBackup = backupFile(pathsNow().json, memoryBackupLabel('memory-card-corrupt'));
      if (corruptBackup.error) warnings.push(`坏卡备份失败：${corruptBackup.error}`);
    }
    // 每天最多备份一次（P2-7：旧实现拿 lastDecayDate 当闸门 → 00:00–04:00 每 10 分钟备份一份 350KB）。
    let dailyBackedUp = false;
    if (before && before.meta?.lastBackupDate !== todayKey(now)) {
      const backup = backupFile(pathsNow().json, memoryBackupLabel('memory-card'));
      if (backup.error) warnings.push(`记忆卡备份失败：${backup.error}`);
      else dailyBackedUp = true;
    }
    // 全量卡是 append-only JSONL，不做整份备份；每天备份很小的 stats 文件即可。
    try {
      const stat = fs.statSync(pathsNow().fullStats);
      if (new Date(stat.mtimeMs).toLocaleDateString('sv-SE') !== todayKey(now)) {
        const statsBackup = backupFile(pathsNow().fullStats, 'memory-card-full-stats');
        if (statsBackup.error) warnings.push(`全量 stats 备份失败：${statsBackup.error}`);
      }
    } catch {}
    const result = maintainMemoryCard({
      paths: pathsNow(),
      config,
      biliEntries: readBiliEntries(),
      inboxLines: inbox.lines,
      inboxCursor: inbox.nextCursor,
      now,
      forceDecay,
      fullPaths: pathsNow(),
      fullConfig: config,
    });
    try { stageObservations(pathsNow(),readCurrentCharacter(),result.card.records); }
    catch { warnings.push('成长提案暂未入队，下一次维护会重试'); }
    // 备份成功才把「今天已备份」写回卡里（失败下一轮重试并继续告警）。
    if (dailyBackedUp && result?.card) {
      try {
        result.card.meta.lastBackupDate = todayKey(now);
        writeJsonAtomic(pathsNow().json, result.card);
      } catch (error) {
        warnings.push(`回写备份日期失败：${String(error?.message ?? error)}`);
      }
    }
    return {
      ok: true,
      changed: result.changed,
      addedBili: result.bili,
      addedQq: result.qq,
      addedPet: result.pet ?? 0,
      addedFull: result.full?.added ?? 0,
      warnings,
      status: memoryCardStatusNow(config),
      fullStatus: result.full?.status ?? fullMemoryCardStatus(pathsNow(), config, now),
      card: result.card,
    };
    } finally {
      releaseMaintenanceLock(lockFile);
    }
  });
}

/** 手动压缩到目标比例（默认 80%）。 */
export function compactMemoryCardNow({ targetRatio = 0.8, config = memoryCardConfig(), now = Date.now() } = {}) {
  return serialize(async () => {
    const card = readCardSafe();
    try { backupFile(pathsNow().json, memoryBackupLabel('memory-card-before-compact')); } catch {}
    const archived = archiveDecayedToFull(pathsNow(), card, config, now);
    const steps = compactMemoryCard(card, config, { targetRatio, now });
    card.lastMaintenanceAt = new Date(now).toISOString();
    const saved = saveMemoryCardOutputs(pathsNow(), card, config, now);
    saveFullMemoryCard(pathsNow(), config, now);
    return { ok: true, steps, archived, ...saved, status: memoryCardStatusNow(config) };
  });
}

function currentMemoryAccessRole() {
  const role = readCurrentCharacter({ fresh: true });
  return { id: role?.id ?? '', epoch: role?.epoch ?? 0 };
}

function setMemoryModelAccess({ id, allowed, role }, config, now) {
  if (typeof id !== 'string' || !id || typeof allowed !== 'boolean') return { ok: false, error: '记忆编号或操作无效' };
  const matchesRole = () => {
    const current = currentMemoryAccessRole();
    return role?.id === current.id && role?.epoch === current.epoch;
  };
  const stale = { ok: false, error: '当前角色已变化，请刷新后再操作' };
  if (!matchesRole()) return stale;
  const paths = pathsNow();
  let card;
  try {
    const raw = JSON.parse(fs.readFileSync(paths.json, 'utf8').replace(/^\uFEFF/u, ''));
    if (!Array.isArray(raw?.records)) throw Error('invalid memory card');
    card = normalizeCard(raw);
  } catch (error) {
    if (error.code !== 'ENOENT') return { ok: false, error: '记忆卡暂时无法读取，权限未更新' };
    card = createEmptyCard(now);
  }
  let record = card.records.find(item => item.id === id);
  if (!record) {
    try { record = findArchivedRecords(paths, new Set([id])).get(id); }
    catch { return { ok: false, error: '全量档案暂时无法查证，权限未更新' }; }
  }
  if (record?.id !== id) return { ok: false, error: '没有找到该记忆的原记录' };
  if (!matchesRole()) return stale;
  const changed = setMemorySourceModelExcluded(card, record, !allowed);
  if (!changed) return { ok: true, changed, modelExcluded: !allowed };
  card.updatedAt = new Date(now).toISOString();
  try { writeMemoryCardSnapshot(paths, card); }
  catch { return { ok: false, error: '记忆权限写入失败' }; }
  try { saveMemoryCardOutputs(paths, card, config, now, { exportsOnly: true }); }
  catch { return { ok: true, changed, modelExcluded: !allowed, warning: '权限已生效，记忆导出待刷新' }; }
  return { ok: true, changed, modelExcluded: !allowed };
}

/** 置顶 / 取关置顶 / 忘记 / 确认告警 / 手动加一条。 */
export function applyMemoryCardAction(action, payload = {}, { config = memoryCardConfig(), now = Date.now() } = {}) {
  return serialize(async () => {
    if (action === 'model-access') return setMemoryModelAccess(payload, config, now);
    const card = readCardSafe();
    // 忘记前先归档：刚加进来还没被维护器扫到的记录，也不能因为「忘记」而丢失全量副本。
    let archived = archiveDecayedToFull(pathsNow(), card, config, now);
    let changed = false;
    let outcome = {};
    if (action === 'pin') {
      const record = card.records.find((item) => item.id === String(payload.id ?? ''));
      if (!record) return { ok: false, error: '记忆不存在' };
      record.pinned = payload.pinned !== false;
      record.anchor = record.pinned;
      changed = true;
    } else if (action === 'forget') {
      const id = String(payload.id ?? '');
      const before = card.records.length;
      card.records = card.records.filter((item) => item.id !== id || item.pinned);
      if (card.records.length === before) return { ok: false, error: '记忆不存在或已置顶（置顶记忆不会被忘记）' };
      card.stats.forgotten = (Number(card.stats.forgotten) || 0) + 1;
      changed = true;
    } else if (action === 'ack') {
      const level = Math.max(0, Math.min(3, Number(payload.level) || Number(card.alerts?.level) || 0));
      card.alerts.acknowledgedLevel = level;
      card.alerts.acknowledgedAt = new Date(now).toISOString();
      changed = true;
    } else if (action === 'add') {
      const result = addManualMemory(card, {
        text: String(payload.text ?? ''),
        title: String(payload.title ?? ''),
        importance: payload.importance,
        scope: payload.scope,
        tags: Array.isArray(payload.tags) ? payload.tags : [],
      }, config, now);
      if (!result.added) return { ok: false, error: '内容为空或重复' };
      changed = true;
    } else if (action === 'set-first-meet') {
      // 归档已在方法开头做过：多选合并时原记录可以从衰减卡安全移除。
      const result = designateFirstMeeting(card, payload.ids, { now });
      if (!result.ok) return result;
      outcome = { merged: result.merged, removed: result.removed, eventId: result.event?.id };
      changed = true;
    } else if (action === 'clear-first-meet') {
      const result = clearFirstMeeting(card);
      if (!result.ok) return result;
      changed = true;
    } else if (action === 'merge-memories') {
      // 归档已在方法开头做过：多选合并后原记录从衰减卡移除是安全的。
      const result = mergeMemories(card, payload.ids, {
        title: String(payload.title ?? ''),
        pinned: payload.pinned !== false,
        now,
      });
      if (!result.ok) return result;
      outcome = { merged: result.merged, removed: result.removed, eventId: result.event?.id };
      changed = true;
    } else {
      return { ok: false, error: `未知 action：${action}` };
    }
    if (changed) {
      archived += archiveDecayedToFull(pathsNow(), card, config, now);
      card.updatedAt = new Date(now).toISOString();
      saveMemoryCardOutputs(pathsNow(), card, config, now);
      saveFullMemoryCard(pathsNow(), config, now);
    }
    return { ok: true, archived, status: memoryCardStatusNow(config), record: payload.id ?? null, ...outcome };
  });
}

/** 恢复某份备份，然后重渲染所有输出。 */
export function restoreMemoryCardBackup(name, { config = memoryCardConfig(), now = Date.now() } = {}) {
  return serialize(async () => {
    const base = path.basename(String(name ?? ''));
    if (!base.startsWith('memory-card-') || base !== String(name)) return { ok: false, error: '备份名非法' };
    if (base.startsWith('memory-card-full')) return { ok: false, error: '这是全量卡的备份，不能恢复到衰减卡' };
    // P1-10：不许把别的角色的备份恢复到当前角色（隔离实验里旧实现直接 ok:true 覆盖整卡）。
    if (!backupBelongsToCurrentCharacter(base)) return { ok: false, error: '这是别的角色的记忆备份，不能恢复到当前角色' };
    const source = path.join(BACKUP_DIR, base);
    const resolved = path.resolve(source);
    if (!fs.existsSync(resolved)) return { ok: false, error: '备份不存在' };
    // P1-10/P2-8：先 parse + 校验结构，坏备份不能把当前卡变成空卡（旧实现 copyFileSync 后 ok:true）。
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'));
    } catch {
      return { ok: false, error: '备份文件不是合法 JSON，已拒绝恢复（当前记忆卡未改动）' };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.records)) {
      return { ok: false, error: '备份结构不对（缺少 records 数组），已拒绝恢复（当前记忆卡未改动）' };
    }
    const warnings = [];
    const preBackup = backupFile(pathsNow().json, memoryBackupLabel('memory-card-before-restore'));
    if (preBackup.error) warnings.push(`恢复前备份失败：${preBackup.error}`);
    const paths = pathsNow();
    const card = retainMemorySourceRestrictions(normalizeCard(parsed),loadMemoryCard(paths),{restoreVisibleSources:true});
    // Commit the card and its evidence restrictions together before regenerating views.
    writeMemoryCardSnapshot(paths, card);
    archiveDecayedToFull(paths, card, config, now);
    saveMemoryCardOutputs(paths, card, config, now);
    saveFullMemoryCard(paths, config, now);
    return { ok: true, warnings, status: memoryCardStatusNow(config) };
  });
}

/** 删除一条叙事回忆（P2-4/B4）：被它覆盖的原记录会重新出现在卡片/提示词里，记忆本体不受影响。 */
export function forgetNarrativeEpisode(id, { config = memoryCardConfig(), now = Date.now() } = {}) {
  return serialize(async () => {
    const paths = pathsNow();
    const narrative = readMemoryNarrative(paths.dir);
    const target = String(id ?? '');
    const before = narrative.episodes.length;
    const episodes = narrative.episodes.filter((episode) => episode.id !== target);
    if (episodes.length === before) return { ok: false, error: '回忆不存在（可能已被删除或重新压缩过）' };
    setMemoryExportState(paths.markdown, false);
    if (!saveMemoryNarrative(paths.dir, { episodes, lastRun: narrative.lastRun ?? null })) {
      return { ok: false, error: '写叙事文件失败（磁盘/权限）' };
    }
    // 覆盖关系变了：重渲染输出，让被释放的原记录重新出现。
    const card = readCardSafe();
    saveMemoryCardOutputs(paths, card, config, now);
    return { ok: true, removed: before - episodes.length, status: memoryCardStatusNow(config) };
  });
}

/**
 * 叙事层总开关（B4）：写 unified 配置的顶层 memoryNarrative；
 * 桥接每轮 tick 会读 ~/.dsh/surfcore/config.json 覆盖仓库 config.json 的 socialV2.memoryNarrative。
 */
export function setNarrativeEnabled(enabled) {
  try {
    const next = enabled !== false;
    const result = saveUnified({ memoryNarrative: { enabled: next } });
    return { ok: true, enabled: next, backupError: result?.backupError ?? null };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
}

/**
 * 把叙事层上一次 LLM 用量记入 token 额度「其他」（P2-20，2026-10-30 批次 C）。
 * 同一段 lastRun.at 只记一次（写回 card.meta.narrativeUsageAccountedAt），避免每 10 分钟重复计费。
 */
export function accountMemoryNarrativeUsage({ recordUsage } = {}) {
  return serialize(async () => {
    const dir = pathsNow().dir;
    const narrative = readMemoryNarrative(dir);
    const lastRun = narrative.lastRun;
    if (!lastRun?.at || !lastRun.usage) return { ok: true, skipped: 'no-usage' };
    const card = readCardSafe();
    if (card.meta?.narrativeUsageAccountedAt === lastRun.at) return { ok: true, skipped: 'accounted' };
    if (typeof recordUsage !== 'function') return { ok: false, error: 'token 额度服务不可用' };
    const usage = lastRun.usage;
    recordUsage({
      category: 'other',
      sessionId: 'memory-narrative',
      receiptId: JSON.stringify([dir, lastRun.at]),
      model: String(usage.model || lastRun.model || ''),
      usage,
      at: Date.parse(lastRun.at) || Date.now(),
      label: '记忆叙事压缩',
    });
    card.meta.narrativeUsageAccountedAt = lastRun.at;
    writeJsonAtomic(pathsNow().json, card);
    return { ok: true, recorded: true };
  });
}

/** B站调度器 / 桌宠：按当前角色的记忆卡和各自的字数预算出提示词。 */
export function memoryCardPromptBlock(platform = 'bili', unified) {
  return readPrompt(pathsNow(), platform, memoryCardConfig(unified));
}

export function petMemoryPrompt(unified, baseRefs, access) {
  const empty = { text: '', sourceRefs: baseRefs };
  if (!purposeSourcesComplete(baseRefs) || !access.available || !access.memoryEnabled) return empty;
  const paths = pathsNow();
  const config = memoryCardConfig(unified);
  for (const includeNarrative of [true, false]) {
    const view = readPromptWithSources(paths, 'pet', config, { ownerKey: access.ownerKey, includeNarrative });
    const sourceRefs = purposeSourceRefs(baseRefs, view.sourceRefs);
    if (!purposeSourcesComplete(sourceRefs)) continue;
    if (!purposeSourcesAllowed(view.sourceRefs, access)) return empty;
    return { text: view.text, sourceRefs };
  }
  return empty;
}

/** 容量告警：同一档 12 小时只通知一次；只私聊管理员，不发群。 */
export function notifyOwnerIfNeeded({ callBridge, log = () => {}, config = memoryCardConfig(), now = Date.now() } = {}) {
  return serialize(async () => {
    if (config.notifyOwner === false) return { ok: true, skipped: 'disabled' };
    const role = readCurrentCharacter({ fresh: true });
    const paths = pathsNow();
    const card = loadMemoryCard(paths) || createEmptyCard();
    const status = memoryCardStatus(card, config, now, { narrative: readMemoryNarrative(paths.dir) });
    const level = Math.max(status.level, Number(card.alerts?.level) || 0);
    if (!level) return { ok: true, skipped: 'no-alert' };
    if (!shouldNotifyOwner(card, level, now)) return { ok: true, skipped: 'cooldown' };
    if (typeof callBridge !== 'function') return { ok: false, error: '桥接控制不可用' };
    const result = await callBridge('/api/memory-card/notify', {
      method: 'POST',
      body: { level, chars: status.chars, maxChars: status.maxChars, percent: status.percent },
    });
    if (!result.ok) {
      log(`记忆卡告警通知失败：${result.data?.error ?? result.error ?? `HTTP ${result.status}`}`);
      return { ok: false, error: result.data?.error ?? result.error ?? `HTTP ${result.status}` };
    }
    // 角色快照可能在私聊请求期间直接更新记忆卡。只向原代次回写通知时间。
    const current = readCurrentCharacter({ fresh: true });
    if (current?.id === role?.id && current?.epoch === role?.epoch) {
      let latest;
      try { latest = JSON.parse(fs.readFileSync(paths.json, 'utf8')); } catch {}
      if (Array.isArray(latest?.records)) {
        markOwnerNotified(latest, level, now);
        latest.alerts.notifiedAt = new Date(now).toISOString();
        writeJsonAtomic(paths.json, latest);
      }
    }
    log(`记忆卡告警已私聊管理员：${level} 档，${status.percent}%`);
    return { ok: true, notified: true, level, result: result.data };
  });
}

/**
 * 插件启动时挂上：启动 8 秒后先整理一次，之后每 10 分钟一次。
 * 每日衰减由 maintainMemoryCard 自己按 dailyHour 判断，不需要单独定时器。
 */
export function startMemoryCardTimer({ log = () => {}, callBridge, onMaintenance } = {}) {
  if (process.env.SURFCORE_DISABLE_MEMORY_TIMER === '1') {
    return { stop() {}, started: false };
  }
  let stopped = false;
  let interval = null;
  let initial = null;
  const tick = async () => {
    if (stopped) return;
    try {
      const result = await runMemoryCardMaintenance();
      if (result.disabled) return;
      if (result.warnings?.length) log(`记忆卡整理提醒：${result.warnings.join('；')}`);
      if (result.changed) {
        log(`记忆卡已整理：新增 B站 ${result.addedBili ?? 0} 条 / QQ ${result.addedQq ?? 0} 条${result.addedPet ? ` / 桌宠 ${result.addedPet} 条` : ''}，当前 ${result.status.percent}%（${result.status.chars}/${result.status.maxChars} 字）`);
      }
      await notifyOwnerIfNeeded({ callBridge, log });
      if (typeof onMaintenance === 'function') {
        try { await onMaintenance(result); } catch (error) { log('记忆卡维护后回调失败：', error?.message ?? error); }
      }
    } catch (error) {
      log('记忆卡整理失败：', error?.message ?? error);
    }
  };
  initial = setTimeout(() => { void tick(); }, 8_000);
  initial.unref?.();
  interval = setInterval(() => { void tick(); }, TICK_MS);
  interval.unref?.();
  return {
    started: true,
    stop() {
      stopped = true;
      if (initial) clearTimeout(initial);
      if (interval) clearInterval(interval);
    },
  };
}

export const MEMORY_CARD_DEFAULTS = DEFAULT_MEMORY_CARD_CONFIG;
