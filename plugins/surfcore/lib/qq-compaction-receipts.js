import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { QQ_STATE_DIR } from './paths.js';

const maxEntries = 128;
const maxSelectedNodes = 8192;
const maxChanges = 256;
const maxRanges = 20;
const maxBytes = 8*1024*1024;
const sha256 = /^[a-f0-9]{64}$/u;
const isSeq = value => Number.isSafeInteger(value) && value>=0;
const isId = value => typeof value==='string' && value.length>0 && value.length<=180;
const getSessionId = session => session?.header?.id ?? session?.id;
const equalSeqs = (a,b) => Array.isArray(a) && a.length===b.length && b.every((seq,index)=>seq===a[index]);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function textHash(content) {
  if (!Array.isArray(content) || !content.length || content.some(block=>block?.type!=='text' || typeof block.text!=='string')) return null;
  return digest(content.map(block=>block.text));
}

function resultHash(result,summaryHash) {
  const {provider,model,maxTokens}=result ?? {};
  if (!summaryHash || !isId(provider) || !isId(model) || (maxTokens!==undefined && (!isSeq(maxTokens) || maxTokens===0))) return null;
  return digest([summaryHash,provider,model,maxTokens??null]);
}

function copyChanges(changes) {
  if (!Array.isArray(changes) || changes.length>maxChanges) return null;
  const result=[];
  const seen=new Set();
  for (const row of changes) {
    const {messageId,sourceHash,fragmentRanges,omitted,projectionHash}=row ?? {};
    if (!isId(messageId) || seen.has(messageId) || typeof sourceHash!=='string' || !sha256.test(sourceHash)) return null;
    seen.add(messageId);
    if (omitted===true && fragmentRanges===undefined) {
      if (projectionHash!==undefined && (typeof projectionHash!=='string' || !sha256.test(projectionHash))) return null;
      result.push({messageId,sourceHash,omitted:true,...(projectionHash ? {projectionHash} : {})});
      continue;
    }
    if (omitted!==undefined || projectionHash!==undefined || !Array.isArray(fragmentRanges) || fragmentRanges.length>maxRanges) return null;
    const ranges=[];
    let lastEnd=0;
    for (const range of fragmentRanges) {
      if (!Array.isArray(range) || range.length!==2) return null;
      const [start,end]=range;
      if (!isSeq(start) || !isSeq(end) || start<lastEnd || end<=start || end>32000) return null;
      lastEnd=end;
      ranges.push([start,end]);
    }
    result.push({messageId,sourceHash,fragmentRanges:ranges});
  }
  return result;
}

function selectedNodes(event) {
  const {shadowedSeqs,shadowedRange}=event?.data ?? {};
  if (!Array.isArray(shadowedSeqs) || !shadowedSeqs.length || shadowedSeqs.length>maxSelectedNodes ||
      [...shadowedSeqs].some(seq=>!isSeq(seq) || seq>=event.seq) || new Set(shadowedSeqs).size!==shadowedSeqs.length ||
      shadowedRange?.start!==shadowedSeqs[0] || shadowedRange?.end!==shadowedSeqs.at(-1)) return null;
  return shadowedSeqs;
}

function matchCheckpoint(summary, checkpoint, startSeq, summaryHash, seqs) {
  const source=checkpoint?.data?.source;
  const op=checkpoint?.surfaceOp;
  const content=checkpoint?.data?.content;
  if (checkpoint?.type!=='user/message' || checkpoint.seq!==summary.seq+1 || checkpoint.data.role!=='user' ||
      !isId(checkpoint.data.id) || source?.kind!=='compact-checkpoint' || source.compactionId!==summary.data.compactionId ||
      source.sourceCommandId!==summary.data.sourceCommandId || op?.op!=='replace' ||
      op.startSeq!==seqs[0] || op.endSeq!==seqs.at(-1) || !equalSeqs(checkpoint.sourceEventSeqs,[startSeq,summary.seq,...seqs]) ||
      !Array.isArray(content) || !content[0]?.text?.endsWith('\n\n<compacted-summary>') ||
      content.at(-1)?.text!=='</compacted-summary>' || textHash(content.slice(1,-1))!==summaryHash) return null;
  return textHash(content);
}

function receiptStore(stateDir) {
  const file=path.join(stateDir,'qq-compaction-receipts.json');
  let cache;
  function load() {
    const stat=fs.statSync(file,{bigint:true});
    if (stat.size>BigInt(maxBytes)) throw Error('Oversize QQ compaction receipts');
    const revision=`${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`;
    if (cache?.revision===revision) return cache.entries;
    const data=JSON.parse(fs.readFileSync(file,'utf8'));
    if (data?.version!==1 || !Array.isArray(data.entries)) throw Error('Malformed QQ compaction receipts');
    const entries=data.entries.slice(0,maxEntries);
    cache={revision,entries};
    return entries;
  }
  function save(row) {
    let entries=[];
    try { entries=load(); } catch (error) { if (error.code!=='ENOENT') return false; }
    const retained=[];
    let size=32;
    for (const item of [row,...entries.filter(item=>item && (item.sessionId!==row.sessionId || item.compactionId!==row.compactionId))]) {
      const encoded=JSON.stringify(item);
      size+=Buffer.byteLength(encoded)+1;
      if (size>maxBytes || retained.length===maxEntries) break;
      retained.push(encoded);
    }
    if (!retained.length) return false;
    fs.mkdirSync(stateDir,{recursive:true});
    const temporary=file+'.'+randomUUID()+'.tmp';
    try {
      fs.writeFileSync(temporary,'{"version":1,"entries":['+retained.join(',')+']}',{flag:'wx',mode:0o600});
      fs.renameSync(temporary,file);
      cache=undefined;
      return true;
    } finally {
      try { fs.unlinkSync(temporary); } catch { /* A successful rename already removed it. */ }
    }
  }
  return {load,save};
}

// The pending result is process-local. Only the host's matching successful
// start/summary/checkpoint/end sequence can make it a reusable receipt.
export function createQqCompactionReceipts({stateDir=QQ_STATE_DIR}={}) {
  const transactions=new WeakMap();
  const store=receiptStore(stateDir);

  function stage(session,result,changes) {
    const transaction=transactions.get(session);
    if (!transaction || transaction.summary) return false;
    const summaryHash=textHash(result?.summary);
    const outputHash=resultHash(result,summaryHash);
    const copied=copyChanges(changes);
    transaction.staged=outputHash && copied ? {summaryHash,outputHash,changes:copied} : undefined;
    return Boolean(transaction.staged);
  }

  function onEvent(session,event) {
    if (event?.type==='compaction/start') {
      const {compactionId,sourceCommandId,turn}=event.data ?? {};
      const sessionId=getSessionId(session);
      transactions.delete(session);
      if (isId(sessionId) && isId(compactionId) && isSeq(event.seq) && (turn===null || isSeq(turn))) {
        transactions.set(session,{sessionId,compactionId,sourceCommandId,turn,startSeq:event.seq});
      }
      return;
    }
    const transaction=transactions.get(session);
    if (!transaction) return;
    if (event?.type==='compaction/summary') {
      const staged=transaction.staged;
      const seqs=isSeq(event.seq) && event.seq>transaction.startSeq ? selectedNodes(event) : null;
      const summaryHash=textHash(event.data?.summary);
      if (!staged || transaction.summary || !seqs || event.data.compactionId!==transaction.compactionId ||
          event.data.sourceCommandId!==transaction.sourceCommandId || resultHash(event.data,summaryHash)!==staged.outputHash) {
        transactions.delete(session);
        return;
      }
      transaction.summary=event;
      transaction.seqs=seqs;
    } else if (event?.type==='user/message' && event.data?.source?.kind==='compact-checkpoint' && transaction.summary) {
      const hash=matchCheckpoint(transaction.summary,event,transaction.startSeq,transaction.staged.summaryHash,transaction.seqs);
      if (!hash || transaction.checkpoint) { transactions.delete(session); return; }
      transaction.checkpoint={checkpointSeq:event.seq,checkpointId:event.data.id,checkpointHash:hash};
    } else if (event?.type==='compaction/end') {
      transactions.delete(session);
      const {compactionId,sourceCommandId,turn,error}=event.data ?? {};
      const {sessionId,startSeq,staged,summary,seqs,checkpoint}=transaction;
      if (!checkpoint || event.seq!==checkpoint.checkpointSeq+1 || compactionId!==transaction.compactionId ||
          sourceCommandId!==transaction.sourceCommandId || turn!==transaction.turn || error!==undefined) return;
      store.save({sessionId,compactionId,startSeq,summarySeq:summary.seq,shadowedSeqs:seqs,...checkpoint,...staged});
    }
  }

  function observe(ctx) {
    return ctx.on('session/event',(session,event)=>{
      try { onEvent(session,event); } catch { transactions.delete(session); }
    });
  }

  function read(sessionId,summary,checkpoint) {
    const compactionId=summary?.data?.compactionId;
    if (!isId(sessionId) || !isId(compactionId) || summary.type!=='compaction/summary' || !isSeq(summary.seq)) return null;
    try {
      const row=store.load().find(item=>item?.sessionId===sessionId && item.compactionId===compactionId);
      if (!row || !isSeq(row.startSeq) || row.startSeq>=summary.seq || row.summarySeq!==summary.seq ||
          row.checkpointSeq!==checkpoint?.seq || row.checkpointId!==checkpoint?.data?.id) return null;
      const seqs=selectedNodes(summary);
      const hash=textHash(summary.data.summary);
      const outputHash=resultHash(summary.data,hash);
      if (!seqs || !equalSeqs(row.shadowedSeqs,seqs) || hash!==row.summaryHash || !outputHash || outputHash!==row.outputHash) return null;
      const checkpointHash=matchCheckpoint(summary,checkpoint,row.startSeq,hash,seqs);
      return checkpointHash && checkpointHash===row.checkpointHash ? copyChanges(row.changes) : null;
    } catch { return null; }
  }

  return {observe,stage,read};
}
