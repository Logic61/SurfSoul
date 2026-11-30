import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { atomicWrite } from './life-settings/file-store.js';

const requireBuiltin = createRequire(import.meta.url);

function stateError(code, message, cause) {
  return Object.assign(new Error(message, { cause }), { code });
}

function decodeSnapshot(file, raw) {
  let state;
  try { state = JSON.parse(raw.replace(/^\uFEFF/u, '')); }
  catch (error) { throw stateError('PURPOSE_STATE_INVALID', '主动搭话状态无法读取，保留原文件', error); }
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    throw stateError('PURPOSE_STATE_INVALID', '主动搭话状态应为 JSON 对象，保留原文件');
  }
  const attempt = state.purposeAttempt ?? null;
  if (attempt !== null && (
    state.lastOutcome !== 'pending' || typeof attempt.id !== 'string' || !attempt.id ||
    !Number.isSafeInteger(attempt.pid) || attempt.pid <= 0 || !Number.isFinite(attempt.at)
  )) throw stateError('PURPOSE_STATE_INVALID', '主动搭话认领记录无效，保留原文件');
  delete state.purposeAttempt;
  delete state.purposeRevision;
  const revision = createHash('sha256').update(raw).digest('hex');
  return { file, revision, state, attempt };
}

export function readPurposeStateSnapshot(file) {
  file = path.resolve(file);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { file, revision: null, state: null, attempt: null };
    throw error;
  }
  return decodeSnapshot(file, raw);
}

export function readPurposeOwnerMessages(dir, key) {
  try {
    const raw = fs.readFileSync(path.join(dir,'social-v2.json'),'utf8');
    return JSON.parse(raw.replace(/^\uFEFF/u,'')).conversations?.[key]?.recentMessages ?? [];
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

export function createPurposeAttempt() {
  return { id: randomUUID(), pid: process.pid, at: Date.now() };
}

export function isPurposeAttemptActive({ attempt } = {}) {
  if (!attempt) return false;
  try {
    process.kill(attempt.pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

// SQLite 只提供跨进程锁。数据仍在现有 JSON 中，进程退出时 OS 释放锁。
// 模型与平台 I/O 在锁外，认领记录区分进行中的 pending 和已中断的 pending。
export function writePurposeStateSnapshot(
  snapshot, state, { attempt = state.lastOutcome === 'pending' ? snapshot.attempt : null } = {},
) {
  const { file, revision } = snapshot;
  let DatabaseSync;
  try { ({ DatabaseSync } = requireBuiltin('node:sqlite')); }
  catch (error) {
    throw stateError('PURPOSE_LOCK_UNAVAILABLE', '当前宿主不支持内置 SQLite，无法安全保存主动搭话状态', error);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(`${file}.write-lock.sqlite`);
  try {
    db.exec('BEGIN IMMEDIATE');
    const current = readPurposeStateSnapshot(file);
    if (current.revision !== revision) {
      throw stateError('PURPOSE_STATE_CONFLICT', '主动搭话状态已经更新，请从新状态重试');
    }
    const data = { ...state, purposeRevision: randomUUID(), ...(attempt ? { purposeAttempt: attempt } : {}) };
    const next = decodeSnapshot(file, JSON.stringify(data, null, 2) + '\n');
    atomicWrite(file, data);
    return next;
  } catch (error) {
    if (error.errcode === 5 || error.errcode === 6) {
      throw stateError('PURPOSE_STATE_BUSY', '主动搭话状态正在写入', error);
    }
    throw error;
  } finally {
    // 事务没有改 SQLite 数据。释放锁失败不改写 JSON 已提交的结果。
    try { if (db.isTransaction !== false) db.exec('ROLLBACK'); } catch {}
    try { db.close(); } catch {}
  }
}
