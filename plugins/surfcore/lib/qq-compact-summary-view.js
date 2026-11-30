import { createQqCompactionReceipts } from './qq-compaction-receipts.js';
import { inspectQqCompactSummarySources } from './qq-compact-summary-sources.js';
import { createQqRecallProjector, findQqRecallScene, qqCompactionContentHash, qqRecallCallName,
  replayQqRecallProjection } from './qq-recall-receipts.js';
import { QQ_STATE_DIR } from './paths.js';
import { isQqSlangTool, projectQqSlangToolReply } from './qq-slang-tool-projection.js';
import { createQqRequestWithdrawalView, projectQqCompactionWake, stripQqCompactionTransient } from './qq-request-withdrawals.js';

const omittedSummary = '早先的摘要含当前无法核对的来源。需要旧事实时，请在本场合重新查证。';
export const qqCheckpointOmissionSource = 'surfcore-qq-checkpoint-omission';

export function createQqSummaryProjector({session,stateDir=QQ_STATE_DIR,readRole}={}) {
  if (typeof session?.eventAt!=='function') return message=>message.content;
  const sessionId=session.header?.id ?? session.id;
  if (!sessionId) return message=>message.content;
  const bound=Boolean(findQqRecallScene(stateDir,sessionId));
  const readEvent=seq=>session.eventAt(seq);
  const projectRecall=createQqRecallProjector({stateDir,sessionId,readRole,knownReceiptsOnly:!bound});
  const withdrawals=createQqRequestWithdrawalView({stateDir,sessionId,readRole});
  const {read}=createQqCompactionReceipts({stateDir});
  const changesByCheckpoint=new Map();
  let nodes;

  function changesFor(summary,checkpoint) {
    if (!changesByCheckpoint.has(checkpoint.seq)) {
      const start=readEvent(checkpoint.sourceEventSeqs[0]);
      const end=readEvent(checkpoint.seq+1);
      const committed=end?.type==='compaction/end' && end.seq===checkpoint.seq+1 && end.data?.error===undefined &&
        end.data?.compactionId===summary.data.compactionId && end.data?.sourceCommandId===summary.data.sourceCommandId &&
        end.data?.turn===start?.data?.turn;
      const records=committed ? read(sessionId,summary,checkpoint) ?? [] : [];
      changesByCheckpoint.set(checkpoint.seq,new Map(records.map(change=>[change.messageId,change])));
    }
    return changesByCheckpoint.get(checkpoint.seq);
  }

  function readInputMessage(summary,event,checkpoint) {
    const original=event.type==='tool/result' ? event.data.message : event.data;
    const change=changesFor(summary,checkpoint).get(original?.id);
    if (!change) return undefined;
    if (change.omitted===true) {
      if (qqCompactionContentHash(original.content)!==change.sourceHash) return undefined;
      if (original.source?.kind==='compact-checkpoint') return null;
      if (event.type==='tool/result') {
        const tool=qqRecallCallName(session,event);
        if (isQqSlangTool(tool)) return {...original,content:projectQqSlangToolReply(original,tool)};
      }
      return undefined;
    }
    return event.type==='tool/result' ? replayQqRecallProjection(original,change) : undefined;
  }

  function coversProjection(original,content,{summary,checkpoint},requireViewHash) {
    const change=changesFor(summary,checkpoint).get(original.id);
    if (change?.omitted!==true || qqCompactionContentHash(original.content)!==change.sourceHash) return false;
    if (!requireViewHash && change.projectionHash===undefined) return true;
    return Array.isArray(content) && change.projectionHash===qqCompactionContentHash(content);
  }

  return (message,seq)=>{
    if (message.role!=='user' || message.source?.kind!=='compact-checkpoint') return message.content;
    if (seq===undefined) {
      if (!nodes) {
        nodes=new Map();
        for (const node of session.surface?.nodes ?? []) {
          const event=readEvent(node);
          if (event?.type==='user/message' && event.data?.source?.kind==='compact-checkpoint') nodes.set(event.data.id,node);
        }
      }
      seq=nodes.get(message.id);
    }
    const checkpoint=Number.isSafeInteger(seq) ? readEvent(seq) : undefined;
    const matches=checkpoint?.data?.id===message.id && checkpoint?.data?.source?.compactionId===message.source.compactionId &&
      qqCompactionContentHash(checkpoint.data.content)===qqCompactionContentHash(message.content);
    const status=matches ? inspectQqCompactSummarySources(seq,{readEvent,projectRecall,readInputMessage,
      isStaleUserMessage:(original,source)=>{
        const transient=stripQqCompactionTransient(original,{dir:stateDir,sid:sessionId});
        const projected=projectQqCompactionWake(original,transient,withdrawals);
        return projected!==original && !coversProjection(original,projected?.content,source,projected!==transient);
      },
      isStaleToolMessage:(original,name,source)=>{
        const content=withdrawals.tool(original,name);
        return content!==original.content && !coversProjection(original,content,source,true);
      },
      toolName:(event,read)=>qqRecallCallName({eventAt:read},event)}) : 'unverifiable';
    return status==='stale' || (bound && status==='unverifiable') ? [{type:'text',text:omittedSummary}] : message.content;
  };
}
