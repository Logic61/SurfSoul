/**
 * SurfCore · 桌宠 ↔ 插件 的本地接口（pet-api）
 *
 * 桌宠是独立 Electron 进程，不能带 DSH 的会话 Cookie，所以不能走设置页那套
 * `/dsh-surfcore/api/*`（会被 connection.requestRejection 拦成 401）。
 * 这里单独注册一个前缀 `/dsh-surfcore/pet-api`：
 *   · 只接受 127.0.0.1 / localhost / ::1；
 *   · 写操作必须 application/json + 同源或没有 Origin；
 *   · 必须带 `x-pet-token`（或音频用 ?token=），令牌落在
 *     ~/.dsh/surfcore/pet/host-token，只有本机当前用户读得到。
 *
 * 桌宠从 ~/.dsh/surfcore/pet/host.json 发现 baseUrl + token；DSH 端口漂移时
 * 插件会重写这个文件（每 2 分钟一次），桌宠重连时会重新读。
 */
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { studyReply, cloudSpeech, deepSeekVoiceId } from './study-model.js';
import { createStudyAudio } from './study-audio.js';
import { studyGrowthAllowed, studyGrowthRefs } from './study-growth.js';
import { transcribe, fastVoiceReply } from './voice-input.js';
import { screenDetailVisible } from './screen-watch-core.js';
import path from 'node:path';
import { isLoopbackReq, json, readBody, sameOrigin, safeEqual } from './http-guard.js';

const API_PREFIX = '/dsh-surfcore/pet-api';
const HOST_FILE_VERSION = 1;
/** 桌宠的请求体都是短消息；比设置页 API（512KB）收得更紧。 */
const PET_BODY_LIMIT = 256 * 1024;

/**
 * @param {object} opts
 * @param {object} opts.chat                  pet-chat 服务
 * @param {object} opts.purpose               pet-purpose 服务
 * @param {object} opts.petService            原有安装/启动服务（拿 running/installed）
 * @param {string} opts.stateDir              ~/.dsh/surfcore
 * @param {() => string} opts.currentDshUrl   DSH 当前 Web 地址
 * @param {(msg:string, ...args:any[])=>void} [opts.pluginLog]
 */
export function createPetApiService({ chat, purpose, petService, screen = null, stateDir, currentDshUrl, pluginLog = () => {}, version = '' }) {
  const root = path.join(stateDir, 'pet');
  const hostFile = path.join(root, 'host.json');
  let lastHostWrite = 0;
  let studyRequest = null;
  let studyConversation = null;
  const activeStudies = new Set();
  const speechPrefix = '/study/audio/';
  const studyAudio = createStudyAudio({ chat,
    audioUrlFor, prefix: API_PREFIX + speechPrefix, token });

  function token() {
    return chat.token();
  }

  function hostPayload() {
    return {
      version: HOST_FILE_VERSION,
      baseUrl: String(currentDshUrl() || '').replace(/\/+$/, ''),
      token: token(),
      api: API_PREFIX,
      pluginVersion: String(version || ''),
      updatedAt: new Date().toISOString(),
    };
  }

  function writeHostFile(force = false) {
    const now = Date.now();
    if (!force && now - lastHostWrite < 5000) return;
    lastHostWrite = now;
    try {
      fs.mkdirSync(root, { recursive: true });
      const tmp = `${hostFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(hostPayload(), null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, hostFile);
      try { fs.chmodSync(hostFile, 0o600); } catch {}
    } catch (error) {
      pluginLog('[pet-api] 写 host.json 失败：', String(error?.message ?? error));
    }
  }

  function audioUrlFor(key) {
    const safe = String(key ?? '').replace(/[^a-f0-9]/gi, '');
    if (!safe) return '';
    return `${API_PREFIX}/audio/${safe}.wav?token=${encodeURIComponent(token())}`;
  }

  function authOk(req, url) {
    const header = String(req.headers['x-pet-token'] ?? '');
    const query = String(url?.searchParams?.get('token') ?? '');
    const expected = token();
    if (!expected) return false;
    if (header && safeEqual(header, expected)) return true;
    if (query && safeEqual(query, expected)) return true;
    return false;
  }

  function rejectChangedRole(res, role) {
    if (chat.isRoleCurrent(role)) return false;
    json(res, 409, { ok: false, code: 'role-changed', error: '角色已切换，本次结果已作废' });
    return true;
  }

  function statusForPet() {
    const base = petService?.status ? petService.status() : {};
    const chatStatus = chat.status();
    return {
      ok: true,
      pet: { installed: Boolean(base.installed), running: Boolean(base.running), dir: base.dir || '', skins: base.skins || [] },
      chat: chatStatus.chat,
      role: chatStatus.role,
      proactive: chatStatus.proactive,
      presence: chatStatus.presence,
      voice: chatStatus.voice,
      llm: chatStatus.llm,
      study: { busy: activeStudies.size > 0, audioBusy: studyAudio.isBusy() },
      focus: chatStatus.focus,
      purpose: {
        carrier: purpose?.config?.().carrier ?? 'qq',
        modality: purpose?.config?.().modality ?? 'text',
        online: purpose?.status?.().online ?? false,
      },
      events: chatStatus.events,
      lastError: chatStatus.lastError,
      serverTime: Date.now(),
    };
  }

  async function handle(req, res, url) {
    if (!isLoopbackReq(req)) { json(res, 403, { ok: false, error: '只接受本机回环访问' }); return; }
    if (req.method !== 'GET' && !sameOrigin(req)) { json(res, 403, { ok: false, error: '跨站请求被拒绝' }); return; }
    if (req.method !== 'GET' && !String(req.headers['content-type'] ?? '').toLowerCase().includes('application/json')) {
      json(res, 415, { ok: false, error: '写操作必须是 application/json' });
      return;
    }
    if (!authOk(req, url)) {
      // 令牌不对时只给一个最小提示，别透露主机配置。
      json(res, 401, { ok: false, error: '桌宠令牌无效或还没生成（重启 DSH 后会自动重写 host.json）' });
      return;
    }

    const pathname = url.pathname;
    const suffix = pathname.slice(API_PREFIX.length) || '/';

    if (req.method === 'GET' && suffix === '/health') {
      json(res, 200, { ok: true, name: 'surfcore-pet', version: String(version || ''), serverTime: Date.now() });
      return;
    }
    if (req.method === 'GET' && suffix === '/status') {
      json(res, 200, statusForPet());
      return;
    }
    if (req.method === 'GET' && suffix === '/config') {
      json(res, 200, { ok: true, ...chat.publicConfig(), serverTime: Date.now() });
      return;
    }
    if (req.method === 'GET' && suffix === '/history') {
      const limit = Number(url.searchParams.get('limit')) || 60;
      json(res, 200, chat.history(limit));
      return;
    }
    // 目的机制（桌宠载体）的只读状态 / 预览 / 手动出发。
    // 设置页走的是带 DSH 会话的 /dsh-surfcore/api/purpose；这几个是给桌宠侧
    // （以及本地排障）用的同一份能力，令牌与其它 pet-api 一样。
    if (req.method === 'GET' && suffix === '/purpose/status') {
      json(res, 200, purpose?.status ? purpose.status() : { ok: false, error: 'purpose 服务不可用' });
      return;
    }
    // 看屏幕闸门（2026-11-07）：QQ 载体出发前由桥接调用。截图/视觉/抽签/泄漏预算都在插件侧
    // （插件每 2 分钟已经在看），桥接只要一个决定；任何异常返回非 200，让桥接按 fail-open 继续。
    if (req.method === 'GET' && suffix === '/purpose/screen') {
      json(res, 200, { ok: true, screen: screen?.status ? screen.status() : null });
      return;
    }
    if (req.method === 'POST' && suffix === '/purpose/screen/look') {
      if (!screen?.enabled()) { json(res, 403, { ok: false, error: '看屏幕未开启' }); return; }
      try {
        const role = chat.roleInfo();
        const result = await screen.look({ reason: 'qq-private' });
        if (rejectChangedRole(res, role)) return;
        const verdict = result?.verdict;
        if (!result?.ok || !verdict?.ok || !screen.enabled()) {
          json(res, 503, { ok: false, error: '这次没看清' }); return;
        }
        const visible = screenDetailVisible(verdict);
        json(res, 200, { ok: true, at: result.at, observation: visible ? verdict.summary : '画面细节未展示' });
      } catch {
        json(res, 503, { ok: false, error: '这次没看清' });
      }
      return;
    }
    if (req.method === 'POST' && suffix === '/purpose/screen/decide') {
      if (typeof screen?.decide !== 'function') {
        json(res, 503, { ok: false, error: 'screen 服务不可用（插件版本太旧？）' });
        return;
      }
      let body = {};
      try { body = JSON.parse((await readBody(req, PET_BODY_LIMIT)) || '{}'); } catch {}
      const role = chat.roleInfo();
      try {
        const decision = await screen.decide({
          ownerName: String(body?.ownerName ?? '').slice(0, 40),
          reason: String(body?.reason ?? 'bridge-gate').slice(0, 40),
        });
        if (!chat.isRoleCurrent(role)) {
          json(res, 200, { ok: true, allow: false, reason: 'role-changed' });
          return;
        }
        json(res, 200, {
          ok: true,
          allow: decision?.allow === true,
          reason: String(decision?.reason ?? ''),
          kind: String(decision?.kind ?? ''),
          retryMs: Number(decision?.retryMs) || 0,
          at: Number(decision?.at) || 0,
          p: decision?.p ?? null,
          u: decision?.u ?? null,
          x: decision?.x ?? null,
          degraded: decision?.degraded === true,
        });
      } catch (error) {
        // 不泄露细节；桥接拿到非 200 就 fail-open。
        json(res, 500, { ok: false, error: String(error?.message ?? error).slice(0, 120) });
      }
      return;
    }
    if (req.method === 'POST' && suffix === '/purpose/preview') {
      const result = await purpose.preview();
      json(res, result.ok ? 200 : 400, result);
      return;
    }
    if (req.method === 'POST' && suffix === '/purpose/run') {
      let body = {};
      try { body = JSON.parse((await readBody(req, PET_BODY_LIMIT)) || '{}'); } catch {}
      const result = await purpose.run({ force: body.force !== false });
      json(res, result.ok ? 200 : 409, result);
      return;
    }
    if (req.method === 'GET' && suffix.startsWith(speechPrefix)) {
      await studyAudio.serve(suffix.slice(speechPrefix.length), res);
      return;
    }
    if (req.method === 'GET' && suffix.startsWith('/chat/audio/')) {
      const id = suffix.slice('/chat/audio/'.length);
      const role = chat.roleInfo();
      const message = chat.cloudVoiceMessage(id);
      if (!message) { res.writeHead(404); res.end(); return; }
      await studyAudio.serveChat(id, message, res, role);
      return;
    }
    if (req.method === 'POST' && suffix === '/voice/transcribe') {
      const controller = new AbortController();
      const cancel = () => controller.abort();
      res.once('close', cancel);
      try {
        const body = JSON.parse(await readBody(req, 1400100));
        const text = await transcribe(body.audio, screen.resolveApiKey, AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]));
        if (!res.destroyed) json(res, 200, { ok: true, text });
      } catch (error) {
        if (!res.destroyed) json(res, 400, { ok: false, error: String(error.message).slice(0, 160) });
      } finally { res.off('close', cancel); }
      return;
    }
    if (req.method === 'POST' && suffix === '/study/frame') {
      const controller = new AbortController();
      const cancel = () => controller.abort();
      res.once('close', cancel);
      try {
        const body = JSON.parse(await readBody(req, 1024 * 1024));
        const role = chat.roleInfo();
        // The installed client sends an empty recent field at the start of each screen share.
        // It may reset context. Its text cannot supply history or identify the role.
        const keep = typeof body.turnId === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(body.turnId);
        const source = keep && typeof body.id === 'string' ? body.id.slice(0, 200) : '';
        const continueStudy = source && studyConversation?.source === source
          && chat.isRoleCurrent(studyConversation.role, role) && typeof body.recent === 'string' && body.recent.length > 0;
        const conversation = continueStudy ? studyConversation : (keep ? {
          id: randomUUID(), role: { id: role.id, epoch: role.epoch }, source,
        } : null);
        if (studyRequest) {
          if (studyRequest.controller.signal.aborted || !chat.isRoleCurrent(studyRequest.role)
              || (source && studyRequest.conversation !== conversation) || (body.question && !studyRequest.question)) studyRequest.controller.abort();
          else { json(res, 409, { ok: false, error: '上一帧还在处理' }); return; }
        }
        if (source) studyConversation = conversation;
        const request = { controller, question: Boolean(body.question), role, conversation };
        studyRequest = request;
        activeStudies.add(controller);
        // Legacy callers and diagnostic probes may request a verdict without opening a chat.
        const userMessage = keep && body.question ? chat.recordStudyMessage(role, body.turnId, 'user',
          String(body.question).slice(0, 2000), body.inputModality === 'voice' ? 'voice' : 'text', conversation.id) : null;
        const assertStudyCurrent = (current) => {
          if (!chat.isRoleCurrent(role, current)) throw Object.assign(new Error('角色已切换，本次结果已作废'), { code: 'role-changed' });
          controller.signal.throwIfAborted();
          if (studyRequest !== request) throw Object.assign(new Error('已切换到新伴学请求'), { code: 'study-changed' });
        };
        const readRoleForSubmit = () => {
          const current = chat.roleInfo();
          assertStudyCurrent(current);
          return current;
        };
        const readRecentForSubmit = (current, growth) => keep ? chat.studyContext(current, conversation.id, body.turnId, growth) : '';
        const result = await studyReply(body, { role, readRoleForSubmit, readRecentForSubmit, keyFor: screen.resolveApiKey,
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(body.provider === 'deepseek' ? 95000 : 200000)]) });
        chat.recordUsage(result.usage, result.model);
        const growthRefs = result.text ? result.growthRefs : [];
        const growthStillAllowed = current => studyGrowthAllowed(growthRefs, studyGrowthRefs(current.growth));
        const assertResultCurrent = () => {
          if (!growthRefs.length) { assertStudyCurrent(); return; }
          if (!growthStillAllowed(readRoleForSubmit())) {
            throw Object.assign(new Error('伴学答复所用规则已变化，本次结果已作废'), { code:'study-growth-changed' });
          }
        };
        const maySpeak = growthRefs.length ? () => {
          const current = chat.roleInfo();
          return chat.isRoleCurrent(role, current) && growthStillAllowed(current);
        } : undefined;
        assertResultCurrent();
        let audio, voiceError;
        if (result.text && body.progressiveAudio === true && ['pet','deepseek'].includes(body.voice)) {
          audio = studyAudio.issue(result.text, body.voice, body.voiceId, role, maySpeak);
        } else if (result.text && body.voice === 'deepseek') {
          try { audio = await cloudSpeech(result.text, AbortSignal.any([controller.signal, AbortSignal.timeout(60000)]),
            body.voiceId, { canSubmit:maySpeak }); }
          catch (error) { voiceError = String(error.message); }
        } else if (result.text && body.voice === 'pet') {
          const deliveryBlock = maySpeak ? () => maySpeak() ? '' : 'study-growth-changed' : undefined;
          const spoken = await chat.synthesize(result.text, deliveryBlock);
          if (spoken.ok) audio = { url: audioUrlFor(spoken.key), durationMs: spoken.durationMs };
          else voiceError = spoken.error;
        }
        assertResultCurrent();
        const reply = keep && result.text ? chat.recordStudyMessage(role, body.turnId, 'assistant',
          result.text, audio ? 'voice' : 'text', conversation.id, growthRefs) : null;
        json(res, 200, { ok: true, text: result.text, audio, voiceError, userMessage, reply });
      } catch (error) {
        if (!res.destroyed) {
          if (error.code === 'role-changed' || error.code === 'study-growth-changed') json(res, 409, { ok: false, code: error.code, error: error.message });
          else if (error.code === 'study-changed' || controller.signal.aborted) json(res, 409, { ok: false, code: 'study-changed', error: '已切换到新伴学请求' });
          else json(res, 400, { ok: false, error: String(error.message).slice(0, 200) });
        }
      } finally {
        res.off('close', cancel);
        activeStudies.delete(controller);
        if (studyRequest?.controller === controller) studyRequest = null;
      }
      return;
    }
    if (req.method === 'POST' && suffix === '/chat') {
      let body = {};
      try { body = JSON.parse((await readBody(req, PET_BODY_LIMIT)) || '{}'); } catch { json(res, 400, { ok: false, error: '请求体不是合法 JSON' }); return; }
      const fast = body.voiceModel === 'deepseek';
      const role = chat.roleInfo();
      const result = await chat.chat({ role, text: body.text, modality: body.modality, inputModality: body.inputModality, allowScreenLook: body.allowScreenLook !== false, voiceProvider: body.voiceProvider,
        voiceId: deepSeekVoiceId(body.voiceId),
        voiceComplete: fast ? args => fastVoiceReply(args, screen.resolveApiKey, AbortSignal.timeout(35000)) : undefined });
      if (result.ok && rejectChangedRole(res, role)) return;
      json(res, result.ok ? 200 : result.code === 'role-changed' ? 409 : 400, result);
      return;
    }
    if (req.method === 'POST' && suffix === '/focus') {
      let body = {};
      try { body = JSON.parse((await readBody(req, PET_BODY_LIMIT)) || '{}'); } catch {}
      const state = chat.setFocus(body.enabled === true, body.source || 'pet');
      json(res, 200, { ok: true, focus: state });
      return;
    }
    if (req.method === 'POST' && suffix === '/chat/test') {
      // 设置页/排障用：让桌宠那边也弹一次气泡（结果通过事件推给所有连着的主进程）。
      let body = {};
      try { body = JSON.parse((await readBody(req, PET_BODY_LIMIT)) || '{}'); } catch {}
      const role = chat.roleInfo();
      const result = await chat.chat({ role, text: body.text || '在吗', modality: body.modality === 'voice' ? 'voice' : 'text' });
      if (result.ok && rejectChangedRole(res, role)) return;
      if (result.ok && result.reply) {
        chat.emit({
          type: 'reply',
          text: result.reply.text,
          modality: result.reply.modality,
          audioKey: result.reply.audio?.key || '',
          messageId: result.reply.id,
        }, role);
      }
      json(res, result.ok ? 200 : result.code === 'role-changed' ? 409 : 400, result);
      return;
    }
    if (req.method === 'GET' && suffix === '/events') {
      const rawSince = url.searchParams.get('since');
      const since = rawSince === null || rawSince === '' ? null : Number(rawSince);
      const wait = Number(url.searchParams.get('wait'));
      const client = String(url.searchParams.get('client') || 'pet').slice(0, 40);
      const result = await chat.poll({
        since: Number.isFinite(since) ? since : null,
        priorBootId: url.searchParams.get('bootId'),
        waitMs: Number.isFinite(wait) ? wait : 0,
        clientId: client,
      });
      json(res, 200, result);
      return;
    }
    if (req.method === 'GET' && suffix.startsWith('/audio/')) {
      const key = suffix.slice('/audio/'.length).replace(/\.wav$/i, '');
      const audio = chat.readAudio(key);
      if (!audio) { json(res, 404, { ok: false, error: '音频不存在或已过期' }); return; }
      try {
        res.writeHead(200, {
          'Content-Type': 'audio/wav',
          'Content-Length': String(audio.bytes.length),
          'Cache-Control': 'private, max-age=86400',
        });
        res.end(audio.bytes);
      } catch {}
      return;
    }
    json(res, 404, { ok: false, error: `未知桌宠接口：${suffix}` });
  }

  return {
    prefix: API_PREFIX,
    handle,
    writeHostFile,
    audioUrlFor,
    hostFile,
    status: statusForPet,
    token,
  };
}
