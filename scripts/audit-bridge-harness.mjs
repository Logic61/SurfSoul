import { normalizeQqBiliSettings } from '../src/qq-bili-settings.js';
import * as runModes from '../src/qq-run-modes.js';
import * as contextBroker from '../src/context-broker.js';
// Execute the real bridge initialization/functions against temporary files and fake peers.
// No production config, QQ connection, DSH process, or persistent home is accessed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as markdown from '../src/md-to-plain.js';
import * as sensitive from '../src/sensitive.js';
import * as wait from '../src/v2-wait.js';
import * as safeFetch from '../src/safe-fetch.js';
import { readQqMessageFiles } from '../src/qq-message-files.js';
import * as forward from '../src/forward.js';
import * as cardLinks from '../src/qq-card-links.js';
import { prepareQqVisionImage } from '../src/qq-gif-preview.js';
import * as selfIdentity from '../src/self-identity.js';
import * as slang from '../src/slang-learner.js';
import {createInteractionOutcome} from '../src/interaction-outcome.js';
import {reviewArm} from '../src/review-policy.js';
import {qqActionKey} from '../plugins/surfcore/lib/qq-action-key.js';
import { formatWakeFocus, readReactionScene } from '../src/qq-reaction.js';
import * as stickerSemantics from '../src/sticker-semantics.js';
import * as sticker from '../src/sticker-lib.js';
import * as modelPrices from '../src/model-prices.js';
import * as openAiQqApi from '../plugins/surfcore/lib/qq-openai-api.js';
import { MODELSNEXUS_ENGINE, MODELSNEXUS_PROVIDER, requireModelsNexusModel } from '../plugins/surfcore/lib/qq-modelsnexus.js';
import * as tokenLedger from '../src/token-ledger.js';
import * as voiceLib from '../src/send-voice-lib.js';
import { isDeepSeekTts, synthesizeToFile, wavDurationMs } from '../src/voice-tts.js';
import { createQqRvc } from '../src/qq-rvc.js';
import * as presetPrompt from '../src/preset-prompt.js';
import * as imagegen from '../src/imagegen.js';
import * as identityGuard from '../src/identity-guard.js';
import * as fishGuard from '../src/fish-guard.js';
import * as tokenGuard from '../src/token-guard.js';
import * as tokenBudget from '../src/token-budget.js';
import * as adminIdentity from '../src/admin-identity.js';
import * as roleCard from '../src/role-card.js';
import * as memoryCard from '../src/memory-card.js';
import * as memorySourcePolicy from '../src/memory-source-policy.js';
import * as qqMemoryWithdrawals from '../src/qq-memory-withdrawals.js';
import * as characterStore from '../src/character-persona.js';
import * as biliCard from '../src/bili-card.js';
import * as historyCatchup from '../src/history-catchup.js';
import * as purposeEngine from '../src/purpose-engine.js';
import * as purposeStateStore from '../src/purpose-state-store.js';
import * as conversationClosure from '../src/conversation-closure.js';
import * as sceneScope from '../src/scene-scope.js';
import * as conversationMemory from '../src/conversation-memory.js';
import * as episodeRecall from '../src/episode-recall.js';
import * as qqTurnMemory from '../src/qq-turn-memory.js';
import { isQqWithdrawnModelRequest, qqGroupMemberIds, qqWakeRowsMatch } from '../src/qq-wake-packets.js';
import * as memoryDocs from '../src/memory-docs.js';
import {createEventRecall, formatRecallHits} from '../src/memory-search.js';
import {createSemanticRecall,flashRecallModel} from '../src/memory-semantic.js';
import {createRecallBudget} from '../src/recall-budget.js';
// selfNote 自我认知层（2026-11-02）：按角色共享、只在 bootstrap 注入
import * as selfNotes from '../src/self-notes.js';
import * as roleGrowth from '../src/role-growth.js';
import * as qqCorrectionStore from '../src/qq-correction-store.js';
import * as memoryUse from '../src/memory-use.js';
// 唤醒决策流水（2026-11-03）：桥接用它记「为什么醒/为什么没醒」，测试里也断言它被接线。
import * as wakeDecisions from '../src/wake-decisions.js';
// 好友申请（2026-11-06）：事件规范化/合并/TTL 是纯函数，桥接里 import 后用；VM 里要注入同名绑定。
import * as friendRequests from '../src/friend-requests.js';
// 本回合触发者归因（2026-11-06）：bridge.js import 的纯函数必须在 VM context 里提供同名绑定，
// 否则 main() 里的配置归一化（normalizeToolApprovalConfig）直接 ReferenceError。
import * as turnTriggers from '../src/turn-trigger.js';
// SnowLuma 连接/token 自发现（bridge.js 的 /api/security-posture 会读它判断 token 是否 staged）：
// 纯函数 + 文件读取，测试里注入桩后不会碰真实用户配置。
import * as snowlumaConn from '../src/snowluma-conn.js';
// 生活参数（2026-11-08）：bridge 现在 import 三个 life 绑定；VM 里必须注入同名实现，
// 否则 main() 开头 applyManagedSettings / createQqLifeRuntime 直接 ReferenceError。
// 三个模块都接受 {root,dshHome} 注入；bridge 在 VM 里传的是 temp/temp/dsh，不会碰真实 ~/.dsh。
import { createLifeApi } from '../src/life-bridge-api.js';
import { applyManagedSettings } from '../src/life-settings/runtime.js';
import { createQqLifeRuntime } from '../src/life-settings/qq-runtime.js';
// 每日生活参数心跳（2026-11-08）：bridge 里 import 的纯函数要在 VM context 里有同名绑定。
import * as lifeReview from '../src/life-review.js';
import * as codexCatalog from '../plugins/surfcore/lib/qq-codex-catalog.js';
// 早安排程纯函数同样要在 VM 里可调用（心跳复用 parseGreetingTime / localDateKey 等）。
import * as greetingSchedule from '../src/greeting-schedule.js';
import { fetchVideoInfo } from '../src/bili-api.js';
import * as stateAcl from '../src/state-acl.mjs';
import { createBiliMemory } from '../src/bili-memory.js';
import { isLoopbackBaseUrl } from '../src/dsh-port.js';
import { unwrap, createTurnCollector, inboxItemsOfProjections } from '../src/dsh-client.js';

import { isAuthenticatedQqWake, qqWakeId, sealQqWake, stripWakeSeal } from '../src/qq-wake-checkpoint.js';
import { markQqNativePrequeue } from '../src/qq-native-prequeue-receipts.js';
import { createQqNativePrequeueOutbox, qqNativePrequeueUrl, submitQqNativePrequeue } from '../src/qq-native-prequeue-dispatch.js';
import { addQqGrowthScope, hasQqGrowthProjection, qqGrowthPersonaFingerprint } from '../src/qq-growth-wake.js';
import { createQqPurposeDispatch, qqPurposeWakeText } from '../src/qq-purpose-request.js';
import * as qqSessionContext from '../src/qq-session-context.js';

const root = fileURLToPath(new URL('..', import.meta.url));

/** 0.1s / 16k 单声道的最小 wav（只要头正确，voice-tts 就不会当成空文件）。 */
export function wavFixture() {
  const n = 1600;
  const data = Buffer.alloc(n * 2);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'ascii');
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVE', 8, 'ascii');
  h.write('fmt ', 12, 'ascii');
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(16000, 24);
  h.writeUInt32LE(32000, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36, 'ascii');
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

export async function bridgeHarness({ config = {}, savedState, files = {}, globals = {}, history = {}, character = null } = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-audit-bridge-'));
  fs.mkdirSync(path.join(temp, 'src'));
  fs.mkdirSync(path.join(temp, 'state'));
  const harnessConfig = {
    dsh: { authToken: 'fixture-only' }, ownerQQ: 123,
    allow: { private: ['123'], groups: ['456'] }, consolePort: 0,
    consoleToken: 'fixture-console-token', slang: { enabled: false }, ...config,
  };
  // 旧审计用例按“每条消息都能醒”写；Token 防爆破默认会让部分用例被 2 分钟间隔拦住。
  // 这里默认关掉，专门的 test-token-guard 覆盖开启逻辑，需要开启的用例显式覆盖。
  harnessConfig.socialV2 = { tokenGuard: { enabled: false }, ...(config.socialV2 ?? {}) };
  fs.writeFileSync(path.join(temp, 'config.json'), JSON.stringify(harnessConfig));
  if (savedState) fs.writeFileSync(path.join(temp, 'state/sessions.json'), JSON.stringify(savedState));
  // 额外状态文件（用于测试"启动时读到损坏/旧版文件"这类路径）。
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(temp, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content));
  }
  // Give the VM an active role before bridge startup, with no access to the real character store.
  const fixtureCharacter = character ? {
    id: character.id,
    name: character.name ?? character.id,
    epoch: character.epoch ?? 1,
    dir: path.join(temp, 'dsh', 'surfcore', 'characters', character.id),
  } : null;
  if (fixtureCharacter) {
    if (!/^[a-z0-9][a-z0-9_-]*$/u.test(fixtureCharacter.id)) throw new Error('invalid fixture character id');
    fs.mkdirSync(fixtureCharacter.dir, { recursive: true });
    fs.writeFileSync(path.join(fixtureCharacter.dir, 'persona.md'), character.persona ?? '# 测试角色');
  }
  const calls = { created: [], archived: [], sent: [], prompts: [], follows: [], cancelled: [], images: [], faces: [], http: [], longNick: '' };
  // 语音发送在桥接里是**直接 fetch 网关**（与文本/表情共用 sendChain，但要自己带 record 段），
  // 所以这里给 VM 注入一个记录型 fetch：既不让测试真的发 QQ 消息，又能断言发出的段内容。
  const fakeFetch = async (url, init = {}) => {
    const body = (() => { try { return JSON.parse(init.body ?? '{}'); } catch { return init.body; } })();
    calls.http.push({ url: String(url), body });
    const action = String(url).split('/').pop();
    // 本地 TTS（voxd）：返回一个最小合法 wav，别让测试去连真实服务。
    if (String(url).includes('/v1/speak/file')) {
      return {
        ok: true,
        status: 200,
        headers: { get: (h) => (String(h).toLowerCase() === 'x-duration-ms' ? '1500' : null) },
        arrayBuffer: async () => wavFixture()
      };
    }
    if (action === 'fetch_ptt_text') {
      return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { text: 'fixture-transcript' } }) };
    }
    // 她自己的资料/空间（qq_set_signature / qq_send_qzone）：只记录，不碰真 QQ。
    // set_self_longnick 记下当前签名，get_stranger_info 回读同一份值，桥接的 verified 才能算对。
    if (action === 'set_self_longnick') {
      calls.longNick = String(body?.longNick ?? body?.long_nick ?? '');
      return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: {} }) };
    }
    if (action === 'get_stranger_info') {
      return {
        ok: true,
        status: 200,
        json: async () => ({ status: 'ok', retcode: 0, data: { user_id: body?.user_id, nickname: 'fixture-bot', long_nick: calls.longNick } })
      };
    }
    if (action === 'send_qzone_msg') {
      return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { tid: 'fixture-qzone-tid' } }) };
    }
    // 好友列表：目的机制投递前会先查「主人在不在好友里」（src/bridge.js 的 greetingFriendCheck）。
    // 夹具里必须真的能查到：bot.raw 可用之后，若这里回空列表，强制投递会被判 not-friend，
    // 把一件本来能成功的事误判成失败（2026-10-31 新增 FakeBot.raw 时暴露过）。
    if (action === 'get_friend_list') {
      const ids = [harnessConfig.ownerQQ, ...(harnessConfig.allow?.private ?? [])]
        .map((id) => String(id ?? '').trim()).filter(Boolean);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          status: 'ok',
          retcode: 0,
          data: [...new Set(ids)].map((id) => ({ user_id: Number(id), nickname: `fixture-${id}`, remark: '' }))
        })
      };
    }
    // get_msg：语音落地校验用 —— 回一个带 record 段的消息，模拟真实网关
    if (action === 'get_msg') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          status: 'ok',
          retcode: 0,
          data: { message_id: 9001, message: [{ type: 'record', data: { file: 'fixture-record.amr', duration: 3 } }] }
        })
      };
    }
    // 上线补历史：按会话 key 返回夹具消息（默认空），不访问真实 QQ。
    if (action === 'get_group_msg_history' || action === 'get_friend_msg_history') {
      const key = action === 'get_group_msg_history' ? `group:${body.group_id}` : `private:${body.user_id}`;
      const messages = Array.isArray(history[key]) ? history[key] : [];
      return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { messages } }) };
    }
    return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: 9001 } }) };
  };
  const success = (value) => ({ result: { ok: true, value } });
  const api = {
    events: { follow: (id) => calls.follows.push(id) },
    // settings.describe 的默认桩：没有 qq-mode 命名空间 ⇒ refreshMode() 回退到本地 mode.json。
    // 测试可覆盖它来验证「DSH 设置里的空 ownerQQ 不得覆盖 config.json」等契约。
    settings: {
      describe: async () => success({ namespaces: [] }),
      update: async () => success({ updated: true })
    },
    workspace: {
      create: async () => success({ created: false, workspace: { workspaceId: 'fixture-workspace' } }),
      archiveSession: async ({ sessionId }) => { calls.archived.push(sessionId); return success({}); },
    },
    sessions: {
      create: async (params) => { calls.created.push(params); return success({ sessionId: `fixture-${calls.created.length}` }); },
      selectModel: async () => success({ selected: { provider: 'fixture', model: 'fixture' } }),
      prompt: async (params) => { calls.prompts.push(params); return success({}); },
    },
    respond: async () => success({}),
    stopSessionWork: async (sessionId) => { calls.cancelled.push(sessionId); return { removed: 0 }; },
    callUnary: async (method, params) => { calls.cancelled.push({ method, params }); return success({ accepted: true }); },
  };
  class FakeBot {
    // 事件订阅（2026-11-06）：桥接用 bot.onRequest('friend', …) 接收好友申请。
    // 夹具保存 handler，测试用 h.emitRequest(event) 模拟 SnowLuma 推送。
    requestHandlers = [];
    onRequest(type, handler) {
      this.requestHandlers.push({ type: String(type), handler });
      return () => {};
    }
    // 桥接里所有 OneBot 动作都走 bot.raw(action, params)（真实 SDK 的 ApiClient.raw 会
    // 发 HTTP 并把 data 直接返回）。夹具里必须实现同名方法：否则 set_group_card /
    // set_self_longnick / send_qzone_msg 这些「裸动作」路由在测试里直接 ReferenceError，
    // 而且会把桥接代码的错误路径当成断言失败，误导成业务 bug。
    async raw(action, params = {}) {
      const res = await fakeFetch(`https://fixture.invalid/${action}`, {
        method: 'POST',
        body: JSON.stringify(params ?? {})
      });
      const body = await res.json();
      if (body?.status !== 'ok' || body?.retcode !== 0) {
        throw new Error(`OneBot ${action} 失败: retcode=${body?.retcode} ${body?.wording ?? ''}`);
      }
      return body.data;
    }
    async sendPrivateMessage(id, text) { calls.sent.push({ kind: 'private', id, text }); }
    async sendGroupMessage(id, text) { calls.sent.push({ kind: 'group', id, text }); }
    async getImage({ file }) {
      calls.images.push(file);
      // Valid 1 × 1 PNG, supplied entirely in memory by the fixture gateway.
      return { base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+k3ioAAAAASUVORK5CYII=' };
    }
    async fetchFaceEntity(id) { calls.faces.push(id); return null; }
    async request() { return { status: 'ok', retcode: 0, data: [{ emoji_id: 'fixture-sticker', url: 'https://public.invalid/sticker' }] }; }
  }
  let source = fs.readFileSync(path.join(root, 'src/bridge.js'), 'utf8');
  // 去掉顶层 import（VM 里靠 context 注入提供这些绑定）。
  // 必须按行处理：这些 import 有**多行**写法，用单行正则（/^import[\s\S]*?;/gm）会在
  // 第一个分号处停下，把紧跟其后的正常代码一起删掉（曾把 `cfg.socialV2.voice = {…}`
  // 整段吞掉，导致语音相关断言在虚拟环境里悄悄失真）。
  source = source.split(/\r?\n/).reduce((acc, line) => {
    if (acc.droppingImport) {
      if (/;\s*$/.test(line)) acc.droppingImport = false;
      return acc;
    }
    if (/^import[\s{*]/.test(line) || /^import\s+['"]/.test(line)) {
      if (!/;\s*$/.test(line)) acc.droppingImport = true;
      return acc;
    }
    acc.out.push(line);
    return acc;
  }, { out: [], droppingImport: false }).out.join('\n');
  source = source.replaceAll('import.meta.url', JSON.stringify(pathToFileURL(path.join(temp, 'src/bridge.js')).href));
  source = source.slice(0, source.indexOf("process.on('SIGINT'"));
  source = source.replace('  bot.onPrivateMessage(async (event) => {', `
  return {
    ensureSession, ensureSlangLearnerSession, resolvePresetName, deliverPrompt, drainPromptQueue,
    runSlangExtraction, runSlangResearch, publicSlangEntry,
    completeSlangTurn(sessionId, text) {
      const waiters = learnerWaiters.get(sessionId);
      const waiter = waiters?.shift();
      if (!waiter) return false;
      if (!waiters.length) learnerWaiters.delete(sessionId);
      clearTimeout(waiter.timer);
      waiter.resolve(text);
      return true;
    },
    reportAgentFailure, sendToQQ, sendStickerV2, isSendToolName, handleIncoming, startConsoleServer, cfg, state, api, promptQueues,
    getSocialV2State, appendSocialV2Message, recordSentMessagesV2, sendMessagesV2, interaction, confirmedSlangListV2, scopedLanguageBlock, observedTerms,
    fishChatWindows, evaluateConversationFishGuard, fishGuardSendBlock, recordFishWindow,
    tokenGuardWakeBlock, tokenGuardSendBlock, bridgeDailyUsage, learnerBudgetBlock,
    buildWakePromptV2, buildWakeSnapshotV2, wakeFoldedNoticeV2, sendWakePromptV2, scheduleWakeV2, socialV2,
    currentRoleHint, currentRoleHintV2, adminPromptLine, ownerMessageTag,
    memoryCardPromptBlock, recordMemoryInboxEvent, recordSelfMemoryEvent,
    formatMemoryV2, formatSharedMemoryV2, appendMemoryV2, styleNotesBlock, groupNameForSceneV2,
    refreshMode, modeAllowed, modePreset, trackTurnEvent, replayPendingWakeReasonsV2, settleWithdrawnQqTurnV2,
    // 人的黑名单（deny.users）：入站按发送者拦截，见 test-blacklist.mjs
    senderBlocked, handlePokeNotice, handleQqFeedbackRecall, handleIncoming, historyCandidateFromRaw,
    collectors, setupSleepTimerV2,
    getInitialPrompt, setInitialPrompt, loadInitialPrompts, formatInitialPromptV2,
    initialPrompts, initialPromptMaxChars,
    extractMediaFromSegments, segmentsToText, fetchOneBotImage, fetchMediaData, resolveMediaList,
    emojiCdnCandidates, getImageDimensions, acceptImageBuffer, MAX_MEDIA_BYTES, bot,
    isConversationBusyV2, v2TurnStartAt, turnLeaseNoted, TURN_BUSY_LEASE_MS,
    settingFromDshNamespace, selfIdentityTextV2, buildWakeReminderPromptV2,
    getMode() { return currentMode; },
    setSelfIdentity(display, id) {
      selfDisplayName = String(display ?? '');
      selfUserId = String(id ?? '');
      selfNickname = selfDisplayName.toLowerCase() || 'deepseek';
    },
    flushQueue, retireSession, refreshPresetRevision, reconcileSessionPolicies, recordSessionSnapshot,
    // 本回合触发者归因（2026-11-06）：测试直接驱动 turn/start·turn/end 对齐、读内存 map、
    // 断言 ownerTurnAllowed / 安全姿态统计（不启服务、不连真 QQ、不写真实 state/）。
    pendingTurnTriggers, activeTurnTriggers, lastTurnTrigger, approveAction, noteOfferedOwnerRequest,
    alignTurnTriggerStart, alignTurnTriggerEnd, forgetTurnTriggers, forgetAllTurnTriggers,
    writeTurnTriggerState, ownerTurnAllowed, ownerTurnForDelivery, activeOwnerTurnCount,
    toolApprovalCfg, buildTriggerRecordV2, readToolApprovalStats,
    // 生活参数（2026-11-08）：真实 bridge 里的 runtime / HTTP 面是否初始化成功、限频表可断言。
    lifeSettings: () => lifeSettings, lifeApi: () => lifeApi, lifeWriteRateLimit, lifeRuntimeDetails,
    // 每日生活参数心跳（2026-11-08）：测试直接驱动投递/状态，不等真实 08:00 定时器。
    fireLifeReview, scheduleLifeReview, lifeReviewState: () => readLifeReviewState(),
    lifeReviewConfig, lifeReviewPiggybackGreeting, fireMorningGreeting,
    // 上线补历史：测试可手动触发，不依赖真实 WebSocket / QQ。
    runHistoryCatchUp, historyCatchUpConfig, appendHistoryCatchupV2, fetchOneBotHistory,
    beginHistoryCatchupWindow, hasHistoryCatchupRetryTimer: () => historyCatchupRetryTimer !== null,
    // 唤醒决策流水（2026-11-03）：测试可读日志文件、手动触发恢复唤醒。
    wakeDecisionLog, noteWakeDecision, scheduleRecoveryWakesV2,
    // 好友申请（2026-11-06）：测试可直接灌事件/读缓存（不连真 QQ）。
    // emitRequest 走桥接真实注册的 bot.onRequest handler，等于覆盖「事件 → 落盘」接线。
    recordFriendRequestV2, pendingFriendRequests, friendRequests, wakeFriendRequestV2,
    emitRequest(event) {
      for (const { type, handler } of bot.requestHandlers) {
        if (type === String(event?.request_type ?? '')) handler(event);
      }
    },
    // 目的机制：测试可只读预览 / 手动触发 / 模拟回合回执（不连真 QQ）。
    runPurpose, get purposeState() { return purposeState; },
    notePurposeTurnEnded, notePurposeOutbound, startPurposeLoop, warmPurposeState,
    // 看屏幕闸门（2026-11-07）：QQ 载体出发前通过 pet-api 要决定；测试可直接断言 fetch 失败时 fail-open。
    purposeScreenGateDecision,
    // 对话收尾判断：测试可直接调内部函数（不连真 QQ）。
    closeConversationV2, assessClosureV2, closureConfigV2, closureSuppressesWake, noteClosureReopenV2,
    // 收尾后换会话（2026-11-01）：测试可检查挂起的定时器并手动清掉，避免 5s 后真的触发。
    sessionRotateTimers, clearSessionRotateTimer, scheduleSessionRotationAfterCloseV2,
    // 上下文滚动（2026-11-10）：测试可灌采样、直接触发判断，并断言 5s 后真的退役重建。
    tokenLedger, scheduleSessionRotationByContextV2,
    voiceCfg, voiceLibrary, resolveVoicePathForV2, resolveVoicePathForOperator, synthesizeVoiceText,
    queueQqSend, sendVoiceV2, sendVoiceForV2, assertOutboundAuditOk,
    setMode(value) { currentMode = value; },
    setReady(value) { dshReady = value; },
    setPresets(value) { dshPresetIds = value; dshDefaultPreset = 'standard'; },
    resetEpoch() { sessionEpoch++; },
  };
  bot.onPrivateMessage(async (event) => {`);
  const timers = new Set();
  const context = vm.createContext({
    fs, os, path, http, crypto, fileURLToPath, URL, Buffer, AbortSignal, console: { log() {}, error() {} },
    fetch: fakeFetch,
    // 锁文件探测用（bridge.js 顶层的 consolePortInUse）；
    // 固定桩掉：测试不应该真去 netstat 宿主机。
    execFileSync: () => '',
    // process 桩要带 env：voice-core / bridge 会读 process.env.FFMPEG_PATH、FFPROBE_PATH 等。
    // 之前只给 pid/platform/kill/exit，导致 `process.env.FFMPEG_PATH` 直接抛 TypeError。
    // DSH_HOME 指向临时目录：记忆卡的 inbox / 注入块只能写在 fixture 里，绝不能碰真实用户数据。
    process: { pid: process.pid, platform: process.platform, kill: process.kill, env: { DSH_HOME: path.join(temp, 'dsh') }, exit: (code) => { throw new Error('unexpected exit ' + code); } },
    setTimeout: (fn, ms) => { const timer = setTimeout(fn, ms); timers.add(timer); return timer; },
    clearTimeout, setInterval: () => ({ unref() {} }), clearInterval: () => {},
    NodeApiClient: class { constructor() { return api; } },
    SnowLumaWebSocketClient: FakeBot, text: (s) => s,
    discoverDshLaunchToken: () => '', unwrap, createTurnCollector, inboxItemsOfProjections, createBiliMemory, fetchVideoInfo,
    // DSH 端口兜底：isLoopbackBaseUrl 是真身（纯函数），两条探测是桩——
    // 测试不该在宿主机上真跑 netstat / 真去连 3080。
    isLoopbackBaseUrl,
    probeDshBaseUrl: async () => true,
    discoverDshBaseUrl: async () => null,
    ...markdown, ...sensitive, ...wait, ...safeFetch, ...forward, ...cardLinks, prepareQqVisionImage, ...selfIdentity, ...slang, ...sticker, ...stickerSemantics, formatWakeFocus, readReactionScene,
    ...modelPrices, ...tokenLedger, ...voiceLib, ...stateAcl, ...presetPrompt, ...imagegen, ...identityGuard, ...fishGuard, ...tokenGuard,
    isDeepSeekTts, synthesizeToFile, wavDurationMs, createQqRvc, readQqMessageFiles,
    ...tokenBudget, ...contextBroker, ...runModes, normalizeQqBiliSettings, createRecallBudget,
    ...adminIdentity, ...roleCard, ...memoryCard, ...memorySourcePolicy, ...qqMemoryWithdrawals, ...biliCard, ...characterStore, ...historyCatchup,
    ...purposeEngine,
    ...purposeStateStore,
    ...conversationClosure,
    // 场合作用域（规矩 scope / style-notes 作用域 / 场合档位 / 记忆卡 audience 过滤）
    ...sceneScope, ...qqSessionContext, isAuthenticatedQqWake, qqWakeId, sealQqWake, stripWakeSeal,
    markQqNativePrequeue, createQqNativePrequeueOutbox, qqNativePrequeueUrl, submitQqNativePrequeue,
    addQqGrowthScope, hasQqGrowthProjection, qqGrowthPersonaFingerprint, createQqPurposeDispatch, qqPurposeWakeText,
    // 文档记忆（2026-11-02）：语感本/两本日记的压缩与检索（桥接唤醒提示/qq_recall 用）
    ...memoryDocs, createEventRecall, formatRecallHits, flashRecallModel, flashRecallKeyAvailable:async()=>false,
    createSemanticRecall: () => createSemanticRecall({
      request: async () => { throw Error('Fixture local model offline'); },
    }), ...episodeRecall, ...conversationMemory, ...qqTurnMemory, isQqWithdrawnModelRequest, qqGroupMemberIds, qqWakeRowsMatch,
    // selfNote 自我认知层（2026-11-02）：按角色共享、只在 bootstrap 注入一次
    ...selfNotes,
    ...roleGrowth, ...memoryUse, ...qqCorrectionStore,
    // 唤醒决策流水（2026-11-03）：写失败不影响主流程；测试会断言决策点真的被记录。
    ...wakeDecisions, createInteractionOutcome, reviewArm,
    // 好友申请（2026-11-06）：纯函数（事件规范化/合并/TTL/handled），桥接 import 后直接用。
    ...friendRequests,
    // 本回合触发者归因（2026-11-06）：纯函数（选择最新入站/归一化/ownerTurn 判定），
    // 桥接 import 后直接用；测试也可用 globals 覆盖做边界注入。
    ...turnTriggers, qqActionKey,
    // SnowLuma 连接/token 自发现：/api/security-posture 会用到；纯函数 + 只读配置探测。
    ...snowlumaConn,
    // 生活参数（2026-11-08）：bridge 的三个 import 绑定（VM 无 ESM import，必须显式注入）。
    // createLifeApi 用 bridge 传进来的 {root:ROOT, dshHome:DSH_HOME}，VM 里都是 temp 路径。
    createLifeApi, applyManagedSettings, createQqLifeRuntime,
    // 每日生活参数心跳的纯函数（配置归一/排程/提示词/与早安合并判定）。
    ...lifeReview,
    ...codexCatalog,
    ...openAiQqApi,
    MODELSNEXUS_ENGINE, MODELSNEXUS_PROVIDER, requireModelsNexusModel,
    discoverModelsNexusModels: async () => ({models:[],families:[]}),
    refreshCodexCatalog: async () => false,
    ...greetingSchedule,
    readCurrentCharacter: () => fixtureCharacter,
    ...(fixtureCharacter ? { characterPaths: id => {
      if (id !== fixtureCharacter.id) throw new Error('unknown fixture character');
      return fixtureCharacter;
    } } : {}),
    // 指向 fixture 里一个不存在的 persona 文件（不是 ''）：'' 会让 `path.dirname('')` 变成 '.'
    // 并把 style-notes.md 写到仓库根目录 —— 测试必须只碰临时目录。
    activePersonaFile: () => path.join(fixtureCharacter?.dir ?? path.join(temp, 'dsh', 'surfcore'), 'persona.md'),
    activeBiliDir: () => path.join(fixtureCharacter?.dir ?? path.join(temp, 'dsh', 'surfcore'), 'bili'),
    activePlatformStateDir: (legacyDir) => fixtureCharacter ? path.join(fixtureCharacter.dir, 'bili') : legacyDir,
    activeMemoryPaths: () => {
      const dir = path.join(fixtureCharacter?.dir ?? path.join(temp, 'dsh', 'surfcore'), 'memory');
      return {
        dir,
        json: path.join(dir, 'memory-card.json'),
        markdown: path.join(dir, 'memory-card.md'),
        promptQq: path.join(dir, 'memory-card-prompt-qq.md'),
        promptBili: path.join(dir, 'memory-card-prompt-bili.md'),
        inbox: path.join(dir, 'memory-inbox.jsonl'),
        fullJsonl: path.join(dir, 'memory-card-full.jsonl'),
        fullStats: path.join(dir, 'memory-card-full-stats.json'),
        fullJson: path.join(dir, 'memory-card-full.json'),
        fullMarkdown: path.join(dir, 'memory-card-full.md'),
      };
    },
    isCurrentEpoch: epoch => !fixtureCharacter || Number(epoch) === fixtureCharacter.epoch,
    // ACL 收紧会 spawn icacls 去改**真实**文件系统；测试不该做这件事（同理见下面的
    // cleanupTemp / processAudioVolume 桩）。桩成成功，让 hardenStateDirAcl 走正常分支。
    hardenDir: () => ({ ok: true, detail: 'stub' }),
    // 音量靠 ffmpeg；测试环境不该真跑 ffmpeg（也不该在沙箱里 spawn）。
    // 默认桩成"按倍数记账但不转码"，调用方可用 globals 覆盖来断言真实行为。
    processAudioVolume: async (file, { volume = 1, normalize = false, loudness = 'normal' } = {}) => {
      const v = Number(volume);
      const changed = normalize === true || Math.abs(v - 1) > 1e-9;
      const output = changed ? file + '.volume' + path.extname(file) : file;
      if (changed) fs.copyFileSync(file, output);
      return {
        path: output,
        converted: changed,
        applied: changed,
        volume: normalize ? 1 : v,
        loudness: normalize ? -16 : null,
        mode: normalize ? 'loudnorm' : (changed ? 'volume' : 'original'),
        detail: normalize ? `智能音量（响度归一 ${loudness === 'loud' ? -13 : loudness === 'quiet' ? -20 : -16} LUFS）`
          : (changed ? `音量 ${Math.round(v * 100)}%` : '原始音量')
      };
    },
    cleanupTemp: () => {},
    ...globals,
  });
  // Execute the pure model view in the bridge realm. Its plain-object checks
  // should see the same prototypes as real bridge messages, just as in Node.
  const modelViewSource = fs.readFileSync(path.join(root, 'src/qq-model-view.js'), 'utf8').replace(/^export /gm, '');
  vm.runInContext(`Object.assign(globalThis, (() => { ${modelViewSource}\nreturn { projectQqLiveMessage, compactModelMessage, compactModelData, serializeModelData }; })());`, context);
  vm.runInContext(source + '\nglobalThis.auditReady = main();', context);
  const bridge = await context.auditReady;
  bridge.setPresets(['standard', 'qq-chat', 'qq-chat-v2']);
  bridge.setReady(true);
  return { ...bridge, calls, temp, character: fixtureCharacter, get purposeState() { return bridge.purposeState; }, async close() {
    for (const timer of timers) clearTimeout(timer);
    fs.rmSync(temp, { recursive: true, force: true });
  } };
}
