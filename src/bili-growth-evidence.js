import { evidenceScene } from './memory-timeline.js';
import { biliFrameReceiptVideo, biliFrameSourceId } from './bili-frame-receipts.js';

const topics=['纪录片','动画','番剧','科普视频'];
const statement=new RegExp(`^我喜欢看(${topics.join('|')})[。！!]?$`,'u');
const video=/^BV[0-9A-Za-z]{10}$/u;
const preferenceText=topic=>`选片时可以自然提起自己喜欢看${topic}。`;
const templates=new Map(topics.map(topic=>[preferenceText(topic),topic]));

export function biliPreferenceTopic(text) {
  return templates.get(text) ?? '';
}

function evidence(record,source,reason) {
  const ref=record?.evidence;
  if (record?.source!==source || record.scope!=='bili' || record.platform!=='bili' || record.isSelf!==true ||
      evidenceScene(record)!=='bili' || ref?.reason!==reason || !video.test(ref.messageId)) return null;
  const at=Date.parse(ref.at);
  return Number.isFinite(at) ? {bvid:ref.messageId,at} : null;
}

function personalPreference(record) {
  const anchor=evidence(record,'bili-thought','shared-thought');
  const topic=anchor && statement.exec(record.text)?.[1];
  return topic && typeof record.sourceId==='string' && record.sourceId.startsWith('whale-thought:')
    ? {...anchor,topic,source:record.sourceId} : null;
}

function sampledVideo(record) {
  const anchor=evidence(record,'bili-video','frames');
  return anchor && biliFrameReceiptVideo(record)===anchor.bvid ? anchor : null;
}

export function isBiliPreferenceProposal({scene,scope,text}) {
  return scene==='bili' && scope==='shared' && templates.has(text);
}

export function biliPreferenceHasSources(text,records) {
  if (!templates.has(text) || records.length!==4) return false;
  const notes=records.map(personalPreference).filter(Boolean);
  const sampled=records.map(sampledVideo).filter(Boolean);
  if (notes.length!==2 || sampled.length!==2 || notes[0].bvid===notes[1].bvid) return false;
  return notes.every(note=>preferenceText(note.topic)===text && sampled.some(frame=>frame.bvid===note.bvid && frame.at<=note.at));
}

export function biliPreferenceSnapshot(records) {
  return records.map(row=>[row.sourceId,row.text,row.evidence.messageId,row.evidence.reason,row.evidence.at]);
}

export function biliPreferenceCandidates(records,lookupFrames) {
  const notes=records.map(personalPreference).filter(Boolean).sort((a,b)=>b.at-a.at || a.source.localeCompare(b.source));
  if (notes.length<2) return [];
  const frameRefs = bvid => [biliFrameSourceId(bvid),`bv:${bvid}`];
  const frames=lookupFrames([...new Set(notes.flatMap(note=>frameRefs(note.bvid)))]);
  const byTopic=new Map();
  for (const note of notes) {
    const frameRef=frameRefs(note.bvid).find(ref=>{
      const frame=sampledVideo(frames.get(ref));
      return frame && frame.at<=note.at;
    });
    if (!frameRef) continue;
    const pair=byTopic.get(note.topic) ?? new Map();
    if (pair.size<2 && !pair.has(note.bvid)) pair.set(note.bvid,[note.source,frameRef]);
    byTopic.set(note.topic,pair);
  }
  return [...byTopic].flatMap(([topic,pair])=>pair.size===2
    ? [{scene:'bili',scope:'shared',text:preferenceText(topic),refs:[...pair.values()].flat()}] : []);
}
