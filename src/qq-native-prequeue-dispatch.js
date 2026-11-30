import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isLoopbackBase } from './dsh-client.js';

const route = '/dsh-surfcore/api/qq-native-prequeue';
const maxBytes = 512 * 1024;
const scene = /^(?:private|group):\d+$/u;
const requestId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const fingerprint = value => createHash('sha256').update(value).digest('hex');

export function qqNativePrequeueUrl(api) {
  if (typeof api?.resolveBase !== 'function' || typeof api.doFetch !== 'function') return null;
  try {
    const base = new URL(api.resolveBase());
    if (base.username || base.password || !['http:','https:'].includes(base.protocol) || !isLoopbackBase(base)) return null;
    return new URL(route,base);
  } catch { return null; }
}

export async function submitQqNativePrequeue(api, endpoint, pending) {
  if (!endpoint) return 'uncertain';
  try {
    const response = await api.doFetch(endpoint,{
      method:'POST', redirect:'error', signal:AbortSignal.timeout(10_000),
      headers:{'content-type':'application/json'},
      body:JSON.stringify({sessionId:pending.sessionId,requestId:pending.requestId,content:pending.content}),
    });
    if (response.status === 404) return 'unsupported';
    const result = await response.json();
    if (response.ok && result?.ok === true && result.value?.accepted === true) return 'accepted';
    if (result?.ok === false && ['unsupported','not_admitted'].includes(result.code)) return result.code;
  } catch { /* A lost response cannot distinguish success from failure. */ }
  return 'uncertain';
}

export function createQqNativePrequeueOutbox(stateDir, write) {
  function file(key) {
    return path.join(stateDir,'qq-native-prequeue-outbox',fingerprint(key)+'.json');
  }
  function valid(key, row) {
    return row?.version === 1 && row.key === key && typeof row.sessionId === 'string' && row.sessionId.length > 0 &&
      typeof row.requestId === 'string' && requestId.test(row.requestId) && typeof row.reason === 'string' &&
      typeof row.generation === 'string' && /^[0-9a-f]{64}$/u.test(row.generation) &&
      Number.isSafeInteger(row.wakeSeq) && row.wakeSeq >= 0 && Array.isArray(row.content) && row.content.length === 1 &&
      row.content[0]?.type === 'text' && typeof row.content[0].text === 'string' &&
      Buffer.byteLength(row.content[0].text) <= maxBytes;
  }
  function readRow(key) {
    if (!scene.test(key)) return null;
    try {
      const name = file(key);
      if (fs.statSync(name).size > maxBytes*2) return {invalid:true};
      const row = JSON.parse(fs.readFileSync(name,'utf8'));
      if (row?.version === 1 && row.key === key && row.settled === true) return row;
      return valid(key,row) ? row : {invalid:true};
    } catch (error) { return error.code === 'ENOENT' ? null : {invalid:true}; }
  }
  function read(key) {
    const row = readRow(key);
    return row?.settled ? null : row;
  }
  return {
    read,
    acceptedWake(key, sessionId, wakeSeq) {
      if (!Number.isSafeInteger(wakeSeq) || wakeSeq <= 0) return false;
      const row = readRow(key);
      return row?.settled === true && row.accepted === true && row.sessionId === sessionId && row.wakeSeq === wakeSeq;
    },
    stage({key,sessionId,requestId,reason,wakeSeq,content}, credential) {
      if (typeof credential !== 'string' || !credential) return null;
      const row = {version:1,key,sessionId,requestId,reason,wakeSeq,content,generation:fingerprint(credential)};
      if (!scene.test(key) || !valid(key,row) || JSON.stringify(row).includes(credential) || read(key)) return null;
      write(file(key),row);
      return row;
    },
    superseded(row, currentSessionId, credential) {
      return Boolean(currentSessionId && currentSessionId !== row.sessionId) ||
        (typeof credential === 'string' && credential.length > 0 && fingerprint(credential) !== row.generation);
    },
    invalidate(row) {
      if (read(row.key)?.requestId !== row.requestId) return false;
      const archived = path.join(stateDir,'qq-native-prequeue-outbox','retired',`${fingerprint(row.key)}.${row.requestId}.json`);
      write(archived,row);
      write(file(row.key),{version:1,key:row.key,sessionId:row.sessionId,requestId:row.requestId,wakeSeq:row.wakeSeq,
        settled:true,accepted:false,retired:true});
      return true;
    },
    settle(row, accepted = false) {
      if (read(row.key)?.requestId !== row.requestId) return false;
      write(file(row.key),{version:1,key:row.key,sessionId:row.sessionId,requestId:row.requestId,wakeSeq:row.wakeSeq,settled:true,accepted});
      return true;
    },
  };
}
