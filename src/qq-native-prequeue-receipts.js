import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isQqNativeGrowthWake } from './qq-growth-wake.js';
import { isAuthenticatedQqWake, qqWakeId } from './qq-wake-checkpoint.js';

const marker = '\n【QQ原生入箱 v1】';
const growthScope = '\n【QQ成长范围 v1】';
const credential = /^(?:[a-f0-9]{32}|[a-f0-9]{48})$/u;
const credentialLine = /(?:^|\n)【(?:(?:当前)?会话令牌(?:更新)?|生活参数工具令牌)】/u;
const scene = /^(?:group|private):\d{1,20}$/u;
const lifetimeMs = 24 * 60 * 60 * 1000;
const maxReceipts = 4096;
const digest = value => createHash('sha256').update(value).digest('hex');

export function markQqNativePrequeue(text) {
  const index = text.lastIndexOf(growthScope);
  return index < 0 ? text + marker : text.slice(0, index) + marker + text.slice(index);
}

export function isQqNativePrequeue(text) {
  if (typeof text !== 'string') return false;
  const index = text.lastIndexOf(growthScope);
  return index >= marker.length && text.slice(index - marker.length, index) === marker;
}

export function stripQqNativePrequeueMarker(text) {
  const index = text.lastIndexOf(marker);
  if (index < 0) return text;
  const end = index + marker.length;
  return end === text.length || text.startsWith(growthScope, end) ? text.slice(0, index) + text.slice(end) : text;
}

function read(file, optional = false) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/u, '')); }
  catch (error) { if (optional && error.code === 'ENOENT') return undefined; throw error; }
}

function verifyCurrent({ stateDir, sessionId, requestId, content }, allowPaused = false) {
  if (typeof stateDir !== 'string' || typeof sessionId !== 'string' || !sessionId || sessionId.length > 256 ||
      typeof requestId !== 'string' || !requestId || requestId.length > 256 || typeof content !== 'string' ||
      content.length > 1_000_000 || !isQqNativePrequeue(content) || credentialLine.test(content) ||
      !isQqNativeGrowthWake(content, requestId)) return null;
  const config = read(path.resolve(stateDir, '..', 'config.json'));
  if (!config || typeof config !== 'object' || config.socialV2?.enabled === false) return null;
  const turns = read(path.join(stateDir, 'turn-triggers.json'), true);
  const mode = turns?.mode || read(path.join(stateDir, 'mode.json'), true)?.mode;
  if (mode !== 'reserved2') return null;
  const sessionsFile = path.join(stateDir, 'sessions.json');
  const scenes = () => Object.entries(read(sessionsFile).sessions)
    .filter(([key, id]) => scene.test(key) && id === sessionId).map(([key]) => key);
  const keys = scenes();
  if (keys.length !== 1) return null;
  const key = keys[0];
  const currentToken = () => {
    const social = read(path.join(stateDir, 'social-v2.json'));
    return social.paused === true && !allowPaused ? null : social.conversations?.[key]?.agentToken;
  };
  const token = currentToken();
  if (typeof token !== 'string' || !credential.test(token) || content.toLowerCase().includes(token) ||
      !isAuthenticatedQqWake(stateDir, key, content, sessionId) || currentToken() !== token) return null;
  const confirmedKeys = scenes();
  if (confirmedKeys.length !== 1 || confirmedKeys[0] !== key) return null;
  const store = path.join(stateDir, 'qq-native-prequeue');
  const file = path.join(store, digest(JSON.stringify([sessionId, requestId])) + '.json');
  const record = turns?.sessions?.[sessionId];
  const wakeId = qqWakeId(content);
  const issued = record?.key === key && Array.isArray(record.nativeToolAdmissions) &&
    record.nativeToolAdmissions.some(entry => entry?.requestId === requestId && entry?.wakeId === wakeId);
  const proof = created => createHmac('sha256', token)
    .update(JSON.stringify([1, sessionId, requestId, key, digest(content), created])).digest();
  return { key, token, store, file, issued, proof };
}

function validReceipt(binding, previous) {
  return previous?.version === 1 && Number.isSafeInteger(previous.created) && previous.created <= Date.now() &&
    previous.created + lifetimeMs > Date.now() && typeof previous.proof === 'string' && /^[a-f0-9]{64}$/u.test(previous.proof) &&
    timingSafeEqual(Buffer.from(previous.proof, 'hex'), binding.proof(previous.created));
}

export function verifyQqNativePrequeueOffer(options) {
  try {
    const binding = verifyCurrent(options);
    if (!binding) return null;
    const previous = read(binding.file, true);
    if (previous !== undefined) return validReceipt(binding, previous) ? { key: binding.key, previouslyRecorded: true } : null;
    return binding.issued ? { key: binding.key, previouslyRecorded: false } : null;
  } catch { return null; }
}

function hasReceiptSpace(store) {
  const filenames = () => fs.readdirSync(store).filter(name => /^[a-f0-9]{64}\.json$/u.test(name));
  const files = filenames();
  if (files.length < maxReceipts) return true;
  for (const name of files) {
    const file = path.join(store, name);
    try {
      const previous = read(file, true);
      if (Number.isSafeInteger(previous?.created) && previous.created + lifetimeMs <= Date.now()) fs.unlinkSync(file);
    } catch { /* A malformed receipt does not make room for another request. */ }
  }
  return filenames().length < maxReceipts;
}

export function recordQqNativePrequeueReceipt(options) {
  try {
    const binding = verifyCurrent(options);
    if (!binding) return null;
    const previous = read(binding.file, true);
    if (previous !== undefined) return validReceipt(binding, previous) ? { key: binding.key } : null;
    if (!binding.issued) return null;
    fs.mkdirSync(binding.store, { recursive: true });
    if (!hasReceiptSpace(binding.store)) return null;
    const temp = path.join(binding.store, `.${randomUUID()}.tmp`);
    const created = Date.now();
    try {
      fs.writeFileSync(temp, JSON.stringify({ version: 1, created, proof: binding.proof(created).toString('hex') }),
        { flag: 'wx', mode: 0o600, flush: true });
      // Publish a complete record without replacing another offer for this request.
      fs.linkSync(temp, binding.file);
      return { key: binding.key };
    } catch (error) {
      if (error.code !== 'EEXIST') return null;
      return validReceipt(binding, read(binding.file, true)) ? { key: binding.key } : null;
    } finally {
      try { fs.unlinkSync(temp); } catch { /* No reservation remains in memory. */ }
    }
  } catch { return null; }
}

export function readQqNativePrequeueReceipt(options) {
  try {
    const binding = verifyCurrent(options);
    return binding && validReceipt(binding, read(binding.file, true)) ? { key: binding.key, token: binding.token } : null;
  } catch { return null; }
}

export function readQqNativePrequeueParkingProof(options) {
  try {
    const binding = verifyCurrent(options,true);
    return binding && validReceipt(binding,read(binding.file,true)) ? {key:binding.key} : null;
  } catch { return null; }
}
