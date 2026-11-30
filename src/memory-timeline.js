import { evidenceScene } from './memory-source-policy.js';
export { evidenceScene };

// A temporal fact is the speaker's own dated statement. Preserve the earlier
// report when their position changes and keep namesakes and scenes apart.
export function preferencePoint(record) {
  const scene = evidenceScene(record), entity = record.evidence?.senderId ?? record.senderId;
  if (!scene || !entity || record.isSelf) return;
  const match = /^我(?:最近|现在|以前|目前)?(?:已经|其实)?(不(?:再)?喜欢|喜欢|在研究|在学)([\p{Script=Han}a-zA-Z0-9 ]{1,20})[。！!.]?$/u.exec(String(record.text || '').trim());
  const at = Number.isFinite(record.at) ? new Date(record.at).getTime() : Date.parse(record.createdAt);
  const ref = record.sourceId || record.id;
  if (match && ref && Number.isFinite(at)) return {scene,entity:String(entity),topic:match[2].trim(),at,stance:match[1],ref};
}

export function groupTimeline(points) {
  const groups=new Map();
  for (const point of points) {
    if (!point) continue;
    const {scene,entity,topic,at,stance,ref}=point;
    const key=JSON.stringify([scene,entity,topic]);
    const group=groups.get(key) || {scene,entity,topic,entries:new Map()};
    group.entries.set(ref,{at,stance,ref});
    groups.set(key,group);
  }
  return [...groups.values()].map(group=>({...group,entries:[...group.entries.values()].sort((a,b)=>a.at-b.at || a.ref.localeCompare(b.ref))}));
}

export function describePreferenceObservation(timeline, subject = '同一人') {
  const older = timeline.entries[0], later = timeline.entries.at(-1);
  const day = entry => new Date(entry.at).toISOString().slice(0,10);
  if (!older || older === later || day(older) === day(later)) return '';
  const describe = entry => day(entry) + ' 提到“' + entry.stance + timeline.topic + '”';
  return subject + '在本场合' + describe(older) + '，' + describe(later) + '。';
}

export function isPreferenceObservation({scene,scope,text}) {
  return scope === scene && /^同一人在本场合\d{4}-\d{2}-\d{2} 提到“[^”]+”，\d{4}-\d{2}-\d{2} 提到“[^”]+”。$/u.test(text);
}

export function preferenceObservationEvidence(row, records) {
  const groups = groupTimeline(records.map(preferencePoint));
  if (groups.length !== 1 || groups[0].entries.length !== 2 || groups[0].scene !== row.scene) return null;
  return describePreferenceObservation(groups[0]) === row.text ? groups[0] : null;
}
