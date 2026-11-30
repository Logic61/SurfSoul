import path from 'node:path';
import { readCurrentCharacter } from '../../../src/character-persona.js';
import { qqMemoryWithdrawalSnapshot, qqWithdrawalSource } from '../../../src/qq-memory-withdrawals.js';
import { projectQqLiveMessage } from '../../../src/qq-model-view.js';
import { mapQqWakeRows } from '../../../src/qq-wake-packets.js';
import { isAuthenticatedQqWake } from '../../../src/qq-wake-checkpoint.js';
import { stripVerifiedQqPurposeBody, stripVerifiedQqSlangBody } from '../../../src/qq-growth-wake.js';
import { QQ_PURPOSE_CONTEXT_NAME } from '../../../src/qq-purpose-request.js';
import { stripNamedQqContext } from '../../../src/qq-session-context.js';
import { QQ_SLANG_CONTEXT_NAME } from '../../../src/qq-slang-context.js';
import { findQqRecallScene } from './qq-recall-receipts.js';

const turnHeader = /^【本轮】((?:group|private):[1-9]\d{0,19}) · /u;
const openingHeader = '【本会话总提示】';
const displayed = /(?:^|\n)只确认已处理的 readThroughSeq；partial 时按需补读。(?=\r?\n|$)/u;
const nearbyLabel = /(?:^|\n)【近聊窗口（背景）】(?=\r?\n|$)/u;
const wakeCopies = /(^|\n)(?:【本次唤醒】|【此刻状态】)[^\r\n]*/gu;
const namedOwner = /(^|\n)【本回合授权】主人本人（[^\r\n]*?）的消息 (-?[1-9]\d{0,19}) 是本轮授权来源[^\r\n]*/u;
const listedTools = new Set(['qq_get_unread_messages','qq_get_recent_messages','qq_get_my_recent_messages',
  'qq_wait_for_messages','qq_get_message_detail'].map(name=>`mcp__snowluma__${name}`));

function boundWake(text, stateDir, sessionId, scene, isHostUser) {
  if (!text.startsWith(openingHeader) && turnHeader.exec(text)?.[1] !== scene) return false;
  if (isAuthenticatedQqWake(stateDir,scene,text,sessionId)) return true;
  // A native DSH user node can already be the cleaned legacy copy. The host
  // binding and bridge shape let us hide rows, never authenticate actions.
  return isHostUser && (displayed.test(text) || nearbyLabel.test(text)) &&
    (turnHeader.test(text) || text.split(/\r?\n/u).some(line=>line.startsWith('【场合】') && line.includes(`（${scene}）`)));
}

export function createQqRequestWithdrawalView({stateDir,sessionId,readRole=()=>readCurrentCharacter({fresh:true})}) {
  let loaded = false;
  let scene, projectRow, withdrawn;
  function load() {
    if (loaded) return;
    loaded = true;
    if (!stateDir || !sessionId) return;
    scene = findQqRecallScene(stateDir,sessionId);
    if (!scene) return;
    let refs;
    try {
      const role = readRole();
      if (!role?.dir) return;
      refs = qqMemoryWithdrawalSnapshot(path.join(role.dir,'memory')).refs;
      if (![...refs].some(ref=>ref.startsWith(`qq:${scene}:`))) return;
    } catch { /* An unreadable receipt directory cannot confirm a message source. */ }
    withdrawn = id => {
      const ref = qqWithdrawalSource(scene,id);
      return Boolean(ref && (!refs || refs.has(ref)));
    };
    projectRow = row=>projectQqLiveMessage(row,withdrawn,true);
  }

  function wake(text, modelText = text, isHostUser = false) {
    if (typeof text !== 'string' || typeof modelText !== 'string' ||
        (!text.startsWith(openingHeader) && !turnHeader.test(text))) return modelText;
    load();
    if (!projectRow || !boundWake(text,stateDir,sessionId,scene,isHostUser)) return modelText;
    const sequences = new Set();
    const projected = mapQqWakeRows(modelText,row=>{
      if (Number.isSafeInteger(row?.seq)) sequences.add(row.seq);
      return projectRow(row);
    });
    // Some openings also contain unnumbered excerpts. If the focus is outside
    // the structured window we cannot prove the copied line is independent.
    const focus = /(?:^|\n)【本次唤醒】[^\r\n]*（seq=(\d+)/u.exec(modelText);
    const clean = projected !== modelText || !sequences.size || (focus && !sequences.has(Number(focus[1])))
      ? projected.replace(wakeCopies,'$1') : projected;
    return clean.replace(namedOwner,(line,separator,id)=>withdrawn(id)
      ? separator+'【本回合授权】这一轮没有主人消息触发；特权工具不可用。' : line);
  }

  function tool(message, name) {
    const {content} = message;
    if (message.isError || !listedTools.has(name) || content?.length !== 1 || content[0].type !== 'text') return content;
    load();
    if (!projectRow) return content;
    let data;
    try { data = JSON.parse(content[0].text); } catch { return content; }
    if (data?.ok !== true || data.key !== scene) return content;
    let changed = false;
    const map = row=>{
      const view = projectRow(row);
      if (view !== row) changed = true;
      return view;
    };
    for (const field of ['messages','newMessages']) {
      if (Array.isArray(data[field])) data[field] = data[field].map(map);
    }
    if (data.info && typeof data.info === 'object') {
      const info = data.info.messageId ? data.info : {...data.info,messageId:data.messageId};
      const view = map(info);
      if (view.recalled) {
        data.info = null;
        data.recalled = true;
        delete data.files;
      } else if (view !== info) data.info = view;
    }
    if (!changed) return content;
    for (const field of ['authorization','reaction','stickerMatch','memoryCard','conversationMemory','conversationBreak']) delete data[field];
    return [{...content[0],text:JSON.stringify(data)}];
  }

  function history(text) {
    load();
    return projectRow ? mapQqWakeRows(text,projectRow,{history:true}) : text;
  }

  return {wake,history,tool};
}

export function stripQqCompactionTransient(message,scope) {
  const view=stripNamedQqContext(message,QQ_PURPOSE_CONTEXT_NAME,QQ_SLANG_CONTEXT_NAME);
  if (view !== message || view?.role !== 'user' || view.source?.kind !== 'user') return view;
  const part = view.content[0];
  if (part?.type !== 'text') return view;
  const text=stripVerifiedQqSlangBody(part.text,stripVerifiedQqPurposeBody(part.text,part.text,scope),scope);
  return text === part.text ? view : {...view,content:[{...part,text},...view.content.slice(1)]};
}

export function projectQqCompactionWake(original,base,withdrawals) {
  const part=base?.content?.[0];
  if (original.role!=='user' || original.source?.kind!=='user' || part?.type!=='text') return base;
  const text=withdrawals.wake(original.content[0]?.text,part.text,true);
  return text===part.text ? base : {...base,content:[{...part,text},...base.content.slice(1)]};
}

export function projectQqSubmittedMessages(messages,withdrawals) {
  if (!Array.isArray(messages)) return messages;
  const names=new Map();
  for (const message of messages) {
    if (message.role!=='assistant') continue;
    for (const call of message.content) {
      if (call.type==='tool-call') names.set(call.id,names.has(call.id) ? null : call.name);
    }
  }
  let changed=false;
  const result=messages.map(message=>{
    let view=message;
    if (message.role==='tool') {
      const content=withdrawals.tool(message,names.get(message.toolCallId));
      if (content!==message.content) view={...message,content};
    } else {
      view=projectQqCompactionWake(message,message,withdrawals);
    }
    if (view!==message) changed=true;
    return view;
  });
  return changed ? result : messages;
}
