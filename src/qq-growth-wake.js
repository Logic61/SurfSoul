import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { growthBlock, selectExpressionTrial } from './role-growth.js';
import { formatQqGrowthContext, readQqSessionContext } from './qq-session-context.js';
import { qqSlangTermIds, renderLiveQqSlang } from './qq-slang-context.js';
import { isAuthenticatedQqWake, qqWakeId, resolveQqWake, stripWakeSeal } from './qq-wake-checkpoint.js';
import { formatQqFactCorrection } from './qq-correction-context.js';
import { projectQqTurnMemory } from './qq-turn-memory.js';
import { adminDisplayName, adminFromQqConfig } from './admin-identity.js';
import { qqGroupMemberIdsInWake, stripQqWakePacketAddresses } from './qq-wake-packets.js';

const scopeLabel = '【QQ成长范围 v1】';
const memoryLabel = '【QQ会话查询 v1】';
const growthLine = /(?:^|\n)【本轮角色成长】/u;
const wakeHeading = /^【(?:本会话总提示|本轮)】/u;
const sceneKey = /^(?:group|private):\d{1,20}$/u;
const legacyBiliRecall = /(^|\n)【B站记忆检索（和刚说的话相关；自然回忆，不要照读，不要提“记忆库”）】\r?\n(?:- [^\r\n]*\r?\n)+(?=\r?\n|$)/u;
const slangHeading = '【群聊黑话表】这个场合可用的词（知道即可，不要刻意堆砌）：';
const legacySlang = /(^|\n)(?:【黑话(?:更新)?】)?【群聊黑话表】这个场合可用的词（知道即可，不要刻意堆砌）：\r?\n(?:- [^\r\n]*(?:\r?\n|$))+/u;
const digest = value => createHash('sha256').update(value).digest('hex');
export const qqGrowthPersonaFingerprint = role => digest(fs.readFileSync(path.join(role.dir, 'persona.md')));

function readOptionalJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/u,'')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return {}; }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function memoryCardEnabled(config) {
  if (!isRecord(config)) return false;
  const card = config.memoryCard;
  return card === undefined || (isRecord(card) && (card.enabled === undefined || card.enabled === true));
}

function correctionEnabled(dir, scope, sid) {
  try {
    const turns = readOptionalJson(path.join(dir, 'turn-triggers.json'));
    const turn = turns.sessions?.[sid];
    if (turns.mode !== 'reserved2' || turn?.key !== scope.key || turn.trigger?.userId !== scope.correction.peer
        || turn.trigger?.messageId !== scope.correction.triggerId) return false;
    const qq = readOptionalJson(path.resolve(dir, '..', 'config.json')).socialV2;
    return qq?.enabled !== false && qq?.interactionLearning?.enabled !== false;
  } catch { return false; }
}

// The surrounding wake seal authenticates this line along with the original prompt.
// Persist only the handles needed to revalidate the trial or explicit quote.
export function addQqGrowthScope(text, { key, role, expression, correction, nativeRequestId, memoryInput, terms, observationPeer }) {
  if (!role?.dir) return text;
  try {
    const scope = { key, id:role.id, epoch:role.epoch, base:qqGrowthPersonaFingerprint(role) };
    if (nativeRequestId) scope.nativeRequestId = nativeRequestId;
    if (key.startsWith('group:') && typeof observationPeer === 'string' && /^\d{1,20}$/u.test(observationPeer)) {
      scope.observationPeer = observationPeer;
    }
    if (expression?.trial) {
      scope.expression = { peer:expression.peer, cue:expression.cue, triggerId:expression.triggerId,
        trial:expression.trial.phase === 'trial' };
    }
    if (correction?.anchorId && correction.role.id === scope.id && correction.role.epoch === scope.epoch && correction.base === scope.base) {
      scope.correction = { peer:correction.peer, anchorId:correction.anchorId, triggerId:correction.triggerId };
    }
    if (memoryInput) scope.memory = true;
    if (Array.isArray(terms)) scope.terms=qqSlangTermIds(terms);
    return text + '\n' + scopeLabel + JSON.stringify(scope) +
      (memoryInput ? '\n' + memoryLabel + JSON.stringify(memoryInput) : '');
  } catch { return text; }
}

function wakeScope(text) {
  if (!isQqWakeText(text)) return null;
  // The bridge adds controls at the physical end. Unicode line separators
  // inside a JSON message are part of the original chat, not control lines.
  const body = stripWakeSeal(text);
  const last = body.lastIndexOf('\n');
  if (last < 0) return null;
  const tail = body.slice(last+1);
  const hasMemory = tail.startsWith(memoryLabel);
  const start = hasMemory ? body.lastIndexOf('\n',last-1) : last;
  if (start < 0) return null;
  const scope = body.slice(start+1,hasMemory ? last : body.length).replace(/\r$/u,'');
  if (!scope.startsWith(scopeLabel) || scope.length <= scopeLabel.length || scope.length > scopeLabel.length+2240) return null;
  const query = hasMemory ? tail.slice(memoryLabel.length) : '';
  return { start, scope:scope.slice(scopeLabel.length), query:query.length <= 32768 ? query : '' };
}

export function stripQqGrowthScope(text) {
  const envelope = wakeScope(text);
  return envelope ? text.slice(0,envelope.start).replace(/\r$/u,'') : text;
}

export function isQqWakeText(text) {
  return wakeHeading.test(text || '');
}

export function isQqGrowthWake(text) {
  return wakeScope(text) !== null;
}

export function isQqNativeGrowthWake(text, requestId) {
  const envelope = wakeScope(text);
  if (typeof requestId !== 'string' || !requestId || !envelope || !qqWakeId(text)) return false;
  try { return JSON.parse(envelope.scope).nativeRequestId === requestId; }
  catch { return false; }
}

// The admission receipt separately authenticates the whole wake and scene.
export function isCurrentQqNativeWakeRole(text, key, role) {
  if (typeof text !== 'string' || !role?.dir || typeof role.id !== 'string' || !role.id || !sceneKey.test(key)) return false;
  const envelope = wakeScope(text);
  if (!envelope) return false;
  try {
    const issued = JSON.parse(envelope.scope);
    return issued.key === key && issued.id === role.id && Number(issued.epoch) === Number(role.epoch) &&
      issued.base === qqGrowthPersonaFingerprint(role);
  } catch { return false; }
}

export function stripVerifiedQqWakeViews(text, modelText, {dir,sid}) {
  const addresses = modelText.includes('"addressAs":') || modelText.includes('"nicknameNote":');
  const bili = legacyBiliRecall.test(modelText);
  if (!dir || !sid || (!addresses && !bili)) return modelText;
  const envelope = wakeScope(text);
  if (!envelope) return modelText;
  try {
    const scope = JSON.parse(envelope.scope);
    if (!sceneKey.test(scope.key) || !isAuthenticatedQqWake(dir,scope.key,text,sid)) return modelText;
    const clean = bili ? modelText.replace(legacyBiliRecall, '$1') : modelText;
    return addresses && scope.memory === true && scope.key.startsWith('group:') ? stripQqWakePacketAddresses(clean) : clean;
  } catch { /* No verified bridge packet to project. */ }
  return modelText;
}

export function stripVerifiedQqPurposeBody(text, modelText, {dir,sid}={}) {
  // Old bridge-generated purpose bodies always ended the formatted wake, after its static
  // session instructions. A quoted heading in a chat packet does not match this format.
  const start = /(?:^|\n)【主动找主人 · 目的回合】\r?\n现在是 \d{4}-\d{2}-\d{2} /u.exec(modelText);
  if (!start || !dir || !sid || !modelText.includes('\n【现在做】',start.index) ||
      !modelText.includes('写【目的】无、【状态】跳过，然后结束回合。',start.index)) return modelText;
  try {
    const envelope = wakeScope(text);
    const key = envelope && JSON.parse(envelope.scope).key;
    if (!/^private:\d{1,20}$/u.test(key) || !isAuthenticatedQqWake(dir,key,text,sid)) return modelText;
    return modelText.slice(0,start.index).trimEnd() || '【QQ主动搭话记录】';
  } catch { return modelText; }
}

export function stripVerifiedQqSlangBody(text,modelText,{dir,sid}={}) {
  if (!dir || !sid || !modelText.includes(slangHeading) || !isQqWakeText(text)) return modelText;
  try {
    const indexed=readQqSessionContext(stripWakeSeal(text));
    const envelope=wakeScope(text);
    const key=(envelope && JSON.parse(envelope.scope).key) || indexed?.key || /^【本轮】((?:private|group):\d+) ·/u.exec(text)?.[1];
    if (!sceneKey.test(key) || !isAuthenticatedQqWake(dir,key,text,sid)) return modelText;
    const terms=indexed?.values.terms;
    if (terms?.includes(slangHeading) && modelText.includes(terms) && modelText.indexOf(terms)===modelText.lastIndexOf(terms)) {
      return modelText.replace(terms,'');
    }
    return modelText.replace(legacySlang,'$1');
  } catch { return modelText; }
}

export function isQqSlangWake(text) {
  const envelope=wakeScope(text);
  try { return Boolean(envelope && Array.isArray(JSON.parse(envelope.scope).terms)); }
  catch { return false; }
}

export function currentQqSlangForRequest(text,{dir,sid,readRole}) {
  const envelope=wakeScope(text);
  if (!dir || !sid || !envelope) return '';
  try {
    const scope=JSON.parse(envelope.scope);
    const terms=qqSlangTermIds(scope.terms);
    if (!terms?.length || !sceneKey.test(scope.key)) return '';
    const wake=resolveQqWake(dir,scope.key,text,sid);
    if (!wake || wake.paused) return '';
    const qqConfig=readOptionalJson(path.resolve(dir,'..','config.json'));
    if (qqConfig.slang?.enabled===false || qqConfig.socialV2?.enabled===false ||
        readOptionalJson(path.join(dir,'turn-triggers.json')).mode!=='reserved2') return '';
    const role=readRole({fresh:true});
    if (!role?.dir || role.id!==scope.id || Number(role.epoch)!==Number(scope.epoch) || qqGrowthPersonaFingerprint(role)!==scope.base) return '';
    return renderLiveQqSlang({dir,role,key:scope.key,terms}).replaceAll(wake.token,'********');
  } catch { return ''; }
}

export function currentQqGrowthForRequest(text, { dir, sid, readRole, native = false, nativeExpression = false }) {
  const envelope = wakeScope(text);
  if (!dir || !sid || !envelope) return null;
  try {
    const scope = JSON.parse(envelope.scope);
    if (!sceneKey.test(scope.key)) return null;
    const wake = resolveQqWake(dir, scope.key, text, sid);
    if (!wake || wake.paused) return null;
    const qqConfig = readOptionalJson(path.resolve(dir,'..','config.json'));
    if (qqConfig.socialV2?.enabled === false) return null;
    const role = readRole();
    if (!role?.dir || role.id !== scope.id || Number(role.epoch) !== Number(scope.epoch) || qqGrowthPersonaFingerprint(role) !== scope.base) return null;
    const roleConfig = readOptionalJson(path.resolve(role.dir,'..','..','config.json'));
    if (!memoryCardEnabled(roleConfig)) return null;
    const memory = path.join(role.dir, 'memory');
    const learning = qqConfig.socialV2?.interactionLearning;
    const allowExpression = learning?.enabled !== false && (native
      ? nativeExpression && learning?.expressionTrials === true
      : learning?.expressionTrials !== false);
    const expression = allowExpression ? scope.expression : null;
    const approved = growthBlock(memory, scope.key, { ...expression, role, observationPeer:scope.observationPeer });
    const selected = expression ? selectExpressionTrial(memory, role, { scene:scope.key, ...expression }) : null;
    const trial = expression?.trial && selected?.phase === 'trial' ? selected.text : '';
    const applied = selected?.phase === 'applied' && approved.split('\n').includes('· ' + selected.rule);
    const previouslyVisible = growthLine.test(stripWakeSeal(text));
    const correction = !native && scope.correction && correctionEnabled(dir, scope, sid)
      ? formatQqFactCorrection(memory, role, { scene:scope.key, ...scope.correction }) : '';
    let turnMemory = '';
    if (scope.memory === true && envelope.query) {
      try {
        const state = readOptionalJson(path.join(dir,'turn-triggers.json'));
        if (state.mode === 'reserved2') {
          const owner = /^private:(\d+)$/u.exec(state.ownerKey)?.[1] || '';
          const input = JSON.parse(envelope.query);
          let group;
          if (scope.key.startsWith('group:')) {
            const admin = adminFromQqConfig(qqConfig);
            const ownerAddress = !admin.displayName && admin.qq === owner && String(roleConfig.admin?.qq) === owner && roleConfig.admin?.displayName
              ? adminDisplayName({...admin,displayName:roleConfig.admin.displayName}) : adminDisplayName(admin);
            const members = Object.hasOwn(input,'members')
              ? new Set(Array.isArray(input.members) && input.members.length<=150
                ? input.members.filter(id=>typeof id==='string' && /^\d{1,20}$/u.test(id)) : [])
              : qqGroupMemberIdsInWake(text);
            group = {members,ownerAddress};
          }
          const biliEnabled = qqConfig.biliBridge?.enabled && qqConfig.biliBridge.memory?.enabled !== false;
          turnMemory = projectQqTurnMemory(role.dir,scope.key,owner,input,group,biliEnabled);
        }
      } catch { /* Missing or malformed query scope contributes no derived memory. */ }
    }
    return { text:[native || approved || trial || previouslyVisible ? formatQqGrowthContext(approved, trial) : '', correction, turnMemory].filter(Boolean).join('\n'),
      receipt:trial || applied ? { key:scope.key, sid, wakeId:wake.wakeId, base:scope.base, version:selected.version } : null };
  } catch { return null; }
}

function projectionReceipt(dir, key) {
  return path.join(dir, 'qq-growth-projections', digest(key) + '.json');
}

// This receipt is only evidence that an actual provider response saw the trial.
// Approval and delivery remain in the existing growth library. One slot per scene.
export function rememberQqGrowthProjection(dir, receipt) {
  if (!dir || !receipt) return;
  const file = projectionReceipt(dir, receipt.key);
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.mkdirSync(path.dirname(file), { recursive:true });
    const {sid,wakeId,base,version,replyId} = receipt;
    fs.writeFileSync(temp, JSON.stringify({ sid,wakeId,base,version,replyId }), { flag:'wx', mode:0o600 });
    fs.renameSync(temp, file);
  } catch { try { fs.unlinkSync(temp); } catch {} }
}

export function hasQqGrowthProjection(dir, key, sid, wakeId, role, version, replyId) {
  if (!wakeId || typeof version !== 'string' || !/^[0-9a-f]{64}$/u.test(version)) return false;
  try {
    const receipt = JSON.parse(fs.readFileSync(projectionReceipt(dir, key),'utf8'));
    return receipt.sid === sid && receipt.wakeId === wakeId && receipt.base === qqGrowthPersonaFingerprint(role) &&
      receipt.version === version && receipt.replyId === replyId;
  } catch { return false; }
}
