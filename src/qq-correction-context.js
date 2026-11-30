import fs from 'node:fs';
import path from 'node:path';
import { cloudMemoryText, resolveMemoryCardPaths } from './memory-card.js';
import { createMemorySourceAccess, hasRestrictedMemorySource } from './memory-source-policy.js';
import { findQqFactCorrection, matchQqFactCorrection, qqFactSourceHash } from './qq-correction-store.js';

const MAX_SOURCE_BYTES = 2 * 1024 * 1024;
let currentSourceAccess;

function readRecentSource(file, { feedbackId, peer, scene, sourceId, sourceHash }, archived) {
  let fd;
  try { fd = fs.openSync(file, 'r'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  try {
    const end = fs.fstatSync(fd).size;
    const start = Math.max(0, end - MAX_SOURCE_BYTES);
    const buffer = Buffer.alloc(end - start);
    const count = fs.readSync(fd, buffer, 0, buffer.length, start);
    const lines = buffer.toString('utf8', 0, count).split('\n');
    // An active inbox can end in a partially appended line.
    lines.pop();
    const needle = `"messageId":${JSON.stringify(feedbackId)}`;
    for (let i = lines.length - 1; i >= Number(start > 0); i--) {
      if (!lines[i].includes(needle)) continue;
      let row;
      try { row = JSON.parse(lines[i]); } catch { continue; }
      if (row.messageId !== feedbackId || row.platform !== 'qq') continue;
      if (archived ? row.id !== sourceId || row.key !== scene : row.conversationKey !== scene) continue;
      if (String(row.senderId) !== peer || row.isSelf === true || (archived && row.role !== 'human')) continue;
      if (!archived && (typeof row.text !== 'string' || qqFactSourceHash(row.text) !== sourceHash)) continue;
      return row;
    }
    return null;
  } finally { fs.closeSync(fd); }
}

function inboxSource(paths, selector) {
  const stem = path.basename(paths.inbox) + '.queued-';
  const recent = fs.readdirSync(paths.dir)
    .filter(file => file.startsWith(stem) && /^\d+-\d+-[a-f\d-]{36}$/u.test(file.slice(stem.length)))
    .sort().slice(-2).reverse();
  for (const file of [paths.inbox, ...recent.map(name => path.join(paths.dir, name))]) {
    const row = readRecentSource(file, selector, false);
    if (row) return row;
  }
  return null;
}

export function formatQqFactCorrection(memoryDir, role, selection) {
  try {
    const match = findQqFactCorrection(memoryDir, role, selection);
    if (!match) return '';
    const paths = resolveMemoryCardPaths(memoryDir);
    if (currentSourceAccess?.file !== paths.json) {
      currentSourceAccess = { file:paths.json, read:createMemorySourceAccess(paths.json) };
    }
    const access = currentSourceAccess.read();
    if (!access.available || access.refs.has(match.sourceId)) return '';
    const date = new Date(match.at);
    const month = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
    const selector = { ...match, peer:selection.peer, scene:selection.scene };
    const original = readRecentSource(path.join(paths.dir, 'events', month + '.jsonl'), selector, true)
      ?? inboxSource(paths, selector);
    if (!match.sourceHash || typeof original?.text !== 'string' || qqFactSourceHash(original.text) !== match.sourceHash) return '';
    if (hasRestrictedMemorySource(access.refs,original)) return '';
    const text = cloudMemoryText(original, 120);
    if (!text || !matchQqFactCorrection(text)) return '';
    return `【本轮引用更正】当前来信明确续接同场合同一发言人的记录。只作对方当时的更正原话。${JSON.stringify(text)}`;
  } catch { return ''; }
}
