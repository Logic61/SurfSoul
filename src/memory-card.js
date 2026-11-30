/**
 * 记忆卡（Memory Card）—— 角色自己的长期记忆。
 *
 * 和「角色卡」的区别：
 *   · `roles/<角色>.md` 是**人设**，基本不变；QQ / B站 每条提示词都注入它。
 *   · 本模块维护的 `memory-card.*` 是**记忆**，一直变化：B站冲浪、QQ 聊天、和主人的
 *     互动都会写进去；按人类记忆的规律保持清晰 → 模糊 → 遗忘。
 *
 * 为什么是「一张卡 + 平台模块」而不是每个平台一个文件：
 *   用户明确要求「不同平台可以区分模块，但共存入一个记忆文档」。所以唯一真相是
 *   `memory-card.json`，渲染出 `memory-card.md`（给人看）和
 *   `memory-card-prompt-qq.md` / `memory-card-prompt-bili.md` / `memory-card-prompt-pet.md`
 *   （给提示词注入，带字数上限；桌宠那份是 2026-11-01 新增的「桌宠优先」版本）。
 *
 * 人类式记忆规则（可单测，不依赖模型）：
 *   · 永久锚点：第一次和主人说话、明确标记「第一次」的重要事件 → pinned，永远清晰。
 *   · 最近：`recentDays` 天内的事至少保持「清楚」。
 *   · 重要：和主人（管理员）的互动、情绪浓度高、约定、道歉/和好 → 重要度高。
 *   · 其余：按时间每天降一档清晰度（清晰 → 清楚 → 模糊 → 只剩印象 → 遗忘），
 *     一次只降一档，所以是「慢慢模糊」而不是突然删掉。
 *   · 被再次提起的记忆会刷新 lastSeenAt / recallCount，可能重新变清楚（复习效应）。
 *
 * 隐私边界（和 RULES.md 一致）：
 *   · QQ 的记忆 scope = 'qq'，默认**不进入 B站 提示词**（B站只拿自己的公开冲浪记忆）。
 *   · 密钥/密码/token/手机号/身份证/银行卡/链接在入库前脱敏。
 *   · 不读私信文件；QQ inbox 由桥接只写「主人消息 / 直接对她说的话 / 少量有情绪的公开发言」。
 *
 * 本文件是纯 Node 模块：桥接进程、插件宿主进程、单测都能直接用。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import path from 'node:path';
// `?rev=` 和插件 lib 的引用保持同一取值：插件热重载时，只有 specifier 变了才会
// 重新求值；本模块 import 的叙事层也必须挂同一个 rev，否则「引擎新、叙事旧」。
import { coveredRecordIds, formatEpisodeLine, formatEpisodeTitleLine, loadNarrative, selectEpisodesForPrompt,
  splitEpisodesForPrompt, resolveNarrativePath, saveNarrative, memoryNarrativeSummary } from './memcard-narrative.js?rev=memfix-1f4f73aa7b';
// 场合作用域的标记字面量只维护一份（src/scene-scope.js）。渲染侧把标记写进行首，
// 桥接注入时按当前场合整行过滤；这里用常量而不是再抄一遍字符串，避免两边漂移。
import { AUDIENCE_GROUP_ONLY_TAG, AUDIENCE_PRIVATE_ONLY_TAG } from './scene-scope.js';

import { applyRecallFeedback } from './role-growth.js';
import { BILI_FRAME_SAMPLE_LABEL, SAMPLED_BILI_REVIEW_LABEL, biliEntryExcerpt, biliMemoryCardPresentation,
  generatedBiliVideoLabel, normalizeLegacyBiliVideoLabel, quoteBiliExcerpt, setGeneratedBiliVideoLabel,
  videoRecordLabel } from './bili-memory-evidence.js';
import { confirmedQqReplyTarget, hasRestrictedMemorySource, localOnlyMemory, memoryRecordSourceIds, memoryReplyForPrompt, memorySourceFileRevision, narrativeInputsAllowed,
  memorySourceOwnerAllowed, restrictedMemorySourceRefs, retainMemorySourceRestrictions } from './memory-source-policy.js';
import { findArchivedRecords, findEffectiveMemorySources, withFullArchiveMutation } from './memory-source-index.js';
import { qqMemoryWithdrawalSnapshot } from './qq-memory-withdrawals.js';
import { memoryExportsComplete, memoryExportStateFile, setMemoryExportState, writeTextAtomic } from './memory-card-exports.js';
import { boundPetStatement, findPetMemoryReplyOwner } from './pet-memory-provenance.js';
import { narrativeSourceVersion } from './memory-narrative-source.js';
import { biliFrameReceiptVideo, biliFrameSourceId, missingBiliFrameInboxLines } from './bili-frame-receipts.js';

export { localOnlyMemory };
export { setMemoryExportState };

export const MEMORY_CARD_VERSION = 1;
export const DAY_MS = 24 * 60 * 60 * 1000;

/** 容量告警阈值：80% / 90% / 100%（用户明确要求的三档）。 */
export const MEMORY_CAPACITY_THRESHOLDS = Object.freeze([0.8, 0.9, 1.0]);

/**
 * 预算再紧也不能先删的分区：初次相遇 / 永远不忘 / 桌宠私下相处。
 * 2026-10-30 红测 #25 钉住「桌宠被普通最近记忆挤掉」是真实回归；改用「保护集合」而不是
 * 只调 priority，避免以后加新分区时又把它挤下去。
 */
const PROMPT_PROTECTED_SECTIONS = Object.freeze(new Set(['firstMet', 'anchors', 'pet', 'today']));
const PROMPT_SOURCE_BOUNDARY = '按每条来源区分原话、资料和实际动作。';
const PROMPT_FOOTER_BILI = '（'+PROMPT_SOURCE_BOUNDARY+'QQ 群、QQ 号和群昵称留在原场合。）';
const PROMPT_FOOTER_CHAT = '（'+PROMPT_SOURCE_BOUNDARY+'「我回」是自己当时的答复。和主人的记忆最重要。）';

/** 清晰度阶梯：只允许按这个顺序一格一格地变。 */
export const CLARITY_ORDER = Object.freeze(['vivid', 'clear', 'fuzzy', 'trace', 'forgotten']);
export const CLARITY_LABEL = Object.freeze({
  vivid: '清晰',
  clear: '清楚',
  fuzzy: '模糊',
  trace: '只剩印象',
  forgotten: '已遗忘',
});

export const DEFAULT_MEMORY_CARD_CONFIG = Object.freeze({
  enabled: true,
  /** 整张记忆卡（渲染后的 markdown）的软上限；0 = 不限制。超过只告警，不自动删。 */
  maxChars: 0,
  /** 不限制时的告警字数；达到 80/90/100% 告警。0 = 不告警。 */
  warnChars: 60000,
  /**
   * 注入提示词的预算：角色卡之外再加这么多字。
   * 2026-11-01：新增 `pet`——桌宠不再拿 QQ 注入块的前 2600 字（那个窗口被叙事层占满，
   * 桌宠小节 / 今天聊过的全在截断外）。现在渲染一份「桌宠优先」的独立注入块，
   * 预算单独可配；默认 4200 是为了先把「桌宠 / 今天 / 和主人 / 最近」装下，再留叙事尾巴。
   */
  injectMaxChars: Object.freeze({ qq: 2200, bili: 2000, pet: 4200 }),
  /** 最近 N 天的事至少保持「清楚」。 */
  recentDays: 7,
  /** 新记忆前 N 天不降档。 */
  fuzzyAfterDays: 7,
  /** 超过 N 天且重要度 < 50 的非主人记忆可以彻底遗忘。 */
  forgetAfterDays: 60,
  /** 每天几点后执行一次「遗忘整理」（0-23，本地时间）。 */
  dailyHour: 4,
  /** 和主人相关、重要度达到这个值的记忆永远不遗忘（最差也保持「清楚」）。 */
  minOwnerImportance: 65,
  /** 达到 100% 时是否自动压缩到 90%（仍然会弹窗提醒用户检查）。 */
  autoCompact: true,
  /** 容量告警是否私聊通知管理员（QQ 私聊）。 */
  notifyOwner: true,
  /** B站 提示词里是否允许带 QQ 记忆（默认关：隐私边界）。 */
  includeQqInBili: false,
  /** 对主人的称呼（P2-16：不再硬编码「羽」）；空 = 用「主人」。 */
  ownerName: '',
  /** 记录条数上限，防止 JSON 无限膨胀。 */
  maxRecords: 600,
  /** 全量记忆卡的硬上限：按 JSONL 实际字节数算。0 = 不限制；默认 10GB。 */
  fullMaxBytes: 10 * 1024 * 1024 * 1024,
  /** 全量卡记录条数软上限；0 = 不限制。 */
  fullMaxRecords: 0,
  /** 全量卡 md 导出只在档案小于这个字节数时生成（否则写占位，避免 10GB 档案再复制一份）。 */
  fullMarkdownMaxBytes: 5 * 1024 * 1024,
});

/** 记忆来源 → 平台模块。 */
const SOURCE_PLATFORM = {
  'qq-owner': 'qq',
  'qq-group': 'qq',
  'qq-private': 'qq',
  'qq-self': 'qq',
  'pet-owner': 'pet',
  'pet-self': 'pet',
  'bili-video': 'bili',
  'bili-dynamic': 'bili',
  'bili-comment': 'bili',
  'bili-diary': 'bili',
  manual: 'shared',
  system: 'shared',
};

// 情绪浓度：决定「重不重要」的主要信号之一。
const EMOTION_STRONG_RE = /喜欢|想念|想你|舍不得|难过|委屈|哭|心疼|感动|害怕|孤单|抱歉|对不起|谢谢|抱抱|亲亲|陪伴|永远|最爱|在乎|重要/g;
const EMOTION_MEDIUM_RE = /开心|高兴|笑死|可爱|温柔|生气|烦|郁闷|害羞|讨厌|夸|凶|累|困|饿|紧张|激动|委屈/g;
const FIRST_RE = /第一次|初次|头一次|最早|最开始|初次见面|认识你|刚认识|纪念日|第一天/;
const PROMISE_RE = /答应|约定|说好|以后|下次|记得|不要忘|别忘了|发誓|保证|我会/;
const CONFLICT_RE = /吵架|生气|道歉|对不起|和好|误会|不理你|冷战|凶你|原谅/;
const SELF_RE = /我(?:喜欢|讨厌|想要|是|会|在|叫)|我的|wo(?:喜欢|讨厌|想要|是|会)/i;

// B站 提示词里避开的话题（和 bili-memory.js 的分享黑名单同源，这里只保留记忆侧兜底；
// 比完整黑名单短，但足以防止「看过一条时政/八卦视频」变成她主动开口的话题）。
const SENSITIVE_TOPIC_RE = /政治|时政|新闻|大选|两会|习近平|总统|首相|政府|国务院|外交部|国防|军事|战争|俄乌|乌克兰|俄罗斯|巴以|以色列|巴勒斯坦|加沙|特朗普|拜登|普京|泽连斯基|选举|台湾|台独|南海|香港|新疆|西藏|六四|文革|法轮|股市|A股|美股|制裁|联合国|明星|娱乐圈|综艺|八卦|绯闻|恋情|分手|离婚|塌房|饭圈|偶像|爱豆|追星/;

function clamp(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, n));
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.round(clamp(n, min, max));
}

/** 记忆字数配置：0 = 不限制；正数不设硬上限（只给 UI 一个合理警告值）。 */
function normalizeCharLimit(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  if (n === 0) return 0;
  return Math.max(2000, Math.round(n));
}

function bool(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

/** 配置收敛：坏值一律回默认，绝不把 0 / NaN 写进引擎。 */
export function normalizeMemoryCardConfig(input = {}) {
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const inject = raw.injectMaxChars && typeof raw.injectMaxChars === 'object' ? raw.injectMaxChars : {};
  const fullBytes = Number(raw.fullMaxBytes);
  const fullMaxBytes = Number.isFinite(fullBytes) && fullBytes >= 0
    ? (fullBytes === 0 ? 0 : Math.min(100 * 1024 * 1024 * 1024, Math.max(10 * 1024 * 1024, fullBytes)))
    : DEFAULT_MEMORY_CARD_CONFIG.fullMaxBytes;
  const fullRecords = Number(raw.fullMaxRecords);
  const fullMaxRecords = Number.isFinite(fullRecords) && fullRecords >= 0
    ? (fullRecords === 0 ? 0 : Math.min(10_000_000, Math.max(1000, Math.round(fullRecords))))
    : DEFAULT_MEMORY_CARD_CONFIG.fullMaxRecords;
  return {
    enabled: bool(raw.enabled, DEFAULT_MEMORY_CARD_CONFIG.enabled),
    maxChars: normalizeCharLimit(raw.maxChars, DEFAULT_MEMORY_CARD_CONFIG.maxChars),
    warnChars: normalizeCharLimit(raw.warnChars, DEFAULT_MEMORY_CARD_CONFIG.warnChars),
    injectMaxChars: {
      qq: clampInt(inject.qq, DEFAULT_MEMORY_CARD_CONFIG.injectMaxChars.qq, 400, 8000),
      bili: clampInt(inject.bili, DEFAULT_MEMORY_CARD_CONFIG.injectMaxChars.bili, 400, 8000),
      // 桌宠专用注入块（2026-11-01）：单独预算，别和 QQ 混。
      pet: clampInt(inject.pet, DEFAULT_MEMORY_CARD_CONFIG.injectMaxChars.pet, 400, 8000),
    },
    recentDays: clampInt(raw.recentDays, DEFAULT_MEMORY_CARD_CONFIG.recentDays, 1, 60),
    fuzzyAfterDays: clampInt(raw.fuzzyAfterDays, DEFAULT_MEMORY_CARD_CONFIG.fuzzyAfterDays, 0, 60),
    forgetAfterDays: clampInt(raw.forgetAfterDays, DEFAULT_MEMORY_CARD_CONFIG.forgetAfterDays, 7, 365),
    dailyHour: clampInt(raw.dailyHour, DEFAULT_MEMORY_CARD_CONFIG.dailyHour, 0, 23),
    minOwnerImportance: clampInt(raw.minOwnerImportance, DEFAULT_MEMORY_CARD_CONFIG.minOwnerImportance, 50, 100),
    autoCompact: bool(raw.autoCompact, DEFAULT_MEMORY_CARD_CONFIG.autoCompact),
    notifyOwner: bool(raw.notifyOwner, DEFAULT_MEMORY_CARD_CONFIG.notifyOwner),
    includeQqInBili: bool(raw.includeQqInBili, DEFAULT_MEMORY_CARD_CONFIG.includeQqInBili),
    ownerName: String(raw.ownerName ?? '').trim().slice(0, 20),
    maxRecords: clampInt(raw.maxRecords, DEFAULT_MEMORY_CARD_CONFIG.maxRecords, 100, 2000),
    fullMaxBytes,
    fullMaxRecords,
    fullMarkdownMaxBytes: clampInt(raw.fullMarkdownMaxBytes, DEFAULT_MEMORY_CARD_CONFIG.fullMarkdownMaxBytes, 1024 * 1024, 50 * 1024 * 1024),
  };
}

export function resolveMemoryCardPaths(memoryDir) {
  const dir = String(memoryDir ?? '');
  return {
    dir,
    json: path.join(dir, 'memory-card.json'),
    markdown: path.join(dir, 'memory-card.md'),
    promptQq: path.join(dir, 'memory-card-prompt-qq.md'),
    promptBili: path.join(dir, 'memory-card-prompt-bili.md'),
    // 桌宠专用注入块（2026-11-01）：桌宠只该看到「和它相关 + 最近」的记忆，
    // 而不是 QQ 注入块的前 N 字（那边前 40% 被叙事层占满，桌宠小节/今天全在截断外）。
    promptPet: path.join(dir, 'memory-card-prompt-pet.md'),
    // 叙事层：桥接把记录压成「我们一起经历过的」，插件渲染时读它。
    // 单独一个文件（不是塞进 memory-card.json），谁写谁读不打架，丢了重新压就行。
    narrative: resolveNarrativePath(dir),
    inbox: path.join(dir, 'memory-inbox.jsonl'),
    // 全量记忆卡：只存档（全部清晰、永不遗忘），不生成 prompt 注入块。
    // 10GB 级别不能用「每次读整个 JSON、改完再整份写回」：JSONL 只追加，stats 单独记。
    fullJsonl: path.join(dir, 'memory-card-full.jsonl'),
    fullStats: path.join(dir, 'memory-card-full-stats.json'),
    fullMarkdown: path.join(dir, 'memory-card-full.md'),
    // 旧版全量卡（单个 JSON）；首次维护时迁移到 JSONL，然后改名为 .legacy（保留可回滚）。
    fullJson: path.join(dir, 'memory-card-full.json'),
  };
}

function todayKey(now = Date.now()) {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function iso(now = Date.now()) {
  return new Date(now).toISOString();
}

function timeOf(value, fallback) {
  const t = typeof value === 'number' ? value : Date.parse(String(value ?? ''));
  return Number.isFinite(t) ? t : fallback;
}

function hash(value, len = 16) {
  return crypto.createHash('sha1').update(String(value ?? '')).digest('hex').slice(0, len);
}

/**
 * UTF-16 安全截断（P2-17，2026-10-30 批次 C）。
 * JS 的 slice 按 UTF-16 码元切，可能把 emoji 的代理对切成孤立代理 → 渲染成 �。
 * 所有面向用户文本的截断都走这里。
 */
export function safeSlice(text, max) {
  const s = String(text ?? '');
  const limit = Math.max(0, Number(max) || 0);
  if (s.length <= limit) return s;
  let cut = s.slice(0, limit);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xD800 && last <= 0xDBFF) cut = cut.slice(0, -1);
  return cut;
}

function short(text, max = 80) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${safeSlice(s, max)}…` : s;
}

function dateOnly(value) {
  const t = typeof value === 'number' ? value : Date.parse(String(value ?? ''));
  if (!Number.isFinite(t)) return '????-??-??';
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

/** 脱敏：密钥/令牌/手机号/身份证/银行卡/链接。QQ scope 保留 QQ 号（本地记忆）；共享出去的不保留。 */
export function redactForMemory(text, { scope = 'qq', maxChars = 600 } = {}) {
  let s = String(text ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\r\n?/g, '\n');
  // 明确的秘密键值
  s = s.replace(/\b(token|password|passwd|secret|api[_-]?key|cookie|authorization|bearer)\b\s*[:=：]\s*[^\s，。；]+/gi, '$1=[已隐藏]');
  s = s.replace(/(密码|口令|密钥|令牌|验证码)\s*(?:是|为|[:=：])\s*[^\s，。；]+/g, '$1=[已隐藏]');
  // 常见令牌形状
  s = s.replace(/\b(?:sk|ghp|gho|xoxb|xoxp)[-_][A-Za-z0-9_-]{8,}\b/g, '[令牌已隐藏]');
  s = s.replace(/\b[A-Za-z0-9+/_-]{32,}={0,2}\b/g, '[长串已隐藏]');
  // 手机号 / 身份证 / 银行卡
  s = s.replace(/\b1[3-9]\d{9}\b/g, '[手机号已隐藏]');
  s = s.replace(/\b\d{15,19}\b/g, '[证件号已隐藏]');
  // 外部链接只留文字，不把 URL 写进记忆（B站记忆只需要 BV 号）
  s = s.replace(/https?:\/\/[^\s，。；）)]+/gi, '（链接已省略）');
  // 共享/ B站 侧不出现 QQ 号、群号、B站 mid 等 5-12 位数字
  if (scope !== 'qq') {
    s = s.replace(/(?<!\d)\d{5,12}(?!\d)/g, '[号码已隐藏]');
  }
  s = s.replace(/[ \t]+/g, ' ').replace(/\n{2,}/g, '\n').trim();
  const limit = clampInt(maxChars, 600, 100, 4000);
  return s.length > limit ? `${safeSlice(s, limit)}…` : s;
}

export function cloudMemoryText(row, maxChars=512) {
  if (localOnlyMemory(row) || row.sensitive || !row.text || row.text.length>4000 || SENSITIVE_TOPIC_RE.test(row.text) ||
      /仅(?:限)?(?:本机|本地)|不要上云|不得上云|local[-_ ]only|\[CQ:|合并转发|\[转发记录\]|(?:^|\n)>\s/u.test(row.text)) return '';
  // Check the whole event before cutting an excerpt: a sensitive declaration
  // or a masked credential in the omitted middle disqualifies the whole row.
  const safe = redactForMemory(row.text, {scope:'shared', maxChars:4000});
  if (/\[[^\]]*已隐藏\]|[A-Za-z]:[\\/]|\/(?:home|Users)\//u.test(safe)) return '';
  if (safe.length<=maxChars) return safe;
  const head=Math.floor((maxChars-1)*0.65),tail=maxChars-head-1;
  return safe.slice(0,head).replace(/[\uD800-\uDBFF]$/u,'')+'…'+safe.slice(-tail).replace(/^[\uDC00-\uDFFF]/u,'');
}

/** 情绪浓度 0-24。越高越可能是「重要记忆」。 */
export function detectEmotionScore(text) {
  const s = String(text ?? '');
  const strong = (s.match(EMOTION_STRONG_RE) ?? []).length;
  const medium = (s.match(EMOTION_MEDIUM_RE) ?? []).length;
  const exclaim = /[!！]/.test(s) ? 1 : 0;
  return Math.min(24, strong * 8 + medium * 3 + exclaim);
}

/** 桥接用它判断「群里的普通消息值不值得进记忆」：只收直接对她说、有情绪、或提到约定/道歉的。
 *  `names` 由调用方传入当前角色名/昵称；不再把任何具体角色名写死进产品。 */
export function looksNoteworthyMessage(text, { names = [] } = {}) {
  const s = String(text ?? '');
  if (s.length < 6) return false;
  return detectEmotionScore(s) > 0
    || FIRST_RE.test(s) || PROMISE_RE.test(s) || CONFLICT_RE.test(s)
    || /主人|管理员/.test(s)
    || names.some((name) => name && s.includes(name));
}

export function createEmptyCard(now = Date.now()) {
  return {
    version: MEMORY_CARD_VERSION,
    createdAt: iso(now),
    updatedAt: iso(now),
    lastMaintenanceAt: '',
    lastDecayDate: '',
    meta: {
      inboxSeen: [],
      sourceSeen: [],
      // P1-5：inbox 读取水位（字节游标）。旧实现只读「最后 4000 行」且无水位，
      // 积压时永久丢最老一段；游标由 maintainMemoryCard 在成功摄取后推进。
      inboxCursor: null,
      firstOwnerRecordId: '',
      // 「最初」窗口从第一次和主人互动开始；firstMet* 是用户可指定的“初次相遇”事件。
      firstOwnerAt: '',
      firstMetSource: '',
      firstMetAt: '',
      firstMetRecordIds: [],
      firstMetEventId: '',
      // P2-7：每日备份闸门。旧实现用 lastDecayDate 当闸门 → 00:00–04:00 每 10 分钟备份一次。
      lastBackupDate: '',
      // P2-20：叙事层 LLM 用量已记入 token 额度的最后一个 lastRun.at（防止每 10 分钟重复记账）。
      narrativeUsageAccountedAt: '',
    },
    alerts: {
      level: 0,
      at: null,
      acknowledgedLevel: 0,
      acknowledgedAt: null,
      lastNotified: {},
    },
    stats: {
      ingested: 0,
      fromBili: 0,
      fromQq: 0,
      decayed: 0,
      compacted: 0,
      forgotten: 0,
      lastIngestAt: null,
      lastDecayAt: null,
      lastCompactionAt: null,
    },
    records: [],
  };
}

/** 读盘 + 结构收敛；坏文件返回 null（调用方会新建，不覆盖原文件，先由保存方备份）。 */
export function loadMemoryCard(paths) {
  try {
    const raw = fs.readFileSync(paths.json, 'utf8');
    return normalizeCard(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function normalizeCard(raw) {
  const base = createEmptyCard();
  const input = asObject(raw);
  const card = {
    ...base,
    ...input,
    version: MEMORY_CARD_VERSION,
    meta: { ...base.meta, ...asObject(input.meta) },
    alerts: { ...base.alerts, ...asObject(input.alerts) },
    stats: { ...base.stats, ...asObject(input.stats) },
    records: [],
  };
  card.meta.inboxSeen = asArray(card.meta.inboxSeen).map(String).slice(-5000);
  card.meta.sourceSeen = asArray(card.meta.sourceSeen).map(String).slice(-5000);
  // inbox 水位：坏值一律当「没有水位」（从头读，靠 inboxSeen/findDuplicate 去重，不会丢）。
  const cursor = asObject(card.meta.inboxCursor);
  card.meta.inboxCursor = Number.isFinite(Number(cursor.offset))
    ? {
      offset: Math.max(0, Number(cursor.offset)),
      size: Math.max(0, Number(cursor.size) || 0),
      rotatedAt: Math.max(0, Number(cursor.rotatedAt) || 0),
      ...(typeof cursor.fileId === 'string' ? { fileId: cursor.fileId } : {}),
      ...(cursor.segments && typeof cursor.segments === 'object' ? {
        segments: Object.fromEntries(Object.entries(cursor.segments).filter(([id, offset]) =>
          /^[0-9]+:[0-9]+:[0-9]+$/.test(id) && Number.isSafeInteger(offset) && offset >= 0)),
      } : {}),
    }
    : null;
  card.meta.firstMetRecordIds = asArray(card.meta.firstMetRecordIds).map(String).filter(Boolean).slice(0, 20);
  card.alerts.lastNotified = asObject(card.alerts.lastNotified);
  for (const item of asArray(input.records)) {
    const rec = normalizeRecord(item);
    if (rec) card.records.push(rec);
  }
  retainMemorySourceRestrictions(card);
  if (card.records.length > 2000) {
    // 超大手写/迁移卡：先保 pinned（最早的事、主人锚点），再留最近的部分。
    const pinned = card.records.filter((record) => record.pinned);
    const rest = card.records.filter((record) => !record.pinned).slice(-Math.max(0, 2000 - pinned.length));
    card.records = [...pinned, ...rest].sort((a, b) => timeOf(a.createdAt, 0) - timeOf(b.createdAt, 0));
  }
  // 旧卡没有「最初」字段：读盘时按首次主人互动补齐（确定性，不会每次刷新随机变）。
  refreshInitialState(card);
  return card;
}

/** 记录级场合可见性：默认 any（记忆共同）；只接受两个收窄值，其它一律回落默认。 */
function normalizeAudience(value) {
  return value === 'private-only' || value === 'group-only' ? value : 'any';
}

/**
 * 证据链（2026-11-01 借鉴 SeekMemory 的 lineage）：记录是从哪条原话/哪个 inbox 事件来的。
 * 旧记录没有这个字段 = 无证据（渲染/归档都兼容），不回填、不猜。
 */
function normalizeEvidence(value) {
  const raw = asObject(value);
  const out = {};
  for (const key of ['messageId', 'messageSeq', 'at', 'conversationKey', 'senderId', 'platform', 'reason']) {
    const v = String(raw[key] ?? '').trim();
    if (v) out[key] = v.slice(0, 80);
  }
  const target = raw.platform === 'qq' && raw.reason === 'sent-reply' ? confirmedQqReplyTarget(raw.messageId, raw.replyToMessageId) : '';
  if (target) out.replyToMessageId = target;
  return Object.keys(out).length ? out : null;
}

function normalizeRecord(item, {textLimit = 1200} = {}) {
  const raw = asObject(item);
  const record = {text:String(raw.text ?? '').trim(),title:String(raw.title ?? '').trim()};
  if (!record.text && !record.title) return null;
  const createdAt = timeOf(raw.createdAt, Date.now());
  const id = String(raw.id ?? `mem_${hash(`${createdAt}|${record.title}|${record.text}`)}`);
  // Old generated cards had no indication that a review produced any frames.
  normalizeLegacyBiliVideoLabel(raw, record);
  const {text,title} = record;
  return {
    id,
    source: String(raw.source ?? 'system'),
    sourceId: String(raw.sourceId ?? ''),
    platform: ['qq', 'bili', 'shared', 'pet'].includes(raw.platform) ? raw.platform : (SOURCE_PLATFORM[raw.source] ?? 'shared'),
    scope: ['qq', 'bili', 'shared', 'pet'].includes(raw.scope) ? raw.scope : 'qq',
    kind: String(raw.kind ?? 'event'),
    title: short(title, 80),
    text: safeSlice(text, textLimit),
    detail: safeSlice(String(raw.detail ?? ''), 600),
    tags: asArray(raw.tags).map(String).slice(0, 12),
    importance: clampInt(raw.importance, 20, 1, 100),
    importanceReasons: asArray(raw.importanceReasons).map(String).slice(0, 12),
    emotional: clampInt(raw.emotional, 0, 0, 24),
    pinned: raw.pinned === true,
    anchor: raw.anchor === true || raw.pinned === true,
    clarity: CLARITY_ORDER.includes(raw.clarity) ? raw.clarity : 'clear',
    createdAt: iso(createdAt),
    lastSeenAt: iso(timeOf(raw.lastSeenAt, createdAt)),
    decaySteps: clampInt(raw.decaySteps, 0, 0, 999),
    recallCount: clampInt(raw.recallCount, 0, 0, 999),
    ...(raw.useCounts && typeof raw.useCounts === 'object' ? {useCounts:Object.fromEntries(
      ['quoted','retrieved','verified'].filter(k => Number.isSafeInteger(raw.useCounts[k]) && raw.useCounts[k] >= 0).map(k => [k,raw.useCounts[k]]))} : {}),
    speaker: short(String(raw.speaker ?? ''), 40),
    groupId: String(raw.groupId ?? ''),
    private: raw.private === true,
    manual: raw.manual === true,
    sensitive: raw.sensitive === true,
    ...(localOnlyMemory(raw) ? {localOnly:true} : {}),
    fullArchivedAt: String(raw.fullArchivedAt ?? ''),
    // 旧 QQ 卡和桌宠记录可能另有附带答复。新 QQ 发言单独保存原始出处。
    botReply: safeSlice(String(raw.botReply ?? ''), 600),
    isSelf: raw.isSelf === true,
    conversationKey: String(raw.conversationKey ?? ''),
    evidence: normalizeEvidence(raw.evidence),
    // 场合可见性（2026-10-31 路线 A）：any=私聊/群里都可见（默认，记忆共同）；
    // private-only=只在私聊提示词里出现；group-only=只在群聊提示词里出现。
    // 渲染时写成 [仅私聊可见]/[仅群可见] 标记，桥接按当前场合过滤整行。
    audience: normalizeAudience(raw.audience),
    // 「最初」是独立于「重要」的判定：仅和主人的互动，按首次接触的 30 天窗口分档。
    initialTier: ['first10', 'mid10', 'late10', 'after', 'first-meet'].includes(raw.initialTier) ? raw.initialTier : '',
    initialProbability: Number.isFinite(Number(raw.initialProbability)) ? Math.max(0, Math.min(1, Number(raw.initialProbability))) : 0,
    isInitial: raw.isInitial === true,
    firstMet: raw.firstMet === true,
    mergedFrom: asArray(raw.mergedFrom).map(String).slice(0, 20),
  };
}

// ── 「最初」：独立于「重要」的判定 ─────────────────────────────────────────
// 定义：**只算和主人的互动**，从第一次主人互动起的 30 天窗口。
// 前 10 天概率最高、中间 10 天适中、后 10 天降低、30 天后很低。
// 概率是确定性的（按记录 id 做稳定散列），不会每次刷新随机变。
export const INITIAL_WINDOW_DAYS = 30;

export function initialProbabilityForOffset(dayOffset) {
  const day = Math.max(0, Number(dayOffset) || 0);
  if (day < 10) return 0.9;
  if (day < 20) return 0.55;
  if (day < 30) return 0.3;
  return 0.03;
}

function initialTierForOffset(dayOffset) {
  const day = Math.max(0, Number(dayOffset) || 0);
  if (day < 10) return 'first10';
  if (day < 20) return 'mid10';
  if (day < 30) return 'late10';
  return 'after';
}

function stableInitialChance(id) {
  // 取 hash 前 8 位 / 2^32，稳定落在 [0,1)。
  return parseInt(hash(`${id}:initial`, 8), 16) / 0x1_0000_0000;
}

/**
 * 刷新所有记录的「最初」标记、自动初次相遇、最早主人互动时间。
 * 纯确定性：同一张卡多次读取结果一致；只有记录/首次时间变化才会变。
 */
export function refreshInitialState(card) {
  if (!card || !Array.isArray(card.records)) return;
  const ownerRecords = card.records
    .filter((record) => asArray(record.tags).includes('owner'))
    .sort((a, b) => timeOf(a.createdAt, 0) - timeOf(b.createdAt, 0));
  const earliest = ownerRecords[0] ?? null;
  const storedFirstAt = timeOf(card.meta?.firstOwnerAt, 0);
  const earliestAt = timeOf(earliest?.createdAt, 0);
  const firstAt = storedFirstAt && earliestAt ? Math.min(storedFirstAt, earliestAt) : (storedFirstAt || earliestAt);
  card.meta.firstOwnerAt = firstAt ? iso(firstAt) : '';

  const manual = card.meta?.firstMetSource === 'manual';
  const manualIds = new Set(manual ? asArray(card.meta.firstMetRecordIds).map(String) : []);
  const manualEvent = manual && card.meta.firstMetEventId
    ? card.records.find((record) => record.id === String(card.meta.firstMetEventId))
    : null;
  const manualRecords = manual
    ? card.records.filter((record) => manualIds.has(record.id))
    : [];
  const hasManual = manual && (manualEvent || manualRecords.length > 0);

  if (!hasManual) {
    card.meta.firstMetSource = earliest ? 'auto' : '';
    card.meta.firstMetAt = earliest ? earliest.createdAt : '';
    card.meta.firstMetRecordIds = earliest ? [earliest.id] : [];
    card.meta.firstMetEventId = earliest ? earliest.id : '';
  }

  for (const record of card.records) {
    const tags = new Set(asArray(record.tags));
    tags.delete('initial');
    record.firstMet = false;
    if (record.kind === 'firstMeet') record.kind = 'event';
    record.initialTier = '';
    record.initialProbability = 0;
    record.isInitial = false;
    if (!tags.has('owner')) {
      record.tags = [...tags];
      continue;
    }
    const isManualRecord = hasManual && (manualIds.has(record.id) || record.id === card.meta.firstMetEventId);
    const isAutoRecord = !hasManual && earliest && record.id === earliest.id;
    if (isManualRecord || isAutoRecord) {
      record.firstMet = true;
      record.pinned = true;
      record.anchor = true;
      record.kind = 'firstMeet';
      record.importance = 100;
      record.initialTier = 'first-meet';
      record.initialProbability = 1;
      record.isInitial = true;
      tags.add('initial');
      tags.add('first');
      record.tags = [...tags];
      continue;
    }
    const offsetDays = firstAt
      ? Math.max(0, Math.floor((timeOf(record.createdAt, firstAt) - firstAt) / DAY_MS))
      : 0;
    const probability = initialProbabilityForOffset(offsetDays);
    record.initialTier = initialTierForOffset(offsetDays);
    record.initialProbability = probability;
    record.isInitial = stableInitialChance(record.id) < probability;
    if (record.isInitial) tags.add('initial');
    record.tags = [...tags];
  }
}

/**
 * 管理员指定「和主人初次相遇」：
 *   · 选 1 条 → 把那条标成初次相遇；
 *   · 选多条 → 合并成一个「事件」记忆（原记录会从衰减卡移除，但全量卡已保留）。
 * 只能选主人的互动；调用方负责在删除前把这些记录归档到全量卡。
 */
export function designateFirstMeeting(card, ids, { now = Date.now() } = {}) {
  const wanted = [...new Set(asArray(ids).map(String).filter(Boolean))].slice(0, 20);
  if (!wanted.length) return { ok: false, error: '至少选一条记忆' };
  const selected = wanted.map((id) => card.records.find((record) => record.id === id)).filter(Boolean);
  if (selected.length !== wanted.length) return { ok: false, error: '有记忆已经不存在，请刷新后重试' };
  if (selected.some((record) => !asArray(record.tags).includes('owner'))) {
    return { ok: false, error: '「初次相遇」只能选和主人（管理员）的互动' };
  }
  // 移除上一次「手动合并」的事件（它已经进全量卡了；单条标记不删）
  if (card.meta.firstMetSource === 'manual' && card.meta.firstMetEventId) {
    const old = card.records.find((record) => record.id === String(card.meta.firstMetEventId));
    if (old && String(old.sourceId ?? '').startsWith('first-meet:')) {
      card.records = card.records.filter((record) => record.id !== old.id);
    }
  }
  selected.sort((a, b) => timeOf(a.createdAt, 0) - timeOf(b.createdAt, 0));
  const firstAt = Math.min(...selected.map((record) => timeOf(record.createdAt, now)));
  const lastAt = Math.max(...selected.map((record) => timeOf(record.lastSeenAt, record.createdAt)));
  let event;
  if (selected.length === 1) {
    event = selected[0];
    event.pinned = true;
    event.anchor = true;
    event.firstMet = true;
    event.kind = 'firstMeet';
    event.importance = 100;
    event.initialTier = 'first-meet';
    event.initialProbability = 1;
    event.isInitial = true;
    const tags = new Set(asArray(event.tags));
    tags.add('owner'); tags.add('first'); tags.add('initial');
    event.tags = [...tags];
  } else {
    const text = `和主人的初次相遇：${selected.map((record) => `${dateOnly(record.createdAt)} ${String(record.text ?? '').slice(0, 160)}`).join('；')}`.slice(0, 1200);
    const result = addMemoryRecord(card, {
      source: 'manual',
      sourceId: `first-meet:${hash(wanted.slice().sort().join('|'), 12)}`,
      text,
      title: '和主人的初次相遇',
      detail: `由 ${selected.length} 条记忆合并（${wanted.join(', ')}）`,
      isOwner: true,
      isPrivate: true,
      direct: true,
      isFirst: true,
      manualImportance: 100,
      scope: 'qq',
      platform: 'qq',
      speaker: '主人',
      tags: ['owner', 'first', 'initial', 'first-met'],
      createdAt: firstAt,
      lastSeenAt: lastAt,
      manual: true,
    }, {}, now);
    if (!result.record) return { ok: false, error: '合并失败：内容为空' };
    event = result.record;
    event.mergedFrom = selected.map((record) => record.id);
    event.firstMet = true;
    event.initialTier = 'first-meet';
    event.initialProbability = 1;
    event.isInitial = true;
    // 原记录从衰减卡移除；全量卡已由调用方归档
    const remove = new Set(selected.map((record) => record.id));
    card.records = card.records.filter((record) => !remove.has(record.id));
  }
  card.meta.firstMetSource = 'manual';
  card.meta.firstMetAt = iso(firstAt);
  card.meta.firstMetRecordIds = wanted;
  card.meta.firstMetEventId = event.id;
  card.meta.firstOwnerAt = iso(Math.min(timeOf(card.meta.firstOwnerAt, firstAt), firstAt));
  refreshInitialState(card);
  return { ok: true, event, merged: selected.length, removed: selected.length > 1 ? selected.length : 0 };
}

/**
 * 把任意多条记忆合并成一个事件（不改变“初次相遇”）。
 * - 原记录从衰减卡移除，但调用方必须先把它们归档到全量卡；
 * - 合并事件默认置顶（pinned=true），方便用户之后管理；可传 pinned=false 取消；
 * - 不选「初次相遇」记录：合并它会留下失效的 meta，必须先恢复自动。
 */
export function mergeMemories(card, ids, { title = '', pinned = true, now = Date.now() } = {}) {
  const wanted = [...new Set(asArray(ids).map(String).filter(Boolean))].slice(0, 50);
  if (wanted.length < 2) return { ok: false, error: '至少选 2 条记忆才能合并成事件' };
  const selected = wanted.map((id) => card.records.find((record) => record.id === id)).filter(Boolean);
  if (selected.length !== wanted.length) return { ok: false, error: '有记忆已经不存在，请刷新后重试' };
  if (selected.some((record) => record.firstMet)) {
    return { ok: false, error: '「初次相遇」记录不能合并；请先点「恢复自动」再合并' };
  }
  selected.sort((a, b) => timeOf(a.createdAt, 0) - timeOf(b.createdAt, 0));
  const firstAt = Math.min(...selected.map((record) => timeOf(record.createdAt, now)));
  const lastAt = Math.max(...selected.map((record) => timeOf(record.lastSeenAt, record.createdAt)));
  const allOwner = selected.every((record) => asArray(record.tags).includes('owner'));
  const anyQq = selected.some((record) => record.scope === 'qq' || record.platform === 'qq');
  const allBili = selected.every((record) => record.scope === 'bili' || record.platform === 'bili');
  const scope = anyQq ? 'qq' : (allBili ? 'bili' : 'shared');
  const platform = anyQq ? 'qq' : (allBili ? 'bili' : 'shared');
  const tags = new Set(['merged']);
  for (const record of selected) {
    for (const tag of asArray(record.tags)) {
      if (tag === 'owner' && !allOwner) continue;
      tags.add(tag);
    }
  }
  if (allOwner) tags.add('owner');

  const eventTitle = String(title || '').trim().slice(0, 80)
    || `合并事件：${short(selected[0].title || selected[0].text, 30)}`;
  const text = `合并事件（${selected.length} 条）：${selected.map((record) => `${dateOnly(record.createdAt)} ${String(record.text ?? '').slice(0, 160)}`).join('；')}`.slice(0, 1200);
  const maxImportance = Math.max(...selected.map((record) => Number(record.importance) || 0));
  const eventImportance = pinned ? Math.max(80, maxImportance) : Math.max(60, maxImportance);
  const result = addMemoryRecord(card, {
    source: 'manual',
    sourceId: `merge:${hash(wanted.slice().sort().join('|'), 12)}`,
    text,
    title: eventTitle,
    detail: `由 ${selected.length} 条记忆合并（${wanted.join(', ')}）`,
    isOwner: allOwner,
    isPrivate: scope === 'qq',
    direct: true,
    manualImportance: eventImportance,
    scope,
    platform,
    tags: [...tags],
    createdAt: firstAt,
    lastSeenAt: lastAt,
    manual: true,
    pinned,
  }, {}, now);
  if (!result.record) return { ok: false, error: '合并失败：内容为空' };
  const event = result.record;
  event.kind = 'event';
  event.mergedFrom = wanted;
  event.pinned = pinned;
  event.anchor = pinned;
  event.importance = eventImportance;
  const remove = new Set(wanted);
  card.records = card.records.filter((record) => !remove.has(record.id));
  refreshInitialState(card);
  return { ok: true, event, merged: selected.length, removed: selected.length };
}

/** 取消手动指定，恢复“最早一条主人互动”为初次相遇。 */
export function clearFirstMeeting(card) {
  if (!card) return { ok: false, error: '记忆卡不存在' };
  if (card.meta.firstMetSource === 'manual' && card.meta.firstMetEventId) {
    const old = card.records.find((record) => record.id === String(card.meta.firstMetEventId));
    if (old && String(old.sourceId ?? '').startsWith('first-meet:')) {
      card.records = card.records.filter((record) => record.id !== old.id);
    }
  }
  card.meta.firstMetSource = '';
  card.meta.firstMetAt = '';
  card.meta.firstMetRecordIds = [];
  card.meta.firstMetEventId = '';
  refreshInitialState(card);
  return { ok: true };
}
export const FULL_MEMORY_CARD_VERSION = 2;

/**
 * 全量卡存储格式（v2）：
 *   memory-card-full.jsonl       一行一条，只追加；这是唯一真相（10GB 级也不会整份读改写）
 *   memory-card-full-stats.json  计数/字节数索引，避免为了显示容量而扫全文件
 *   memory-card-full.md          可选的 md 导出；档案太大时只写占位，不再复制一份 10GB
 *   memory-card-full.json        旧版单 JSON；首次维护迁移到 JSONL 后改名为 .legacy-*
 */
export function createEmptyFullStats(now = Date.now()) {
  return {
    version: FULL_MEMORY_CARD_VERSION,
    kind: 'full',
    createdAt: iso(now),
    updatedAt: iso(now),
    records: 0,
    chars: 0,
    bytes: 0,
    archiveFileId: '',
    archiveMtimeMs: null,
    counts: { owner: 0, bili: 0, qq: 0, pet: 0, other: 0 },
    lastArchiveAt: null,
    lastMigratedAt: null,
  };
}

export function loadFullStats(paths) {
  try {
    const raw = JSON.parse(fs.readFileSync(paths.fullStats, 'utf8'));
    return {
      ...createEmptyFullStats(),
      ...asObject(raw),
      counts: { ...createEmptyFullStats().counts, ...asObject(raw?.counts) },
    };
  } catch {
    return null;
  }
}

function writeFullStats(paths, stats) {
  writeTextAtomic(paths.fullStats, `${JSON.stringify(stats, null, 2)}\n`);
}

const archiveFileId = stat => `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;

function currentFullStats(stats, stat) {
  if (!stats || !stat?.isFile() || stats.archiveFileId !== archiveFileId(stat) ||
      stats.bytes !== stat.size || stats.archiveMtimeMs !== stat.mtimeMs ||
      !Number.isSafeInteger(stats.records) || stats.records < 0 ||
      !Number.isSafeInteger(stats.chars) || stats.chars < 0) return false;
  const counts = Object.values(stats.counts);
  return counts.every(n => Number.isSafeInteger(n) && n >= 0) &&
    counts.reduce((sum,n) => sum+n, 0) === stats.records;
}

function fullSectionOf(record) {
  if (record.platform === 'pet') return 'pet';
  if (asArray(record.tags).includes('owner')) return 'owner';
  if (record.platform === 'bili') return 'bili';
  if (record.platform === 'qq') return 'qq';
  return 'other';
}

function archivedLine(record, now) {
  const rec = normalizeRecord(record);
  if (!rec) return null;
  const archived = {
    ...rec,
    clarity: 'vivid',
    decaySteps: 0,
    archivedAt: iso(now),
    // 全量正文允许比衰减卡更长（但仍给一个上限，防单条异常巨大）。
    text: String(record.text ?? rec.text ?? '').slice(0, 4000),
  };
  return JSON.stringify(archived);
}

function statsFromJsonl(paths, now = Date.now(), {strict = false} = {}) {
  const stats = createEmptyFullStats(now);
  let fd;
  try {
    fd = fs.openSync(paths.fullJsonl, 'r');
    const stamp = fs.fstatSync(fd);
    const chunk = Buffer.alloc(1024 * 1024);
    const decoder = new StringDecoder('utf8');
    let carry = '';
    function count(line) {
      if (!line.trim()) return;
      let record;
      try { record = JSON.parse(line); } catch { return; }
      if (!record || typeof record !== 'object' || !(record.text || record.title)) return;
      stats.records += 1;
      stats.chars += String(record.text ?? '').length;
      stats.counts[fullSectionOf(record)] += 1;
    }
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
      const lines = (carry + decoder.write(chunk.subarray(0,bytesRead))).split('\n');
      carry = lines.pop() ?? '';
      for (const line of lines) count(line);
    }
    count(carry + decoder.end());
    const after = fs.fstatSync(fd);
    if (after.size !== stamp.size || after.mtimeMs !== stamp.mtimeMs) throw Error('统计全量档时档案发生变化');
    stats.bytes = stamp.size;
    stats.archiveFileId = archiveFileId(stamp);
    stats.archiveMtimeMs = stamp.mtimeMs;
  } catch (error) {
    if (strict) throw error;
  } finally {
    if (fd != null) fs.closeSync(fd);
  }
  return stats;
}

// Repeated status reads of an unrepaired legacy stats file must not rescan its archive.
const scannedFullStats = new Map();
function fullStatsForStatus(paths, stat, now) {
  const key = `${paths.fullJsonl}:${archiveFileId(stat)}:${stat.size}:${stat.mtimeMs}`;
  const cached = scannedFullStats.get(key);
  if (cached) return {...cached, counts:{...cached.counts}};
  const stats = statsFromJsonl(paths, now);
  if (currentFullStats(stats,stat)) {
    if (scannedFullStats.size >= 4) scannedFullStats.delete(scannedFullStats.keys().next().value);
    scannedFullStats.set(key, {...stats, counts:{...stats.counts}});
  }
  return stats;
}

function ensureFullArchiveLocked(paths, now) {
  if (fs.existsSync(paths.fullJson) && !fs.existsSync(paths.fullJsonl)) {
    const raw = JSON.parse(fs.readFileSync(paths.fullJson,'utf8'));
    const records = Array.isArray(raw) ? raw : raw?.records;
    if (!Array.isArray(records)) throw Error('旧全量卡缺少记忆列表');
    const lines = records.map(record => archivedLine(record, now)).filter(Boolean);
    setMemoryExportState(paths.fullMarkdown, false);
    writeTextAtomic(paths.fullJsonl, lines.length ? `${lines.join('\n')}\n` : '');
    const stats = statsFromJsonl(paths, now, {strict:true});
    stats.lastMigratedAt = iso(now);
    try {
      fs.renameSync(paths.fullJson, `${paths.fullJson}.legacy-${Date.now()}`);
    } catch {}
    writeFullStats(paths, stats);
    return stats;
  }
  if (!fs.existsSync(paths.fullJsonl)) {
    setMemoryExportState(paths.fullMarkdown, false);
    fs.writeFileSync(paths.fullJsonl, '', { flag:'wx', mode:0o600 });
  }
  const previous = loadFullStats(paths);
  if (currentFullStats(previous, fs.statSync(paths.fullJsonl))) return previous;
  const stats = statsFromJsonl(paths, now, {strict:true});
  stats.createdAt = previous?.createdAt ?? stats.createdAt;
  stats.lastArchiveAt = previous?.lastArchiveAt ?? null;
  stats.lastMigratedAt = previous?.lastMigratedAt ?? null;
  writeFullStats(paths, stats);
  return stats;
}

/** 首次使用/旧版升级：把 memory-card-full.json 迁移成 JSONL，并建立 stats。 */
export function ensureFullArchive(paths, config = {}, now = Date.now()) {
  const prev = loadFullStats(paths);
  if (currentFullStats(prev, fs.statSync(paths.fullJsonl, {throwIfNoEntry:false}))) return prev;
  return withFullArchiveMutation(paths, () => ensureFullArchiveLocked(paths, now));
}

function appendFullLines(paths, stats, lines, now) {
  let prefix = '';
  if (stats.bytes) {
    const fd = fs.openSync(paths.fullJsonl, 'r');
    try {
      const last = Buffer.alloc(1);
      if (fs.readSync(fd,last,0,1,stats.bytes-1) !== 1) throw Error('写入前全量档发生变化');
      if (last[0] !== 10) prefix = '\n';
    } finally { fs.closeSync(fd); }
  }
  setMemoryExportState(paths.fullMarkdown, false);
  fs.appendFileSync(paths.fullJsonl, `${prefix}${lines.join('\n')}\n`, { encoding:'utf8',mode:0o600,flush:true });
  const stat = fs.statSync(paths.fullJsonl);
  stats.bytes = stat.size;
  stats.archiveFileId = archiveFileId(stat);
  stats.archiveMtimeMs = stat.mtimeMs;
  stats.updatedAt = iso(now);
  stats.lastArchiveAt = stats.updatedAt;
  writeFullStats(paths, stats);
}

/**
 * 把衰减卡里还没进全量卡的记录**追加**到 JSONL。
 * 必须在衰减/压缩/遗忘之前调用；只写新增行，不重写整个档案。
 */
export function archiveDecayedToFull(paths, decayed, config = {}, now = Date.now()) {
  if (!paths || !decayed) return 0;
  // 归档前先把「最初 / 初次相遇」标记算好，否则全量卡里的早期互动会缺这些字段。
  refreshInitialState(decayed);
  const pending = asArray(decayed.records).filter((record) => record && record.id && !record.fullArchivedAt);
  if (!pending.length) {
    ensureFullArchive(paths, config, now);
    return 0;
  }
  return withFullArchiveMutation(paths, findExisting => {
    const stats = ensureFullArchiveLocked(paths, now);
    const existing = findExisting(new Set(pending.map(record => record.id)));
    const stamped = new Map([...existing].map(([id,record]) => [id,record.archivedAt || iso(now)]));
    const lines = [];
    for (const record of pending) {
      if (stamped.has(record.id)) continue;
      const line = archivedLine(record, now);
      if (!line) continue;
      lines.push(line);
      stats.records += 1;
      stats.chars += String(record.text ?? '').slice(0,4000).length;
      stats.counts[fullSectionOf(record)] += 1;
      stamped.set(record.id, iso(now));
    }
    if (lines.length) appendFullLines(paths,stats,lines,now);
    for (const record of pending) {
      const stamp = stamped.get(record.id);
      if (stamp) record.fullArchivedAt = stamp;
    }
    return lines.length;
  });
}

function normalizeArchivedRecord(raw) {
  const record = normalizeRecord(raw, {textLimit:4000});
  if (!record) return null;
  record.clarity = 'vivid';
  return record;
}

/** 读完整 JSONL（只在档案 <= maxBytes 时用于渲染 md / 预览）。 */
export function readAllFullRecords(paths, { maxBytes = 5 * 1024 * 1024 } = {}) {
  try {
    const stat = fs.statSync(paths.fullJsonl);
    if (stat.size > maxBytes) return null;
    const text = fs.readFileSync(paths.fullJsonl, 'utf8');
    const records = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const record = normalizeArchivedRecord(JSON.parse(line));
        if (record) records.push(record);
      } catch {}
    }
    return records;
  } catch {
    return null;
  }
}

/** 渲染全量记忆卡（只给人看 / 导出 / 检索，不注入提示词）。 */
export function renderFullMemoryCard(records, { now = Date.now(), truncated = false } = {}) {
  const list = asArray(records);
  if (!list.length) {
    return [
      '# 记忆卡（全量存档）',
      '',
      '> 还没有归档任何记忆。',
      '',
      '这张卡只存档、不参与日常提示词；日常加载的是 `memory-card.md` 的衰减版。',
    ].join('\n');
  }
  const groups = { firstMet: [], initial: [], owner: [], pet: [], bili: [], qq: [], other: [] };
  for (const record of list) {
    if (record.firstMet) groups.firstMet.push(record);
    else if (asArray(record.tags).includes('owner') && record.isInitial) groups.initial.push(record);
    else groups[fullSectionOf(record)].push(record);
  }
  const byDate = (a, b) => timeOf(a.createdAt, 0) - timeOf(b.createdAt, 0);
  const sections = [
    ['## 初次相遇（和主人）', groups.firstMet.sort(byDate)],
    ['## 最初的日子（和主人）', groups.initial.sort(byDate)],
    ['## 和主人（管理员）', groups.owner.sort(byDate)],
    ['## 桌宠（私下相处）', groups.pet.sort(byDate)],
    ['## B站（冲浪）', groups.bili.sort(byDate)],
    ['## QQ 与群里的记忆', groups.qq.sort(byDate)],
    ['## 其他 / 手动', groups.other.sort(byDate)],
  ];
  const lines = [
    '# 记忆卡（全量存档）',
    '',
    `> 更新：${new Date(now).toLocaleString('zh-CN', { hour12: false })} · 全量 ${list.length} 条 · 全部清晰、永不遗忘`,
    '> 这张卡只存档，不参与日常提示词；日常加载的是 `memory-card.md` 的衰减版。',
    '> 需要加载全量记忆时，用控制台「全量记忆卡」搜索，或调用 `recallFullMemory()` 按关键词召回。',
  ];
  if (truncated) lines.push('> 注意：当前只展示部分记录（完整档案见 memory-card-full.jsonl）。');
  for (const [title, records] of sections) {
    if (!records.length) continue;
    lines.push('', title);
    for (const record of records) {
      const text = String(record.text ?? record.title ?? '').replace(/\s+/g, ' ').trim();
      const who = asArray(record.tags).includes('owner') ? '主人' : (record.speaker || '');
      const prefix = who ? `${who}：` : '';
      const replyLabel = record.source === 'qq-owner' ? '旧卡附带发言（关联未核实）' : '她回';
      const reply = record.botReply ? ` → ${replyLabel}：${short(String(record.botReply), 600)}` : '';
      lines.push(`- ${dateOnly(record.createdAt)} [清晰] ${prefix}${short(text, 1200)}${reply}（重要 ${record.importance}）`);
    }
  }
  return lines.join('\n');
}

export function fullMemoryCardStatus(paths, config = {}, now = Date.now()) {
  const cfg = normalizeMemoryCardConfig(config);
  let stats = loadFullStats(paths);
  let archive;
  try { archive = fs.statSync(paths.fullJsonl, {throwIfNoEntry:false}); } catch {}
  if (archive) {
    if (!currentFullStats(stats, archive)) {
      const previous = stats;
      stats = fullStatsForStatus(paths, archive, now);
      stats.lastArchiveAt = previous?.lastArchiveAt ?? null;
      stats.lastMigratedAt = previous?.lastMigratedAt ?? null;
    }
    stats.bytes = archive.size;
  } else if (fs.existsSync(paths.fullJson)) {
    // 旧版还没迁移：读旧 JSON 算一次状态（只读，不写盘）。
    stats = createEmptyFullStats(now);
    try {
      const raw = JSON.parse(fs.readFileSync(paths.fullJson,'utf8'));
      const records = Array.isArray(raw) ? raw : asArray(raw?.records);
      stats.records = records.length;
      for (const record of records) {
        stats.chars += String(record?.text ?? '').length;
        stats.counts[fullSectionOf(record ?? {})] += 1;
      }
      stats.bytes = fs.statSync(paths.fullJson).size;
    } catch {}
  } else stats = createEmptyFullStats(now);
  const ratio = cfg.fullMaxBytes > 0 ? stats.bytes / cfg.fullMaxBytes : 0;
  let level = 0;
  if (ratio >= MEMORY_CAPACITY_THRESHOLDS[2]) level = 3;
  else if (ratio >= MEMORY_CAPACITY_THRESHOLDS[1]) level = 2;
  else if (ratio >= MEMORY_CAPACITY_THRESHOLDS[0]) level = 1;
  return {
    chars: stats.chars,
    bytes: stats.bytes,
    maxBytes: cfg.fullMaxBytes,
    unlimited: cfg.fullMaxBytes === 0,
    percent: Math.round(ratio * 1000) / 10,
    level,
    levelLabel: cfg.fullMaxBytes === 0
      ? '全量卡不限制大小'
      : ['全量卡正常', '全量卡较大（80%）', '全量卡接近上限（90%）', '全量卡超过上限（100%）'][level],
    counts: { ...stats.counts, total: stats.records },
    records: stats.records,
    maxRecords: cfg.fullMaxRecords,
    overRecords: cfg.fullMaxRecords > 0 && stats.records > cfg.fullMaxRecords,
    updatedAt: stats.updatedAt,
    lastArchiveAt: stats.lastArchiveAt,
    lastMigratedAt: stats.lastMigratedAt,
  };
}

/** 最近 N 条（从文件尾部读，不用加载整个档案）。 */
export function tailFullRecords(paths, limit = 40, { maxReadBytes = 2 * 1024 * 1024 } = {}) {
  const max = Math.max(1, Math.min(500, Number(limit) || 40));
  try {
    const stat = fs.statSync(paths.fullJsonl);
    const start = Math.max(0, stat.size - maxReadBytes);
    const fd = fs.openSync(paths.fullJsonl, 'r');
    try {
      const buf = Buffer.alloc(stat.size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      const lines = buf.toString('utf8').split('\n').filter(Boolean);
      const records = [];
      for (let i = lines.length - 1; i >= 0 && records.length < max; i -= 1) {
        try {
          const record = normalizeArchivedRecord(JSON.parse(lines[i]));
          if (record) records.push(record);
        } catch {}
      }
      return records;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
}

/** 流式扫描档案（默认只看尾部 maxScanBytes；10GB 档案也不会一次读进内存）。 */
export function scanFullRecords(paths, visitor, { maxScanBytes = 200 * 1024 * 1024, chunkBytes = 1024 * 1024 } = {}) {
  if (typeof visitor !== 'function') return 0;
  let fd;
  try {
    fd = fs.openSync(paths.fullJsonl, 'r');
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - Math.max(chunkBytes, Number(maxScanBytes) || 0));
    const decoder = new StringDecoder('utf8');
    let position = start;
    let carry = '';
    let scanned = 0;
    const buffer = Buffer.allocUnsafe(Math.min(chunkBytes, Math.max(1, size - start)));
    while (position < size) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, position);
      if (read <= 0) break;
      position += read;
      const text = carry + decoder.write(buffer.subarray(0, read));
      const lines = text.split('\n');
      carry = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        scanned += 1;
        try {
          const record = normalizeArchivedRecord(JSON.parse(line));
          if (record) visitor(record);
        } catch {}
      }
    }
    carry += decoder.end();
    if (carry.trim()) {
      scanned += 1;
      try {
        const record = normalizeArchivedRecord(JSON.parse(carry));
        if (record) visitor(record);
      } catch {}
    }
    return scanned;
  } catch {
    return 0;
  } finally {
    if (fd != null) { try { fs.closeSync(fd); } catch {} }
  }
}

/** 按关键词从全量卡召回记忆（控制台 / 未来的 MCP 工具共用）。 */
export function recallFullMemory(paths, query, { limit = 30, maxScanBytes = 200 * 1024 * 1024 } = {}) {
  const q = String(query ?? '').trim();
  const max = Math.max(1, Math.min(200, Number(limit) || 30));
  if (!q) return tailFullRecords(paths, max).map((record) => ({ ...record, matchScore: 0 }));
  const tokens = textTokens(q, 20);
  const scored = [];
  scanFullRecords(paths, (record) => {
    const hay = `${record.title} ${record.text} ${record.speaker} ${asArray(record.tags).join(' ')}`;
    let score = 0;
    for (const token of tokens) if (hay.includes(token)) score += Math.min(4, token.length);
    if (!score && hay.includes(q)) score = 1;
    if (score) scored.push({ ...record, matchScore: score });
  }, { maxScanBytes });
  scored.sort((a, b) => (b.matchScore - a.matchScore) || (timeOf(b.createdAt, 0) - timeOf(a.createdAt, 0)));
  return scored.slice(0, max);
}

/** 生成/刷新 memory-card-full.md。档案超过 fullMarkdownMaxBytes 时只写占位，避免复制 10GB。 */
export function saveFullMemoryCard(paths, config = {}, now = Date.now()) {
  const cfg = normalizeMemoryCardConfig(config);
  const stats = ensureFullArchive(paths, cfg, now);
  let markdown;
  if (stats.bytes > cfg.fullMarkdownMaxBytes) {
    markdown = [
      '# 记忆卡（全量存档）',
      '',
      `> 档案 ${(stats.bytes / 1024 / 1024).toFixed(1)} MB，已超过 md 导出阈值 ${(cfg.fullMarkdownMaxBytes / 1024 / 1024).toFixed(0)} MB。`,
      '> 为避免再复制一份大文件，这里只保留占位；完整内容见 `memory-card-full.jsonl`，用控制台搜索或 `recallFullMemory()` 读取。',
    ].join('\n');
  } else {
    const records = readAllFullRecords(paths, { maxBytes: cfg.fullMarkdownMaxBytes });
    if (records === null) throw Error('生成全量 Markdown 时无法读取档案');
    markdown = renderFullMemoryCard(records, { now });
  }
  // Do the bounded render outside the archive lock, then publish only for that exact archive.
  withFullArchiveMutation(paths, () => {
    if (!currentFullStats(stats, fs.statSync(paths.fullJsonl))) throw Error('生成全量 Markdown 时档案发生变化');
    setMemoryExportState(paths.fullMarkdown, false);
    writeTextAtomic(paths.fullMarkdown, `${markdown}\n`);
    setMemoryExportState(paths.fullMarkdown, true);
  });
  return { markdown, status: fullMemoryCardStatus(paths, cfg, now) };
}

function textTokens(text, limit = 24) {
  const tokens = [];
  for (const segment of String(text ?? '').split(/[^\u4e00-\u9fa5A-Za-z0-9]+/)) {
    if (!segment) continue;
    if (/[\u4e00-\u9fa5]/.test(segment)) {
      for (let i = 0; i + 2 <= segment.length && tokens.length < limit; i += 1) {
        const token = segment.slice(i, i + 2);
        if (/^(一个|这个|那个|就是|什么|怎么|可以|不是|没有|还是|已经|我们|你们|他们|自己|现在|今天|明天|昨天|然后|因为|所以)$/.test(token)) continue;
        tokens.push(token);
      }
    } else if (segment.length >= 3 && tokens.length < limit) {
      tokens.push(segment);
    }
  }
  return [...new Set(tokens)].slice(0, limit);
}

/** 重要度评分 + 归类。这是「特殊判断规则」的唯一实现，控制台/测试都读它。 */
export function scoreMemory(input = {}, config = {}) {
  const cfg = normalizeMemoryCardConfig(config);
  const text = String(input.text ?? '');
  const source = String(input.source ?? 'system');
  const isOwner = input.isOwner === true;
  const isPrivate = input.isPrivate === true;
  const direct = input.direct === true;
  const isFirst = input.isFirst === true;
  const emotional = detectEmotionScore(text);
  const reasons = [];
  let importance = 8;

  if (isOwner) {
    importance += isPrivate ? 42 : 32;
    reasons.push(isPrivate ? '主人私聊' : '主人在群里说话');
  }
  if (direct) {
    importance += 8;
    reasons.push('直接对你说的');
  }
  if (emotional > 0) {
    importance += emotional;
    reasons.push(`情绪浓度 ${emotional}`);
  }
  if (isFirst) {
    importance += 30;
    reasons.push('第一次 / 最早');
  }
  if (PROMISE_RE.test(text)) {
    importance += 16;
    reasons.push('约定 / 承诺');
  }
  if (CONFLICT_RE.test(text)) {
    importance += 14;
    reasons.push('矛盾 / 道歉 / 和好');
  }
  if (SELF_RE.test(text)) {
    importance += 5;
    reasons.push('关于自己');
  }
  if (source.startsWith('bili')) {
    const scoreBonus = clamp(Number(input.score) || 0, 0, 18);
    if (scoreBonus) { importance += scoreBonus; reasons.push(`B站打分 ${scoreBonus}`); }
    if (input.favorite === true) { importance += 8; reasons.push('收藏了'); }
    if (input.anecdote) { importance += 4; reasons.push('日记里写过'); }
  }
  if (text.length < 6) {
    importance -= 12;
    reasons.push('太短 / 信息量低');
  }
  if (Number.isFinite(Number(input.manualImportance))) {
    importance = Number(input.manualImportance);
    reasons.push('手动设定');
  }

  let kind = 'event';
  if (isFirst) kind = 'first';
  else if (isOwner) kind = 'owner';
  else if (emotional >= 14) kind = 'emotion';
  else if (CONFLICT_RE.test(text)) kind = 'conflict';
  else if (PROMISE_RE.test(text)) kind = 'promise';

  let pinned = input.pinned === true || (isFirst && (isOwner || importance >= 60));
  if (isFirst && isOwner) {
    importance = 100;
    pinned = true;
  }
  importance = Math.round(clamp(importance, 1, 100));
  if (pinned) kind = isFirst ? 'first' : kind;

  const tags = new Set(asArray(input.tags).map(String));
  if (isOwner) tags.add('owner');
  if (emotional >= 8) tags.add('emotion');
  if (isFirst) tags.add('first');
  if (source.startsWith('bili')) tags.add('bili');
  if (source.startsWith('qq')) tags.add('qq');

  return {
    importance,
    reasons,
    emotional,
    kind,
    pinned,
    tags: [...tags].slice(0, 12),
    scope: input.scope ?? (source.startsWith('qq') ? 'qq' : (source.startsWith('bili') ? 'bili' : 'shared')),
    platform: input.platform ?? SOURCE_PLATFORM[source] ?? 'shared',
  };
}

function makeRecord(input, config, now) {
  const cfg = normalizeMemoryCardConfig(config);
  const cleanText = redactForMemory(input.text, { scope: input.scope ?? 'qq', maxChars: 600 });
  const cleanTitle = redactForMemory(input.title ?? '', { scope: input.scope ?? 'qq', maxChars: 100 });
  if (!cleanText && !cleanTitle) return null;
  const scored = scoreMemory({ ...input, text: cleanText }, cfg);
  const createdAt = timeOf(input.createdAt, now);
  const id = `mem_${hash(`${input.source}|${input.sourceId ?? ''}|${createdAt}|${cleanTitle}|${cleanText}`, 14)}`;
  return {
    id,
    source: String(input.source ?? 'system'),
    sourceId: String(input.sourceId ?? ''),
    platform: scored.platform,
    scope: scored.scope,
    kind: scored.kind,
    title: short(cleanTitle || cleanText, 80),
    text: cleanText,
    detail: redactForMemory(input.detail ?? '', { scope: input.scope ?? 'qq', maxChars: 500 }),
    tags: scored.tags,
    importance: scored.importance,
    importanceReasons: scored.reasons,
    emotional: scored.emotional,
    pinned: scored.pinned,
    anchor: scored.pinned,
    clarity: scored.pinned ? 'vivid' : (scored.importance >= 65 ? 'vivid' : 'clear'),
    createdAt: iso(createdAt),
    lastSeenAt: iso(timeOf(input.lastSeenAt, createdAt)),
    decaySteps: 0,
    recallCount: 0,
    speaker: short(input.speaker ?? '', 40),
    groupId: String(input.groupId ?? ''),
    private: input.private === true,
    manual: input.manual === true,
    sensitive: input.sensitive === true || SENSITIVE_TOPIC_RE.test(`${cleanTitle} ${cleanText}`),
    ...(localOnlyMemory(input) ? {localOnly:true} : {}),
    // 全量卡归档标记：有值 = 已追加进 memory-card-full.jsonl，维护器不再重复归档。
    fullArchivedAt: String(input.fullArchivedAt ?? ''),
    botReply: safeSlice(String(input.botReply ?? ''), 600),
    isSelf: input.isSelf === true,
    conversationKey: String(input.conversationKey ?? ''),
    evidence: normalizeEvidence(input.evidence),
    audience: normalizeAudience(input.audience),
    initialTier: '',
    initialProbability: 0,
    isInitial: false,
    firstMet: false,
    mergedFrom: [],
  };
}

function sameMemoryScene(a, b) {
  if (a.platform !== b.platform || a.scope !== b.scope || a.private !== b.private || a.audience !== b.audience) return false;
  if (a.conversationKey || b.conversationKey) return a.conversationKey === b.conversationKey;
  return a.groupId === b.groupId;
}

function findDuplicate(card, record) {
  if (record.sourceId) {
    const same = card.records.find((item) => item.sourceId === record.sourceId && sameMemoryScene(item, record));
    if (same) return same;
  }
  if (record.source === 'pet-owner' && boundPetStatement(record.evidence)) return null;
  const windowMs = 2 * DAY_MS;
  const created = timeOf(record.createdAt, Date.now());
  return card.records.find((item) => item.source === record.source
    && sameMemoryScene(item, record)
    && item.speaker === record.speaker
    && item.text === record.text
    && !(item.evidence?.messageId && record.evidence?.messageId)
    && Math.abs(timeOf(item.createdAt, created) - created) <= windowMs) ?? null;
}

function removableForLimit(record, cfg) {
  return !record.pinned
    && !record.isInitial
    && !(record.tags.includes('owner') && record.importance >= cfg.minOwnerImportance);
}

/**
 * 条数上限淘汰（P1-4，2026-10-30 审计隔离实验 10/10 复现）。
 *
 * 旧实现：addMemoryRecord 先把超限记录删掉，maintainMemoryCard 之后才归档 →
 * 卡满时新摄取的记忆在「衰减卡 + 全量档」双双静默消失。
 * 现在：只淘汰**已经进全量档**（fullArchivedAt 有值）的记录；未归档的留给
 * maintain「归档 → trim」那一步。宁可在两次维护之间暂时超出上限，也不能丢数据。
 */
export function trimMemoryCard(card, config = {}, now = Date.now()) {
  const cfg = normalizeMemoryCardConfig(config);
  if (!card || !Array.isArray(card.records) || card.records.length <= cfg.maxRecords) return 0;
  const candidates = card.records
    .filter((record) => record && removableForLimit(record, cfg) && record.fullArchivedAt)
    .sort((a, b) => ((Number(a.importance) || 0) - (Number(b.importance) || 0))
      || (timeOf(a.createdAt, 0) - timeOf(b.createdAt, 0)));
  let removed = 0;
  while (card.records.length > cfg.maxRecords && candidates.length) {
    const victim = candidates.shift();
    card.records = card.records.filter((item) => item.id !== victim.id);
    card.stats.forgotten = (Number(card.stats.forgotten) || 0) + 1;
    removed += 1;
  }
  if (removed) card.updatedAt = iso(now);
  return removed;
}

/** 加入一条记录；重复的只刷新 lastSeenAt，不重复占容量。 */
export function addMemoryRecord(card, input, config = {}, now = Date.now()) {
  const cfg = normalizeMemoryCardConfig(config);
  const record = makeRecord(input, cfg, now);
  if (!record) return { added: false, record: null };
  const duplicate = findDuplicate(card, record);
  if (duplicate) {
    // P1-5：inbox 重读（水位丢失 / 旧文件轮转 / 上游窗口重放）不能当成「复习」——
    // 旧实现每次重读都 recallCount+1、lastSeenAt=now，老记忆因此永不衰减。
    // 现在只把 lastSeenAt 推进到「这条消息真实发生的时间」，且绝不抬高 recallCount。
    const seenAt = Math.max(
      timeOf(duplicate.lastSeenAt, 0),
      timeOf(input.lastSeenAt, timeOf(input.createdAt, now)),
    );
    duplicate.lastSeenAt = iso(seenAt);
    card.updatedAt = iso(now);
    return { added: false, record: duplicate };
  }
  card.records.push(record);
  card.stats.ingested = (Number(card.stats.ingested) || 0) + 1;
  card.updatedAt = iso(now);
  // 条数上限：先丢最不重要、最老、**且已经归档**的（pinned / 主人重要记忆不动）。
  // 未归档的新记忆不能在归档前删（P1-4）；maintain 会在归档后调用 trimMemoryCard。
  if (card.records.length > cfg.maxRecords) trimMemoryCard(card, cfg, now);
  return { added: true, record };
}

/** 被提到 = 复习：刷新相关记忆的 lastSeenAt / recallCount。 */
export function touchMemories(card, text, now = Date.now()) {
  const haystack = String(text ?? '');
  if (haystack.length < 4) return 0;
  const uniqueTokens = textTokens(haystack, 24);
  if (!uniqueTokens.length) return 0;
  let touched = 0;
  for (const record of card.records) {
    if (touched >= 5) break;
    const body = `${record.title} ${record.text}`;
    const hits = uniqueTokens.filter((token) => body.includes(token)).length;
    if (!hits) continue;
    record.lastSeenAt = iso(now);
    record.recallCount = Math.min(999, (Number(record.recallCount) || 0) + 1);
    touched += 1;
  }
  return touched;
}

function biliExperienceSource(kind, messageId, text) {
  const bvid = typeof messageId === 'string' && /^BV[0-9A-Za-z]{10}$/u.test(messageId) ? messageId : '';
  if (kind === 'frames') return bvid ? {sourceId:biliFrameSourceId(bvid),bvid} : null;
  if (kind === 'shared-thought') {
    const identity = bvid ? JSON.stringify([bvid,text]) : text;
    return {sourceId:`whale-thought:${hash(identity,20)}`,bvid};
  }
  return null;
}

/** 一批 inbox 行 → 记忆记录。第一句主人消息会被钉成永久锚点。 */
export function ingestInboxLines(card, lines, config = {}, now = Date.now(), options = {}) {
  const cfg = normalizeMemoryCardConfig(config);
  let added = 0;
  let addedPet = 0;
  let addedWhale = 0;
  let touched = 0;
  const seen = new Set(card.meta.inboxSeen);
  const retainedBiliFrames = new Set(card.records.map(biliFrameReceiptVideo).filter(Boolean));
  for (const line of lines) {
    const raw = String(line ?? '').trim();
    if (!raw) continue;
    let item;
    try { item = JSON.parse(raw); } catch { continue; }
    if (!item || typeof item !== 'object') continue;
    const text = String(item.text ?? '').trim();
    if (!text || text.startsWith('/') || /^\[(图片|表情|转发消息|拍一拍)\]/.test(text)) continue;
    const at = timeOf(item.at, now);
    if (item.platform === 'bili') {
      if (item.private || item.audience === 'private-only' || item.isSelf !== true) continue;
      const source = biliExperienceSource(item.kind,item.messageId,text);
      if (!source) continue;
      const { sourceId, bvid } = source;
      const frames = item.kind === 'frames';
      if (card.meta.sourceSeen.includes(sourceId) || (frames && retainedBiliFrames.has(bvid))) continue;
      const memory = addMemoryRecord(card, {
        source: frames ? 'bili-video' : 'bili-thought', sourceId, scope: 'bili', platform: 'bili',
        title: frames ? `取过画面：《${short(text, 40)}》` : '在 B 站记下的感想',
        text: frames ? `取过《${text}》的画面样本。` : text,
        isSelf:true, conversationKey:'bili', audience:normalizeAudience(item.audience),
        sensitive:item.sensitive === true, localOnly:localOnlyMemory(item),
        evidence:{platform:'bili',conversationKey:'bili',reason:item.kind,messageId:bvid,at:iso(at),senderId:item.senderId},
        createdAt: at, lastSeenAt: at, tags: ['bili', frames ? 'frames' : 'thought'],
      }, cfg, now);
      card.meta.sourceSeen = [...card.meta.sourceSeen, sourceId].slice(-5000);
      if (memory.added) {
        added++;
        addedWhale++;
        if (frames) retainedBiliFrames.add(bvid);
      }
      continue;
    }
    const isOwner = item.isOwner === true;
    const isPrivate = item.private === true || item.kind === 'private';
    const direct = item.direct === true || item.quoteSelf === true || isOwner;
    const conversationKey = String(item.conversationKey ?? '');
    // 证据链（2026-11-01）：sourceId 指向 inbox 事件的稳定 id（有 messageId 优先，否则按时间+正文哈希）。
    const inboxMessageId = String(item.messageId ?? '').trim();
    const inboxMessageSeq = String(item.messageSeq ?? '').trim();
    const quoted = item.isSelf === true && (item.platform == null || item.platform === 'qq') && item.reason === 'sent-reply'
      ? confirmedQqReplyTarget(item.messageId, item.replyToMessageId) : '';
    const inboxRef = inboxMessageId || inboxMessageSeq || hash(`${iso(at)}|${text}`, 16);
    const inboxKey = hash(JSON.stringify([
      item.platform || 'qq', conversationKey || item.groupId || '', isPrivate, item.senderId || '',
      inboxMessageId || inboxMessageSeq || [dateOnly(at), text],
    ]), 20);
    if (seen.has(inboxKey)) continue;
    seen.add(inboxKey);
    const petSourceId = `pet:${inboxRef}`;
    const qqSourceId = `qq:${conversationKey}:${inboxRef}`;
    const inboxEvidence = {
      conversationKey,
      messageId: inboxMessageId,
      at: iso(at),
      senderId: String(item.senderId ?? ''),
      platform: String(item.platform ?? 'qq'),
      reason: item.reason || 'legacy-unspecified',
      ...(quoted ? {replyToMessageId:quoted} : {}),
    };

    // ── 桌宠对话（2026-10-25）─────────────────────────────────────────────
    // 和 QQ / B站 共用同一张卡、同一条遗忘曲线；来源/平台/scope 独立：
    //   · scope='pet'：默认不进 B站 注入块（桌宠是私下的），但 QQ / 桌宠 都读得到；
    //   · 主人的话 → pet-owner；有明确来信的答复并进 botReply。旧事件沿旧配对方式。
    //   · 没有对应来信的主动搭话 → pet-self。
    if (String(item.platform ?? '').toLowerCase() === 'pet') {
      const localOnly = localOnlyMemory(item);
      if (item.isSelf === true) {
        const recent = localOnly || item.sensitive === true ? undefined
          : findPetMemoryReplyOwner(card.records, item.replyToMessageId, at);
        if (recent) {
          if (recent.botReply) continue;
          recent.botReply = safeSlice(text, 600);
          recent.lastSeenAt = iso(at);
          recent.recallCount = Math.min(999, (Number(recent.recallCount) || 0) + 1);
          touched += 1;
          continue;
        }
        const speaker = short(item.sender ?? '角色', 24) || '角色';
        const result = addMemoryRecord(card, {
          source: 'pet-self',
          sensitive:item.sensitive === true, localOnly, audience:normalizeAudience(item.audience),
          sourceId: petSourceId,
          evidence: inboxEvidence,
          platform: 'pet',
          scope: 'pet',
          text,
          title: `桌宠 · ${speaker}主动说：${short(text, 22)}`,
          isSelf: true,
          isPrivate: true,
          direct: true,
          createdAt: at,
          lastSeenAt: at,
          speaker,
          private: true,
          conversationKey: 'pet',
          tags: ['pet', 'self'],
          manualImportance: 30,
        }, cfg, now);
        if (result.added) {
          added += 1;
          addedPet += 1;
          touched += touchMemories(card, text, at);
        }
        continue;
      }
      const result = addMemoryRecord(card, {
        source: 'pet-owner',
        sensitive:item.sensitive === true, localOnly, audience:normalizeAudience(item.audience),
        sourceId: petSourceId,
        evidence: inboxEvidence,
        platform: 'pet',
        scope: 'pet',
        text,
        title: `桌宠 · 和主人：${short(text, 22)}`,
        isOwner: true,
        isPrivate: true,
        direct: true,
        createdAt: at,
        lastSeenAt: at,
        speaker: '主人',
        private: true,
        conversationKey: 'pet',
        tags: ['pet', 'owner'],
      }, cfg, now);
      if (result.added) {
        added += 1;
        addedPet += 1;
        touched += touchMemories(card, text, at);
      }
      continue;
    }

    // QQ 的角色发言独立存原句和送达编号。先后相近无法确定回复对象，
    // 群里插话和仅留本机的答复也不能继承另一条发言的记忆权限。
    if (item.isSelf === true) {
      const speaker = short(item.sender ?? '角色', 24) || '角色';
      const result = addMemoryRecord(card, {
        source: 'qq-self',
        sensitive:item.sensitive === true,
        localOnly:localOnlyMemory(item),
        sourceId: qqSourceId,
        evidence: inboxEvidence,
        text,
        title: `${speaker}：${short(text, 24)}`,
        isSelf: true,
        isPrivate,
        direct: true,
        createdAt: at,
        lastSeenAt: at,
        speaker,
        groupId: item.groupId ?? '',
        private: isPrivate,
        conversationKey,
        audience: normalizeAudience(item.audience),
        tags: ['qq', 'self'],
        manualImportance: 35,
      }, cfg, now);
      if (result.added) {
        added += 1;
        touched += touchMemories(card, text, at);
      }
      continue;
    }

    let isFirst = false;
    if (isOwner && !card.meta.firstOwnerRecordId) {
      const existingOwner = card.records
        .filter((record) => record.tags.includes('owner'))
        .sort((a, b) => timeOf(a.createdAt, 0) - timeOf(b.createdAt, 0))[0];
      if (existingOwner) {
        existingOwner.pinned = true;
        existingOwner.anchor = true;
        existingOwner.kind = 'first';
        existingOwner.importance = 100;
        existingOwner.clarity = 'vivid';
        existingOwner.title = '最早和主人说话';
        card.meta.firstOwnerRecordId = existingOwner.id;
      } else {
        isFirst = true;
      }
    }
    const source = isOwner ? 'qq-owner' : (isPrivate ? 'qq-private' : 'qq-group');
    const speaker = isOwner ? '主人' : short(item.sender ?? item.senderName ?? '群友', 24) || '群友';
    const result = addMemoryRecord(card, {
      source,
      sourceId: qqSourceId,
      evidence: inboxEvidence,
      sensitive:item.sensitive === true,
      text,
      title: isFirst ? '最早和主人说话' : (isOwner ? `和主人：${short(text, 24)}` : `${speaker}：${short(text, 24)}`),
      detail: '',
      isOwner,
      isPrivate,
      direct,
      isFirst,
      createdAt: at,
      lastSeenAt: at,
      speaker,
      groupId: item.groupId ?? '',
      private: isPrivate,
      conversationKey,
      audience: normalizeAudience(item.audience),
      tags: isOwner ? ['owner'] : [],
    }, cfg, now);
    if (result.added) {
      added += 1;
      if (isFirst && result.record) {
        result.record.pinned = true;
        result.record.anchor = true;
        result.record.kind = 'first';
        result.record.importance = 100;
        result.record.clarity = 'vivid';
        card.meta.firstOwnerRecordId = result.record.id;
      }
      touched += touchMemories(card, text, at);
    }
  }
  card.meta.inboxSeen = [...seen].slice(-3000);
  // 只有成功走完这一批才推进水位（maintain 后续失败会导致本轮 card 不落盘，下一轮按旧水位重读，
  // inboxSeen/findDuplicate 会兜住重复，不会重复入库）。
  if (options?.inboxCursor) card.meta.inboxCursor = options.inboxCursor;
  if (added) {
    const addedQq = Math.max(0, added - addedPet - addedWhale);
    if (addedWhale) card.stats.fromBili = (Number(card.stats.fromBili) || 0) + addedWhale;
    if (addedQq) card.stats.fromQq = (Number(card.stats.fromQq) || 0) + addedQq;
    if (addedPet) card.stats.fromPet = (Number(card.stats.fromPet) || 0) + addedPet;
    card.stats.lastIngestAt = iso(now);
  }
  return { added, addedPet, touched };
}

/** 一批 B站 bili-memory.json entries → 记忆记录。sourceId 去重，重复刷新不重复写。 */
export function ingestBiliEntries(card, entries, config = {}, now = Date.now()) {
  const cfg = normalizeMemoryCardConfig(config);
  let added = 0;
  let relabeled = 0;
  const seen = new Set(card.meta.sourceSeen);
  const list = asArray(entries);
  const videos = new Map(list.length ? card.records.filter(record => generatedBiliVideoLabel(record)).map(record => [record.sourceId, record]) : []);
  for (const entry of list) {
    if (added >= 300) break;
    if (!entry || typeof entry !== 'object') continue;
    const sourceId = String(entry.id ?? '').trim();
    if (!sourceId) continue;
    const type = String(entry.type ?? 'video');
    const label = type === 'video' ? videoRecordLabel(entry) : '';
    const videoLabel = label ? `【${label}】` : '';
    if (seen.has(sourceId)) {
      const legacy = label ? videos.get(sourceId) : undefined;
      if (legacy) {
        const oldLabel = generatedBiliVideoLabel(legacy);
        const oldView = oldLabel.split('、')[0];
        const view = label.split('、')[0];
        const sampled = view === SAMPLED_BILI_REVIEW_LABEL || view === BILI_FRAME_SAMPLE_LABEL;
        if (oldLabel !== label && (oldView === 'B站资料记录' || oldView === '看过' || oldView === '视频复盘' ||
            (sampled && oldView !== SAMPLED_BILI_REVIEW_LABEL && oldView !== BILI_FRAME_SAMPLE_LABEL))) {
          setGeneratedBiliVideoLabel(legacy, label);
          relabeled++;
        }
      }
      continue;
    }
    seen.add(sourceId);
    const title = redactForMemory(entry.title ?? entry.text ?? '', { scope: 'bili', maxChars: 100 });
    const anecdote = redactForMemory(entry.anecdote ?? '', { scope: 'bili', maxChars: 260 });
    const excerpt = biliEntryExcerpt(entry, ['reason','anecdote','quote','text']);
    const excerptText = redactForMemory(excerpt.text, { scope: 'bili', maxChars: 220 });
    const body = type === 'dynamic'
      ? redactForMemory(entry.text ?? entry.title ?? '', { scope: 'bili', maxChars: 400 })
      : (type === 'comment'
        ? `在 B 站评论：${redactForMemory(entry.note ?? entry.text ?? '', { scope: 'bili', maxChars: 300 })}`
        : (type === 'video' ? quoteBiliExcerpt(excerpt.label, excerptText) : excerptText));
    if (!title && !body) continue;
    const displayTitle = !title || /^《.*》$/.test(title) ? title : `《${title}》`;
    const text = type === 'video'
      ? `${videoLabel}${short(displayTitle, 60)}${body ? `：${short(body, 260)}` : ''}`
      : body;
    const result = addMemoryRecord(card, {
      source: `bili-${type === 'dynamic' ? 'dynamic' : (type === 'comment' ? 'comment' : 'video')}`,
      sourceId,
      text,
      title: type === 'dynamic' ? `B站动态：${short(body || title, 30)}` : (type === 'video' ? videoLabel + short(displayTitle, 42) : short(title || body, 40)),
      detail: anecdote && excerpt.label !== '日记自述' ? quoteBiliExcerpt('日记自述',anecdote) : '',
      score: entry.score,
      favorite: entry.favorite === true,
      anecdote: Boolean(anecdote),
      createdAt: timeOf(entry.at, timeOf(entry.date, now)),
      lastSeenAt: timeOf(entry.at, timeOf(entry.date, now)),
      tags: ['bili', type],
      scope: 'bili',
      platform: 'bili',
    }, cfg, now);
    if (result.added) added += 1;
  }
  card.meta.sourceSeen = [...seen].slice(-5000);
  if (added) {
    card.stats.fromBili = (Number(card.stats.fromBili) || 0) + added;
    card.stats.lastIngestAt = iso(now);
  }
  return { added, relabeled };
}

function ownerImportant(record, cfg) {
  return record.tags.includes('owner') && record.importance >= cfg.minOwnerImportance;
}

/** 这条记忆“按人类规律”现在该有多清楚。 */
export function targetClarity(record, config = {}, now = Date.now()) {
  const cfg = normalizeMemoryCardConfig(config);
  if (record.pinned) return 'vivid';
  const ageDays = Math.max(0, (now - timeOf(record.createdAt, now)) / DAY_MS);
  const sinceSeenDays = Math.max(0, (now - timeOf(record.lastSeenAt, now)) / DAY_MS);
  // 「最初」是独立于「重要」的保护：标记为最初的记忆不会被彻底遗忘，最差保持清楚。
  const protectedInitial = record.isInitial === true;
  const use = record.useCounts || {};
  // Repeated exposure has little weight. Confirmed or literally reused evidence gets a bounded retention bonus.
  const useBonus = Math.min(2,use.retrieved || 0) + Math.min(8,3 * (use.quoted || 0)) + Math.min(12,6 * (use.verified || 0));
  if (ageDays > cfg.forgetAfterDays && record.importance + useBonus < 50 && !ownerImportant(record, cfg) && !protectedInitial) {
    return 'forgotten';
  }
  let retention = (Number(record.importance) || 0) + useBonus;
  retention += Math.min(12, (Number(record.recallCount) || 0) * 2);
  if (ageDays <= cfg.recentDays) retention += 18;
  if (sinceSeenDays <= 2) retention += 8;
  const penaltyRate = ownerImportant(record, cfg) || protectedInitial ? 0.12 : 0.35;
  retention -= Math.min(80, Math.max(0, ageDays - cfg.fuzzyAfterDays) * penaltyRate);
  if (ownerImportant(record, cfg) || protectedInitial) retention = Math.max(retention, 55);
  if (ageDays <= cfg.recentDays) retention = Math.max(retention, 50);
  if (retention >= 68) return 'vivid';
  if (retention >= 46) return 'clear';
  if (retention >= 24) return 'fuzzy';
  if (retention >= 12) return 'trace';
  return 'forgotten';
}

/**
 * 每日遗忘整理：每条记忆最多向目标清晰度移动一格。
 * 返回是否有变化。一次只降一档，保证「渐渐模糊」而不是一次性消失。
 */
export function applyDailyDecay(card, config = {}, now = Date.now(), { force = false, steps = 1 } = {}) {
  const cfg = normalizeMemoryCardConfig(config);
  const today = todayKey(now);
  if (!force && card.lastDecayDate === today) return false;
  const passes = Math.max(1, Math.min(30, Math.round(Number(steps)) || 1));
  let changed = false;
  for (let pass = 0; pass < passes; pass += 1) {
    let passChanged = false;
    const keep = [];
    for (const record of card.records) {
      const current = CLARITY_ORDER.includes(record.clarity) ? record.clarity : 'clear';
      const currentIndex = CLARITY_ORDER.indexOf(current);
      const target = targetClarity(record, cfg, now);
      const targetIndex = CLARITY_ORDER.indexOf(target);
      if (targetIndex > currentIndex) {
        const next = CLARITY_ORDER[currentIndex + 1];
        if (next === 'forgotten') {
          card.stats.forgotten = (Number(card.stats.forgotten) || 0) + 1;
          passChanged = true;
          continue;
        }
        record.clarity = next;
        record.decaySteps = (Number(record.decaySteps) || 0) + 1;
        passChanged = true;
      } else if (targetIndex < currentIndex) {
        // 最近被重新提到 / 重要记忆：一天恢复一档。
        record.clarity = CLARITY_ORDER[currentIndex - 1];
        passChanged = true;
      }
      keep.push(record);
    }
    card.records = keep;
    if (!passChanged) break;
    changed = true;
  }
  card.lastDecayDate = today;
  if (changed) {
    card.stats.decayed = (Number(card.stats.decayed) || 0) + 1;
    card.stats.lastDecayAt = iso(now);
    card.updatedAt = iso(now);
  }
  return changed;
}

/** 两次维护之间隔了几天（用于「DSH 关了一周」的补跑；最多 30 天）。 */
export function decayDaysBetween(fromDate, now = Date.now()) {
  if (!fromDate) return 1;
  const from = Date.parse(`${String(fromDate)}T00:00:00`);
  if (!Number.isFinite(from)) return 1;
  const days = Math.floor((now - from) / DAY_MS);
  return Math.max(1, Math.min(30, days));
}

export function needsDailyDecay(card, config = {}, now = Date.now()) {
  const cfg = normalizeMemoryCardConfig(config);
  if (card.lastDecayDate === todayKey(now)) return false;
  const hour = new Date(now).getHours();
  return hour >= cfg.dailyHour;
}

function stepDown(record) {
  const index = CLARITY_ORDER.indexOf(record.clarity);
  if (index < 0) { record.clarity = 'clear'; return false; }
  const next = CLARITY_ORDER[index + 1];
  if (!next || next === 'forgotten') return false;
  record.clarity = next;
  record.decaySteps = (Number(record.decaySteps) || 0) + 1;
  return true;
}

/**
 * 压缩：按「不重要 → 老 → 已经模糊」的顺序一档一档降级，直到回到目标容量。
 * 永远不会动 pinned / 主人重要记忆。
 *
 * 容量口径（P1-1）：必须和 memoryCardStatus / 写盘用同一份渲染（含叙事）。
 * 传 options.narrative 后，被叙事覆盖的记录本就不在可见渲染里，不会再被「过度压缩」。
 */
export function compactMemoryCard(card, config = {}, { targetRatio = 0.85, now = Date.now(), narrative = null } = {}) {
  const cfg = normalizeMemoryCardConfig(config);
  const nar = narrative && typeof narrative === 'object' ? narrative : { episodes: [] };
  // P2-18（2026-10-30）：旧实现每一步都整卡 render + 过滤排序（600 条实测 7.9s / 1368 步）。
  // 现在：候选只排序一次、每步只算一条记录的行长变化、删除延后到循环结束一次性过滤；
  // 估算只会偏高（删行可能连分区标题一起消失），最后用一次真实渲染确认。
  const covered = coveredRecordIds(nar);
  const measure = () => renderMemoryCard(card, { config: cfg, full: true, now, narrative: nar }).length;
  let chars = measure();
  const baseChars = cfg.maxChars > 0 ? cfg.maxChars : (cfg.warnChars > 0 ? cfg.warnChars : chars);
  const targetChars = Math.max(400, Math.floor(baseChars * clamp(targetRatio, 0.3, 0.95)));
  const removable = (record) => !record.pinned
    && !record.isInitial
    && !(record.tags.includes('owner') && record.importance >= cfg.minOwnerImportance)
    // 被叙事覆盖的记录不在可见渲染里，压缩它们只会白白降档/删数据。
    && !covered.has(String(record.id));
  const candidates = card.records.filter(removable).sort((a, b) => {
    const importance = (Number(a.importance) || 0) - (Number(b.importance) || 0);
    if (importance) return importance;
    const age = timeOf(a.createdAt, 0) - timeOf(b.createdAt, 0);
    if (age) return age;
    return CLARITY_ORDER.indexOf(a.clarity) - CLARITY_ORDER.indexOf(b.clarity);
  });
  const traceIndex = CLARITY_ORDER.indexOf('trace');
  const deleted = new Set();
  let steps = 0;
  let lineLen = 0;
  for (const victim of candidates) {
    if (chars <= targetChars || steps >= 5000) break;
    lineLen = recordLine(victim, { platform: 'all', full: true }).length;
    while (chars > targetChars && steps < 5000 && CLARITY_ORDER.indexOf(victim.clarity) < traceIndex) {
      if (!stepDown(victim)) break;
      const nextLen = recordLine(victim, { platform: 'all', full: true }).length;
      chars += nextLen - lineLen;
      lineLen = nextLen;
      steps += 1;
    }
    if (chars > targetChars && CLARITY_ORDER.indexOf(victim.clarity) >= traceIndex) {
      deleted.add(victim.id);
      chars -= lineLen;
      steps += 1;
    }
  }
  if (deleted.size) {
    card.records = card.records.filter((record) => !deleted.has(record.id));
    card.stats.forgotten = (Number(card.stats.forgotten) || 0) + deleted.size;
  }
  if (steps) {
    // 估算只会偏高；用真实渲染确认一次，把 final 值留在局部即可（调用方按 steps 判断）。
    measure();
    card.stats.compacted = (Number(card.stats.compacted) || 0) + 1;
    card.stats.lastCompactionAt = iso(now);
    card.updatedAt = iso(now);
  }
  return steps;
}

function recordLine(record, { platform = 'qq', full = false } = {}) {
  const scope = platform === 'bili' && record.scope === 'qq' ? 'bili' : record.scope;
  const {text,title} = platform === 'all' ? record : biliMemoryCardPresentation(record);
  const rawText = redactForMemory(text || title, { scope, maxChars: 260 });
  let body;
  if (record.clarity === 'fuzzy') {
    body = `${short(rawText, 42)}…（细节记不清了）`;
  } else if (record.clarity === 'trace') {
    body = `${title ? `好像有「${short(title, 22)}」这件事` : '有一些模糊的印象'}…（想不起来了）`;
  } else {
    body = short(rawText, record.clarity === 'vivid' ? 200 : 130);
  }
  if (record.isSelf && record.speaker) body = `${record.speaker}：${body}`;
  const pairedReply = memoryReplyForPrompt(record);
  if (pairedReply) {
    const reply = redactForMemory(pairedReply, { scope, maxChars: 160 });
    body += ` → 我回：${short(reply, record.clarity === 'vivid' ? 160 : 100)}`;
  } else if (full && platform === 'all' && record.botReply) {
    const reply = redactForMemory(record.botReply, { scope, maxChars: 160 });
    body += ` → 旧卡附带发言（关联未核实）：${reply}`;
  }
  const audienceTag = (platform === 'bili' || (record.scope !== 'qq' && record.platform !== 'qq'))
    ? ''
    : record.audience === 'private-only' ? ` ${AUDIENCE_PRIVATE_ONLY_TAG}`
      : record.audience === 'group-only' ? ` ${AUDIENCE_GROUP_ONLY_TAG}`
        : '';
  const head = `- ${dateOnly(record.createdAt)} [${CLARITY_LABEL[record.clarity] ?? '清楚'}]${conversationTag(record, platform)}${audienceTag} `;
  return full ? `${head}${body}（重要 ${record.importance}）` : `${head}${body}`;
}

/**
 * 这条记忆是在哪段对话里发生的。
 *
 * 2026-10-30 主人反馈「应该私聊的发到了群里」：查到根因是记忆卡把私聊和群里的事
 * 排成一列，一个字都没标——她在群里看到「他下午第一次组会，有点紧张」这条，
 * 分不清是羽私聊跟她说的还是群里说的，就顺口在群里接了「组会开了没」。
 * 记录本身一直带着 private / conversationKey 字段，只是渲染时没露面，现在补上。
 */
function conversationTag(record, platform = 'qq') {
  if (platform === 'bili') return '';
  if (record.scope !== 'qq' && record.platform !== 'qq') return '';
  if (record.private === true) return ' [私聊]';
  if (record.private === false) return ' [群里]';
  const key = String(record.conversationKey ?? '');
  if (key.startsWith('private:')) return ' [私聊]';
  if (key.startsWith('group:') || record.groupId) return ' [群里]';
  return '';
}

function visibleFor(card, platform, cfg, restricted, ownerKey) {
  if (platform === 'all') return card.records;
  return card.records.filter((record) => {
    if (record.sensitive || localOnlyMemory(record) || hasRestrictedMemorySource(restricted, record)) return false;
    if (!memorySourceOwnerAllowed(record.sourceId, ownerKey)) return false;
    if (platform === 'pet' && record.audience === 'group-only') return false;
    if ((platform === 'bili' || record.platform === 'bili' || record.scope === 'bili') &&
        (record.private || (record.audience && record.audience !== 'any'))) return false;
    if (platform === 'bili') {
      if (record.scope === 'bili' || record.scope === 'shared') return true;
      return cfg.includeQqInBili && record.scope === 'qq';
    }
    return true;
  });
}

/**
 * 低信息量记录：评分时被判「太短 / 信息量低」、重要度又没高到能当锚点的碎句
 * （「哦」「在」「啥阴」）。它们会占满「最初 / 和主人 / 最近」的名额，把当天真正
 * 聊过的事挤出去——用户感知就是「一天之内说的都忘了」（2026-10-29 反馈）。
 * pinned 例外：用户主动置顶的就是想留。
 */
function isLowInfoRecord(record) {
  if (!record || record.pinned) return false;
  if ((record.importance ?? 0) >= 60) return false;
  return Array.isArray(record.importanceReasons) && record.importanceReasons.includes('太短 / 信息量低');
}

/**
 * 她自己说出去的话（tags 含 `self`）里，价值够不上锚点的那些。
 *
 * 2026-10-29 晚上主人反馈「切换人格后大变样 / 记忆分配有大问题」：
 * 把卡片摊开看，239 条记录里 74 条是**她自己发的消息**（重要度 35，全是「看把你乐
 * 的」「十八 害羞怎么了」「换人格也得加钱」这种），它们按时间挤进「最近记得的」和
 * 「今天聊过的」，把真正发生过的事挤了出去。她说什么不该和「经历了什么」抢名额。
 *
 * 处理：importance < 60 且非置顶的 self 记录**不进注入提示词**（仍留在卡片和全量档里，
 * 需要时可以用 qq_memory_query / 全量卡翻）。高价值的自我复盘（>=60）照旧保留。
 */
function isSelfChatter(record) {
  if (!record || record.pinned) return false;
  if ((record.importance ?? 0) >= 60) return false;
  return Array.isArray(record.tags) && record.tags.includes('self');
}

function sectionize(visible, now, cfg) {
  const firstMet = [];
  const anchors = [];
  const initial = [];
  const owner = [];
  const recent = [];
  const biliModule = [];
  const qqModule = [];
  const petModule = [];
  const fuzzy = [];
  const used = new Set();
  const push = (list, record) => {
    if (used.has(record.id)) return;
    used.add(record.id);
    list.push(record);
  };
  for (const record of visible.filter((item) => item.pinned && item.firstMet)) push(firstMet, record);
  for (const record of visible.filter((item) => item.pinned && !item.firstMet)) push(anchors, record);
  // 2026-10-29：低信息量的碎句（「哦」「在」「啥阴」，评分时被标了「太短 / 信息量低」）
  // 不再占「最初 / 和主人 / 最近」这三栏的名额——它们会把当天真正聊过的事挤出去，
  // 用户感知就是「一天之内说的都忘了」。pinned 不受影响，卡片和全量档里也都还留着。
  const lowInfo = (record) => isLowInfoRecord(record) || isSelfChatter(record);
  for (const record of visible.filter((item) => !item.pinned && item.platform !== 'pet' && item.tags.includes('owner') && item.isInitial && !lowInfo(item))) push(initial, record);
  for (const record of visible.filter((item) => !item.pinned && item.platform !== 'pet' && item.tags.includes('owner') && !item.isInitial && !lowInfo(item))) push(owner, record);
  for (const record of visible.filter((item) => !item.pinned && item.platform !== 'pet' && !item.tags.includes('owner') && !item.isInitial && !lowInfo(item))) {
    const age = (now - timeOf(record.createdAt, now)) / DAY_MS;
    if (age <= cfg.recentDays) push(recent, record);
  }
  // 剩下的按平台分模块；已经模糊 / 只剩印象的统一进「正在模糊的事」。
  for (const record of visible) {
    if (used.has(record.id)) continue;
    if (record.clarity === 'fuzzy' || record.clarity === 'trace') {
      push(fuzzy, record);
      continue;
    }
    if (record.platform === 'pet' || record.scope === 'pet') push(petModule, record);
    else if (record.platform === 'bili' || record.scope === 'bili' || record.scope === 'shared') push(biliModule, record);
    else push(qqModule, record);
  }
  // 兜底：任何还没被分到的小尾巴都进模糊区，绝不丢字。
  for (const record of visible) if (!used.has(record.id)) push(fuzzy, record);

  const byImportance = (a, b) => (b.importance - a.importance)
    || (timeOf(b.lastSeenAt, 0) - timeOf(a.lastSeenAt, 0));
  const byRecent = (a, b) => timeOf(b.lastSeenAt, 0) - timeOf(a.lastSeenAt, 0);

  return {
    firstMet: firstMet.sort(byRecent),
    anchors: anchors.sort(byImportance),
    initial: initial.sort((a, b) => timeOf(a.createdAt, 0) - timeOf(b.createdAt, 0)),
    owner: owner.sort(byImportance),
    recent: recent.sort(byRecent),
    biliModule: biliModule.sort(byImportance),
    qqModule: qqModule.sort(byImportance),
    petModule: petModule.sort(byImportance),
    fuzzy: fuzzy.sort(byRecent),
  };
}

/**
 * 桌宠注入块的小节顺序（2026-11-01）。
 *
 * 为什么单独排：QQ 版把「我们一起经历过的」放最前（叙事优先）；桌宠聊的是一问一答，
 * 最该先看到「它自己这几次」「今天 QQ 发生了什么」。旧实现桌宠读 QQ 块前缀 2600 字，
 * 叙事层一占满，桌宠小节（偏移 3189）和今天聊过的（3417）就永远进不来。
 * 桌宠文件里把叙事放到最后当尾巴；预算不够时从最低 priority 开始裁（先裁叙事）。
 */
const PET_SECTION_ORDER = ['pet', 'today', 'owner', 'recent', 'anchors', 'episodes', 'earlier'];
const PET_SECTION_PRIORITY = { pet: 98, today: 96, owner: 60, recent: 55, anchors: 80, episodes: 20, earlier: 18 };
const PET_NARRATIVE_LIMITS = Object.freeze({ max: 8, maxTitles: 20 });
function reorderSectionsForPet(sections) {
  const byKey = new Map(sections.map((section) => [section.key, section]));
  return PET_SECTION_ORDER
    .map((key) => byKey.get(key))
    .filter(Boolean)
    .map((section) => ({ ...section, priority: PET_SECTION_PRIORITY[section.key] ?? section.priority }));
}

/**
 * 渲染记忆卡。
 *   · full=true → 完整 markdown（容量按这个算）。
 *   · platform='qq'|'bili'|'pet' + maxChars → 给提示词注入的裁剪版。
 */
export function renderMemoryCard(card, options = {}) {
  return renderMemoryCardView(card, options).text;
}

function narrativeExcerpt(episode, records, ownerKey) {
  const eligible = (episode.covers ?? []).map(id => records.get(id)).filter(record =>
    record?.text?.trim() && (!ownerKey || !record.conversationKey?.startsWith('private:') || record.conversationKey === ownerKey));
  return eligible.sort((a,b) => (b.importance ?? 0) - (a.importance ?? 0) || timeOf(b.createdAt) - timeOf(a.createdAt))[0];
}

function renderMemoryCardView(card, options, { withSources = false, ownerKey = '' } = {}) {
  const platform = options.platform === 'bili' ? 'bili'
    : options.platform === 'qq' ? 'qq'
      : options.platform === 'pet' ? 'pet'
        : 'all';
  const full = options.full === true;
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const cfg = normalizeMemoryCardConfig(options.config ?? {});
  const maxChars = full ? 0 : clampInt(options.maxChars, 0, 0, 20000);
  // 叙事层（「我们一起经历过的」）：被某条回忆覆盖的原记录不再逐条出现，
  // 于是这张卡会慢慢从「聊天记录」变成「经历」。叙事文件坏了就当没有（vis 原样返回）。
  const restricted = platform === 'all' ? new Set() : restrictedMemorySourceRefs(card,
    { ownerAudience:platform === 'pet', qqWithdrawals:options.qqWithdrawals });
  const visible = visibleFor(card, platform, cfg, restricted, ownerKey);
  const episodes = options.narrative?.episodes ?? [];
  const visibleIds = new Set(visible.map((record) => record.id));
  const excludedIds = new Set(card.records.filter((record) => !visibleIds.has(record.id)).map((record) => record.id));
  const excerptByEpisode = new Map();
  const legacyCandidates = platform !== 'all' && platform !== 'bili' && episodes.some(episode => episode.inputRefs === undefined);
  const archive = legacyCandidates && options.archivedNarrativeRecords?.length
    ? visibleFor({ records: options.archivedNarrativeRecords }, platform, cfg, restricted, ownerKey) : [];
  const visibleRecords = withSources || legacyCandidates ? new Map(visible.map(record => [record.id, record])) : null;
  const archivedRecords = new Map(archive.map(record => [record.id, record]));
  function acceptEpisode(episode) {
    if (legacyCandidates && episode.inputRefs === undefined) {
      const excerpt = narrativeExcerpt(episode, visibleRecords, ownerKey) ?? narrativeExcerpt(episode, archivedRecords, ownerKey);
      if (excerpt) excerptByEpisode.set(episode, excerpt);
      return !!excerpt;
    }
    return (!withSources || episode.covers?.length) &&
      (platform === 'all' || narrativeInputsAllowed(episode.inputRefs, restricted, { ownerKey, excludedIds })) &&
      !episode.covers?.some(id => restricted.has(id) || excludedIds.has(id) || !memorySourceOwnerAllowed(id, ownerKey));
  }
  const narrative = {
    episodes: platform === 'bili' ? [] : episodes.filter(acceptEpisode),
  };
  // 两档：最近的写全文，更早的只留标题（否则回忆一多，早期的被挤出预算，
  // 它们原来覆盖的记录又会变回逐条聊天记录）。两档都算「被覆盖」。
  // 桌宠注入块（2026-11-01）：叙事只当尾巴，条数比 QQ 少；预算留给「桌宠/今天/和主人/最近」。
  const episodeSplit = splitEpisodesForPrompt(narrative, platform === 'pet' ? PET_NARRATIVE_LIMITS : undefined);
  // P1-2（2026-10-30 审计）：被回忆覆盖的记录要按**全部**回忆来抑制，包括 hidden 段
  // （第 57 条以后、只渲染标题的那批）。旧实现只取 full+compact → hidden 的 106 条 covers
  // 不抑制，原记录逐条冒回来，「从聊天记录变成经历」1–2 天内就失效。
  const covered = coveredRecordIds(narrative);
  const vis = (list) => (Array.isArray(list) ? list : []).filter((record) => record && !covered.has(String(record.id)));
  const sections = sectionize(visible, now, cfg);
  const limits = full
    ? { firstMet: 9999, anchors: 9999, initial: 9999, owner: 9999, recent: 9999, bili: 9999, qq: 9999, pet: 9999, fuzzy: 9999, today: 9999 }
    : (platform === 'bili'
      ? { firstMet: 0, anchors: 4, initial: 0, owner: 0, recent: 6, bili: 8, qq: 0, pet: 0, fuzzy: 3, today: 0 }
      // 2026-10-29：主人反馈「一天之内说的都会忘记」。QQ 侧把「最近」和「和主人」两栏
      // 放宽（8→14 / 8→10），并加一栏「今天聊过的」——按时间倒序取最近 24 小时里
      // 有信息量的往来，专门保当天的事；字数预算仍由 injectMaxChars.qq 兜住。
      : platform === 'pet'
        // 桌宠（2026-11-01）：只要「桌宠 / 今天 / 和主人 / 最近 / 永远不忘」；B站 和 QQ 大模块不进来，
        // 叙事尾巴由 episodeSplit 控制。firstMet/initial 也不进（桌宠聊天不需要「最初的日子」）。
        ? { firstMet: 0, anchors: 5, initial: 0, owner: 10, recent: 14, bili: 0, qq: 0, pet: 4, fuzzy: 0, today: 10 }
        : { firstMet: 1, anchors: 5, initial: 6, owner: 10, recent: 14, bili: 4, qq: 10, pet: 4, fuzzy: 4, today: 10 });
  // 2026-10-30（P1-3）：有叙事时不再把原始记录限额砍半。
  // 旧实现「叙事一出现 → today/owner/recent 各砍一半」+ 覆盖抑制 → 当天 138 条记录只剩 5 行，
  // 用户可感知「一天之内说的话她又忘了」。现在叙事自己限 40% 预算，原始事实保留完整名额。
  // 「今天聊过的」：最近 24 小时、非置顶、非碎句的 QQ 往来，按发生时间倒序。
  const todayCut = now - DAY_MS;
  const todayRecap = platform === 'bili' ? [] : visible
    .filter((record) => record && record.platform === 'qq' && record.scope === 'qq')
    .filter((record) => !isLowInfoRecord(record) && !isSelfChatter(record) && !record.pinned)
    .filter((record) => !covered.has(String(record.id)))
    .filter((record) => timeOf(record.createdAt, 0) >= todayCut)
    .sort((a, b) => timeOf(b.createdAt, 0) - timeOf(a.createdAt, 0))
    .slice(0, limits.today);
  // 「我们一起经历过的」：压缩后的回忆，放在最前、优先级最高。
  // B站 那张卡不带它（里面基本是私聊的事，隐私边界和「QQ 不进 B站」一致）。
  const episodeRow = (episode, compact) => {
    const excerpt = excerptByEpisode.get(episode);
    const text = excerpt
      ? recordLine({ ...excerpt, text: compact ? safeSlice(excerpt.text, 48) : excerpt.text, title: '', botReply: '' }, { platform })
      : (compact ? formatEpisodeTitleLine : formatEpisodeLine)(episode);
    if (!withSources) return { text };
    const records = excerpt ? [excerpt] : episode.covers.map(id => visibleRecords.get(id) ?? { id });
    return { text, refs: [
      ...(excerpt ? [] : ['narrative|' + narrativeSourceVersion(episode)]),
      ...records.flatMap(memoryRecordSourceIds).map(id => 'memory|' + id),
    ] };
  };
  const memoryRow = (record) => ({
    text: recordLine(record, { platform, full }),
    refs: withSources && memoryRecordSourceIds(record).map(id => 'memory|' + id),
  });
  const episodeLines = episodeSplit.full.map(ep => episodeRow(ep, false));
  const earlierLines = episodeSplit.compact.map(ep => episodeRow(ep, true));
  const calls = [
    { key: 'episodes', title: '## 我们一起经历过的', priority: 96, lines: episodeLines },
    { key: 'earlier', title: '## 更早还记得的', priority: 94, lines: earlierLines },
    { key: 'firstMet', title: '## 初次相遇（和主人）', priority: 120, lines: vis(sections.firstMet).slice(0, limits.firstMet).map(memoryRow) },
    { key: 'anchors', title: '## 永远不会忘的', priority: 100, lines: vis(sections.anchors).slice(0, limits.anchors).map(memoryRow) },
    // 桌宠是「私下相处」的重要记忆（2026-10-25 用户要求，2026-10-30 红测 #25 钉住）：
    // 预算紧张时要最后才动它，优先级高于「今天/最初/和主人/最近」，并列入不可裁分区。
    { key: 'pet', title: '## 桌宠（私下相处）', priority: 55, lines: vis(sections.petModule).slice(0, limits.pet).map(memoryRow) },
    { key: 'today', title: '## 今天聊过的（最近 24 小时）', priority: 90, lines: todayRecap.map(memoryRow) },
    { key: 'initial', title: '## 最初的日子（和主人）', priority: 45, lines: vis(sections.initial).slice(0, limits.initial).map(memoryRow) },
    { key: 'owner', title: '## 和主人的记忆', priority: 40, lines: vis(sections.owner).slice(0, limits.owner).map(memoryRow) },
    { key: 'recent', title: '## 最近记得的', priority: 35, lines: vis(sections.recent).slice(0, limits.recent).map(memoryRow) },
    { key: 'qq', title: '## QQ 与群里的记忆', priority: 25, lines: vis(sections.qqModule).slice(0, limits.qq).map(memoryRow) },
    { key: 'bili', title: '## B站（冲浪）', priority: 20, lines: vis(sections.biliModule).slice(0, limits.bili).map(memoryRow) },
    { key: 'fuzzy', title: '## 正在模糊的事', priority: 10, lines: vis(sections.fuzzy).slice(0, limits.fuzzy).map(memoryRow) },
  ].filter((section) => section.lines.length);

  const limitText = cfg.maxChars > 0
    ? `上限 ${cfg.maxChars} 字`
    : (cfg.warnChars > 0 ? `上限不限（警告 ${cfg.warnChars} 字）` : '上限不限');
  const headerFull = [
    '# 记忆卡',
    '',
    `> 更新：${new Date(now).toLocaleString('zh-CN', { hour12: false })} · ${limitText}`,
    '> 规则：最初（和主人初次接触的 30 天）/ 最近 / 重要的事保持清晰；其余会随时间模糊；记不清的就不要编。',
    '> 「最初」和「重要」是两套判断：最初只看和主人的互动；初次相遇由用户指定或自动取最早一条。',
    '> 平台模块：B站冲浪、QQ 聊天、桌宠的私下相处、和主人的互动都在这张卡里；QQ / 桌宠的私事默认不带到 B站。',
  ].join('\n');
  const ownerAddress = cfg.ownerName
    ? `「${cfg.ownerName}」或者「主人」`
    : '「主人」（或按人格卡里的称呼）';
  const headerPrompt = [
    '【记忆卡 · 你自己的记忆】',
    '（不是别人给你的设定。最初 / 最近 / 和主人相关的记得清楚，其余会淡忘；真的记不清就说“记不清了”，不要编。）',
    `（称呼：叫他${ownerAddress}，不要叫「管理员」——那是别人对他的误称。）`,
    '（每条前面的 [私聊] / [群里] 是这件事发生在哪段对话里：私聊的事别主动搬到群里，群里的事在私聊里提起要先说一句「群里刚才…」，别让两边混成一锅。）',
  ].join('\n');
  const footerFull = '\n\n---\n\n（这张卡由 SurfCore 自动维护：每天模糊一点不重要的事，重要的事和最早的事不会丢。）';
  const footerPrompt = '\n\n' + (platform === 'bili' ? PROMPT_FOOTER_BILI : PROMPT_FOOTER_CHAT);

  const header = full ? headerFull : headerPrompt;
  const footer = full ? footerFull : footerPrompt;
  if (!calls.length) {
    // 空卡不往提示词里塞一个只有标题的空块；完整 md 仍给一句占位。
    return { text: full ? `${headerFull}\n\n（还没有记忆：B站 冲浪、QQ 聊天和桌宠对话会慢慢写进来。）` : '', sourceRefs: [] };
  }
  const active = calls.map((section) => ({ ...section, lines: [...section.lines] }));
  // 桌宠注入块（2026-11-01）：小节顺序重排 + 重排优先级。
  // 旧实现让桌宠读 QQ 块前缀 2600 字，叙事层把「桌宠小节 / 今天聊过的」全挤到截断外；
  // 现在桌宠有独立文件：桌宠/今天在前，和主人/最近跟上，叙事只当尾巴（预算不够先裁它）。
  const finalSections = platform === 'pet' ? reorderSectionsForPet(active) : active;
  // P1-3（2026-10-30）：叙事最多占注入预算 40%，剩下 60% 留给可核对的原始事实。
  // 旧实现按单一 priority 排序，叙事(96) 天然压倒记录(30–45)，预算一紧先死的是「今天/主人」。
  if (maxChars > 0 && !full && episodeSplit.full.length) {
    // 叙事占比：QQ 40%；桌宠只留 30% 当尾巴，其余预算给原始事实（2026-11-01）。
    const narrativeCap = Math.floor(maxChars * (platform === 'pet' ? 0.3 : 0.4));
    const trimLinesToChars = (lines, cap) => {
      const kept = [];
      let used = 0;
      for (const line of lines) {
        const len = line.text.length + 1;
        if (used + len > cap) break;
        kept.push(line);
        used += len;
      }
      return kept;
    };
    const episodesSection = finalSections.find((section) => section.key === 'episodes');
    const earlierSection = finalSections.find((section) => section.key === 'earlier');
    if (episodesSection) episodesSection.lines = trimLinesToChars(episodesSection.lines, Math.floor(narrativeCap * 0.75));
    if (earlierSection) earlierSection.lines = trimLinesToChars(earlierSection.lines, Math.floor(narrativeCap * 0.25));
  }
  const assemble = () => {
    const parts = [header];
    for (const section of finalSections) {
      if (!section.lines.length) continue;
      parts.push(`${section.title}\n${section.lines.map(line => line.text).join('\n')}`);
    }
    parts.push(footer);
    return parts.join('\n\n');
  };
  let out = assemble();
  if (maxChars > 0) {
    let guard = 0;
    while (out.length > maxChars && guard++ < 1000) {
      const trimmable = finalSections
        .filter((section) => section.lines.length
          && !PROMPT_PROTECTED_SECTIONS.has(section.key)
          && section.priority < 100)
        .sort((a, b) => a.priority - b.priority);
      if (!trimmable.length) break;
      trimmable[0].lines.pop();
      out = assemble();
    }
  }
  const end = maxChars > 0 && out.length > maxChars ? maxChars - 1 : out.length;
  const sourceRefs = new Set();
  if (withSources) {
    let offset = header.length;
    for (const section of finalSections) {
      if (!section.lines.length) continue;
      offset += 2 + section.title.length;
      for (const line of section.lines) {
        offset += 1;
        if (offset < end) for (const ref of line.refs) sourceRefs.add(ref);
        offset += line.text.length;
      }
    }
  }
  return { text: end < out.length ? `${out.slice(0, end)}…` : out, sourceRefs: [...sourceRefs] };
}

/** 给桥接 / B站调度器 / 桌宠读的现成注入块。 */
export function readPromptBlock(paths, platform) {
  const file = platform === 'bili' ? paths.promptBili : platform === 'pet' ? paths.promptPet : paths.promptQq;
  try {
    const text = fs.readFileSync(file, 'utf8').trim();
    return text;
  } catch {
    return '';
  }
}

/**
 * 读叙事层；不存在/损坏都返回空叙事（P1-1：容量口径必须唯一，不能一处读一处不读）。
 * 插件宿主、维护器、状态/快照、写盘都走这个入口，保证「状态里的大小 = 磁盘 md 大小」。
 */
export function readMemoryNarrative(memoryDir) {
  try {
    return loadNarrative(memoryDir);
  } catch {
    return { episodes: [] };
  }
}

function readLegacyMemoryPrompt(paths, platform) {
  const file = platform === 'pet' ? paths.promptPet : platform === 'bili' ? paths.promptBili : paths.promptQq;
  const read = name => fs.readFileSync(name,'utf8').trim()
    .replace('（这些只是你自己的公开经历；不要在 B 站公开提到 QQ 群、QQ 号或群昵称。）',PROMPT_FOOTER_BILI)
    .replace('（这些是你自己经历过的事，用「我」来读——「我回」后面那句话就是你自己当时说的；和主人的记忆最重要。）',PROMPT_FOOTER_CHAT);
  try {
    return read(file);
  } catch (error) {
    if (platform !== 'pet' || error.code !== 'ENOENT') return '';
    try { return read(paths.promptQq).slice(0, 2600); }
    catch { return ''; }
  }
}

/** Prompt readers prefer current source policy over a potentially older Markdown export. */
export function createMemoryCardPromptReader({ withSources = false } = {}) {
  const knownCards = new Set();
  const cache = new Map();
  let archivedView;
  const optionalRevision = (file) => {
    try { return memorySourceFileRevision(file); }
    catch { return ''; }
  };
  const output = (view) => withSources ? view : view.text;
  const empty = output({ text: '', sourceRefs: [] });
  return function readPrompt(paths, platform, config = {}, { ownerKey = '', includeNarrative = true } = {}) {
    const cfg = normalizeMemoryCardConfig(config);
    if (!cfg.enabled) return empty;
    let withdrawals;
    try { withdrawals = qqMemoryWithdrawalSnapshot(paths.dir); }
    catch { return empty; }
    let cardRevision;
    try {
      cardRevision = memorySourceFileRevision(paths.json);
    } catch (error) {
      return error.code === 'ENOENT' && !withdrawals.refs.size && !knownCards.has(paths.json) && !fs.existsSync(memoryExportStateFile(paths.markdown))
        ? output({ text: readLegacyMemoryPrompt(paths, platform), sourceRefs: [] }) : empty;
    }
    knownCards.add(paths.json);
    try {
      const now = Date.now();
      const useNarrative = includeNarrative && platform !== 'bili';
      const narrativeFile = useNarrative ? resolveNarrativePath(paths.dir) : '';
      const narration = narrativeFile ? optionalRevision(narrativeFile) : '';
      const archiveFile = narration && platform === 'pet' ? paths.fullJsonl : '';
      const archive = archiveFile ? optionalRevision(archiveFile) : '';
      const maxChars = cfg.injectMaxChars[platform];
      const key = JSON.stringify([paths.json, cardRevision, withdrawals.revision, narration, archive, Math.floor(now / 60000),
        maxChars, cfg.ownerName, cfg.recentDays, cfg.includeQqInBili, ownerKey]);
      const slot = includeNarrative ? platform : platform + ':records';
      const hit = cache.get(slot);
      if (hit?.key === key) return hit.value;
      const raw = JSON.parse(fs.readFileSync(paths.json, 'utf8').replace(/^\uFEFF/u, ''));
      if (!Array.isArray(raw?.records)) return empty;
      const narrative = narration ? readMemoryNarrative(paths.dir) : undefined;
      const card = normalizeCard(raw);
      let archivedNarrativeRecords = [];
      if (archive) {
        const archiveKey = JSON.stringify([paths.json, cardRevision, withdrawals.revision, narration, archive, ownerKey]);
        const view = archivedView?.key === archiveKey ? archivedView : readArchivedNarrativeRecords(paths, card, narrative, cfg, ownerKey, withdrawals.refs);
        archivedNarrativeRecords = view.records;
        if (view.complete) archivedView = { ...view, key: archiveKey };
      }
      const value = output(renderMemoryCardView(card,
        { config: cfg, platform, maxChars, now, narrative, archivedNarrativeRecords, qqWithdrawals:withdrawals.refs }, { withSources, ownerKey }));
      if (memorySourceFileRevision(paths.json) !== cardRevision ||
          qqMemoryWithdrawalSnapshot(paths.dir).revision !== withdrawals.revision ||
          (narrativeFile && optionalRevision(narrativeFile) !== narration) ||
          (archiveFile && optionalRevision(archiveFile) !== archive)) return empty;
      cache.set(slot, { key, value });
      return value;
    } catch {
      return empty;
    }
  };
}

function readArchivedNarrativeRecords(paths, card, narrative, cfg, ownerKey, qqWithdrawals) {
  const active = new Set(card.records.map(record => record.id));
  const restricted = restrictedMemorySourceRefs(card, { ownerAudience:true, qqWithdrawals });
  const visible = visibleFor(card, 'pet', cfg, restricted, ownerKey);
  const byId = new Map(visible.map(record => [record.id, record]));
  const missing = new Set();
  let available = 0;
  // Twenty-eight already resolvable, newer episodes exclude every older candidate from both display windows.
  const limit = PET_NARRATIVE_LIMITS.max + PET_NARRATIVE_LIMITS.maxTitles;
  for (const episode of selectEpisodesForPrompt(narrative, { max: Infinity })) {
    if (episode.inputRefs !== undefined) continue;
    if (narrativeExcerpt(episode, byId, ownerKey)) {
      if (++available === limit) break;
    } else {
      for (const id of episode.covers) if (!active.has(id)) missing.add(id);
    }
  }
  const resolved = findEffectiveMemorySources(paths, [...missing], { boundedArchive: true });
  const records = [...resolved]
    .filter(([id, record]) => record?.id === id)
    .map(([, record]) => normalizeArchivedRecord(record))
    .filter(Boolean);
  return { records, complete: resolved.size === missing.size };
}

/** 写叙事层（插件侧删除单条回忆用）；失败返回 false，不影响记忆卡本体。 */
export function saveMemoryNarrative(memoryDir, narrative) {
  try {
    saveNarrative(memoryDir, narrative);
    return true;
  } catch {
    return false;
  }
}

export { memoryNarrativeSummary };

/**
 * 记忆卡状态（容量口径的唯一定义）。
 *
 * 2026-10-30 审计 P1-1：旧实现不传叙事 → status.chars=32,740、磁盘 md=16,243、
 * 真实注入 5,721，容量条/告警/自动压缩全按「幽灵尺寸」。现在：
 *   · chars        = 完整 memory-card.md 的字符数（含叙事；与写盘同一份渲染）
 *   · promptChars  = QQ/B站 注入块的真实字符数（含叙事；与写盘同一份渲染）
 * 调用方要拿到正确口径，必须传 options.narrative（插件侧统一读 readMemoryNarrative）。
 */
export function memoryCardStatus(card, config = {}, now = Date.now(), options = {}) {
  const cfg = normalizeMemoryCardConfig(config);
  const narrative = options?.narrative && typeof options.narrative === 'object'
    ? options.narrative
    : { episodes: [] };
  const full = renderMemoryCard(card, { config: cfg, full: true, now, narrative });
  const chars = full.length;
  const unlimited = cfg.maxChars === 0;
  const hardRatio = cfg.maxChars > 0 ? chars / cfg.maxChars : 0;
  const warnRatio = cfg.warnChars > 0 ? chars / cfg.warnChars : 0;
  // 不限制字数时，百分比/告警都以 warnChars 为参照；ratio 仍保留硬上限语义（自动压缩只看它）。
  const ratio = unlimited ? 0 : hardRatio;
  const percentRatio = unlimited ? warnRatio : hardRatio;
  let level = 0;
  if (percentRatio >= MEMORY_CAPACITY_THRESHOLDS[2]) level = 3;
  else if (percentRatio >= MEMORY_CAPACITY_THRESHOLDS[1]) level = 2;
  else if (percentRatio >= MEMORY_CAPACITY_THRESHOLDS[0]) level = 1;
  const counts = { total: card.records.length, vivid: 0, clear: 0, fuzzy: 0, trace: 0, owner: 0, bili: 0, qq: 0, anchors: 0, initial: 0, firstMet: 0 };
  for (const record of card.records) {
    if (counts[record.clarity] != null) counts[record.clarity] += 1;
    if (record.pinned) counts.anchors += 1;
    if (record.tags.includes('owner')) counts.owner += 1;
    if (record.platform === 'bili') counts.bili += 1;
    if (record.platform === 'qq') counts.qq += 1;
    if (record.isInitial) counts.initial += 1;
    if (record.firstMet) counts.firstMet += 1;
  }
  return {
    chars,
    maxChars: cfg.maxChars,
    warnChars: cfg.warnChars,
    unlimited,
    ratio,
    warnRatio,
    percent: Math.round(percentRatio * 1000) / 10,
    level,
    levelLabel: unlimited
      ? ['正常', '接近警告值（80%）', '接近警告值（90%）', '超过警告值（100%）'][level]
      : ['正常', '接近满（80%）', '快满了（90%）', '已满（100%）'][level],
    counts,
    // 容量口径自检用：告诉调用方/UI 这份状态是否已含叙事层。
    narrative: {
      has: Array.isArray(narrative.episodes) && narrative.episodes.length > 0,
      episodes: Array.isArray(narrative.episodes) ? narrative.episodes.length : 0,
    },
    promptChars: {
      qq: renderMemoryCard(card, { config: cfg, platform: 'qq', maxChars: cfg.injectMaxChars.qq, now, narrative }).length,
      bili: renderMemoryCard(card, { config: cfg, platform: 'bili', maxChars: cfg.injectMaxChars.bili, now, narrative }).length,
      pet: renderMemoryCard(card, { config: cfg, platform: 'pet', maxChars: cfg.injectMaxChars.pet, now, narrative }).length,
    },
    updatedAt: card.updatedAt,
    lastMaintenanceAt: card.lastMaintenanceAt,
    lastDecayDate: card.lastDecayDate,
    alert: { ...card.alerts },
    stats: { ...card.stats },
  };
}

export function writeMemoryCardSnapshot(paths, card) {
  setMemoryExportState(paths.markdown, false);
  writeTextAtomic(paths.json, `${JSON.stringify(card, null, 2)}\n`);
}

/** 提交主卡，或从已提交的卡补写给人看的 Markdown 和三端兼容提示。 */
export function saveMemoryCardOutputs(paths, card, config = {}, now = Date.now(), options = {}) {
  const cfg = normalizeMemoryCardConfig(config);
  fs.mkdirSync(paths.dir, { recursive: true });
  retainMemorySourceRestrictions(card);
  // 叙事层由桥接写、这里只读：读到就渲染「我们一起经历过的」并摘掉被覆盖的原记录。
  // 读失败一律当空（记忆本体不能因为叙事文件坏了而不写）。
  // options.narrative 由维护器传入（一次读取、多处复用），没传就自己读。
  const narrative = options?.narrative && typeof options.narrative === 'object'
    ? options.narrative
    : readMemoryNarrative(paths.dir);
  const full = renderMemoryCard(card, { config: cfg, full: true, now, narrative });
  let withdrawals;
  try { withdrawals = qqMemoryWithdrawalSnapshot(paths.dir); } catch { /* Preserve the local export. */ }
  const prompt = platform => withdrawals ? renderMemoryCard(card,
    {config:cfg,platform,maxChars:cfg.injectMaxChars[platform],now,narrative,qqWithdrawals:withdrawals.refs}) : '';
  const [promptQq,promptBili,promptPet] = ['qq','bili','pet'].map(prompt);
  if (options.exportsOnly) setMemoryExportState(paths.markdown, false);
  else writeMemoryCardSnapshot(paths, card);
  writeTextAtomic(paths.markdown, `${full}\n`);
  writeTextAtomic(paths.promptQq, promptQq ? `${promptQq}\n` : '');
  writeTextAtomic(paths.promptBili, promptBili ? `${promptBili}\n` : '');
  writeTextAtomic(paths.promptPet, promptPet ? `${promptPet}\n` : '');
  setMemoryExportState(paths.markdown, true, withdrawals?.revision ?? 'unavailable');
  return {
    full,
    promptQq,
    promptBili,
    promptPet,
    // 状态和写盘必须同一口径：status.chars 恰好是刚写下去的 memory-card.md 字符数。
    status: memoryCardStatus(card, cfg, now, { narrative }),
  };
}

/**
 * 一次维护：摄取 QQ inbox + B站 entries → 每日衰减 → 超 100% 自动压缩 → 更新告警 → 写盘。
 * 调用方负责读源文件；坏源文件传空数组即可（不会清空已有记忆）。
 */
export function maintainMemoryCard({
  paths,
  config = {},
  biliEntries = [],
  inboxLines = [],
  inboxCursor = null,
  now = Date.now(),
  forceDecay = false,
  fullPaths = null,
  fullConfig = null,
} = {}) {
  const cfg = normalizeMemoryCardConfig(config);
  const fullCfg = normalizeMemoryCardConfig(fullConfig ?? config);
  let card = loadMemoryCard(paths) || createEmptyCard(now);
  let changed = false;
  // P1-1 容量口径唯一：叙事层只读一次，状态/压缩/写盘共用（避免「一处含叙事一处不含」）。
  const narrative = readMemoryNarrative(paths.dir);
  const bili = ingestBiliEntries(card, biliEntries, cfg, now);
  if (bili.added || bili.relabeled) changed = true;
  // L0 原文落盘确认后，才允许把同批 inbox 的游标写到卡里。
  const events = archiveInboxToEvents(paths, inboxLines, now);
  if (events.error) throw new Error('归档本批记忆原文失败，保留 inbox 水位供下次重试');
  if (card.meta.biliFrameReceiptRepair !== 1) {
    try {
      const repair = missingBiliFrameInboxLines(card, paths.dir, fullPaths && (refs=>findArchivedRecords(fullPaths,refs)));
      if (repair.length) ingestInboxLines(card, repair, cfg, now);
      card.meta.biliFrameReceiptRepair = 1;
      changed = true;
    } catch { /* Retry the legacy receipt repair next maintenance. */ }
  }
  const cursorBefore = JSON.stringify(card.meta?.inboxCursor ?? null);
  const qq = ingestInboxLines(card, inboxLines, cfg, now, { inboxCursor });
  // Feedback is optional. A locked or damaged learning store must not interrupt L0 archiving.
  try { if (applyRecallFeedback(paths.dir,card.records)) changed = true; } catch {}
  if (qq.added) changed = true;
  if (events.added) changed = true;
  // 水位推进本身要落盘，否则下一轮会重复读同一段（即使这批全是重复、0 条新增）。
  if (inboxCursor && cursorBefore !== JSON.stringify(card.meta?.inboxCursor ?? null)) changed = true;
  // **先归档再衰减**：刚进来的旧记忆/冷门记忆也可能在同一次补跑里被忘掉。
  // 只追加尚未归档的 ID。上一次全量写成、但主卡未提交时也要补写归档标记。
  const pendingFull = fullPaths ? card.records.filter(record => !record.fullArchivedAt) : [];
  const fullAdded = fullPaths ? archiveDecayedToFull(fullPaths, card, fullCfg, now) : 0;
  if (pendingFull.some(record => record.fullArchivedAt)) changed = true;
  // 归档之后再淘汰（P1-4）：这时被删的记录一定已经进了全量档。
  let trimmed = 0;
  if (fullPaths) {
    retainMemorySourceRestrictions(card);
    trimmed = trimMemoryCard(card, cfg, now);
    if (trimmed) changed = true;
  }
  const decayBefore = card.lastDecayDate;
  if (forceDecay || needsDailyDecay(card, cfg, now)) {
    // 插件/DSH 关了一周再开：按「错过几天」补跑，而不是只降一档。
    const steps = forceDecay ? 1 : decayDaysBetween(card.lastDecayDate, now);
    const decayChanged = applyDailyDecay(card, cfg, now, { force: forceDecay, steps });
    // applyDailyDecay 即使没降档也会写 lastDecayDate；这个日期必须落盘，否则每 10 分钟重跑衰减。
    if (decayChanged || card.lastDecayDate !== decayBefore) changed = true;
  }
  let status = memoryCardStatus(card, cfg, now, { narrative });
  // 先记住压缩前的档位：100% 自动压缩到 90% 后，用户仍然应该看到「刚满过」的提醒。
  const peakLevel = status.level;
  if (status.ratio >= 1 && cfg.autoCompact) {
    const steps = compactMemoryCard(card, cfg, { targetRatio: 0.9, now, narrative });
    if (steps) changed = true;
    status = memoryCardStatus(card, cfg, now, { narrative });
  }
  const alertLevel = Math.max(status.level, peakLevel);
  // 告警：80/90/100 三档；容量回落后把「已确认」一起清掉，下次再满会重新弹。
  if (alertLevel > 0) {
    if (card.alerts.level !== alertLevel || !card.alerts.at) {
      card.alerts.level = alertLevel;
      card.alerts.at = iso(now);
      changed = true;
    }
  } else if (card.alerts.level !== 0 || card.alerts.acknowledgedLevel !== 0) {
    card.alerts.level = 0;
    card.alerts.acknowledgedLevel = 0;
    card.alerts.at = null;
    changed = true;
  }
  const commitCard = changed || !fs.existsSync(paths.json);
  let withdrawalRevision = 'unavailable';
  try { withdrawalRevision = qqMemoryWithdrawalSnapshot(paths.dir).revision; } catch { /* Mark model exports as unavailable. */ }
  const refreshExports = commitCard || !memoryExportsComplete(paths.markdown,
    [paths.promptQq, paths.promptBili, paths.promptPet],withdrawalRevision);
  const refreshFull = fullPaths && (commitCard || !memoryExportsComplete(fullPaths.fullMarkdown));
  if (commitCard) {
    card.lastMaintenanceAt = iso(now);
    card.updatedAt = iso(now);
  }
  const saved = refreshExports
    ? saveMemoryCardOutputs(paths, card, cfg, now, { narrative, exportsOnly: !commitCard }) : null;
  const fullSaved = refreshFull ? saveFullMemoryCard(fullPaths, fullCfg, now) : null;
  return {
    card,
    changed,
    ...(!refreshExports && !refreshFull ? { noop: true } : {}),
    bili: bili.added,
    qq: Math.max(0, (qq.added || 0) - (qq.addedPet || 0)),
    pet: qq.addedPet || 0,
    events: events.added,
    trimmed,
    status,
    ...saved,
    full: fullPaths ? {
      added: fullAdded,
      status: fullSaved?.status ?? fullMemoryCardStatus(fullPaths, fullCfg, now),
      markdown: fullSaved?.markdown ?? '',
    } : null,
  };
}

/** 手动加一条记忆（控制台用）。 */
export function addManualMemory(card, { text, title = '', importance, scope = 'qq', tags = [] }, config = {}, now = Date.now()) {
  const cfg = normalizeMemoryCardConfig(config);
  return addMemoryRecord(card, {
    source: 'manual',
    sourceId: `manual:${hash(`${now}|${text}`, 12)}`,
    text,
    title: title || `手动记下：${short(text, 24)}`,
    isOwner: false,
    direct: true,
    manualImportance: Number.isFinite(Number(importance)) ? Number(importance) : 60,
    scope: scope === 'bili' || scope === 'shared' ? scope : 'qq',
    platform: scope === 'bili' ? 'bili' : (scope === 'shared' ? 'shared' : 'qq'),
    tags: ['manual', ...asArray(tags)],
    manual: true,
    createdAt: now,
    lastSeenAt: now,
  }, cfg, now);
}

/**
 * 读 inbox 增量（P1-5）。
 *
 * 旧实现：插件读「.1 + 当前文件」再 slice(-4000)，engine 只保留 3000 个 inboxSeen →
 * 积压 4500 行时永久丢最老一段，且每次重读都会把老记录当「复习」。
 * 现在按字节水位读，返回 { lines, nextCursor }；调用方把 nextCursor 存进
 * card.meta.inboxCursor（maintainMemoryCard 落盘）。
 *
 * 轮转仅改文件名。按物理文件身份追踪各段已经提交的字节，不依赖可能被并发覆盖的标记。
 * 旧版本的 .1 仍会读取；`.rotated` 只用于判断旧游标能否继续应用于当前文件。
 */
export function readInboxSince(paths, cursor = null, { maxLines = 4000 } = {}) {
  const limit = Math.max(1, Math.trunc(Number(maxLines)) || 4000);
  const basename = path.basename(paths.inbox);
  const dir = path.dirname(paths.inbox);
  let pending;
  try {
    pending = fs.readdirSync(dir).filter(name => name.startsWith(`${basename}.queued-`)
      && /^\d+-\d+-[\da-f-]{36}$/.test(name.slice(basename.length + 8))).sort();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    pending = [];
  }
  const marker = (() => {
    try { return JSON.parse(fs.readFileSync(`${paths.inbox}.rotated`, 'utf8')); } catch { return null; }
  })();
  const cursorRotatedAt = Number(cursor?.rotatedAt) || 0;
  const markerAt = Number(marker?.at) || 0;
  const hasTrackedFiles = Boolean(cursor?.segments);
  const segments = { ...cursor?.segments };
  const lines = [];
  const visited = new Set();
  let fileId = '';
  let size = 0;
  let rotated = markerAt > cursorRotatedAt;
  const files = [`${paths.inbox}.1`, ...pending.map(name => path.join(dir, name)), paths.inbox];
  for (const file of files) {
    let fd;
    try { fd = fs.openSync(file, 'r'); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      const id = `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
      const bytes = Number(stat.size);
      const active = file === paths.inbox;
      if (active) {
        fileId = id;
        size = bytes;
        if (cursor?.fileId && cursor.fileId !== fileId) rotated = true;
      }
      if (visited.has(id)) continue;
      visited.add(id);
      let offset = Number(segments[id]) || 0;
      if (active && !hasTrackedFiles && !rotated && !pending.length) offset = Number(cursor?.offset) || 0;
      if (offset < 0 || offset > bytes) {
        offset = 0;
        if (active) rotated = true;
      }
      if (offset < bytes && lines.length < limit) {
        const buffer = fs.readFileSync(fd).subarray(0, bytes);
        while (offset < buffer.length && lines.length < limit) {
          const end = buffer.indexOf(10, offset);
          if (end === -1) break;
          const line = buffer.toString('utf8', offset, end).trim();
          offset = end + 1;
          if (line) lines.push(line);
        }
      }
      segments[id] = offset;
    } finally {
      fs.closeSync(fd);
    }
  }
  return {
    lines,
    rotated,
    nextCursor: { offset: segments[fileId] ?? 0, size, rotatedAt: Math.max(markerAt, cursorRotatedAt), fileId, segments },
  };
}

/**
 * L0 原文库（2026-11-01 借鉴 qq-dsh-bridge 的 append-only events/）：
 * 把一批 inbox 行追加到 <memoryDir>/events/<YYYY-MM>.jsonl，id 幂等去重、索引可重建。
 *
 * 为什么单独一层：衰减卡只留「结论」，叙事层只留「压缩后的回忆」；想翻原话/给出处时
 * 需要一层不可变的原文。写入者仍是插件（唯一写卡者），桥接只读——不新增第二个写者。
 * 隐私：只收 inbox 里已经过「值得记」筛选并脱敏的事件，群聊/私聊一样只存到本角色目录。
 */
export function archiveInboxToEvents(paths, lines, now = Date.now()) {
  const dir = path.join(paths.dir, 'events');
  const indexDir = path.join(dir, 'index');
  const idsPath = path.join(indexDir, 'ids.txt');
  if (!Array.isArray(lines) || !lines.length) return { added: 0, skipped: 0, dir };
  let added = 0;
  let skipped = 0;
  try {
    fs.mkdirSync(indexDir, { recursive: true });
    let storedIds = '';
    try { storedIds = fs.readFileSync(idsPath, 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    // Legacy append-only index files could end in a partial id.
    const committedIds = storedIds.slice(0, storedIds.lastIndexOf('\n') + 1);
    const seen = new Set(committedIds.split('\n').filter(Boolean));
    const fresh = [];
    for (const line of lines) {
      let item;
      try { item = JSON.parse(String(line ?? '').trim()); } catch { continue; }
      if (!item || typeof item !== 'object') continue;
      const text = String(item.text ?? '').trim();
      if (!text) continue;
      const at = timeOf(item.at, now);
      const rawPlatform = String(item.platform ?? '').toLowerCase();
      const platform = ['pet', 'bili'].includes(rawPlatform) ? rawPlatform : 'qq';
      const key = platform === 'pet' ? 'pet' : String(item.conversationKey ?? '');
      const messageId = String(item.messageId ?? '').trim();
      const messageSeq = String(item.messageSeq ?? '').trim();
      const replyTo = platform === 'qq' && item.isSelf === true && item.reason === 'sent-reply'
        ? confirmedQqReplyTarget(item.messageId,item.replyToMessageId) : '';
      const biliSource = platform === 'bili' && item.isSelf === true ? biliExperienceSource(item.kind,item.messageId,text) : null;
      // Frames and thoughts can refer to the same video. Their source IDs
      // distinguish the thought text and keep the existing frame ID intact.
      const reference = item.kind === 'shared-thought' && biliSource?.bvid ? biliSource.sourceId
        : (messageId || messageSeq || hash(`${iso(at)}|${text}`, 16));
      const id = `${platform}:${key}:${reference}`;
      if (seen.has(id)) { skipped += 1; continue; }
      seen.add(id);
      fresh.push({
        id,
        ...(biliSource ? {sourceId:biliSource.sourceId} : {}),
        v: 1,
        at,
        platform,
        key,
        kind: item.isSelf === true ? 'ai' : 'msg',
        role: item.isSelf === true ? 'ai' : 'human',
        sender: String(item.sender ?? ''),
        senderId: String(item.senderId ?? ''),
        isOwner: item.isOwner === true,
        isSelf: item.isSelf === true,
        private: item.private === true || item.kind === 'private',
        audience: normalizeAudience(item.audience),
        sensitive: item.sensitive === true || SENSITIVE_TOPIC_RE.test(text),
        ...(localOnlyMemory(item) ? {localOnly:true} : {}),
        reason: String(biliSource ? item.kind : (item.reason || 'legacy-unspecified')).slice(0,64),
        messageId,
        messageSeq,
        ...(platform === 'pet' && typeof item.replyToMessageId === 'string' ? {replyToMessageId:item.replyToMessageId} : {}),
        ...(replyTo ? {replyToMessageId:replyTo} : {}),
        text: text.slice(0, 4000),
      });
    }
    if (!fresh.length) return { added: 0, skipped, dir };
    const byShard = new Map();
    for (const rec of fresh) {
      const d = new Date(rec.at);
      const shard = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      if (!byShard.has(shard)) byShard.set(shard, []);
      byShard.get(shard).push(rec);
    }
    for (const [shard, recs] of byShard) {
      const file = path.join(dir, `${shard}.jsonl`);
      let raw = '';
      try { raw = fs.readFileSync(file, 'utf8'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      // The shard may already contain this event if a previous pass failed before writing ids.txt.
      const remaining = new Set(recs.map(record => record.id));
      for (const line of raw.split('\n')) {
        if (!remaining.size) break;
        try { remaining.delete(JSON.parse(line)?.id); } catch {}
      }
      const missing = recs.filter(record => remaining.has(record.id));
      if (missing.length) {
        const separator = raw && !raw.endsWith('\n') ? '\n' : '';
        fs.appendFileSync(file, `${separator}${missing.map(record => JSON.stringify(record)).join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
      }
      added += missing.length;
      skipped += recs.length - missing.length;
    }
    writeTextAtomic(idsPath, `${committedIds}${fresh.map(record => record.id).join('\n')}\n`);
  } catch {
    return { added: 0, skipped, dir, error: true };
  }
  return { added, skipped, dir };
}

let lastInboxRotationAt = 0;

/** 平台进程调用：把一条事件追加到 inbox。 */
export function appendMemoryInboxEvent(paths, event = {}, { maxBytes = 1024 * 1024 } = {}) {
  try {
    const bili = event.platform === 'bili';
    if (bili && (event.private || event.isSelf !== true || !['frames', 'shared-thought'].includes(event.kind))) return false;
    const text = redactForMemory(event.text, { scope: bili ? 'bili' : 'qq', maxChars: 500 });
    if (!text || text.startsWith('/')) return false;
    const replyTo = !bili && event.platform !== 'pet' && event.isSelf === true
      ? confirmedQqReplyTarget(event.messageId,event.replyToMessageId) : '';
    fs.mkdirSync(paths.dir, { recursive: true });
    try {
      const stat = fs.statSync(paths.inbox);
      if (stat.size > maxBytes) {
        // 各进程使用不同目标名，维护器滞后时也保留未消费过的旧段。
        lastInboxRotationAt = Math.max(Date.now(), lastInboxRotationAt + 1);
        fs.renameSync(paths.inbox, `${paths.inbox}.queued-${lastInboxRotationAt}-${process.pid}-${crypto.randomUUID()}`);
      }
    } catch {}
    const line = JSON.stringify({
      at: iso(timeOf(event.at, Date.now())),
      platform: bili ? 'bili' : event.platform === 'pet' ? 'pet' : 'qq',
      kind: bili ? event.kind : event.kind === 'private' ? 'private' : 'group',
      reason: bili ? event.kind : event.platform === 'pet' ? (event.isSelf ? 'pet-response' : 'pet-owner') :
        event.isSelf ? 'sent-reply' : event.isOwner ? 'owner-message' : event.quoteSelf ? 'quoted-reply' :
        event.kind === 'private' ? 'friend-long-message' : event.direct ? 'direct-address' : 'noteworthy-group-message',
      audience: normalizeAudience(event.audience),
      sensitive: event.sensitive === true,
      ...(localOnlyMemory(event) ? {localOnly:true} : {}),
      sender: short(event.sender ?? '', 40),
      senderId: String(event.senderId ?? ''),
      groupId: String(event.groupId ?? ''),
      isOwner: event.isOwner === true,
      isSelf: event.isSelf === true,
      conversationKey: String(event.conversationKey ?? ''),
      private: event.private === true || event.kind === 'private',
      direct: event.direct === true,
      quoteSelf: event.quoteSelf === true,
      messageId: String(event.messageId ?? ''),
      messageSeq: String(event.messageSeq ?? ''),
      ...(event.platform === 'pet' && typeof event.replyToMessageId === 'string' ? {replyToMessageId:event.replyToMessageId} : {}),
      ...(replyTo ? {replyToMessageId:replyTo} : {}),
      text,
    });
    fs.appendFileSync(paths.inbox, `${line}\n`, { encoding: 'utf8', mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

/** 告警通知节流：同一档 12 小时内只提醒一次。 */
export function shouldNotifyOwner(card, level, now = Date.now(), cooldownMs = 12 * 60 * 60 * 1000) {
  if (!level || level < 1) return false;
  const last = Number(card.alerts?.lastNotified?.[String(level)]) || 0;
  return now - last >= cooldownMs;
}

export function markOwnerNotified(card, level, now = Date.now()) {
  if (!card.alerts) card.alerts = { level: 0, at: null, acknowledgedLevel: 0, acknowledgedAt: null, lastNotified: {} };
  if (!card.alerts.lastNotified || typeof card.alerts.lastNotified !== 'object') card.alerts.lastNotified = {};
  card.alerts.lastNotified[String(level)] = now;
}
