import fs from 'node:fs';
import { findEffectiveMemorySources } from './memory-source-index.js';
import { addMemoryUses } from './role-growth.js';
import { evidenceScene } from './memory-timeline.js';
import { memoryReplyForPrompt } from './memory-source-policy.js';

export function evidenceVisible(row,scene) {
  return Boolean(scene && evidenceScene(row) === scene);
}

export function growthEvidence(paths,refs,scene) {
  const bySource = findEffectiveMemorySources(paths,refs);
  return refs.map(id=>bySource.get(id)).filter(row=>evidenceVisible(row,scene));
}

export function recallTurn(session,record) {
  if (!session || !record?.trigger || !record.updatedAt) return '';
  return JSON.stringify([session,record.updatedAt,record.trigger.messageId || record.trigger.seq || null]);
}

export function createMemoryUseTracker(paths) {
  const offers = new Map();
  let stamp='', card=[];
  function offer(scene,turn,rows) {
    if (!turn || !rows.length) return;
    const key = scene+'|'+turn;
    const held = offers.get(key) || new Map();
    const sources=[];
    for (const row of rows) {
      const source = row.sourceId || row.id;
      if (!source || !evidenceVisible(row,scene) || !row.text) continue;
      const phrase = String(row.text).replace(/\s+/gu,'').slice(0,36);
      if (phrase.length >= 10) held.set(source, phrase);
      sources.push(source);
    }
    addMemoryUses(paths.dir,sources,{scene,turn,kind:'retrieved'});
    offers.set(key,held);
    if (offers.size > 128) offers.delete(offers.keys().next().value);
  }
  function accepted(scene,turn,text) {
    if (!turn || !text) return;
    const lines = text.split(/\r?\n/u);
    const cardText = lines.filter(line => /^- (?:\d{4}-\d\d-\d\d|\?{4}-\?\?-\?\?) \[/u.test(line)).join('\n');
    const excerptLines = lines.filter(line => line.startsWith('{"记录者或说话人":'));
    if (!cardText && !excerptLines.length) return;
    const stat = fs.statSync(paths.json,{throwIfNoEntry:false});
    if (!stat) return;
    const key = [stat.ino,stat.ctimeMs,stat.size].join('/');
    if (key !== stamp) {
      card = JSON.parse(fs.readFileSync(paths.json,'utf8')).records;
      stamp = key;
    }
    const rows = card.filter(r => r.sourceId && evidenceVisible(r,scene) && r.text?.length >= 10 &&
      cardText.includes(r.text.slice(0,36)));
    for (const line of excerptLines) {
      let excerpt;
      try { excerpt=JSON.parse(line); } catch { continue; }
      if (typeof excerpt.来源 !== 'string' || typeof excerpt.内容 !== 'string' || excerpt.内容.length < 10) continue;
      const source=growthEvidence(paths,[excerpt.来源],scene)[0];
      const prefix=excerpt.内容.slice(0,36);
      if (source && [source.text,memoryReplyForPrompt(source)].some(body => typeof body === 'string' && body.includes(prefix))) rows.push({...source,text:excerpt.内容});
    }
    if (rows.length) offer(scene,turn,rows);
  }
  function sent(scene,turn,text) {
    if (!turn || !text) return;
    const held = offers.get(scene+'|'+turn);
    if (!held) return;
    const output=String(text).replace(/\s+/gu,'');
    const duplicates=new Set(), known=new Set();
    for (const phrase of held.values()) {
      if (known.has(phrase)) duplicates.add(phrase);
      known.add(phrase);
    }
    const quoted = [...held].filter(([,phrase]) => !duplicates.has(phrase) && output.includes(phrase)).map(([source])=>source);
    addMemoryUses(paths.dir,quoted,{scene,turn,kind:'quoted'});
  }
  return {offer,accepted,sent};
}
