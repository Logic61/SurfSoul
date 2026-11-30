import { randomUUID } from 'node:crypto';
import { readCurrentCharacter } from '../../../src/character-persona.js';
import { currentQqGrowthForRequest, isQqNativeGrowthWake, stripQqGrowthScope, stripVerifiedQqPurposeBody,
  stripVerifiedQqSlangBody, stripVerifiedQqWakeViews, currentQqSlangForRequest } from '../../../src/qq-growth-wake.js';
import { QQ_SLANG_CONTEXT_NAME } from '../../../src/qq-slang-context.js';
import { isQqPurposeWake, QQ_PURPOSE_CONTEXT_NAME, readQqPurposeForRequest, stripQqPurposeWake } from '../../../src/qq-purpose-request.js';
import { formatQqGrowthContext, stripQqGrowthContext } from '../../../src/qq-session-context.js';
import { stripQqTurnMemoryView } from '../../../src/qq-turn-memory.js';
import { stripWakeSeal } from '../../../src/qq-wake-checkpoint.js';
import { qqWithdrawalStop } from '../../../src/qq-wake-packets.js';
import { canReplaceGrowthContext, createGrowthContextReplacer } from './growth-context.js';
import { createQqRecallProjector, findQqRecallScene, qqRecallCallName } from './qq-recall-receipts.js';
import { createQqSummaryProjector, qqCheckpointOmissionSource } from './qq-compact-summary-view.js';
import { registerNativeQqExpressionReceipts } from './qq-native-expression-receipts.js';
import { createQqRequestWithdrawalView, projectQqSubmittedMessages } from './qq-request-withdrawals.js';
import { QQ_STATE_DIR } from './paths.js';

const nativeProvider = 'deepseek-official';
const contextName = 'surfcore:qq-native-growth';
const firstText = message => message?.content?.[0]?.type === 'text' ? message.content[0].text : '';

async function* withdrawnSubmission() {
  yield {type:'finish',reason:{kind:'error',failure:{code:'INVALID_REQUEST',message:qqWithdrawalStop}}};
}

function replaceExpiredMemory(session, project, {stateDir,readRole}) {
  let projectSummary;
  const withdrawals=createQqRequestWithdrawalView({stateDir,sessionId:session.header.id,readRole});
  for (const seq of [...session.surface.nodes]) {
    const event=session.eventAt(seq);
    if (event?.type==='user/message' && event.data?.source?.kind==='compact-checkpoint') {
      projectSummary ??= createQqSummaryProjector({session,stateDir,readRole});
      const content=projectSummary(event.data,seq);
      if (content!==event.data.content) {
        session.append('user/message',{...event.data,id:randomUUID(),source:{kind:qqCheckpointOmissionSource},content},
          {surfaceOp:{op:'replace',startSeq:seq,endSeq:seq},sourceEventSeqs:[seq]});
      }
      continue;
    }
    if (event?.type === 'user/message' && event.data?.source?.kind === 'user') {
      const text = firstText(event.data);
      const scope={dir:stateDir,sid:session.header.id};
      const clean=withdrawals.wake(text,stripVerifiedQqSlangBody(text,stripVerifiedQqPurposeBody(text,text,scope),scope),true);
      if (clean !== text) {
        session.append('user/message',{...event.data,id:randomUUID(),content:[{...event.data.content[0],text:clean},...event.data.content.slice(1)]},
          {surfaceOp:{op:'replace',startSeq:seq,endSeq:seq},sourceEventSeqs:[seq]});
      }
      continue;
    }
    if (event?.type!=='tool/result' || event.data?.error || event.data?.message?.isError || !event.data?.message) continue;
    const message=event.data.message;
    const name=qqRecallCallName(session,event);
    const visible=withdrawals.tool(message,name);
    const content=visible===message.content ? project(message,name) : visible;
    if (content===message.content) continue;
    // The host permits changing only the content of a tool-result node.
    session.append('tool/result',{...event.data,message:{...message,content}},
      {surfaceOp:{op:'replace',startSeq:seq,endSeq:seq},sourceEventSeqs:[seq]});
  }
}

export function registerNativeQqGrowth(ctx, {
  stateDir = QQ_STATE_DIR,
  readRole = () => readCurrentCharacter({ fresh: true }),
  projectToolMessages,
} = {}) {
  const systemPrompt = ctx.get?.('systemPrompt');
  if (typeof systemPrompt?.context !== 'function' || typeof ctx.on !== 'function') return false;
  const turns = new WeakMap();
  const replaceExpiredContext = createGrowthContextReplacer(contextName);
  const replaceExpiredPurpose = createGrowthContextReplacer(QQ_PURPOSE_CONTEXT_NAME);
  const replaceExpiredSlang = createGrowthContextReplacer(QQ_SLANG_CONTEXT_NAME);
  const expressionReceipts = registerNativeQqExpressionReceipts(ctx,{stateDir,contextName});
  function matchingTurn({agent,signal,modelSelection}) {
    const turn = turns.get(agent);
    return turn && agent?.session?.header?.id === turn.sid && signal === turn.signal &&
      modelSelection?.provider === nativeProvider && modelSelection.model === turn.model ? turn : null;
  }

  systemPrompt.context({
    name: contextName,
    order: 220,
    interpolate: false,
    text({ agent, signal, modelSelection }) {
      const session = agent?.session;
      const sid = session?.header?.id;
      if (!sid || !signal || signal.aborted || modelSelection?.provider !== nativeProvider) return '';
      const turn = matchingTurn({agent,signal,modelSelection});
      const canReplace = canReplaceGrowthContext(session);
      const context = turn?.growth ? currentQqGrowthForRequest(turn.text, {dir:stateDir,sid,readRole,native:true,
        nativeExpression:Boolean(expressionReceipts && canReplace)}) : null;
      const text = context?.text || (turn?.growth ? formatQqGrowthContext('') : '');
      if (canReplace) {
        replaceExpiredContext(session,text);
        const knownReceiptsOnly=!findQqRecallScene(stateDir,sid);
        replaceExpiredMemory(session,createQqRecallProjector({stateDir,sessionId:sid,readRole,knownReceiptsOnly}),{stateDir,readRole});
      }
      expressionReceipts?.refresh({agent,signal,model:modelSelection.model,messageId:turn?.messageId,receipt:context?.receipt,text});
      return canReplace ? text : stripQqTurnMemoryView(text).trimEnd();
    },
  });
  systemPrompt.context({
    name: QQ_PURPOSE_CONTEXT_NAME,
    order: 221,
    interpolate: false,
    required: true,
    text({agent,signal,modelSelection}) {
      const session = agent?.session;
      if (!signal || signal.aborted || !canReplaceGrowthContext(session)) return '';
      const turn = matchingTurn({agent,signal,modelSelection});
      // The bridge settles the persisted attempt after the full turn, including its memo.
      const projection = turn?.purpose ? readQqPurposeForRequest(turn.text, {
        dir:stateDir,sid:turn.sid,requestId:turn.requestId,readRole,
      }) : null;
      const text = projection?.text || '';
      replaceExpiredPurpose(session,text);
      return text;
    },
  });
  systemPrompt.context({
    name:QQ_SLANG_CONTEXT_NAME,order:222,interpolate:false,required:true,
    text({agent,signal,modelSelection}) {
      const session=agent?.session;
      if (!signal || signal.aborted || !canReplaceGrowthContext(session)) return '';
      const turn=matchingTurn({agent,signal,modelSelection});
      const text=turn?.growth ? currentQqSlangForRequest(turn.text,{dir:stateDir,sid:turn.sid,readRole}) : '';
      replaceExpiredSlang(session,text);
      return text;
    },
  });
  if (typeof ctx.get?.('llm')?.stream==='function') {
    ctx.on('llm/stream',(request,next)=>{
      if (request.provider!==nativeProvider || !request.sessionId || request.signal?.aborted) return next();
      const withdrawals=createQqRequestWithdrawalView({stateDir,sessionId:request.sessionId,readRole});
      const messages=projectQqSubmittedMessages(request.messages,withdrawals);
      // This boundary receives a frozen request. Recheck here and abort a race
      // without bypassing the host adapter or reusing the stale request.
      return messages===request.messages ? next() : withdrawnSubmission();
    },{prepend:true});
  }
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next();
    const { agent, signal, modelSelection } = payload;
    const sid = agent?.session?.header?.id;
    if (!sid || !signal || signal.aborted || modelSelection?.provider !== nativeProvider || decision?.kind !== 'enter') {
      if (agent) turns.delete(agent);
      return decision;
    }
    const latest = decision.messages.findLast(message =>
      message.role === 'user' && message.source?.kind !== 'runtime-context');
    if (!latest) return decision;

    // Only present admitted messages can replace a compatibility snapshot. Host request IDs
    // are generated at admission and covered by the bridge's existing wake signature.
    turns.delete(agent);
    const originals = new Map(payload.messages.filter(message => message.role === 'user')
      .map(message => [message.id,message]));
    let changed = false;
    const messages = decision.messages.map(message => {
      const original = originals.get(message.id);
      const text = firstText(message);
      const source = message.source;
      if (message.role !== 'user' || !message.id || original?.source?.kind !== 'user' || source?.kind !== 'user' ||
          original.source.rpcId !== source.rpcId || firstText(original) !== text) return message;
      const requestId = source.rpcId;
      const growth = isQqNativeGrowthWake(text,requestId);
      const purpose = Boolean(requestId && isQqPurposeWake(text,requestId));
      let clean = purpose ? stripQqPurposeWake(text) : text;
      if (growth) {
        const stripped = stripQqGrowthContext(stripQqGrowthScope(stripWakeSeal(clean))).trimEnd();
        clean = stripVerifiedQqWakeViews(text,stripped,{dir:stateDir,sid});
      }
      clean = stripVerifiedQqPurposeBody(text,clean,{dir:stateDir,sid});
      clean = stripVerifiedQqSlangBody(text,clean,{dir:stateDir,sid});
      if (message === latest && (growth || purpose)) {
        turns.set(agent,{sid,signal,model:modelSelection.model,text,messageId:message.id,requestId,growth,purpose});
      }
      if (clean === text) return message;
      changed = true;
      return { ...message, content:[{...message.content[0],text:clean},...message.content.slice(1)] };
    });
    const projected = projectToolMessages?.(payload,messages) ?? messages;
    return changed || projected !== messages ? { ...decision, messages:projected } : decision;
  }, { prepend: true });
  return true;
}
