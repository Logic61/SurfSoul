/**
 * SurfCore · 目的机制（主动搭话）的桌宠载体
 *
 * 和 QQ 里的目的机制是**同一套逻辑**（同一个 src/purpose-engine.js、同一份状态文件、
 * 同样的素材 → 驱动 → 目标假设 → 选择 → 回执流程），区别只有最后一步：
 *   · 载体 = QQ ：桥接在自己的 QQ 会话里让她调用 qq_send_private_message（原有行为）；
 *   · 载体 = 桌宠：插件在这里直接生成一句她自己的话，推给桌宠的气泡/语音。
 *
 * 两个载体遵循同一个 purpose.carrier，并在共享状态中认领在途机会。
 *   · carrier=pet 时桥接的自动 tick 会跳过（src/bridge.js 里读 config.json 的同名字段）；
 *   · carrier=qq 时本模块的 tick 直接返回。
 *
 * 桌宠没开着的兜底：默认回落到 QQ（purpose.petFallbackToQQ=true）——让桥接按它自己的
 * 闸门和排程发，桌面端不重复发；关掉就宁可这轮不发，也不换载体。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  analyzePersona,
  applyPurposeOutcome,
  collectMaterials,
  deriveDrives,
  ensurePurposeDay,
  ensurePurposeSchedule,
  evaluatePurposeTick,
  findPurposeGoalRefusal,
  formGoalHypotheses,
  inQuietHours,
  markPurposeDelivered,
  markPurposeSkip,
  minePurposeSeeds,
  normalizePurposeConfig,
  normalizePurposeState,
  planNextFire,
  projectPurposeFollowups,
  projectPurposeState,
  purposeSourceRefs,
  purposeSourcesAllowed,
  selectPurpose,
  summarizePurposeState,
  updatePurposeDerivedState,
} from '../../../src/purpose-engine.js';
import {
  createPurposeAttempt,
  isPurposeAttemptActive,
  readPurposeOwnerMessages,
  readPurposeStateSnapshot,
  writePurposeStateSnapshot,
} from '../../../src/purpose-state-store.js';
import { buildPetPurposePrompt } from './pet-purpose-prompt.js';
import { createPetPurposeSourceReader } from './pet-chat.js';
import { createBiliMemory } from '../../../src/bili-memory.js';
import { activeBiliDir, activeMemoryPaths } from '../../../src/character-persona.js';
import { QQ_STATE_DIR } from './paths.js';
import { readQqConfig, readUnified } from './store.js';

const ONE_SECOND = 1000;
const MINUTE = 60 * ONE_SECOND;
const TICK_MS = 60 * ONE_SECOND;

function readJson(file, fallback = null) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function clip(text, max = 120) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/**
 * @param {object} opts
 * @param {object} opts.chat        pet-chat 服务（生成 / 历史 / 语音 / 事件）
 * @param {object} [opts.tokenBudget]
 * @param {(msg:string, ...args:any[])=>void} [opts.pluginLog]
 * @param {(path:string, opts?:object)=>Promise<{ok:boolean,status?:number,data?:any,error?:string}>} [opts.callBridge]
 * @param {object} [opts.screen]   「看屏幕」服务（默认没有 = 不看屏幕，行为与旧版一致）
 */
export function createPetPurposeService({ chat, tokenBudget = null, pluginLog = () => {}, callBridge = null, screen = null } = {}) {
  const readSourceAccess = chat.purposeSourceAccess ?? createPetPurposeSourceReader();
  let stateCache = null;
  let biliReader;
  let stateFile = '';
  let running = false;
  let lastTickAt = 0;
  let lastError = '';
  let timer = null;
  let fallbackAt = 0;
  let lastFallback = null;
  let lastFocusLogAt = 0;
  let pendingReceipt = null;
  // 2026-11-08 perLook 触发：上一次「截图抽中→尝试搭话」的时间（只在内存里；
  // 重启后清零没关系，minGap 只是防连发，不是精确账本）。
  let lastScreenTriggerAt = 0;

  function focusNow() {
    try { return chat.focusEnabled?.() === true; } catch { return false; }
  }

  function purposeConfig() {
    const unified = (() => { try { return readUnified().config ?? {}; } catch { return {}; } })();
    const qq = (() => { try { return readQqConfig().config ?? {}; } catch { return {}; } })();
    const raw = qq?.purpose && typeof qq.purpose === 'object' ? qq.purpose : {};
    const normalized = normalizePurposeConfig({
      ...raw,
      // 桌宠载体不需要 QQ 白名单/模式；但 quiet/daily/gap 这些节奏沿用同一份配置。
      enabled: raw.enabled !== false,
    }, { ownerQQ: qq?.ownerQQ || '' });
    return {
      config: normalized,
      carrier: raw.carrier === 'pet' ? 'pet' : 'qq',
      modality: raw.petModality === 'voice' ? 'voice' : 'text',
      fallbackToQQ: raw.petFallbackToQQ !== false,
      ownerUin: String(normalized.ownerUin || qq?.ownerQQ || '').replace(/[^\d]/g, ''),
      chatEnabled: unified?.pet?.chat?.enabled !== false,
    };
  }

  function resolveStateFile() {
    // chat.purposeStateFile() 已经按当前角色算好（characters/<id>/purpose-outreach.json）；
    // 这里不再自己拼一遍，避免和聊天轨迹两套规则漂移。
    return chat.purposeStateFile();
  }

  function loadState() {
    const nextFile = resolveStateFile();
    const snapshot = readPurposeStateSnapshot(nextFile);
    stateFile = snapshot.file;
    const active = isPurposeAttemptActive(snapshot);
    if (stateCache?.file === stateFile && stateCache.revision === snapshot.revision && stateCache.active === active) {
      return { ...snapshot, state: structuredClone(stateCache.state) };
    }
    const now = Date.now();
    const state = normalizePurposeState(snapshot.state, now);
    if (state.lastOutcome === 'pending' && !active) {
      // 上次进程在生成/投递中途退出：不知道发没发出去，按 interrupted 处理，等下一枪。
      state.lastOutcome = 'interrupted';
      state.nextFireAt = 0;
    }
    if (!active) ensurePurposeSchedule(state, { now, config: purposeConfig().config });
    // 同一版本尚未落盘的初始排程仍需稳定。每个调用只得到一份独立快照，
    // status/preview 不能改到等待模型返回的回合，也不能掩盖另一载体的新版本。
    stateCache = { file: stateFile, revision: snapshot.revision, active, state: structuredClone(state) };
    return { ...snapshot, state };
  }

  function deliveryBlock(role, snapshot, force) {
    if (path.resolve(resolveStateFile()) !== snapshot.file || chat.isRoleCurrent?.(role) === false) return 'role-changed';
    const current = purposeConfig();
    if (current.carrier !== 'pet') return 'carrier-changed';
    if (!current.chatEnabled || (!force && !current.config.enabled)) return 'disabled';
    if (!chat.online().online) return 'pet-offline';
    if (!force && focusNow()) return 'focus';
    return '';
  }

  function retryPurposeReceipt() {
    if (!pendingReceipt) return true;
    const { snapshot, state } = pendingReceipt;
    try {
      writePurposeStateSnapshot(snapshot, state);
      pendingReceipt = null;
      lastError = '';
      return true;
    } catch (error) {
      if (error.code !== 'PURPOSE_STATE_CONFLICT') return false;
      // 另一写者已经更新了该份状态，不能用旧回执覆盖新版本。
      pendingReceipt = null;
      return true;
    }
  }

  // ── 素材 ────────────────────────────────────────────────────────────────
  function conversationsFromDisk() {
    const raw = readJson(path.join(QQ_STATE_DIR, 'social-v2.json'), {});
    const map = raw?.conversations && typeof raw.conversations === 'object' ? raw.conversations : {};
    return Object.entries(map).map(([key, value]) => ({
      key,
      recentMessages: Array.isArray(value?.recentMessages) ? value.recentMessages : [],
      unread: Number(value?.unread) || 0,
      activeTopics: Array.isArray(value?.activeTopics) ? value.activeTopics : [],
      pendingThoughts: Array.isArray(value?.pendingThoughts) ? value.pendingThoughts : [],
      lastIncomingAt: Number(value?.lastIncomingAt) || 0,
    }));
  }

  function biliEntries(memoryCardFile) {
    const stateDir = activeBiliDir();
    if (biliReader?.stateDir !== stateDir || biliReader.memoryCardFile !== memoryCardFile) {
      biliReader = { stateDir, memoryCardFile, memory: createBiliMemory({ stateDir, memoryCardFile }) };
    }
    return biliReader.memory.readVisibleEntries();
  }

  function personaText() {
    try { return String(chat.roleInfo()?.persona || ''); } catch { return ''; }
  }

  function roleName() {
    try { return String(chat.roleInfo()?.name || ''); } catch { return ''; }
  }

  function ownerIdleMs(now) {
    const p = purposeConfig();
    const conv = conversationsFromDisk().find((c) => c.key === `private:${p.ownerUin}`);
    const lastQq = Number(conv?.lastIncomingAt) || 0;
    let lastChat = 0;
    try { lastChat = Number(chat.status()?.chat?.lastUserAt) || 0; } catch {}
    const last = Math.max(lastQq, lastChat);
    return last > 0 ? Math.max(0, now - last) : Number.POSITIVE_INFINITY;
  }

  /**
   * 目的闸门的 `busy` 语义：**她正在跟主人对话回合中**（和桥接侧 `isConversationBusyV2` 一致），
   * 不是「本服务正在跑一轮」。
   *
   * 2026-11-01 事故：旧实现把 `running`（本函数入口刚置 true 的单飞标志）塞进 `env.busy`，
   * 于是每个自动轮次都被判 busy → `暂不出发：busy` 每 5 分钟一条，主动搭话从 10-31 起彻底停摆。
   * 单飞保护由 `runOnce()` 开头的 `if (running)` 负责，这里只能读「对话是否在生成中」。
   */
  function chatBusy() {
    try { return chat.status?.()?.chat?.busy === true; } catch { return false; }
  }

  function prepare(now, state, role) {
    const p = purposeConfig();
    const config = p.config;
    const access = readSourceAccess(role);
    const visible = projectPurposeState(state, access);
    const memoryCardFile = activeMemoryPaths().json;
    const card = access.memoryEnabled ? readJson(memoryCardFile) : null;
    const packet = collectMaterials({
      now,
      config,
      ownerUin: p.ownerUin,
      roleName: roleName(),
      conversations: conversationsFromDisk(),
      biliEntries: access.biliEnabled ? biliEntries(memoryCardFile) : [],
      memoryRecords: card?.records,
      memorySourceAccess: access,
    });
    const { materials } = projectPurposeFollowups(visible,visible.goals,packet.items);
    const persona = analyzePersona(personaText());
    const hasSelfSource = Boolean(persona.hasText)
      || materials.some((m) => m.kind === 'memory' || m.kind === 'thought');
    const seen = new Set();
    for (const obs of visible.observations) {
      for (const id of Array.isArray(obs?.seenIds) ? obs.seenIds : []) seen.add(String(id));
    }
    const fresh = materials.filter((m) => !m.id || !seen.has(String(m.id)));
    const ownerConv = conversationsFromDisk().find((c) => c.key === `private:${p.ownerUin}`);
    const lastMasterAt = Number(ownerConv?.lastIncomingAt) || 0;
    const derived = deriveDrives({
      drives: state.drives,
      drivesAt: state.drivesAt,
      materials: fresh,
      now,
      lastMasterAt,
      personaBias: persona.bias,
    });
    const formed = formGoalHypotheses({
      materials,
      ownerFeedback:packet.ownerFeedback,
      history:visible.history,
      sourceAccess:access,
      goals: visible.goals,
      observations: visible.observations,
      drives: derived.drives,
      now,
      lastMasterAt,
      config,
      roleName: roleName(),
      persona,
    });
    const followups = projectPurposeFollowups(visible,formed.goals,packet.items);
    return {
      config,
      packet,
      materials:followups.materials,
      pending:followups.pending,
      history: visible.history,
      access,
      persona,
      hasSelfSource,
      derived,
      drives: derived.drives,
      formed,
      lastMasterAt,
    };
  }

  function select(prepared, now) {
    const seeds = minePurposeSeeds({
      materials: prepared.materials,
      now,
      roleName: roleName(),
      config: prepared.config,
      drives: prepared.drives,
      history: prepared.history,
      lastMasterAt: prepared.lastMasterAt,
    });
    const selection = selectPurpose({
      seeds,
      goals: prepared.formed.goals,
      pending: prepared.pending,
      history: prepared.history,
      config: prepared.config,
      drives: prepared.drives,
      now,
      lastMasterAt: prepared.lastMasterAt,
    });
    if (!selection.purpose) return selection;
    const sourceRefs = purposeSourceRefs(prepared.materials.slice(0, 10), prepared.pending.slice(-4),
      selection.candidates.slice(0, 5), selection.purpose);
    return { ...selection, purpose: { ...selection.purpose, sourceRefs } };
  }

  // ── 提示词 ──────────────────────────────────────────────────────────────
  function buildPrompt({ prepared, selection, modality, screenVerdict, role, access = readSourceAccess(role) }) {
    const memory = chat.memoryPrompt(selection.purpose.sourceRefs, access);
    const prompt = buildPetPurposePrompt({
      owner: chat.ownerInfo().name, role, memory: memory.text, prepared, selection, modality, screenVerdict,
    });
    return { ...prompt, sourceRefs: memory.sourceRefs };
  }

  // ── 状态 / 预览 / 执行 ──────────────────────────────────────────────────
  function status() {
    const p = purposeConfig();
    let state;
    let stateError = '';
    try { ({ state } = loadState()); }
    catch (error) { stateError = String(error?.message ?? error).slice(0, 160); }
    const now = Date.now();
    if (state) ensurePurposeDay(state, now);
    return {
      ok: Boolean(state),
      carrier: p.carrier,
      enabled: p.config.enabled !== false,
      chatEnabled: p.chatEnabled,
      modality: p.modality,
      fallbackToQQ: p.fallbackToQQ,
      ownerUin: p.ownerUin,
      ownerName: chat.ownerInfo().name,
      online: chat.online().online,
      lastPollAt: chat.online().lastSeenAt,
      focus: focusNow(),
      running,
      lastTickAt,
      lastError: stateError || lastError,
      lastFallback,
      config: p.config,
      // 看屏幕（2026-11-01）：设置页/排障用；未接服务时是 null（与旧版行为一致）。
      screen: screen?.status?.() ?? null,
      state: state ? summarizePurposeState(state, { config: p.config, now }) : null,
      stateFile,
      nextTickAt: lastTickAt ? lastTickAt + TICK_MS : now,
    };
  }

  async function preview() {
    const p = purposeConfig();
    const now = Date.now();
    const role = chat.roleInfo();
    const { state } = loadState();
    ensurePurposeDay(state, now);
    const prepared = prepare(now, state, role);
    const selection = select(prepared, now);
    const prompt = selection.purpose
      ? buildPrompt({ prepared, selection, modality: p.modality, role })
      : null;
    return {
      ok: Boolean(selection.purpose),
      preview: true,
      carrier: 'pet',
      reason: selection.purpose ? '' : 'no-purpose',
      selected: selection.purpose,
      candidates: selection.candidates,
      materials: prepared.materials,
      stats: prepared.packet.stats,
      goals: prepared.formed.goals,
      prompt: prompt ? `${prompt.system}\n\n---\n\n${prompt.user}` : '',
      state: summarizePurposeState({
        ...state,
        pending: prepared.pending,
        goals: prepared.formed.goals,
        observations: prepared.formed.observations,
        lastMaterialCount: prepared.materials.length,
        lastCandidateCount: selection.candidates.length,
      }, { config: p.config, now }),
      modality: p.modality,
      // 预览是零副作用的：只报「看屏幕」当前配置/最近一次结果，绝不为预览去截图。
      screen: screen?.status?.() ?? null,
    };
  }

  /**
   * 跑一轮桌宠主动搭话。force=true 时跳过排程/安静时段/空闲判断（设置页「试一次」）。
   * screenTriggered=true 表示这一轮由「每张截图抽中」触发（perLook）：只越过 nextFireAt 排程，
   * 其他硬闸（安静时段/每日上限/主人刚聊过/预算/专注）仍然照拦。
   */
  async function runOnce({ force = false, previewOnly = false, screenTriggered = false, screenVerdict: triggeredVerdict = null } = {}) {
    if (running) return { ok: false, reason: 'busy' };
    if (!previewOnly && !retryPurposeReceipt()) return { ok: false, reason: 'state-busy' };
    const p = purposeConfig();
    if (!p.chatEnabled) return { ok: false, reason: 'chat-disabled', error: '桌宠对话已关闭' };
    if (p.carrier !== 'pet') return { ok: false, reason: 'carrier-qq', error: '当前载体是 QQ，请用 QQ 那边的目的机制' };
    if (force !== true && p.config.enabled === false) return { ok: false, reason: 'disabled' };
    // 专注模式：自动轮次完全不出声（手动「试一次」仍可，用户自己点的）。
    if (force !== true && !previewOnly && focusNow()) {
      return { ok: false, reason: 'focus', error: '专注模式开着：不会主动打扰' };
    }
    if (!chat.llmReady()) return { ok: false, reason: 'llm', error: 'DSH 模型服务还没就绪' };
    if (!previewOnly && !chat.online().online) {
      return { ok: false, reason: 'pet-offline', error: '桌宠没在运行（先在「桌宠」页启动，或把载体切回 QQ）' };
    }

    running = true;
    const now = Date.now();
    let snapshot;
    let state;
    let claimed = null;
    let planned = null;
    let deliveryResult = null;
    const saveState = (options) => { snapshot = writePurposeStateSnapshot(snapshot, state, options); };
    const origin = screenTriggered ? 'screen' : force ? 'manual' : 'scheduled';
    const finish = details => applyPurposeOutcome(state, { now: Date.now(), config: p.config, carrier: 'pet', origin, ...details });
    try {
      const role = chat.roleInfo?.();
      snapshot = loadState();
      state = snapshot.state;
      if (!previewOnly && isPurposeAttemptActive(snapshot)) return { ok: false, reason: 'state-busy' };
      ensurePurposeDay(state, now);
      let budgetBlocked = false;
      if (tokenBudget?.block) {
        try { budgetBlocked = Boolean((await tokenBudget.block('other'))?.blocked); } catch {}
      }
      if (!previewOnly && force !== true) {
        const decision = evaluatePurposeTick({
          now,
          config: p.config,
          state,
          env: {
            enabled: p.config.enabled !== false,
            modeOk: true,
            dshReady: true,
            paused: false,
            ownerAllowed: true,
            // 注意：这里绝对不能传 `running`——调用前刚被置 true，会把自己判成 busy（2026-11-01 停摆事故）。
            busy: chatBusy(),
            ownerIdleMs: ownerIdleMs(now),
            friendOk: true,
            budgetBlocked,
          },
        });
        if (decision.action !== 'run') {
          // perLook：截图抽中触发的那一轮可以越过 nextFireAt（perLook 下它本来就不会走到点），
          // 但安静时段/每日上限/主人刚聊过/预算这些硬闸仍然照拦。
          const bypassWaiting = screenTriggered === true && decision.reason === 'waiting';
          if (!bypassWaiting) {
            if (decision.reason !== 'waiting') {
              markPurposeSkip(state, { now, reason: decision.reason, nextFireAt: decision.nextFireAt });
              saveState();
              pluginLog(`[pet-purpose] 暂不出发：${decision.reason}`);
            }
            return { ok: false, reason: decision.reason, nextFireAt: decision.nextFireAt };
          }
        }
      }

      // 看屏幕（2026-11-01；2026-11-07 gate→decide；2026-11-08 perLook：抽签在每张截图后做）：
      // · departure：出发前看一眼，decide() 做「截图/视觉/硬闸/抽签/泄漏预算」；
      // · perLook   ：抽签已经在截图循环里做完，这一轮直接用触发时的那份判定，不再重抽；
      //               只有截图管道不可用、由定时器兜底时才直接 fail-open 继续。
      let screenVerdict = triggeredVerdict?.ok === true ? triggeredVerdict : null;
      const screenMode = (() => {
        try { return screen?.config?.()?.interruptTrigger === 'perLook' ? 'perLook' : 'departure'; } catch { return 'departure'; }
      })();
      if (!previewOnly && force !== true && !screenTriggered && screen?.enabled?.() && screenMode !== 'perLook') {
        try {
          const decision = typeof screen.decide === 'function'
            ? await screen.decide({ ownerName: chat.ownerInfo().name, reason: 'purpose-gate' })
            : (() => {
              // 兼容注入的旧 mock（只有 look/gate）：行为退回纯阈值闸门。
              const gate = screen.gate();
              return { ...gate, verdict: screen.latest?.()?.verdict || null, retryMs: screen.retryMs?.() || 10 * MINUTE };
            })();
          const verdict = decision?.verdict || null;
          if (decision?.allow !== true) {
            const retry = Number(decision.retryMs) > 0 ? Number(decision.retryMs) : (screen.retryMs?.() || 10 * MINUTE);
            const at = Date.now();
            markPurposeSkip(state, { now: at, reason: decision.reason, nextFireAt: at + retry });
            saveState();
            pluginLog(`[pet-purpose] 看屏幕后暂不出发：${decision.reason}（${screen.formatVerdict?.(verdict) || ''}）`);
            return { ok: false, reason: decision.reason, screen: { gate: decision, verdict } };
          }
          if (verdict?.ok) screenVerdict = verdict;
        } catch (error) {
          if (String(error?.code || '').startsWith('PURPOSE_STATE_')) throw error;
          pluginLog('[pet-purpose] 看屏幕异常（按 fail-open 继续）：', String(error?.message ?? error).slice(0, 160));
        }
      }

      const beforeGeneration = !previewOnly && deliveryBlock(role, snapshot, force);
      if (beforeGeneration) return { ok: false, reason: beforeGeneration };
      const prepared = prepare(now, state, role);
      state.drives = prepared.drives;
      state.drivesAt = prepared.derived.drivesAt;
      updatePurposeDerivedState(state, prepared.formed, prepared.access);
      state.lastMaterialCount = prepared.materials.length;
      state.lastCandidateCount = 0;

      if (prepared.materials.length < p.config.minMaterials && prepared.pending.length === 0 && !prepared.hasSelfSource) {
        const next = planNextFire({
          now, config: p.config, lastRunAt: state.lastRunAt, countToday: state.countToday,
        });
        markPurposeSkip(state, { now, reason: `no-material(${prepared.materials.length})`, nextFireAt: next });
        if (!previewOnly) saveState();
        return { ok: false, reason: 'no-material', materials: prepared.materials.length };
      }

      const selection = select(prepared, now);
      state.lastCandidateCount = selection.candidates.length;
      if (!selection.purpose) {
        const next = planNextFire({
          now, config: p.config, lastRunAt: state.lastRunAt, countToday: state.countToday,
        });
        markPurposeSkip(state, { now, reason: 'no-purpose', nextFireAt: next });
        if (!previewOnly) saveState();
        return { ok: false, reason: 'no-purpose' };
      }
      if (previewOnly) {
        const prompt = buildPrompt({ prepared, selection, modality: p.modality, screenVerdict, role });
        return {
          ok: true,
          preview: true,
          selected: selection.purpose,
          candidates: selection.candidates,
          prompt: `${prompt.system}\n\n---\n\n${prompt.user}`,
          state: summarizePurposeState(state, { config: p.config, now }),
        };
      }

      const beforeClaim = deliveryBlock(role, snapshot, force);
      if (beforeClaim) return { ok: false, reason: beforeClaim };
      markPurposeDelivered(state, { now, planned: selection.purpose });
      state.nextFireAt = 0;
      const attempt = createPurposeAttempt();
      saveState({ attempt });
      claimed = attempt;
      planned = selection.purpose;
      let submittedSourceRefs = planned.sourceRefs;
      const sourcesStillAllowed = () => !submittedSourceRefs.length || purposeSourcesAllowed(submittedSourceRefs, readSourceAccess(role));
      const sourceChanged = () => ({ ok: false, reason: 'purpose-source-changed' });
      const goalBlock = (access = readSourceAccess(role)) => {
        if (!planned.goalId || !p.ownerUin) return '';
        const ownerKey = 'private:'+p.ownerUin;
        try {
          const refused = findPurposeGoalRefusal({state,goalId:planned.goalId,ownerKey,access,
            recentMessages:readPurposeOwnerMessages(QQ_STATE_DIR,ownerKey)});
          if (!refused) return '';
          state.goals = state.goals.map(goal=>goal.id===refused.id ? refused : goal);
          return 'purpose-goal-refused';
        } catch {
          return 'purpose-state-unavailable';
        }
      };

      // Approval can change during the budget/screen gates and between model attempts.
      const promptForSubmit = () => {
        const sourceError = () => Object.assign(new Error('本轮目的来源已变化'), { code: 'purpose-source-changed' });
        const promptRole = chat.roleInfo();
        if (chat.isRoleCurrent?.(role, promptRole) !== false) {
          const access = readSourceAccess(role);
          if (!purposeSourcesAllowed(planned.sourceRefs, access)) throw sourceError();
          const blocked = goalBlock(access);
          if (blocked) throw Object.assign(new Error('本轮目的已发生变化'),{code:blocked});
          const prompt = buildPrompt({ prepared, selection, modality: p.modality, screenVerdict, role: promptRole, access });
          if (chat.isRoleCurrent?.(role) !== false) {
            submittedSourceRefs = prompt.sourceRefs;
            if (!sourcesStillAllowed()) throw sourceError();
            return prompt;
          }
        }
        throw Object.assign(new Error('角色已切换，本次结果已作废'), { code: 'role-changed' });
      };
      let text = '';
      try {
        const result = await chat.complete({
          promptForSubmit,
          maxTokens: p.modality === 'voice' ? 400 : 600,
          temperature: 1,
        });
        chat.recordUsage(result.usage, result.model);
        if (chat.isRoleCurrent?.(role) === false) return { ok: false, reason: 'role-changed', selected: selection.purpose };
        if (!sourcesStillAllowed()) return sourceChanged();
        const blocked = goalBlock();
        if (blocked) return { ok: false, reason: blocked };
        text = String(result.text || '').trim();
      } catch (error) {
        if (error?.code === 'purpose-source-changed') return sourceChanged();
        if (error?.code === 'purpose-goal-refused' || error?.code === 'purpose-state-unavailable') return { ok:false, reason:error.code };
        if (error?.code === 'role-changed' || chat.isRoleCurrent?.(role) === false) {
          return { ok: false, reason: 'role-changed', selected: selection.purpose };
        }
        // F1（2026-10-30 审计）：失败必须留下可观测痕迹。`complete()` 自带超时后，
        // 挂住的模型会让这里拿到 code='timeout' 的错误；以前只写 lastError 不写日志，
        // 用户/排障者在 plugin.log 里看不到「她这一轮为什么没说话」。
        const message = String(error?.message ?? error).slice(0, 200);
        const code = String(error?.code || '').slice(0, 24);
        lastError = message;
        pluginLog(`[pet-purpose] 生成失败（本轮作废，下一轮会再试${code ? `，code=${code}` : ''}）：`, message);
        finish({ outcome: 'failed', planned });
        return { ok: false, reason: 'llm-failed', error: message, code: code || undefined, selected: selection.purpose };
      }
      // 模型偶尔会带引号/名字前缀/半句解释；气泡和语音都只要那句话。
      text = text.replace(/^["“「『]([\s\S]*)["”」』]$/, '$1').trim();
      text = text.replace(/^(小肥鱼|我|她)\s*[:：]\s*/, '').trim();
      // 看屏幕提示词允许她用 SILENT 表示「看到了，但此刻不该开口」——这也是有效判决，不是失败。
      if (/^\[?\s*silent\s*\]?$/i.test(text)) {
        finish({ outcome: 'silent', planned });
        pluginLog('[pet-purpose] 她看了屏幕后决定这轮不说话（SILENT）');
        return { ok: false, reason: 'screen-silent', selected: selection.purpose, screen: screenVerdict ? { verdict: screenVerdict } : null };
      }
      if (!text) {
        finish({ outcome: 'silent', planned });
        return { ok: false, reason: 'silent', selected: selection.purpose };
      }

      const checkDelivery = () => {
        const blocked = deliveryBlock(role, snapshot, force);
        if (blocked) return blocked;
        if (!sourcesStillAllowed()) return 'purpose-source-changed';
        const refused = goalBlock();
        if (refused) return refused;
        try {
          return readPurposeStateSnapshot(snapshot.file).revision === snapshot.revision ? '' : 'state-conflict';
        } catch {
          return 'purpose-state-unavailable';
        }
      };
      const beforeDelivery = checkDelivery();
      if (beforeDelivery === 'purpose-source-changed') return sourceChanged();
      if (beforeDelivery) return { ok: false, reason: beforeDelivery, selected: selection.purpose };
      const delivered = await chat.proactive({
        text, modality: p.modality, purpose: selection.purpose, textSourceRefs: submittedSourceRefs, role, deliveryBlock: checkDelivery,
      });
      if (!delivered.ok) {
        if (delivered.code === 'purpose-source-changed') return sourceChanged();
        if (delivered.code) {
          return { ok: false, reason: delivered.code, error: delivered.error, selected: selection.purpose };
        }
        lastError = String(delivered.error || '投递失败').slice(0, 200);
        pluginLog('[pet-purpose] 投递失败（本轮作废，下一轮会再试）：', lastError);
        finish({ outcome: 'failed', planned });
        return { ok: false, reason: 'deliver-failed', error: delivered.error, selected: selection.purpose };
      }
      const confirmed = delivered.historyCommitted === true;
      finish({ outcome: confirmed ? 'sent' : 'unconfirmed', text: confirmed ? delivered.message.text : '',
        planned, textSourceRefs: submittedSourceRefs });
      lastError = '';
      pluginLog(`[pet-purpose] 桌宠主动搭话（${p.modality}）：${delivered.message.text.slice(0, 60)}`);
      deliveryResult = {
        ok: true,
        carrier: 'pet',
        delivered: confirmed,
        selected: selection.purpose,
        message: delivered.message,
        voice: delivered.voice,
        modality: p.modality,
        state: summarizePurposeState(state, { config: p.config, now: Date.now() }),
      };
      return deliveryResult;
    } catch (error) {
      lastError = String(error?.message ?? error).slice(0, 200);
      pluginLog('[pet-purpose] 运行失败：', lastError);
      const reason = error?.code === 'PURPOSE_STATE_BUSY' ? 'state-busy'
        : error?.code === 'PURPOSE_STATE_CONFLICT' ? 'state-conflict' : 'error';
      return { ok: false, reason, error: lastError };
    } finally {
      if (claimed && snapshot.attempt?.id === claimed.id) {
        if (state.lastOutcome === 'pending') {
          finish({ outcome: 'interrupted', planned });
        }
        try {
          try { saveState(); } catch (error) {
            if (error.code !== 'PURPOSE_STATE_BUSY') throw error;
            await new Promise((resolve) => setTimeout(resolve, 50));
            saveState();
          }
        } catch (error) {
          lastError = `写目的回执失败：${String(error?.message ?? error).slice(0, 120)}`;
          pluginLog('[pet-purpose]', lastError);
          if (error.code !== 'PURPOSE_STATE_CONFLICT') pendingReceipt = { snapshot, state };
          if (deliveryResult) deliveryResult.stateSaved = false;
        }
      }
      // 硬不变量：不管生成/投递成功、失败、超时还是抛错，离场前一定释放 running，
      // 否则 60s tick 之后每轮都会在入口 `if (running) return {reason:'busy'}` 静默停摆。
      running = false;
    }
  }

  /** 桌宠没开着：按默认策略把这一轮交给 QQ 桥接（它有自己的闸门和排程）。 */
  async function fallbackToQQ() {
    const p = purposeConfig();
    if (p.carrier !== 'pet' || !p.fallbackToQQ || !callBridge) return { ok: false, reason: 'no-fallback' };
    const now = Date.now();
    if (now - fallbackAt < 5 * MINUTE) return { ok: false, reason: 'fallback-throttled' };
    try {
      if (isPurposeAttemptActive(loadState())) return { ok: false, reason: 'state-busy' };
      fallbackAt = now;
      const result = await callBridge('/api/purpose/run', { method: 'POST', body: { force: false }, timeoutMs: 25000 });
      const data = result?.data ?? null;
      lastFallback = { at: new Date(now).toISOString(), ok: Boolean(data?.ok), reason: data?.reason || data?.error || result?.error || '', status: result?.status ?? null };
      pluginLog('[pet-purpose] 桌宠离线，已回落到 QQ：', JSON.stringify(lastFallback));
      return { ok: Boolean(data?.ok), fallback: 'qq', ...(data ?? {}) };
    } catch (error) {
      lastFallback = { at: new Date(now).toISOString(), ok: false, reason: String(error?.message ?? error).slice(0, 120) };
      return { ok: false, reason: 'fallback-failed', error: lastFallback.reason };
    }
  }

  /** 屏幕服务的当前配置（拿不到就按 departure 处理，行为退回旧版）。 */
  function screenConfigNow() {
    try {
      const cfg = typeof screen?.config === 'function' ? screen.config() : null;
      return cfg && typeof cfg === 'object' ? cfg : null;
    } catch { return null; }
  }

  /**
   * perLook 模式下，此刻能不能把「这张截图抽中」落成一次真的搭话。
   * 目的是别白抽：每日上限到了 / 刚说过话 / 主人刚聊过 / 载体不在线时，连抽签都不做。
   */
  function canScreenTrigger(p, now = Date.now()) {
    if (running) return { ok: false, reason: 'busy' };
    if (p.config.enabled === false) return { ok: false, reason: 'disabled' };
    const snapshot = loadState();
    if (isPurposeAttemptActive(snapshot)) return { ok: false, reason: 'state-busy' };
    const { state } = snapshot;
    ensurePurposeDay(state, now);
    if (p.config.dailyMax > 0 && state.countToday >= p.config.dailyMax) return { ok: false, reason: 'daily-max' };
    const screenCfg = screenConfigNow() || {};
    const minGap = Math.max(1, Number(screenCfg.triggerMinGapMin) || 20) * MINUTE;
    const lastAt = Math.max(
      lastScreenTriggerAt,
      Number(state.lastSentAt) || 0,
      Number(state.lastRunAt) || 0,
    );
    if (lastAt > 0 && now - lastAt < minGap) return { ok: false, reason: 'trigger-gap', remainMs: minGap - (now - lastAt) };
    const idle = ownerIdleMs(now);
    if (Number.isFinite(idle) && idle >= 0 && idle < p.config.idleThresholdMs) return { ok: false, reason: 'owner-active' };
    if (p.carrier === 'pet' && !chat.online().online) return { ok: false, reason: 'pet-offline' };
    return { ok: true };
  }

  /** 截图抽中 → 交给对应载体真正出发（桌宠直接跑，QQ 载体让桥接跑）。 */
  async function triggerFromScreen(p, decision) {
    const verdict = decision?.verdict?.ok === true ? decision.verdict : null;
    try {
      if (p.carrier === 'pet') {
        const result = await runOnce({ screenTriggered: true, screenVerdict: verdict });
        pluginLog(`[pet-purpose] 截图触发结果：${result.ok ? (result.delivered ? '已写入桌宠历史' : '未核实写入') : result.reason}`);
        return result;
      }
      if (!callBridge) {
        pluginLog('[pet-purpose] 截图触发失败：没有 bridge 通道');
        return null;
      }
      const result = await callBridge('/api/purpose/run', {
        method: 'POST',
        body: { screenTriggered: true, force: false },
        timeoutMs: 60_000,
      });
      const data = result?.data ?? null;
      pluginLog(`[pet-purpose] 截图触发（QQ 载体）结果：${data?.ok ? '宿主已接纳' : (data?.reason || result?.error || `HTTP ${result?.status ?? '?'}`)}`);
      return data;
    } catch (error) {
      pluginLog('[pet-purpose] 截图触发异常：', String(error?.message ?? error).slice(0, 160));
      return null;
    }
  }

  /**
   * 看屏幕（2026-11-01）：「每隔一段时间截一张」由这里驱动，服务内部按 intervalMin 节流；
   * 安静时段不看（夜里屏幕通常锁着，没必要浪费视觉调用）。
   * 2026-11-03：从 tick() 里拆出来自成一拍 —— 以前它排在载体/每日上限的早退之后，
   * 载体配成 QQ、或目的撞了 dailyMax 时整段被跳过，看屏幕一次都轮不到。
   * 看屏幕只受自己的闸门管（开关 / 专注 / token 预算 / 安静时段），与「要不要主动搭话」解耦。
   *
   * 2026-11-08（用户要求「每次截图完就打扰抽签」）：interruptTrigger=perLook 时，
   * 每张截图判完之后就抽签；抽中即尝试一次主动搭话（截图本身成为触发源）。
   */
  async function lookScreen(p) {
    if (!screen?.enabled?.()) return { ok: false, reason: 'screen-disabled' };
    if (focusNow()) return { ok: false, reason: 'screen-focus' };
    let budgetBlocked = false;
    if (tokenBudget?.block) {
      try { budgetBlocked = Boolean((await tokenBudget.block('other'))?.blocked); } catch {}
    }
    if (budgetBlocked) return { ok: false, reason: 'screen-budget' };
    if (inQuietHours(Date.now(), p.config)) return { ok: false, reason: 'screen-quiet' };
    try {
      const mode = screenConfigNow()?.interruptTrigger === 'perLook' ? 'perLook' : 'departure';
      if (mode !== 'perLook') {
        return await screen.look({ ownerName: chat.ownerInfo().name, reason: 'tick' });
      }
      // 1) 先看（保持聊天里「问屏幕」可用的上下文 + 让下面的抽签用同一张判定）
      const look = await screen.look({ ownerName: chat.ownerInfo().name, reason: 'tick' });
      if (look?.ok !== true || look?.verdict?.ok !== true) {
        // 看不清就不抽：交给 scheduledFallback() 让定时器兜底，别按 fail-open 每张都触发。
        return { ok: true, reason: 'screen-trigger-look-failed', look };
      }
      // 2) 现在不适合触发（额度/间隔/主人刚聊过）时，连抽签都不做，免得白烧泄漏额度。
      const can = canScreenTrigger(p);
      if (!can.ok) return { ok: true, reason: `screen-trigger-${can.reason}`, look, skipped: can.reason };
      // 3) 每张截图抽一次签；抽中 → 尝试主动搭话
      const decision = await screen.decide({ ownerName: chat.ownerInfo().name, reason: 'tick' });
      if (decision?.allow !== true || (decision.kind !== 'ok' && decision.kind !== 'leak')) {
        return { ok: true, reason: decision?.reason || 'screen-deny', decision, look };
      }
      lastScreenTriggerAt = Date.now();
      pluginLog(`[pet-purpose] 截图抽中（${decision.reason}）→ 尝试主动搭话（${p.carrier === 'pet' ? '桌宠' : 'QQ'} 载体）`);
      void triggerFromScreen(p, decision).catch(() => {});
      return { ok: true, triggered: true, decision, look };
    } catch (error) {
      pluginLog('[pet-purpose] 定时看屏幕异常：', String(error?.message ?? error).slice(0, 160));
      return { ok: false, reason: 'screen-error' };
    }
  }

  async function tick() {
    // 先看一眼屏幕：这一步和「要不要主动搭话」无关，载体是 QQ、目的撞了每日上限都不该把它一起停掉。
    await lookScreen(purposeConfig());
    if (!retryPurposeReceipt()) return;
    const p = purposeConfig();
    if (p.carrier !== 'pet' || p.config.enabled === false || !p.chatEnabled) return;
    if (focusNow()) {
      // 不刷屏：专注期间每 10 分钟最多记一条。
      if (Date.now() - lastFocusLogAt > 10 * 60 * 1000) {
        lastFocusLogAt = Date.now();
        pluginLog('[pet-purpose] 专注模式：跳过主动搭话（不会回落到 QQ）');
      }
      return;
    }
    lastTickAt = Date.now();
    if (!chat.online().online) {
      await fallbackToQQ();
      return;
    }
    // perLook：定时器让位给「每张截图抽签」；只有截图管道长时间不可用才退回定时出发。
    const perLook = screenConfigNow()?.interruptTrigger === 'perLook' && screen?.enabled?.();
    if (perLook && screen?.scheduledFallback?.() !== true) return;
    let snapshot;
    try { snapshot = loadState(); } catch (error) {
      lastError = String(error?.message ?? error).slice(0, 160);
      return;
    }
    if (isPurposeAttemptActive(snapshot)) return;
    const { state } = snapshot;
    ensurePurposeDay(state, lastTickAt);
    if (state.nextFireAt && lastTickAt < state.nextFireAt) return;
    if (tokenBudget?.block) {
      try { if ((await tokenBudget.block('other'))?.blocked) return; } catch {}
    }
    await runOnce({ force: false });
  }

  function start() {
    if (timer) return;
    const p = purposeConfig();
    if (p.carrier === 'pet') {
      try {
        const next = loadState().state.nextFireAt;
        pluginLog(`[pet-purpose] 已启动：载体=桌宠，形式=${p.modality}，下次 ${next ? new Date(next).toLocaleString() : '未排定'}`);
      } catch (error) {
        lastError = String(error?.message ?? error).slice(0, 160);
        pluginLog('[pet-purpose] 主动搭话状态无法读取：', lastError);
      }
    }
    timer = setInterval(() => { void tick(); }, TICK_MS);
    timer.unref?.();
    // DSH 重启 / 插件重载后别等满一分钟：桌宠在线且到点就立刻走一轮；离线则尽早回落 QQ。
    setTimeout(() => { void tick(); }, 3000).unref?.();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return {
    start,
    stop,
    tick,
    status,
    preview,
    run: runOnce,
    fallbackToQQ,
    config: purposeConfig,
    stateFile: () => stateFile,
  };
}
