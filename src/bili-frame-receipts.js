import fs from 'node:fs';
import path from 'node:path';

const videoId = /^BV[0-9A-Za-z]{10}$/u;
const sourceKey = /^(bv|bili-frame):(BV[0-9A-Za-z]{10})$/u;

export function biliFrameSourceId(bvid) {
  return typeof bvid === 'string' && videoId.test(bvid) ? 'bili-frame:' + bvid : '';
}

export function pairedBiliSourceId(ref) {
  if (typeof ref !== 'string') return '';
  const match = sourceKey.exec(ref);
  if (!match) return '';
  return (match[1] === 'bv' ? 'bili-frame:' : 'bv:') + match[2];
}

export function biliFrameReceiptVideo(record) {
  const ref = record?.evidence;
  if (record?.source !== 'bili-video' || record.platform !== 'bili' || record.scope !== 'bili' || record.isSelf !== true ||
      ref?.reason !== 'frames' || !videoId.test(ref.messageId) || !Number.isFinite(Date.parse(ref.at))) return '';
  const bvid = ref.messageId;
  return [biliFrameSourceId(bvid),'bv:'+bvid].includes(record.sourceId) ? bvid : '';
}

// Recover only a receipt that collided with a still-present automatic video
// projection. A video absent from the card may have decayed or been removed.
export function missingBiliFrameInboxLines(card, dir, lookupArchived) {
  const seen = new Set(card.meta.sourceSeen);
  const retainedFrames = new Set(card.records.map(biliFrameReceiptVideo).filter(Boolean));
  const missing = new Set(card.records.flatMap(record => {
    const match = sourceKey.exec(record.sourceId);
    if (record.source !== 'bili-video' || record.manual || match?.[1] !== 'bv') return [];
    const bvid = match[2];
    return retainedFrames.has(bvid) || seen.has(biliFrameSourceId(bvid)) ? [] : [bvid];
  }));
  if (!missing.size) return [];
  const events = path.join(dir,'events');
  let files;
  try { files = fs.readdirSync(events); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const receipts = [];
  for (const file of files.filter(name => /^\d{4}-\d{2}\.jsonl$/u.test(name)).sort()) {
    for (const line of fs.readFileSync(path.join(events,file),'utf8').split('\n')) {
      if (!/"reason"\s*:\s*"frames"/u.test(line)) continue;
      let row;
      try { row = JSON.parse(line.trim()); } catch { continue; }
      if (row?.platform !== 'bili' || row.isSelf !== true || row.reason !== 'frames' ||
          !missing.has(row.messageId) || row.sourceId !== 'bv:'+row.messageId ||
          !Number.isFinite(row.at) || row.at <= 0 || typeof row.text !== 'string' || !row.text.trim()) continue;
      missing.delete(row.messageId);
      receipts.push({ ...row, kind:'frames' });
    }
    if (!missing.size) break;
  }
  if (!receipts.length || !lookupArchived) return receipts.map(row=>JSON.stringify(row));
  const keys = row => [row.sourceId,biliFrameSourceId(row.messageId)];
  const archived = lookupArchived(new Set(receipts.flatMap(keys)));
  return receipts.filter(row=>keys(row).every(key=>biliFrameReceiptVideo(archived.get(key))!==row.messageId))
    .map(row=>JSON.stringify(row));
}
