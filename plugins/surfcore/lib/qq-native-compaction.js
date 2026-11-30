import fs from 'node:fs';
import path from 'node:path';
import { createQqPromptCredentialRedactor } from '../../../src/qq-prompt-credentials.js';
import { createQqRecallProjector, findQqRecallScene, qqCompactionContentHash, qqRecallCallName } from './qq-recall-receipts.js';
import { createQqSummaryProjector } from './qq-compact-summary-view.js';
import { createQqRequestWithdrawalView, projectQqCompactionWake, stripQqCompactionTransient } from './qq-request-withdrawals.js';
import { QQ_STATE_DIR } from './paths.js';

function callNames(messages) {
  const calls=new Map();
  for (const message of messages) {
    if (message.role!=='assistant') continue;
    for (const block of message.content) {
      if (block.type==='tool-call') calls.set(block.id,block.name);
    }
  }
  return calls;
}

function selectedResults(session, messages) {
  const found=new Map();
  if (typeof session.eventAt!=='function') return found;
  const wanted=new Set(messages.map(message=>message.id).filter(Boolean));
  for (const seq of session.surface?.nodes ?? []) {
    if (!wanted.size) break;
    const event=session.eventAt(seq);
    if (event?.type==='tool/result' && wanted.delete(event.data.message?.id)) {
      found.set(event.data.message.id,event);
    }
  }
  return found;
}

function liveSessionCredential(stateDir, scene) {
  if (!scene) return undefined;
  try {
    const state = JSON.parse(fs.readFileSync(path.join(stateDir,'social-v2.json'),'utf8'));
    return state.conversations?.[scene]?.agentToken;
  } catch { return undefined; }
}

export function createQqCompactionEngine(BasicCompactionEngine, {stateDir=QQ_STATE_DIR,readRole,receipts}={}) {
  return class QqCompactionEngine extends BasicCompactionEngine {
    summarize(input, agent, signal) {
      const session=agent.session;
      const sessionId=session.header?.id ?? session.id;
      if (signal?.aborted) return super.summarize(input,agent,signal);
      const scene=sessionId && findQqRecallScene(stateDir,sessionId);
      const withdrawals=createQqRequestWithdrawalView({stateDir,sessionId,readRole});
      const redact=createQqPromptCredentialRedactor(input.messages,[liveSessionCredential(stateDir,scene)]);
      const changes=[];
      const summarize=messages=>{
        const content=redact(messages);
        const result=super.summarize(content===input.messages ? input : {...input,messages:content},agent,signal);
        if (!receipts || !changes.length) return result;
        return Promise.resolve(result).then(summary=>{
          receipts.stage(session,summary,changes);
          return summary;
        });
      };
      let transientChanged=false;
      const withoutTransient=input.messages.flatMap(message=>{
        const transient=stripQqCompactionTransient(message,{dir:stateDir,sid:sessionId});
        const projected=projectQqCompactionWake(message,transient,withdrawals);
        if (projected!==message) {
          transientChanged=true;
          if (message.id) changes.push({messageId:message.id,sourceHash:qqCompactionContentHash(message.content),omitted:true,
            ...(projected!==transient ? {projectionHash:qqCompactionContentHash(projected.content)} : {})});
        }
        return projected ? [projected] : [];
      });
      const base=transientChanged ? withoutTransient : input.messages;
      const toolResults=base.filter(message=>message.role==='tool' && message.toolCallId && !message.isError);
      const hasSummaries=base.some(message=>message.role==='user' && message.source?.kind==='compact-checkpoint');
      if (!sessionId || (!toolResults.length && !hasSummaries)) return summarize(base);

      const names=callNames(base);
      const results=selectedResults(session,toolResults);
      const project=createQqRecallProjector({stateDir,sessionId,readRole,knownReceiptsOnly:!scene,compaction:true});
      const projectSummary=hasSummaries ? createQqSummaryProjector({session,stateDir,readRole}) : null;
      let changed=false;
      const messages=base.map(message=>{
        if (projectSummary && message.role==='user' && message.source?.kind==='compact-checkpoint') {
          const content=projectSummary(message);
          if (content===message.content) return message;
          if (message.id) changes.push({messageId:message.id,sourceHash:qqCompactionContentHash(message.content),omitted:true});
          changed=true;
          return {...message,content};
        }
        if (message.role!=='tool' || !message.toolCallId || message.isError) return message;
        const event=results.get(message.id);
        const matching=event?.data.message.toolCallId===message.toolCallId;
        if (matching && event.data.error) return message;
        // A compacted range can start at a result. Its journal edge still identifies the call.
        const name=(matching && qqRecallCallName(session,event)) || names.get(message.toolCallId);
        const live=withdrawals.tool(message,name);
        const content=live===message.content ? project(message,name,change=>changes.push(change)) : live;
        if (content===message.content) return message;
        if (content===live && message.id) changes.push({messageId:message.id,sourceHash:qqCompactionContentHash(message.content),omitted:true,
          projectionHash:qqCompactionContentHash(live)});
        changed=true;
        return {...message,content};
      });
      return summarize(changed ? messages : base);
    }
  };
}
