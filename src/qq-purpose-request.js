import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { legacyMemoryPaths } from './character-persona.js';
import { createMemorySourceAccess } from './memory-source-policy.js';
import { findPurposeGoalRefusal, purposeSourceRefs, purposeSourcesAllowed } from './purpose-engine.js';
import { stripNamedQqContext } from './qq-session-context.js';
import { isPurposeAttemptActive, readPurposeOwnerMessages, readPurposeStateSnapshot } from './purpose-state-store.js';
import { resolveQqWake, stripWakeSeal } from './qq-wake-checkpoint.js';

export const QQ_PURPOSE_CONTEXT_NAME = 'surfcore:qq-purpose';
const maxAgeMs = 20 * 60_000;
const maxPurposeChars = 30_000;
const idPattern = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/u;
const stubPrefix = '【本轮】QQ 主动搭话请求\n【本回合授权】这一轮没有主人消息触发，授权限已配置的主动私聊。\n【QQ主动任务 v1】';
const stubFields = /^([a-f\d-]{36})\.([a-f\d]{64})$/u;
const inertText = '【QQ主动搭话记录】当前回合的有效任务以宿主单独提供的内容为准。';
const digest = input => createHash('sha256').update(input).digest('hex');

function roleIdentity(role) {
  if (!role) return ['',0,''];
  if (!role.id || !Number.isSafeInteger(Number(role.epoch)) || Number(role.epoch) < 1 || !role.dir) return null;
  return [role.id,Number(role.epoch),digest(fs.readFileSync(path.join(role.dir,'persona.md')))];
}

function stamp(record) {
  return digest(JSON.stringify([1,record.requestId,record.runId,record.key,record.sid,record.role,
    record.at,record.sourceRefs,record.text,record.allowDisabled === true,...(record.goalId ? [record.goalId] : [])]));
}

export function createQqPurposeDispatch({role,key,sid,requestId,runId,sourceRefs,text,goalId,allowDisabled=false,now=Date.now()}) {
  if (!/^private:\d{1,20}$/u.test(key) || typeof sid !== 'string' || !sid ||
      !idPattern.test(requestId) || !idPattern.test(runId) || typeof text !== 'string' ||
      !text.trim() || text.length > maxPurposeChars || !Number.isSafeInteger(now) || now <= 0) return null;
  try {
    const identity = roleIdentity(role);
    if (!identity) return null;
    return {requestId,runId,key,sid,role:identity,at:now,sourceRefs:purposeSourceRefs(sourceRefs),text,
      ...(goalId ? {goalId} : {}),
      ...(allowDisabled === true ? {allowDisabled:true} : {})};
  } catch { return null; }
}

export function qqPurposeWakeText(record) {
  return stubPrefix + record.requestId + '.' + stamp(record);
}

function purposeStub(text) {
  if (typeof text !== 'string' || !text.startsWith(stubPrefix)) return null;
  const fields = stubFields.exec(stripWakeSeal(text).slice(stubPrefix.length));
  return fields && idPattern.test(fields[1]) ? fields : null;
}

export function isQqPurposeWake(text, requestId) {
  const fields = purposeStub(text);
  return !!fields && (requestId === undefined || requestId === fields[1]);
}

export function stripQqPurposeWake(text) {
  return isQqPurposeWake(text) ? inertText : text;
}

let recentSourceReader;
function sourceAccess(file) {
  if (recentSourceReader?.file !== file) {
    recentSourceReader = {file,read:createMemorySourceAccess(file,{ownerAudience:true})};
  }
  return recentSourceReader.read();
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/u,''));
}

function privateIds(values) {
  return Array.isArray(values) ? values.map(value=>String(value).trim()).filter(value=>/^\d+$/u.test(value)) : [];
}

export function readQqPurposeForRequest(text, {dir,sid,requestId,readRole,credentialAlias,now=Date.now()}={}) {
  const fields = purposeStub(text);
  if (!fields || !dir || !sid || requestId !== fields[1] || typeof readRole !== 'function') return null;
  try {
    const config = readJson(path.resolve(dir,'..','config.json'));
    const configuredOwner = String(config.ownerQQ ?? '').trim();
    const defaultOwner = /^\d+$/u.test(configuredOwner) ? Number(configuredOwner) : 0;
    const owner = String(config.purpose?.ownerUin ?? '').replace(/[^\d]/gu,'').slice(0,12) ||
      (Number.isSafeInteger(defaultOwner) && defaultOwner > 0 ? String(defaultOwner).slice(0,12) : '');
    if (!owner || config.socialV2?.enabled === false) return null;
    const key = 'private:' + owner;
    const recipient = String(Number(owner));
    const denied = privateIds(config.deny?.private ?? config.deny?.privates);
    const allowed = privateIds(config.allow?.private ?? config.allow?.privates);
    if (denied.includes(recipient) || (allowed.length ? !allowed.includes(recipient) : config.allowAllWhenEmpty !== true)) return null;
    const turns = readJson(path.join(dir,'turn-triggers.json'));
    if (turns.mode !== 'reserved2' || turns.sessions?.[sid]?.key !== key) return null;
    const wake = resolveQqWake(dir,key,text,sid);
    if (!wake || wake.paused) return null;
    const role = readRole({fresh:true});
    const identity = roleIdentity(role);
    if (!identity) return null;
    const { attempt, state } = readPurposeStateSnapshot(path.join(role?.dir ?? dir,'purpose-outreach.json'));
    const record = attempt?.dispatch;
    if (!record || record.sid !== sid || record.key !== key || record.requestId !== requestId ||
        record.runId !== attempt.id || stamp(record) !== fields[2] || JSON.stringify(record.role) !== JSON.stringify(identity) ||
        record.at < attempt.at || record.at > now || now - attempt.at > maxAgeMs || !isPurposeAttemptActive({attempt}) ||
        (config.purpose?.enabled === false && record.allowDisabled !== true) ||
        typeof record.text !== 'string' || !record.text || record.text.length > maxPurposeChars ||
        !Array.isArray(record.sourceRefs)) return null;
    if (record.sourceRefs.length || record.goalId) {
      const memoryFile = role ? path.join(role.dir,'memory','memory-card.json') : legacyMemoryPaths().json;
      const unifiedFile = role ? path.resolve(role.dir,'..','..','config.json')
        : path.resolve(path.dirname(memoryFile),'..','config.json');
      let unified = {};
      try { unified = readJson(unifiedFile); } catch (error) { if (error.code !== 'ENOENT') return null; }
      const access = {
        ...sourceAccess(memoryFile),ownerKey:key,memoryEnabled:unified?.memoryCard?.enabled !== false,
        biliEnabled:config.biliBridge?.enabled !== false && config.biliBridge?.memory?.enabled !== false,
      };
      if (!purposeSourcesAllowed(record.sourceRefs,access)) return null;
      if (record.goalId && findPurposeGoalRefusal({state,goalId:record.goalId,ownerKey:key,
        recentMessages:readPurposeOwnerMessages(dir,key),access,now,
        deliveryReceipts:Array.isArray(attempt.deliveryReceipts) ? attempt.deliveryReceipts : [],
        sourceRefs:record.sourceRefs})) return null;
    }
    if (JSON.stringify(roleIdentity(readRole({fresh:true}))) !== JSON.stringify(identity)) return null;
    const alias = credentialAlias?.(wake.token);
    const safeAlias = typeof alias === 'string' && /^QQ_SESSION_TOKEN_\d+$/u.test(alias) ? alias : '';
    return {text:record.text.replaceAll(wake.token,safeAlias || '********'),
      ...(safeAlias ? {credentialAlias:safeAlias} : {})};
  } catch { return null; }
}

/** Remove our own contribution from model replay or summary input. No journal mutation here. */
export function stripQqPurposeProjection(message) {
  return stripNamedQqContext(message,QQ_PURPOSE_CONTEXT_NAME);
}
