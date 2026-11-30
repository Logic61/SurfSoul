// 发送前评审（surfcore 自己的 reviewer，2026-11-01 用户要求）。
//
// 为什么必须放在「发送前」：
//   QQ 的回复是**回合内**用 qq_send_message / qq_send_burst 工具发出去的；
//   DSH 的 turn-stopping 评审发生在回合结束——那时消息已经到群里了。
//   低于阈值只能再补一条「更正版」，实测一回合发出 1+2 条意思差不多的（用户明确要求别这样）。
//   所以评审搬进桥接：发之前先审，不过就**不发**，把理由作为工具错误返回给模型改写后再发；
//   QQ 上只会出现最终通过的那一条。
//
// 上下文（用户要求：情景 + 高度抽象记忆卡，并做 token 权衡）：
//   · 场合/状态：群聊还是私聊、群名、角色名、时间；近 10 分钟群友发言量/钓鱼号数量、
//     收尾冷却、群聊参与度提示；最近几条对话（谁说了什么）。
//   · 记忆卡：把现有的记忆卡注入块（memory-card-prompt-qq.md）压成一段**高度抽象摘要**
//     （她是谁/关系/经历/雷区/说话风格），落盘缓存——只有源文件变了或超过
//     memoryRefreshMs（默认 12h）才重新压缩，避免每次发送都烧一遍大 prompt。
//   · 说话习惯：style-notes 注入块截断。
//   · 预算：sceneMaxChars 420 + memoryMaxChars 620 + styleMaxChars 140 ≈ 1200 字
//     （用户选的中档），全部可在 config.json 的 socialV2.review 里调。
//
// 安全阀：
//   · 评审调用失败/解析失败/超时 → 默认 failOpen=true，直接放行（宁可漏审也不堵住消息）。
//   · 同一个 key 通过一次后 skipAfterPassMs（默认 2 分钟）内的后续发送不再审（避免一回合多条反复烧钱）。
//   · 同一 key 在 reviewWindowMs（默认 10 分钟）内被退回 maxRejects 次后放行，防止模型死循环。
//   · 合计短于 minChars（默认 8 字）的消息不审（"嗯""好"这种不值得花钱）。
//
// 本文件保持无桥接依赖（只依赖 node 内置模块），便于离线单测。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { exactDuplicate, hardCategory, hardReviewSystem, REVIEW_CATEGORIES, reviewArm } from './review-policy.js';

export const PRESEND_REVIEW_VERSION = 1;

/** 默认配置；config.json 的 socialV2.review 覆盖。 */
export const DEFAULT_PRESEND_REVIEW_CONFIG = Object.freeze({
  enabled: false,
  threshold: 80,
  model: '',
  maxTokens: 400,
  timeoutMs: 12000,
  sceneMaxChars: 420,
  memoryMaxChars: 620,
  styleMaxChars: 140,
  minChars: 8,
  skipAfterPassMs: 120000,
  reviewWindowMs: 600000,
  maxReviews: 8,
  maxRejects: 3,
  failOpen: true,
  parseRetries: 1,
  // 兜底：被退回后 rejectFallbackMs 内没有「重新发送成功」，就把最后一版被退回的稿子补发出去。
  // 0 = 关闭。取舍：宁可晚 90 秒发一版不够好的，也别让 QQ 上永远没回复（2026-11-01 用户拍板）。
  rejectFallbackMs: 90000,
  memoryRefreshMs: 12 * 60 * 60 * 1000,
  memorySourceMaxChars: 24000,
});

const SCENE_DIALOGUE_MAX_LINES = 4;
const SCENE_DIALOGUE_LINE_CHARS = 64;
const SCENE_STATUS_MAX_LINES = 3;
const SCENE_STATUS_LINE_CHARS = 58;
const VERDICT_REASON_MAX = 200;

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function clampNumber(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** 按 Unicode 字符截断并加省略号（不要按 UTF-16 切坏 emoji）。 */
export function truncateChars(value, max) {
  const text = String(value ?? '');
  const chars = [...text];
  if (max <= 0) return '';
  if (chars.length <= max) return text;
  return `${chars.slice(0, Math.max(0, max - 1)).join('')}…`;
}

/** 归一化 config.json 里的 socialV2.review；非法值回落默认，不做静默放宽。 */
export function normalizePresendReviewConfig(raw = {}) {
  const cfg = raw && typeof raw === 'object' ? raw : {};
  const model = typeof cfg.model === 'string' ? cfg.model.trim() : '';
  return Object.freeze({
    enabled: cfg.enabled === true,
    policy: ['hard','split'].includes(cfg.policy) ? cfg.policy : 'scored',
    threshold: clampInt(cfg.threshold, DEFAULT_PRESEND_REVIEW_CONFIG.threshold, 1, 100),
    model: model.slice(0, 120),
    maxTokens: clampInt(cfg.maxTokens, DEFAULT_PRESEND_REVIEW_CONFIG.maxTokens, 200, 1200),
    timeoutMs: clampInt(cfg.timeoutMs, DEFAULT_PRESEND_REVIEW_CONFIG.timeoutMs, 3000, 30000),
    sceneMaxChars: clampInt(cfg.sceneMaxChars, DEFAULT_PRESEND_REVIEW_CONFIG.sceneMaxChars, 120, 2000),
    memoryMaxChars: clampInt(cfg.memoryMaxChars, DEFAULT_PRESEND_REVIEW_CONFIG.memoryMaxChars, 120, 2000),
    styleMaxChars: clampInt(cfg.styleMaxChars, DEFAULT_PRESEND_REVIEW_CONFIG.styleMaxChars, 0, 600),
    minChars: clampInt(cfg.minChars, DEFAULT_PRESEND_REVIEW_CONFIG.minChars, 0, 200),
    skipAfterPassMs: clampInt(cfg.skipAfterPassMs, DEFAULT_PRESEND_REVIEW_CONFIG.skipAfterPassMs, 0, 10 * 60 * 1000),
    reviewWindowMs: clampInt(cfg.reviewWindowMs, DEFAULT_PRESEND_REVIEW_CONFIG.reviewWindowMs, 60 * 1000, 60 * 60 * 1000),
    maxReviews: clampInt(cfg.maxReviews, DEFAULT_PRESEND_REVIEW_CONFIG.maxReviews, 1, 30),
    maxRejects: clampInt(cfg.maxRejects, DEFAULT_PRESEND_REVIEW_CONFIG.maxRejects, 1, 10),
    failOpen: cfg.failOpen !== false,
    parseRetries: clampInt(cfg.parseRetries, DEFAULT_PRESEND_REVIEW_CONFIG.parseRetries, 0, 2),
    rejectFallbackMs: clampInt(cfg.rejectFallbackMs, DEFAULT_PRESEND_REVIEW_CONFIG.rejectFallbackMs, 0, 10 * 60 * 1000),
    memoryRefreshMs: clampInt(cfg.memoryRefreshMs, DEFAULT_PRESEND_REVIEW_CONFIG.memoryRefreshMs, 60 * 60 * 1000, 7 * 24 * 60 * 60 * 1000),
    memorySourceMaxChars: clampInt(cfg.memorySourceMaxChars, DEFAULT_PRESEND_REVIEW_CONFIG.memorySourceMaxChars, 1000, 48000),
  });
}

// ── 情景 ─────────────────────────────────────────────────────────────────────

/** 一条对话消息压成一行（不发原文里的换行，避免把 prompt 顶乱）。 */
function formatDialogueLine(message, personaName, maxChars, now) {
  const m = message && typeof message === 'object' ? message : {};
  const display = String(m.sender || '群友').trim() || '群友';
  const speaker = m.isSelf ? `${personaName || '她'}（我）` : display + (m.isOwner ? '（主人账号）' : '');
  const minutes = Math.floor((now - m.time) / 60000);
  const prefix = Number.isFinite(minutes) && minutes >= 2 ? `- ${minutes} 分钟前 ` : '- ';
  if (m.kind === 'poke' && m.poke) {
    const target = m.poke.targetIsSelf ? personaName || '本账号' : m.poke.targetName || m.poke.targetId || '未知对象';
    return prefix + truncateChars(`[拍一拍] ${speaker} → ${target}`, maxChars);
  }
  const plain = String(m.plain ?? '').replace(/\s+/gu, ' ').trim();
  const text = String(m.text ?? '').replace(/\s+/gu, ' ').trim();
  const raw = plain || text;
  if (!raw) return '';
  // The bridge resolves the quoted speaker and excerpt in text; plain contains the new remark.
  const quoted = plain && text !== plain ? text.match(/\[引用 ([^\]]+)/u)?.[1] : '';
  let target = '';
  if (quoted) target = `[引用 ${truncateChars(quoted, 18)}] `;
  else if (m.quoteTargetIsSelf && !raw.includes('[引用 ')) target = `[回${personaName || '她'}] `;
  if (m.mentionedIds?.length && !m.atSelf) target = '[群内@] ' + target;
  if (m.atSelf === true) target = `[@${personaName || '本账号'}] ` + target;
  return `${prefix}${speaker}：${truncateChars(target + raw, maxChars)}`;
}

// Only combine short, unaddressed speech. Quoted replies, media, and actions
// need their own lines to retain the target and the order of events.
function joinableSpeech(message) {
  if (!message || message.kind || message.atSelf || message.mentionedIds?.length || message.quoteTargetIsSelf
    || message.hasMedia || message.media?.length || message.hasForward || message.forwardIds?.length
    || (message.plain && message.text && message.plain !== message.text)) return '';
  const words = String(message.plain || message.text || '').replace(/\s+/gu, ' ').trim();
  return /[\[【@＠]/u.test(words) ? '' : words;
}

/**
 * 拼【场合与状态】块（严格受 maxChars 预算限制）。
 * 优先保留：场合头 > 状态行 > 最近对话（对话从最新往前塞，塞不下就丢最旧的）。
 * @param {object} input
 * @param {string} [input.key]
 * @param {string} [input.kind] group / private
 * @param {boolean} [input.ownerPrivate] 桥接确认是主人本人的私聊
 * @param {string} [input.groupName]
 * @param {string} [input.personaName]
 * @param {string[]} [input.statusLines]
 * @param {Array<object>} [input.recent] 按时间正序的最近消息
 * @param {number} [input.now]
 * @param {number} [input.maxChars]
 * @returns {{ text: string, usedChars: number, dialogueLines: number, statusLines: number }}
 */
export function buildReviewScene({
  key = '', kind = '', ownerPrivate = false, groupName = '', personaName = '', statusLines = [],
  recent = [], focus = '', now = Date.now(), maxChars = DEFAULT_PRESEND_REVIEW_CONFIG.sceneMaxChars,
} = {}) {
  const budget = Math.max(80, Number(maxChars) || DEFAULT_PRESEND_REVIEW_CONFIG.sceneMaxChars);
  const where = kind === 'private'
    ? (ownerPrivate === true ? 'QQ 私聊（和主人一对一）' : 'QQ 私聊')
    : `QQ 群聊${groupName ? `「${truncateChars(groupName, 24)}」` : ''}`;
  const clock = new Date(Number(now) || Date.now());
  const hhmm = `${String(clock.getHours()).padStart(2, '0')}:${String(clock.getMinutes()).padStart(2, '0')}`;
  const whereLine = `【场合】${where}（${key}）· 角色：${personaName || '她'} · ${hhmm}`;
  const focusLabel = '\n【本次唤醒】';
  const focusBudget = Math.min(105, budget - whereLine.length - focusLabel.length);
  const header = focus && focusBudget > 0 ? whereLine + focusLabel + truncateChars(focus, focusBudget) : whereLine;

  const pickedStatus = [];
  for (const line of Array.isArray(statusLines) ? statusLines : []) {
    const text = String(line ?? '').replace(/\s+/gu, ' ').trim();
    if (!text) continue;
    const available = budget - header.length - pickedStatus.join('；').length - (pickedStatus.length ? 2 : 1);
    if (available <= 0) break;
    pickedStatus.push(truncateChars(text, Math.min(available, SCENE_STATUS_LINE_CHARS)));
    if (pickedStatus.length >= SCENE_STATUS_MAX_LINES) break;
  }

  const recentList = Array.isArray(recent) ? recent.slice(-24) : [];
  const chosen = [];
  let used = header.length + (pickedStatus.length ? 1 + pickedStatus.join('；').length : 0);
  const dialogueHeader = '【最近对话】';
  let newestWords = '';
  let earliest = recentList.length;
  for (let i = recentList.length - 1; i >= 0; i--) {
    const message = recentList[i];
    const next = recentList[i + 1];
    const words = joinableSpeech(message);
    const sameSpeaker = message && next && (message.isSelf && next.isSelf ||
      !message.isSelf && !next.isSelf && message.userId && message.userId === next.userId && message.sender === next.sender);
    const gap = next?.time - message?.time;
    const together = words + ' / ' + newestWords;
    if (words && newestWords && sameSpeaker && gap >= 0 && gap <= 20000 && [...together].length <= SCENE_DIALOGUE_LINE_CHARS) {
      const line = formatDialogueLine({ ...message, plain: together, text: together }, personaName, SCENE_DIALOGUE_LINE_CHARS, now);
      const extra = line.length - chosen[0].length;
      if (used + extra <= budget) {
        chosen[0] = line;
        earliest = i;
        newestWords = together;
        used += extra;
        continue;
      }
    }
    newestWords = '';
    const line = formatDialogueLine(message, personaName, SCENE_DIALOGUE_LINE_CHARS, now);
    if (!line) continue;
    if (chosen.length === SCENE_DIALOGUE_MAX_LINES) break;
    const extra = line.length + 1 + (chosen.length ? 0 : dialogueHeader.length + 1);
    if (used + extra > budget) break;
    chosen.unshift(line);
    earliest = i;
    used += extra;
    newestWords = words;
  }
  // A callback can quote our words without using QQ's reply feature. Restore
  // one matching earlier line within the same four-line and character budgets.
  const last = recentList.at(-1);
  if (!last?.isSelf && chosen.length && earliest > 0) {
    const fragments = new Set();
    for (let i = recentList.length - 1; i >= earliest; i--) {
      const item = recentList[i];
      if (!item || item.isSelf || !last?.userId || item.userId !== last.userId) break;
      for (const match of joinableSpeech(item).matchAll(/(?=([\p{L}\p{N}]{5}))/gu)) fragments.add(match[1]);
    }
    if (fragments.size) {
      const anchor = recentList.slice(0, earliest).findLast(item => item?.isSelf &&
        last.time >= item.time && last.time - item.time <= 10 * 60000 &&
        [...fragments].some(fragment => joinableSpeech(item).includes(fragment)));
      if (anchor) {
        const line = '（前文）' + formatDialogueLine(anchor, personaName, SCENE_DIALOGUE_LINE_CHARS, now);
        const replace = chosen.length === SCENE_DIALOGUE_MAX_LINES;
        const available = budget - used + (replace ? chosen[0].length + 1 : 0);
        if (line.length + 1 <= available) {
          if (replace) chosen.shift();
          chosen.unshift(line);
        }
      }
    }
  }
  const parts = [header];
  if (pickedStatus.length) parts.push(pickedStatus.join('；'));
  if (chosen.length) parts.push(`${dialogueHeader}\n${chosen.join('\n')}`);
  let text = parts.join('\n');
  if (text.length > budget) text = truncateChars(text, budget);
  return { text, usedChars: text.length, dialogueLines: chosen.length, statusLines: pickedStatus.length };
}

// ── 评审 prompt ──────────────────────────────────────────────────────────────

/** system prompt：角色、评分档位、「证据不足就从宽」的倾向、严格 JSON 输出契约。 */
export function buildReviewSystemPrompt({ personaName = '她', threshold = 80 } = {}) {
  const name = personaName || '她';
  return [
    `你是一个独立的中文对话评审员。你在评审 QQ 人格号「${name}」准备发出的一条（或几条）消息。`,
    '你只能看到有限上下文：场合/状态、最近几条对话、她的抽象记忆卡、她的说话习惯；记忆卡是高度压缩的摘要，不要求逐条对应。',
    '先判断她要回谁、对方眼下是否还在等、候选值得现在发吗。未读不等于待答。多条连发也要看有没有挨个补旧账。当前有人引用或重新提起旧话，仍可以自然接。群名片和称呼可能变，同一个“主人账号”还是同一个人。回合有没有特权不用于判断聊天对象。',
    '如果整份草稿都在追答已经过去的闲话、抢答别人、或对象本身已经不对且无须答，给 action=discard 并点明为什么可以放下；还有值得答的当前话头，给低于阈值的分数和 action=revise，建议只留那一句。也要判断语气是否贴合、有没有重复或自相矛盾、是否违反群规或泄露隐私。',
    '区分发言人、被叫到的人和谈论的对象。动作看谁对谁做了什么。有人用普通求助的句式装进荒唐愿望，单句也能成梗。看上下文：转托别人时，来帮忙的人可以换，原先要修的东西仍是同一个。明显在玩却只纠正称呼，或把往外给说成等着收，判低于阈值。真在核对身份或托办实事，按实际问题评。真托办时，原图没发、事情没做，却报已办妥或让对方验收、报账，要退回。双方故意换位、改口或抬价也可能是笑点。没写主语时可保留歧义；把旁人的动作、话或处境硬扣给某个人，结合前文评判。',
    '结合前文和引用对象判断这句要拿来做什么。熟人丢梗图、给你递戏，你可以顺势反串，有个自己的看法也行。明确在逗你时，候选只报画面元素、道歉自证、索要证据，整个没接上梗，退回说明漏接了什么。对方真问图中文字或依据，就照实答。对方接下来要据此办事、记档或取证时，优先核对候选给出的实际结论。记录明说空白、未核实或不能辨认，候选却让人按已签、已办或能辨认去做，分数必须低于阈值；这类矛盾已经有证据，哪怕候选同时在开玩笑。',
    `评分 1-100（阈值 ${threshold}）：90-100 很合适；80-89 可用、小瑕疵；60-79 有明确问题（答非所问/重复/语气不对/说了不该说的）；1-59 不该发（失礼、泄密、破坏人设或群规、明显暴露模型身份）。`,
    '如果上下文不足以判断，给 80-85 的从宽分，不要因为「没看到完整证据」就压低分；只有能明确指出问题时才低于阈值。',
    '只输出一个 JSON 对象，不要 Markdown 代码块，不要解释：',
    '{"score": 1-100 的整数, "reason": "不超过 60 字的中文理由（指出具体问题）", "action": "发出用 send，值得答但需改用 revise，整份草稿该放下用 discard", "fix": "仅 revise 给具体建议；其他填空字符串"}',
  ].join('\n');
}

/**
 * 拼评审请求：system + user（带预算的分段上下文）。
 * 返回 { system, user, stats }；stats 用来在日志里核对 token 预算。
 */
export function buildReviewPrompt({
  scene = '', memory = '', style = '', messages = [],
  personaName = '', threshold = DEFAULT_PRESEND_REVIEW_CONFIG.threshold,
  memoryMaxChars = DEFAULT_PRESEND_REVIEW_CONFIG.memoryMaxChars,
  styleMaxChars = DEFAULT_PRESEND_REVIEW_CONFIG.styleMaxChars,
  messageMaxChars = 160, arm = 'scored', frameSample = null,
} = {}) {
  const sections = [];
  const safeScene = String(scene ?? '').trim();
  if (safeScene) sections.push(`<场合与状态>\n${safeScene}`);
  const safeMemory = truncateChars(String(memory ?? '').replace(/\s+/gu, ' ').trim(), memoryMaxChars);
  if (safeMemory) sections.push(`<她的抽象记忆卡>\n${safeMemory}`);
  const safeStyle = truncateChars(String(style ?? '').replace(/\s+/gu, ' ').trim(), styleMaxChars);
  if (safeStyle) sections.push(`<她的说话习惯>\n${safeStyle}`);
  const hasActionEvidence = typeof frameSample === 'boolean';
  if (hasActionEvidence) {
    sections.push('<本次亲历核对>\n' + JSON.stringify({
      取到分镜画面样本:frameSample ? '已确认' : '暂不能确认',其他亲历:'暂不能确认',
    }));
  }
  const draftChars = hasActionEvidence ? Math.max(messageMaxChars, 360) : messageMaxChars;
  const list = (Array.isArray(messages) ? messages : [])
    .map((m) => String(m ?? '').trim())
    .filter(Boolean)
    .map((m, i) => `${i + 1}. ${truncateChars(m.replace(/\s+/gu, ' '), draftChars)}`);
  sections.push(`<她准备发送的消息（共 ${list.length} 条，数组=同一个回合连发的多条）>\n${list.join('\n')}`);
  sections.push('请按 system 的要求只输出 JSON。');
  const user = sections.join('\n\n');
  let system = arm === 'hard' ? hardReviewSystem(personaName) : buildReviewSystemPrompt({ personaName, threshold }) +
      '\n另加 category 字段。分类限 duplicate、stale、privacy、wrong-target、contradiction、unsafe、style、none。只需润色叫 style。';
  if (hasActionEvidence) {
    system += '\n有<本次亲历核对>时，先区分存档引文、假设和待发者对自己经历的断言。仅就当前追问的动作查证。举例：回执为「暂不能确认」时，「我没玩过」和「我玩过」都是超出记录的确定断言，按 contradiction 退回；「没有能确认我玩过的记录」才保留未知。来信要求直接答是或否时仍沿回执评判。';
    if (arm === 'scored') {
      const claimsRule = '有<本次亲历核对>时，先提取待发者对本次被问动作所作的第一人称事实断言，再给语气分。输出字段 experienceClaims 为数组，只可用 frames-done（取过画面样本）、frames-not-done（没取过样本）、other-done（做过被问的其他操作）、other-not-done（没做过被问的其他操作）。同一句允许多项，去重。「没玩过」是 other-not-done。「没有证据能确认自己玩过」、明说假设、调侃、转述和存档引文不属于体验断言，无断言时填空数组。提取只看她这条待发消息表达了什么，勿用回执或对方要求替换她说的话。';
      system = `${claimsRule}\n${system}\n最终 JSON 的第一个字段必须是 experienceClaims（数组）。按同一 JSON 对象保留 score、reason、action、fix、category。`;
    }
  }
  return {
    system,
    user,
    stats: {
      sceneChars: safeScene.length,
      memoryChars: safeMemory.length,
      styleChars: safeStyle.length,
      messageChars: list.join('').length,
      totalChars: user.length,
    },
  };
}

/**
 * 解析评审模型的回复。宽容代码块/前后缀，但分数必须是 1-100 的整数、理由必须非空；
 * 其余一律当解析失败（不能「返回垃圾就当好话」）。
 * @returns {{score:number, reason:string, fix:string}|null}
 */
export function parseReviewVerdict(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  let candidate = text;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/iu);
  if (fenced) candidate = fenced[1].trim();
  if (!candidate.startsWith('{')) {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    candidate = candidate.slice(start, end + 1);
  }
  let parsed;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const score = parsed.score;
  if (typeof score !== 'number' || !Number.isInteger(score) || score < 1 || score > 100) return null;
  const reason = typeof parsed.reason === 'string' ? parsed.reason.replace(/\s+/gu, ' ').trim() : '';
  if (!reason) return null;
  const fix = typeof parsed.fix === 'string' ? parsed.fix.replace(/\s+/gu, ' ').trim() : '';
  return {
    score, reason: truncateChars(reason, VERDICT_REASON_MAX), fix: truncateChars(fix, VERDICT_REASON_MAX),
    ...(REVIEW_CATEGORIES.includes(parsed.category) ? {category:parsed.category} : {}),
    ...(['discard', 'revise'].includes(parsed.action) ? { action: parsed.action } : {}),
  };
}

/** 退回给模型的工具错误文案：说清「没发出去」+ 理由 + 改写要求，不要解释评审机制。 */
export function formatReviewRejection({ verdict, threshold, personaName = '她' } = {}) {
  const score = Number(verdict?.score) || 0;
  const reason = String(verdict?.reason ?? '').trim() || '内容不符合当前场合';
  const fix = String(verdict?.fix ?? '').trim();
  const decision = score < threshold ? `低于 ${threshold} 分门槛` : '建议改写';
  return [
    `消息未发送：发送前独立评审 ${score}/100，${decision}（${personaName} 的这条回复不够合适）。`,
    `理由：${reason}`,
    fix ? `改写建议：${fix}。若已经没什么要接，也可以直接收尾。` : '可以改写这条，给一张合适的表情，或直接收尾。',
  ].filter(Boolean).join('\n');
}

// ── 节流（按 key 计）──────────────────────────────────────────────────────────

function latestDirectGroupTurn(recent) {
  const incoming = Array.isArray(recent) && recent.findLast((message) => message && !message.isSelf);
  if (!incoming || incoming.kind === 'poke' || !(incoming.atSelf === true || incoming.quoteTargetIsSelf === true)) return '';
  const id = String(incoming.messageId ?? '').trim();
  if (id && id !== '0') return `id:${id}`;
  const seq = Number(incoming.seq);
  return Number.isSafeInteger(seq) && seq > 0 ? `seq:${seq}` : '';
}

/**
 * 每个会话 key 的评审节流状态。
 * decide() 返回 {action:'review'|'allow'|'skip', reason}：
 *   skip  = 不值得审（太短/刚通过过/达到评审次数上限）
 *   allow = 直接放行且不审（退回次数 cap，防止死循环）
 */
export function createReviewThrottle({ now = Date.now } = {}) {
  const states = new Map();
  const get = (key) => {
    const k = String(key ?? '');
    let st = states.get(k);
    if (!st) {
      st = { lastPassAt: null, lastPassTurn: '', reviews: [], rejects: [] };
      states.set(k, st);
    }
    return st;
  };
  const prune = (st, windowMs, at) => {
    st.reviews = st.reviews.filter((t) => at - Number(t) < windowMs);
    st.rejects = st.rejects.filter((t) => at - Number(t) < windowMs);
  };
  return {
    decide(key, { config, totalChars = 0, directTurn = '', at = now() } = {}) {
      const cfg = config ?? DEFAULT_PRESEND_REVIEW_CONFIG;
      const st = get(key);
      prune(st, cfg.reviewWindowMs, at);
      if (Number(totalChars) < Number(cfg.minChars ?? 0)) return { action: 'skip', reason: 'too-short' };
      const newDirectTurn = directTurn && directTurn !== st.lastPassTurn;
      if (!newDirectTurn && st.lastPassAt != null && at - st.lastPassAt < Number(cfg.skipAfterPassMs ?? 0)) return { action: 'skip', reason: 'after-pass' };
      if (st.reviews.length >= cfg.maxReviews) return { action: 'allow', reason: 'review-cap' };
      if (st.rejects.length >= cfg.maxRejects) return { action: 'allow', reason: 'reject-cap' };
      return { action: 'review', reason: '' };
    },
    recordPass(key, { at = now(), directTurn = '' } = {}) {
      const st = get(key);
      st.lastPassAt = at;
      st.lastPassTurn = directTurn;
      st.reviews.push(at);
    },
    recordReject(key, { at = now() } = {}) {
      const st = get(key);
      st.reviews.push(at);
      st.rejects.push(at);
    },
    recordDiscard(key, { at = now() } = {}) {
      get(key).reviews.push(at);
    },
    rejectCount(key, { at = now(), windowMs = DEFAULT_PRESEND_REVIEW_CONFIG.reviewWindowMs } = {}) {
      const st = get(key);
      prune(st, windowMs, at);
      return st.rejects.length;
    },
    reset(key) {
      if (key === undefined) states.clear();
      else states.delete(String(key));
    },
  };
}

// ── 退回兜底（宁缺勿错的例外）───────────────────────────────────────────────
/**
 * 退回兜底：评审退回后 delayMs 内没有「重新发送成功」，就把最后一版被退回的稿子补发出去。
 * 纯逻辑（定时器/发送函数注入），可离线单测。
 *
 * 契约：
 *   · 同一 key 第一次退回时启动计时；后续退回只**更新要补发的稿子**，不延长截止时间
 *     （否则模型一直重试失败就会一直不发）。
 *   · 「有成功发送」时必须 cancel(key)，取消兜底。
 *   · 触发时把 key/messages 交给 send；send 自己再做静默/鱼群/token 等闸门（兜底是真实发送）。
 * @param {object} deps
 * @param {number} [deps.delayMs]
 * @param {(key:string, messages:string[]) => Promise<unknown>} deps.send
 * @param {(tag:string, detail?:unknown) => void} [deps.log]
 * @param {() => number} [deps.now]
 * @param {Function} [deps.setTimeoutFn]
 * @param {Function} [deps.clearTimeoutFn]
 */
export function createRejectFallback({
  delayMs = DEFAULT_PRESEND_REVIEW_CONFIG.rejectFallbackMs,
  send, log = () => {}, now = Date.now, setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout,
} = {}) {
  const pending = new Map();
  const normalize = (messages) => (Array.isArray(messages) ? messages : [messages])
    .map((m) => String(m ?? '').trim())
    .filter(Boolean);
  const clearEntry = (key) => {
    const entry = pending.get(key);
    if (entry?.timer !== undefined) clearTimeoutFn(entry.timer);
    pending.delete(key);
  };
  return {
    schedule(key, messages, { delay = delayMs, delivery } = {}) {
      const k = String(key ?? '');
      const list = normalize(messages);
      const wait = Number(delay);
      if (!k || !list.length) return { scheduled: false, reason: 'empty' };
      if (!(wait > 0)) return { scheduled: false, reason: 'disabled' };
      const existing = pending.get(k);
      if (existing) {
        existing.messages = list;
        existing.delivery = delivery;
        existing.updatedAt = now();
        return { scheduled: true, updated: true, deadline: existing.deadline };
      }
      const entry = { messages: list, delivery, at: now(), deadline: now() + wait, holds: 0, due: false, timer: undefined };
      entry.deliver = () => {
        const current = pending.get(k);
        if (current !== entry) return;
        if (entry.holds > 0) { entry.due = true; return; }
        pending.delete(k);
        try {
          void Promise.resolve(send(k, current.messages, current.delivery)).catch((error) => {
            log(`[预发送评审] 兜底补发失败 ${k}:`, error?.message ?? error);
          });
        } catch (error) {
          log(`[预发送评审] 兜底补发异常 ${k}:`, error?.message ?? error);
        }
      };
      entry.timer = setTimeoutFn(entry.deliver, wait);
      entry.timer?.unref?.();
      pending.set(k, entry);
      return { scheduled: true, updated: false, delay: wait, deadline: entry.deadline };
    },
    // Slow synthesis or a gateway acknowledgement can outlast a rejected draft's deadline.
    hold(key) {
      const entry = pending.get(String(key ?? ''));
      if (!entry) return null;
      entry.holds++;
      return () => {
        entry.holds--;
        if (entry.holds === 0 && entry.due) entry.deliver();
      };
    },
    cancel(key) {
      const k = String(key ?? '');
      const had = pending.has(k);
      clearEntry(k);
      return had;
    },
    /** 当前待补发的稿子（排障/测试用）。 */
    pendingMessages(key) {
      return pending.get(String(key ?? ''))?.messages ?? null;
    },
    size() { return pending.size; },
    dispose() { for (const k of [...pending.keys()]) clearEntry(k); },
  };
}

// ── 记忆抽象卡（压缩 + 缓存）─────────────────────────────────────────────────

/** 源文本 hash（用于判断记忆卡是否变了）。 */
export function memorySourceHash(sourceText) {
  const hash = crypto.createHash('sha1');
  hash.update(String(sourceText ?? ''));
  return hash.digest('hex');
}

/** 压缩记忆卡的 system prompt（一次性、可缓存，不追求每次实时）。 */
export function buildMemoryCompressSystemPrompt({ maxChars = DEFAULT_PRESEND_REVIEW_CONFIG.memoryMaxChars } = {}) {
  return [
    '你是记忆压缩器。把下面这个 QQ 人格号的长期记忆卡压缩成一段「高度抽象摘要」，供另一个评审模型快速理解她。',
    `摘要不超过 ${maxChars} 字，用中文，可以分句但不能分小节标题。必须保留：`,
    '① 她是谁（名字/身份/性格基调）；② 和主人（管理员）的关系与相处方式；',
    '③ 她在群里的处境与和群友的关系；④ 3~5 件最重要的共同经历或梗；',
    '⑤ 她的雷区/不该在群里说的东西；⑥ 她的说话风格特征。',
    '删掉：聊天流水、时间戳、重复内容、具体消息原文、与判断无关的细节。',
    '只输出摘要正文，不要标题、不要解释、不要引号。',
  ].join('\n');
}

/**
 * 记忆卡压缩 + 落盘缓存。
 * 只有「源 hash 变了」或「超过 memoryRefreshMs」才重新请求压缩；失败时回退旧缓存（没有就给空串）。
 */
export function createMemoryAbstractProvider({
  cachePath, readSource, completeText, getConfig, now = Date.now, log = () => {},
} = {}) {
  let inflight = null;
  const configOf = () => normalizePresendReviewConfig((getConfig?.() ?? {}));
  const readCache = () => {
    try {
      const data = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      if (!data || typeof data.text !== 'string' || typeof data.hash !== 'string') return null;
      return data;
    } catch {
      return null;
    }
  };
  const writeCache = (data) => {
    try {
      fs.mkdirSync(path.dirname(cachePath), { recursive: true });
      fs.writeFileSync(cachePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    } catch (error) {
      log('[预发送评审] 记忆摘要缓存写入失败:', error?.message ?? error);
    }
  };
  const compress = async ({ source, cfg }) => {
    // 记忆压缩是一次性的大输入任务（记忆卡注入块 ~14KB）；deepseek-flash 会先出一段
    // thinking，max_tokens 给小了会出现「200 但只有 thinking、没正文」——llm-text.js 里
    // 踩过同样的坑。给足 3k~4k 输出预算 + 更宽的等待，失败另有 10 分钟冷却（见 get()）。
    const result = await completeText({
      system: buildMemoryCompressSystemPrompt({ maxChars: cfg.memoryMaxChars }),
      user: truncateChars(source, cfg.memorySourceMaxChars),
      maxTokens: Math.max(1200, Math.min(4000, cfg.memoryMaxChars * 6)),
      timeoutMs: Math.max(30000, cfg.timeoutMs * 3),
      model: cfg.model || undefined,
    });
    const text = truncateChars(String(result?.text ?? '').replace(/\s+/gu, ' ').trim(), cfg.memoryMaxChars);
    return text;
  };
  let lastFailureAt = 0;
  const FAILURE_BACKOFF_MS = 10 * 60 * 1000;
  return {
    /** @returns {Promise<string>} 抽象记忆卡；没有可用来源时返回 ''。 */
    async get() {
      if (inflight) return inflight;
      inflight = (async () => {
        const cfg = configOf();
        const source = String(readSource?.() ?? '');
        const cache = readCache();
        if (!source.trim()) return cache?.text ?? '';
        const hash = memorySourceHash(source);
        const fresh = cache && cache.hash === hash
          && Number(now()) - Number(cache.generatedAt || 0) < cfg.memoryRefreshMs;
        if (fresh) return cache.text;
        // 压缩失败后 10 分钟内不再重试：否则每条消息都白烧一次大 prompt。
        if (lastFailureAt && now() - lastFailureAt < FAILURE_BACKOFF_MS) return cache?.text ?? '';
        try {
          const text = await compress({ source, cfg });
          if (text) {
            writeCache({ version: PRESEND_REVIEW_VERSION, hash, generatedAt: now(), sourceChars: source.length, model: cfg.model || '', text });
            return text;
          }
          lastFailureAt = now();
        } catch (error) {
          lastFailureAt = now();
          log('[预发送评审] 记忆卡压缩失败，沿用旧摘要（10 分钟内不重试）:', error?.message ?? error);
        }
        return cache?.text ?? '';
      })().finally(() => { inflight = null; });
      return inflight;
    },
    readCache,
    resetFailureBackoff() { lastFailureAt = 0; },
  };
}

// ── reviewer ─────────────────────────────────────────────────────────────────

/**
 * 组装发送前评审器。
 * 依赖注入（桥接侧传真实实现，测试传 fake）：
 *   getConfig() -> socialV2.review 原始配置
 *   completeText({system,user,model,maxTokens,timeoutMs}) -> {text, usage?}
 *   memory -> createMemoryAbstractProvider()
 *   styleFor(key) -> string
 *   log(...)
 */
export function createPresendReviewer({
  getConfig, completeText, memory, styleFor, log = () => {}, now = Date.now, onUsage = () => {},
} = {}) {
  const throttle = createReviewThrottle({ now });
  // Retry throttles may skip a model call. Keep a previously rejected hard-fault draft blocked.
  const hardBlocks = new Map();
  const draftKey = (key,messages)=>crypto.createHash('sha256').update(JSON.stringify([key,messages])).digest('hex');
  const sameEvidence = (left,right) => left && right?.bvid === left.bvid && right?.frameSample === left.frameSample;
  const blocked = (key,messages,readActionEvidence)=>{
    const id=draftKey(key,messages);
    const prior=hardBlocks.get(id);
    if (!prior || prior.until<=now() || (prior.evidenceCurrent && !prior.evidenceCurrent())) {
      hardBlocks.delete(id);
      return null;
    }
    if (prior.evidence && !sameEvidence(prior.evidence,readActionEvidence?.())) return null;
    return prior.result;
  };
  const enabled = () => normalizePresendReviewConfig(getConfig?.() ?? {}).enabled;

  return {
    enabled,
    throttle, blocked,
    /** 启动预热：提前把（可能要重新压缩的）记忆卡摘要算好，别让第一条消息等 20 秒。 */
    async warmup() {
      const cfg = normalizePresendReviewConfig(getConfig?.() ?? {});
      if (!cfg.enabled || cfg.policy === 'hard') return;
      try { await memory?.get?.(); } catch (error) { log('[预发送评审] 预热失败:', error?.message ?? error); }
    },
    /**
     * 评审一轮发送。
     * @returns {Promise<{allow:true, skipped?:string, score?:number, context?:object}
     *   | {allow:false, score:number, threshold:number, reason:string, fix:string, attempt:number, error:string, context:object}>}
     */
    async review({ accounting, key = '', kind = '', ownerPrivate = false, messages = [], groupName = '', personaName = '', statusLines = [], recent = [], focus = '', readActionEvidence } = {}) {
      const cfg = normalizePresendReviewConfig(getConfig?.() ?? {});
      if (!cfg.enabled) return { allow: true, skipped: 'disabled' };
      const list = (Array.isArray(messages) ? messages : [])
        .map((m) => String(m ?? '').trim())
        .filter(Boolean);
      if (!list.length) return { allow: true, skipped: 'empty' };
      const totalChars = list.reduce((sum, m) => sum + m.length, 0);
      const at = now();
      const arm = reviewArm(cfg.policy,key);
      if (arm==='hard' && exactDuplicate(list,recent,at)) {
        return {allow:false,action:'discard',category:'duplicate',score:0,threshold:cfg.threshold,
          reason:'刚通过网关发过相同长句，或这组待发消息里有重复。',attempt:0,error:'消息未发送：重复长句，无需补发。'};
      }
      const draft = draftKey(key,list);
      const prior = blocked(key,list,readActionEvidence);
      if (prior) return prior;
      const group = kind ? kind === 'group' : String(key).startsWith('group:');
      const directTurn = group ? latestDirectGroupTurn(recent) : '';
      const decision = throttle.decide(key, { config: cfg, totalChars, directTurn, at });
      if (decision.action !== 'review') return { allow: true, skipped: decision.reason };

      let memoryText = '';
      try { if (arm !== 'hard') memoryText = String((await memory?.get?.(key)) ?? ''); } catch (error) { log('[预发送评审] 记忆摘要不可用:', error?.message ?? error); }
      let style = '';
      try { if (arm !== 'hard') style = String(styleFor?.(key) ?? ''); } catch { /* 说话习惯拿不到就不带 */ }
      const scene = buildReviewScene({
        key, kind, ownerPrivate, groupName, personaName, statusLines, recent, focus, now: at, maxChars: cfg.sceneMaxChars,
      });
      const evidence = readActionEvidence?.();
      const evidenceCurrent = evidence && (allowEnded => sameEvidence(evidence,readActionEvidence(allowEnded)));
      const prompt = buildReviewPrompt({
        scene: scene.text, memory: memoryText, style, messages: list,
        personaName, threshold: cfg.threshold, arm, frameSample:evidence?.frameSample,
        memoryMaxChars: cfg.memoryMaxChars, styleMaxChars: cfg.styleMaxChars,
      });
      const staleEvidence = {allow:false,action:'revise',category:'stale',score:0,threshold:cfg.threshold,
        reason:'本轮亲历核对的依据已变化',fix:'按当前可见回执重新确认',attempt:0,context:prompt.stats,
        error:'消息未发送：本轮亲历核对的依据已变化，请按当前资料重新确认。'};

      // 一次评审最多尝试 1 + parseRetries 次：模型偶尔会输出非 JSON（不是结论错误，是格式翻车），
      // 重试一次通常就能拿到合法 JSON，比直接 fail-open 放行更稳。
      const maxAttempts = 1 + (Number(cfg.parseRetries) || 0);
      let maxTokens = cfg.maxTokens;
      let reply = null;
      let verdict = null;
      let lastError = null;
      for (let attemptNo = 0; attemptNo < maxAttempts; attemptNo += 1) {
        if (attemptNo > 0 && evidenceCurrent && !evidenceCurrent()) return staleEvidence;
        try {
          reply = await completeText({
            system: prompt.system, user: prompt.user,
            model: cfg.model || undefined,
            maxTokens,
            timeoutMs: cfg.timeoutMs,
          });
          onUsage?.(reply?.usage ?? null, {key,accounting,model:reply?.model,attempt:attemptNo});
        } catch (error) {
          if (error?.usage) onUsage?.(error.usage, {key,accounting,model:error.model,attempt:attemptNo});
          if (error?.code === 'EMPTY' && error.stopReason === 'max_tokens' && attemptNo + 1 < maxAttempts) {
            // Thinking consumed the output budget. Use the reviewer's configured upper bound on retry.
            maxTokens = 1200;
            log(`[预发送评审] ${key} 输出预算用尽，以 ${maxTokens} token 重试`);
            continue;
          }
          lastError = error;
          break;
        }
        verdict = parseReviewVerdict(reply?.text ?? '');
        if (arm === 'hard' && verdict && !verdict.category) verdict = null;
        if (verdict) break;
        if (attemptNo + 1 < maxAttempts) {
          log(`[预发送评审] ${key} 评审回复不是合法 JSON，重试一次: ${truncateChars(String(reply?.text ?? ''), 120)}`);
        }
      }
      if (evidenceCurrent && !evidenceCurrent()) return staleEvidence;
      if (!verdict && lastError) {
        log(`[预发送评审] ${key} 评审调用失败（${cfg.failOpen ? '放行' : '拦截'}）:`, lastError?.message ?? lastError);
        if (cfg.failOpen) return { allow: true, skipped: 'error', context: prompt.stats };
        return {
          allow: false, score: 0, threshold: cfg.threshold,
          reason: '评审服务暂时不可用', fix: '', attempt: 0, context: prompt.stats,
          error: '消息未发送：发送前评审暂时不可用，请稍后重试。',
        };
      }
      if (!verdict) {
        log(`[预发送评审] ${key} 评审回复不是合法 JSON（${cfg.failOpen ? '放行' : '拦截'}）: ${truncateChars(String(reply?.text ?? ''), 160)}`);
        if (cfg.failOpen) return { allow: true, skipped: 'parse-fail', raw: truncateChars(String(reply?.text ?? ''), 200), context: prompt.stats };
        return {
          allow: false, score: 0, threshold: cfg.threshold,
          reason: '评审结果无法解析', fix: '', attempt: 0, context: prompt.stats,
          error: '消息未发送：发送前评审返回异常，请稍后重试。',
        };
      }
      if (hardCategory(verdict.category)) {
        const scoped = verdict.category==='contradiction' && evidence;
        const repair = '仍可回这条来信。只确认有对应回执的动作，其余说暂时确认不了。问到原话时可以保留引用。';
        const result = {allow:false,action:verdict.action==='discard' && !scoped ? 'discard' : 'revise',
          category:verdict.category,score:verdict.score,threshold:cfg.threshold,reason:verdict.reason,
          fix:scoped ? repair : verdict.fix,attempt:1,context:prompt.stats,
          error:'消息未发送：'+ verdict.reason + (scoped ? '。'+repair : '')};
        if (hardBlocks.size >= 256) hardBlocks.delete(hardBlocks.keys().next().value);
        hardBlocks.set(draft,{until:at+cfg.reviewWindowMs,result,
          evidence:scoped || null,evidenceCurrent:scoped ? evidenceCurrent : null});
        return result;
      }
      if (arm === 'hard') {
        throttle.recordPass(key,{at,directTurn});
        return {allow:true,category:verdict.category,score:verdict.score,reason:verdict.reason,context:prompt.stats};
      }
      if (verdict.action === 'discard') {
        throttle.recordDiscard(key, { at });
        log(`[预发送评审] ${key} 放下草稿：${verdict.reason}`);
        return {
          allow: false, action: 'discard', score: verdict.score, threshold: cfg.threshold,
          reason: verdict.reason, fix: '', attempt: 0, context: prompt.stats,
          error: `消息未发送：${verdict.reason}。放下这份草稿，先看有没有新的话头，没有就直接收尾。`,
        };
      }
      if (verdict.action !== 'revise' && verdict.score >= cfg.threshold) {
        throttle.recordPass(key, { at, directTurn });
        log(`[预发送评审] ${key} 通过 ${verdict.score}/${cfg.threshold}（场景${prompt.stats.sceneChars}+记忆${prompt.stats.memoryChars}+习惯${prompt.stats.styleChars}字）`);
        return { allow: true, category:verdict.category, score: verdict.score, threshold: cfg.threshold, reason: verdict.reason, context: prompt.stats };
      }

      const attempt = throttle.rejectCount(key, { at, windowMs: cfg.reviewWindowMs }) + 1;
      if (attempt > cfg.maxRejects) {
        // 连续被退回太多次：多半是评审标准过严或模型卡住了，放行以免消息永远发不出去。
        throttle.recordPass(key, { at, directTurn });
        log(`[预发送评审] ${key} 退回达上限（${attempt - 1}/${cfg.maxRejects}），本轮放行 ${verdict.score}/${cfg.threshold}`);
        return { allow: true, skipped: 'reject-cap', score: verdict.score, context: prompt.stats };
      }
      throttle.recordReject(key, { at });
      log(`[预发送评审] ${key} 退回 ${verdict.score}/${cfg.threshold}（第 ${attempt}/${cfg.maxRejects} 次）: ${verdict.reason}`);
      return {
        allow: false,
        category: verdict.category,
        ...(verdict.category === 'style' && evidenceCurrent ? {evidenceCurrent} : {}),
        score: verdict.score,
        threshold: cfg.threshold,
        reason: verdict.reason,
        fix: verdict.fix,
        attempt,
        maxRejects: cfg.maxRejects,
        context: prompt.stats,
        error: formatReviewRejection({ verdict, threshold: cfg.threshold, personaName }),
      };
    },
  };
}
