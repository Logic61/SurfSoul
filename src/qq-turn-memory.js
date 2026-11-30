import fs from 'node:fs';
import path from 'node:path';
import { createConversationMemory } from './conversation-memory.js';
import { createBiliMemory } from './bili-memory.js';
import { createEpisodeRecall } from './episode-recall.js';
import { resolveMemoryCardPaths } from './memory-card.js';
import { createMemorySourceAccess } from './memory-source-policy.js';
import { filterStyleNotesForScene } from './scene-scope.js';

const queryLimit = 3000;
const nearbyLimit = 600;
const unavailableEpisode = new Set(['no-readable-evidence','no-match','no-topic']);

export function qqTurnMemoryInput(messages, query) {
  const incoming = messages.filter(message => message && !message.isSelf);
  const latest = incoming.at(-1);
  return {
    query:String(query ?? latest?.plain ?? latest?.text ?? '').slice(0,queryLimit),
    nearby:incoming.slice(-3).map(message => String(message.text ?? '').slice(0,nearbyLimit)),
  };
}

export function formatQqConversationView({ notes, lines }) {
  return [notes.length ? '【说话习惯】\n' + notes.join('\n') : '',
    lines.length ? '【当前约定与待续话题】\n' + lines.join('\n') : ''].filter(Boolean).join('\n');
}

export function formatQqEpisodeRecall(recall) {
  return recall?.text || (recall?.explicit && unavailableEpisode.has(recall.reason)
    ? '【回忆依据】这里没找到相关片段。想核实可以用 qq_recall，仍没有把握就直说记不清。' : '');
}

let activeReader;
function readerFor(roleDir) {
  if (activeReader?.roleDir !== roleDir) {
    const paths = resolveMemoryCardPaths(path.join(roleDir,'memory'));
    const sourceAccess = createMemorySourceAccess(paths.json);
    activeReader = { roleDir, cardFile:paths.json, conversation:createConversationMemory(paths.dir,{externalWriter:true,sourceAccess}),
      recall:createEpisodeRecall(paths), sourceAccess, notes:[], noteRevision:'' };
  }
  return activeReader;
}

function scopedNotes(reader, key) {
  try {
    const file = path.join(reader.roleDir,'style-notes.md');
    const stat = fs.statSync(file,{bigint:true});
    const revision = `${stat.ino}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}`;
    if (revision !== reader.noteRevision) {
      reader.notes = fs.readFileSync(file,'utf8').split(/\r?\n/u).map(line=>line.trim())
        .filter(line=>line.startsWith('- ') && line.length>2);
      reader.noteRevision = revision;
    }
    return filterStyleNotesForScene(reader.notes,key,{max:30});
  } catch { return []; }
}

export function projectQqTurnMemory(roleDir, key, owner, input, group, biliEnabled = false) {
  if (typeof input?.query !== 'string' || input.query.length>queryLimit || !Array.isArray(input.nearby) ||
      input.nearby.length>3 || input.nearby.some(text=>typeof text!=='string' || text.length>nearbyLimit)) return '';
  const reader = readerFor(roleDir);
  const access = reader.sourceAccess();
  if (!access.available) return '';
  const {query,nearby} = input;
  let agreements = '';
  try {
    agreements = formatQqConversationView(reader.conversation.view(key,owner,query,scopedNotes(reader,key)));
  } catch { /* A broken agreement file must not suppress readable episode evidence. */ }
  const episode = formatQqEpisodeRecall(reader.recall.inspect(key,query,nearby.map(text=>({text}))));
  let biliRecall = '';
  if (biliEnabled && typeof input.biliQuery === 'string' && input.biliQuery.length > 1 && input.biliQuery.length <= queryLimit) {
    reader.bili ??= createBiliMemory({stateDir:path.join(roleDir,'bili'),memoryCardFile:reader.cardFile});
    biliRecall = reader.bili.recallBlock(input.biliQuery).trim();
  }
  const groupAddresses = [];
  if (group?.members.size) {
    const contacts = reader.conversation.members(key,group.members);
    for (const userId of [...group.members].sort()) {
      const contact = contacts.get(userId) ?? (userId === owner && group.ownerAddress ? {names:[group.ownerAddress]} : null);
      if (contact) groupAddresses.push({userId,addressAs:contact.names,...(contact.note ? {nicknameNote:contact.note} : {})});
    }
  }
  if (reader.sourceAccess().physicalRevision !== access.physicalRevision) return '';
  if (!agreements && !episode && !biliRecall && !groupAddresses.length) return '';
  return '【本轮会话记忆】以本轮查证到的称呼、约定和回忆为准。' + JSON.stringify({
    ...(agreements ? {约定:agreements} : {}), ...(episode ? {回忆:episode} : {}),
    ...(biliRecall ? {B站回忆:biliRecall} : {}),
    ...(groupAddresses.length ? {群内称呼:groupAddresses} : {}),
  });
}

export function stripQqTurnMemoryView(text) {
  return text.split('\n').filter(line=>!line.startsWith('【本轮会话记忆】')).join('\n');
}
