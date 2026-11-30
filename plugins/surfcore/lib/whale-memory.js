import fs from 'node:fs';
import { biliMemoryCardText } from '../../../src/bili-memory-evidence.js';
import { approvedBiliPreferenceTopics, growthBlock } from '../../../src/role-growth.js';
import { canReplaceGrowthContext, createGrowthContextReplacer, currentGrowthContext } from './growth-context.js';
import { createBiliCheckpointReplacer } from './bili-compaction.js';
import { registerBiliActionContext } from './bili-action-context.js';
import { registerWhaleRecallTool } from './whale-recall-tool.js';
import { characterPaths, readCurrentCharacter } from '../../../src/character-persona.js';
import { appendMemoryInboxEvent, localOnlyMemory } from './memory-engine.js';
import { hasRestrictedMemorySource, restrictedMemorySourceRefs } from '../../../src/memory-source-policy.js';
import { qqMemoryWithdrawalSnapshot } from '../../../src/qq-memory-withdrawals.js';
import { topicLabels } from './memory.js';
import { isPublicGroupMessage, sanitizeText } from './privacy.js';
import { readQqConfig, readUnified } from './store.js';
import { biliInteraction } from '../tools/lib/interaction-feedback.mjs';
import { observeReplyPage } from '../tools/lib/bili-notice.mjs';

export { BILI_FEED_INTEREST_WINDOW, biliFeedPromotion } from '../../../src/bili-feed-interest.js';
export { biliSelfCorrectionContext, confirmedBiliSelfCorrection } from '../tools/lib/bili-notice.mjs';
export { makeBiliActionQuestionPacket } from './bili-action-packet.js';

function clean(text, maxChars) {
  return sanitizeText(text, { dropUnsafeLines: true, keepNumbers: false, maxChars }).text || '';
}

// Use the role's own words from different sections, so a long biography cannot
// crowd voice and interests out of a beat. Unknown / QQ-only sections stay local.
export function compactPersona(card) {
  const sections = new Map();
  let section = '身份';
  for (const line of String(card).split(/\r?\n/)) {
    if (/^#{1,6}\s/.test(line)) {
      const heading = line.replace(/^#+\s*/, '');
      if (/私|关系|称呼|QQ|群友|聊天里|修正/i.test(heading)) { section = ''; continue; }
      if (/^#\s/.test(line)) {
        const title = clean(heading, 40);
        if (title) sections.set('角色', title);
      }
      section = /表达|口吻|说话|语气/.test(heading) ? '表达' : /性格|个性/.test(heading) ? '性格'
        : /兴趣|喜好/.test(heading) ? '兴趣' : /角色|身份|你是谁|人设/.test(heading) ? '身份' : '';
      continue;
    }
    if (!section || !line.trim() || (sections.get(section) || '').length >= 100) continue;
    const value = clean(line.replace(/^\s*[-*>]\s*/, ''), 150);
    if (value) sections.set(section, [sections.get(section), value].filter(Boolean).join(' '));
  }
  return ['角色','身份','性格','兴趣','表达'].filter(k => sections.has(k))
    .map(k => k + '：' + clean(sections.get(k), k === '角色' ? 40 : 115)).join('\n');
}

const ownerPreference = /^我(?:最近|现在)?(不喜欢|喜欢)(?:看|听|玩)?(纪录片|动画|番剧|游戏|音乐|古典音乐|民谣|科普|历史|木刻|版画|猫|狗)[。！!.]?$/u;

export function publicFacts(records, { topics = false, groups = [], ownerId, restrictedRefs, now = Date.now() } = {}) {
  const facts = [], counts = new Map(), preferences = new Map();
  const owner = String(ownerId ?? '');
  const since = now - 14 * 86400000;
  for (const r of [...records].sort((a,b) => String(b.createdAt).localeCompare(String(a.createdAt)))) {
    if (r.private || /^(?:private|friend|dm):/i.test(r.conversationKey || '')) continue;
    const visible = !r.sensitive && !localOnlyMemory(r) && (!r.audience || r.audience === 'any') &&
      !(restrictedRefs && hasRestrictedMemorySource(restrictedRefs,r));
    if (r.scope === 'shared' || (r.scope === 'bili' && r.platform === 'bili')) {
      if (!visible) continue;
      const fact = clean(biliMemoryCardText(r), 200);
      if (fact) facts.push(fact);
      continue;
    }
    const at = Date.parse(r.createdAt);
    if (!topics || r.scope !== 'qq' || r.platform !== 'qq' || !(at >= since && at <= now) ||
        !groups.includes(String(r.groupId)) || !isPublicGroupMessage({ key:r.conversationKey, groupIds:groups, text:r.text }).ok) continue;
    const publicText = clean(r.text, 300);
    if (visible) for (const label of topicLabels(publicText)) counts.set(label, (counts.get(label) || 0) + 1);
    if (!/^\d+$/u.test(owner) || r.source !== 'qq-owner' || r.isSelf ||
        String(r.evidence?.senderId ?? r.senderId ?? '') !== owner ||
        r.conversationKey !== `group:${r.groupId}` ||
        (r.evidence?.platform && r.evidence.platform !== 'qq') ||
        (r.evidence?.conversationKey && r.evidence.conversationKey !== r.conversationKey)) continue;
    // Resolve the latest known declaration first. A hidden revision retires the older
    // public statement without supplying a current stance to the public channel.
    const match = ownerPreference.exec(publicText);
    if (!match) continue;
    const [, polarity, noun] = match;
    const stance = visible ? polarity : null;
    const previous = preferences.get(noun);
    if (!previous || at > previous.at) preferences.set(noun,{at,stance});
    else if (at === previous.at && previous.stance !== stance) {
      preferences.set(noun,{at,stance:null});
    }
  }
  const labels = [...counts].sort((a,b) => b[1]-a[1] || a[0].localeCompare(b[0])).slice(0,4).map(([label]) => label);
  const known = [...preferences].filter(([,value])=>value.stance).sort((a,b)=>b[1].at-a[1].at).slice(0,3);
  if (known.length) facts.unshift('主人在群里说过的偏好：' + known.map(([noun,{stance}])=>stance+noun).join('、') + '。');
  if (labels.length) facts.unshift('群里聊过的话题：' + labels.join('、') + '。');
  return [...new Set(facts)];
}

export function selectFacts(facts, query = '') {
  const words = String(query).trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matches = words.length ? facts.filter(f => words.every(w => f.toLowerCase().includes(w))) : facts;
  const rows = [];
  const budget = words.length ? 800 : 380;
  for (const fact of matches) {
    if (rows.length >= (words.length ? 5 : 4)) break;
    if ([...rows, fact].join('\n').length <= budget) rows.push(fact);
  }
  return rows.join('\n');
}

export function boundCharacter(binding) {
  const current = readCurrentCharacter({fresh:true});
  if (!binding?.character || current?.id !== binding.character) throw Error('当前 QQ 角色与 B 站绑定不一致');
  return { id:current.id, epoch:current.epoch };
}

// The standalone plugin uses this same store, with its binding captured before the API call.
export function beginBiliInteraction(binding, start, { publishing = false, stillBound = () => true } = {}) {
  const current = () => {
    if (!stillBound()) return null;
    const role = readCurrentCharacter({fresh:true});
    return role?.id && role.id === binding?.character ? role : null;
  };
  const active = current();
  if (!active || active.id !== start?.id || active.epoch !== start.epoch) return null;
  const interaction = biliInteraction({
    role:{ ...active, biliDir:characterPaths(active.id).biliDir }, current, acceptedPublication:publishing,
  });
  if (publishing) return { published:interaction.published };
  return { observe:(items, options) => observeReplyPage(items, { ...options, interaction }) };
}

/** Feed needs the approved topic names, never a diary excerpt or video receipt. */
export function biliFeedInterests(binding,start) {
  if (!start?.id || !Number.isSafeInteger(start.epoch) || binding?.character!==start.id) return [];
  const active=readCurrentCharacter({fresh:true});
  if (active?.id!==start.id || active.epoch!==start.epoch) return [];
  const settings=readUnified();
  if (settings.corrupt || settings.corruptError || settings.config.persona?.injectInBili===false ||
      settings.config.memoryCard?.enabled===false) return [];
  const topics=approvedBiliPreferenceTopics(characterPaths(active.id).memoryDir,active);
  const current=readCurrentCharacter({fresh:true});
  return current?.id===start.id && current.epoch===start.epoch ? topics : [];
}

export function sharedView(binding, query = '') {
  const { id, epoch } = boundCharacter(binding);
  const settings = readUnified(), paths = characterPaths(id);
  if (settings.corrupt || settings.corruptError) throw Error('记忆设置暂时不可读');
  const cfg = settings.config;
  const injectPersona = cfg.persona?.injectInBili !== false;
  const approved = injectPersona && cfg.memoryCard?.enabled !== false ? clean(growthBlock(paths.memoryDir,'bili'),820) : '';
  const persona = [
    injectPersona ? compactPersona(fs.readFileSync(paths.persona, 'utf8')) : '',
    currentGrowthContext(approved),
  ].filter(Boolean).join('\n');
  let facts = [];
  if (cfg.memoryCard?.enabled !== false) {
    let card = {records:[]};
    try { card = JSON.parse(fs.readFileSync(paths.memoryJson,'utf8')); }
    catch (e) { if (e.code !== 'ENOENT') throw Error('共享记忆卡暂时不可读'); }
    if (!Array.isArray(card?.records)) throw Error('共享记忆卡格式异常');
    const qq = binding.topics ? readQqConfig().config : {};
    const selected = cfg.memory?.qqToBili?.includeGroups;
    const groups = (selected?.length ? selected : qq.allow?.groups || []).map(String);
    const withdrawals = qqMemoryWithdrawalSnapshot(paths.memoryDir);
    facts = publicFacts(card.records,{ topics:binding.topics === true, groups, ownerId:qq.ownerQQ,
      restrictedRefs:restrictedMemorySourceRefs(card,{qqWithdrawals:withdrawals.refs}) });
    if (qqMemoryWithdrawalSnapshot(paths.memoryDir).revision !== withdrawals.revision) throw Error('读取期间 QQ 撤回状态已变化');
  }
  if (boundCharacter(binding).epoch !== epoch) throw Error('读取期间角色已切换');
  return { identity:id + '/' + epoch, persona, memory:selectFacts(facts, query) };
}

export function registerWhaleSharedContext(ctx, { readBinding, recognizesSession, isCurrentSession, log }) {
  const name = 'surfcore:whale-shared';
  const replaceExpired = createGrowthContextReplacer(name);
  const replaceExpiredCheckpoints = createBiliCheckpointReplacer();
  let dispose, disposeRecall, disposeAction;
  try {
    const systemPrompt = ctx.get?.('systemPrompt');
    if (typeof systemPrompt?.context !== 'function') return false;
    dispose = systemPrompt.context({
      name, order:220, interpolate:false, required:true,
      text({ agent, signal }) {
        const session = agent?.session;
        const id = session?.header?.id;
        if (!recognizesSession(id) || signal?.aborted) return '';
        let text = '';
        try {
          const binding = readBinding();
          if (binding && isCurrentSession(id)) {
            const view = sharedView(binding);
            const current = readBinding();
            if (current?.character === binding.character && current.topics === binding.topics &&
                isCurrentSession(id, view.identity)) {
              text = '［当前人设］' + (view.persona || '本次未提供。') +
                '\n［可共享记忆，以此为准］' + (view.memory || '暂无。');
            }
          }
        } catch {
          // A missing or changed binding must still remove any earlier projection.
        }
        if (signal?.aborted) return '';
        if (canReplaceGrowthContext(session)) {
          replaceExpired(session, text);
          replaceExpiredCheckpoints(session);
        }
        return text;
      },
    });
    disposeRecall = registerWhaleRecallTool(ctx, {
      systemPrompt, recognizesSession, log, readView: sharedView,
      readAccess(id) {
        if (!isCurrentSession(id)) return null;
        const binding = readBinding();
        if (!binding) return null;
        const role = boundCharacter(binding);
        const identity = role.id + '/' + role.epoch;
        return isCurrentSession(id, identity) ? { binding, identity } : null;
      },
    });
    disposeAction = registerBiliActionContext(ctx,{
      systemPrompt,recognizesSession,
      readRole(id) {
        if (!isCurrentSession(id)) return null;
        const binding = readBinding();
        if (!binding) return null;
        const role = boundCharacter(binding);
        return isCurrentSession(id,role.id+'/'+role.epoch) ? role : null;
      },
    });
    return () => {
      disposeAction();
      disposeRecall();
      if (typeof dispose === 'function') dispose();
    };
  } catch {
    disposeAction?.();
    disposeRecall?.();
    if (typeof dispose === 'function') dispose();
    log?.('独立 B 站运行时记忆注册失败');
    return false;
  }
}

export function recordExperience(binding, start, { kind, bvid, text }) {
  const current = boundCharacter(binding);
  if (!start || current.id !== start.id || current.epoch !== start.epoch) return false;
  const settings = readUnified();
  if (settings.corrupt || settings.corruptError || settings.config.memoryCard?.enabled === false || !['frames','shared-thought'].includes(kind)) return false;
  const videoId = typeof bvid === 'string' && /^BV[0-9A-Za-z]{10}$/u.test(bvid) ? bvid : '';
  if (kind === 'frames' && !videoId) return false;
  const localOnly = localOnlyMemory({text:String(text ?? '')});
  const value = clean(text, 160);
  if (!value) return false;
  const p = characterPaths(current.id);
  return appendMemoryInboxEvent({ dir:p.memoryDir, inbox:p.memoryInbox }, {
    platform:'bili', isSelf:true, kind, messageId:videoId, text:value, localOnly,
  });
}
