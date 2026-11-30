import { biliPersonalActionQuestion } from '../../../src/bili-memory-evidence.js';

export const biliActionContextName = 'surfcore:bili-action-recall';
const packetLabel = '【本批亲历问句】\n';
const commentId = /^[1-9]\d{0,21}$/u;
const videoId = /^BV[0-9A-Za-z]{10}$/u;
const videoRefs = /\bBV[0-9A-Za-z]{10}\b/gu;
const thisVideo = /(?:这|本)(?:一|个|条|部|段|支)?(?:视频|影片|短片|片子|作品|一期)|这部片|这条片|这片|整(?:个|部|条)视频/u;
const listenerRequest = /^bili-whale-listen-(?:[a-f0-9]{64}|\d{13})$/u;

function isQuestion({rpid,bvid,query}) {
  if (typeof rpid !== 'string' || !commentId.test(rpid) || typeof bvid !== 'string' || !videoId.test(bvid) ||
      typeof query !== 'string' ||
      query.length > 300) return false;
  const refs = query.match(videoRefs) ?? [];
  if (refs.some(ref=>ref!==bvid)) return false;
  return query.split(/[，。！；、,;]|(?<=[?？])/u).some(clause =>
    (clause.includes(bvid) || thisVideo.test(clause)) && biliPersonalActionQuestion(clause));
}

export function makeBiliActionQuestionPacket(rows) {
  const questions = new Map();
  for (const { text, coordinates } of rows) {
    if (coordinates?.type !== 1) continue;
    const question = {rpid:coordinates.parent,bvid:coordinates.bvid,query:text};
    if (isQuestion(question) && !questions.has(question.rpid)) questions.set(question.rpid,question);
  }
  return questions.size ? packetLabel + JSON.stringify([...questions.values()].slice(0,8)) : '';
}

export function biliActionQuestions(message) {
  if (message?.role !== 'user' || message.source?.kind !== 'user' || !listenerRequest.test(message.source.rpcId)) return [];
  const parts = message.content?.filter(part=>part.type==='text' && typeof part.text==='string' && part.text.startsWith(packetLabel));
  if (parts?.length !== 1 || parts[0].text.length > 7000) return [];
  try {
    const rows = JSON.parse(parts[0].text.slice(packetLabel.length));
    if (Array.isArray(rows) && rows.length<=8 && rows.every(row=>row && isQuestion(row)) &&
        new Set(rows.map(row=>row.rpid)).size===rows.length) return rows;
  } catch { /* An old or unreadable admission has no automatic action projection. */ }
  return [];
}
