import fs from 'node:fs';
import path from 'node:path';
import { readCurrentCharacter } from '../../../src/character-persona.js';
import { isCurrentQqNativeWakeRole, isQqNativeGrowthWake } from '../../../src/qq-growth-wake.js';
import { isQqNativePrequeue, readQqNativePrequeueParkingProof, readQqNativePrequeueReceipt, stripQqNativePrequeueMarker } from '../../../src/qq-native-prequeue-receipts.js';
import { isQqPurposeWake, readQqPurposeForRequest } from '../../../src/qq-purpose-request.js';
import { qqWakeId, resolveQqWake } from '../../../src/qq-wake-checkpoint.js';
import { findQqRecallScene } from './qq-recall-receipts.js';
import { registerNativeQqToolCredentials } from './qq-native-tool-credentials.js';
import { createQqNativePrequeueResume } from './qq-native-prequeue-resume.js';
import { createQqParkedWakeDriver } from './qq-native-prequeue-wake-driver.js';
import { QQ_STATE_DIR } from './paths.js';

const sessionId = agent => agent?.session?.header?.id;
const firstText = message => message?.content?.[0]?.type === 'text' ? message.content[0].text : '';
const mounted = new WeakMap();

export function isQqNativePrequeueReady(agent) {
  try { return !!mounted.get(agent)?.(); } catch { return false; }
}

function prequeueEvidence(stateDir, admission) {
  return {stateDir,sessionId:admission.sid,requestId:admission.requestId,content:admission.text};
}

function currentRole(text, key, readRole) {
  try { return isCurrentQqNativeWakeRole(text,key,readRole()); } catch { return false; }
}

function verifyAdmission(stateDir, admission, readRole) {
  if (admission.prequeue) {
    const receipt = readQqNativePrequeueReceipt(prequeueEvidence(stateDir,admission));
    return receipt?.key === admission.key && currentRole(admission.text,admission.key,readRole) ? receipt.token : null;
  }
  try {
    const state = JSON.parse(fs.readFileSync(path.join(stateDir,'turn-triggers.json'),'utf8'));
    const config = JSON.parse(fs.readFileSync(path.resolve(stateDir,'..','config.json'),'utf8').replace(/^\uFEFF/u,''));
    if (state.mode !== 'reserved2' || config.socialV2?.enabled === false ||
        findQqRecallScene(stateDir,admission.sid) !== admission.key) return null;
    const record = state.sessions?.[admission.sid];
    if (record?.key !== admission.key || !Array.isArray(record.nativeToolAdmissions) ||
        !record.nativeToolAdmissions.some(entry => entry.requestId === admission.requestId && entry.wakeId === admission.wakeId)) return null;
    const wake = resolveQqWake(stateDir,admission.key,admission.text,admission.sid);
    if (!wake || wake.paused) return null;
    if (admission.purpose && !readQqPurposeForRequest(admission.text, {
      dir:stateDir,sid:admission.sid,requestId:admission.requestId,readRole,
    })) return null;
    return wake.token;
  } catch { return null; }
}

function projectCredential(message, credential) {
  if (message.role !== 'user' || message.source?.kind !== 'user') return message;
  const content = message.content.map(block=>{
    if (block.type !== 'text' || !block.text.includes(credential)) return block;
    const text = block.text.split('\n')
      .filter(line => !/^【(?:(?:当前)?会话令牌(?:更新)?|生活参数工具令牌)】/u.test(line) || !line.includes(credential))
      .join('\n').replaceAll(credential,'********');
    return {...block,text};
  });
  return content.some((block,index)=>block!==message.content[index]) ? {...message,content} : message;
}

export function registerQqNativeToolAdmission(ctx, {
  stateDir = QQ_STATE_DIR,
  usesNativeProvider = agent => agent.model.current()?.provider === 'deepseek-official',
  readRole = () => readCurrentCharacter({fresh:true}),
  wakeDriver = createQqParkedWakeDriver(),
} = {}) {
  const claims = new WeakMap();
  const registry = registerNativeQqToolCredentials(ctx, {
    resolveCredential(execution) {
      const agent = execution.agent;
      const claim = claims.get(agent);
      if (!claim?.scoped || !claim.signal || claim.signal.aborted || execution.signal?.aborted || sessionId(agent) !== claim.sid ||
          !registry.covers(agent)) return null;
      if (claim.purpose) {
        const selection = agent.model.current();
        if (selection?.provider !== 'deepseek-official' || selection.model !== claim.model) return null;
      }
      const credential = verifyAdmission(stateDir,claim,readRole);
      return credential === claim.credential ? {key:claim.key,token:credential} : null;
    },
  });
  if (!registry) return null;
  const resume = createQqNativePrequeueResume(ctx,{stateDir,readRole,isReady:isQqNativePrequeueReady,wakeDriver});

  function clear(agent) {
    if (!agent) return;
    claims.delete(agent);
    registry.disable(agent);
  }

  function markMounted(agent) {
    if (sessionId(agent)) mounted.set(agent, () => usesNativeProvider(agent) &&
      typeof agent.inbox?.splice === 'function' && registry.canEnable(agent));
  }

  ctx.on('agent/created', ({agent}) => {
    markMounted(agent);
    resume.observe(agent);
  });
  ctx.on('agent/disposed', ({agent}) => {
    mounted.delete(agent);
    clear(agent);
    resume.forget(agent);
  });

  ctx.on('agent/status', ({agent,status}) => {
    if (status === 'idle') {
      clear(agent);
      resume.observe(agent);
    }
  });
  ctx.effect?.(() => () => {
    resume.dispose();
    registry.dispose();
  });

  ctx.on('agent/pre-step', (payload, next) => {
    const {agent, turn, signal, messages, modelSelection} = payload;
    const marked = messages?.filter(message => message.source?.kind === 'user' && isQqNativePrequeue(firstText(message))) ?? [];
    if (!marked.length) return next();
    const claim = claims.get(agent);
    if (marked.length === 1 && signal && !signal.aborted && modelSelection?.provider === 'deepseek-official' &&
        claim?.prequeue && claim.turn === turn && claim.requestId === marked[0].source.rpcId &&
        claim.text === firstText(marked[0]) && claim.scoped && registry.covers(agent) &&
        verifyAdmission(stateDir,claim,readRole) === claim.credential) return next();

    // Claims are removed from the head. Restore the batch in its original
    // order without waking the interrupted driver or changing any IDs.
    const parked = [];
    const steering = [];
    if (signal && !signal.aborted && typeof agent.inbox?.splice === 'function') {
      for (const message of messages) {
        if (!marked.includes(message)) {
          steering.push(message);
          continue;
        }
        const text = firstText(message);
        const proof = readQqNativePrequeueParkingProof(prequeueEvidence(stateDir,{
          sid:sessionId(agent),requestId:message.source.rpcId,text,
        }));
        if (proof && currentRole(text,proof.key,readRole)) parked.push(message);
      }
      if (steering.length) agent.inbox.splice('next-step',0,0,steering);
      if (parked.length) agent.inbox.splice('next-turn',0,0,parked);
    }
    clear(agent);
    if (parked.length) resume.park(agent);
    return {kind:'reject'};
  }, {prepend:true});

  return {
    claim({agent,message,turn}) {
      const sid = sessionId(agent);
      const requestId = message?.source?.kind === 'user' ? message.source.rpcId : undefined;
      const text = firstText(message);
      const purpose = Boolean(requestId && isQqPurposeWake(text,requestId));
      const selection = agent?.model?.current?.();
      if (!sid || !Number.isSafeInteger(turn) || selection?.provider !== 'deepseek-official' ||
          (!purpose && !isQqNativeGrowthWake(text,requestId))) return clear(agent);
      const key = findQqRecallScene(stateDir,sid);
      if (!key) return clear(agent);
      const admission = {sid,key,turn,requestId,text,wakeId:qqWakeId(text),purpose,model:selection.model,prequeue:isQqNativePrequeue(text)};
      const credential = verifyAdmission(stateDir,admission,readRole);
      if (!credential) return clear(agent);
      const scoped = registry.enable(agent);
      if (!scoped) registry.disable(agent);
      claims.set(agent,{...admission,credential,scoped});
    },
    project({agent,turn,signal,messages:original},messages) {
      const claim = claims.get(agent);
      if (!claim || turn !== claim.turn) return messages;
      const continuation = claim.signal === signal;
      const admitted = original.find(message=>message.role === 'user' && message.source?.kind === 'user' &&
        message.source.rpcId === claim.requestId && message.content[0]?.text === claim.text);
      const presented = admitted?.id && messages.find(message=>message.id === admitted.id && message.source?.rpcId === claim.requestId);
      if (!signal || signal.aborted || (!presented && !continuation)) return messages;
      if (!claim.scoped) {
        if (claim.prequeue || claim.purpose || !presented || presented.content[0]?.type !== 'text' ||
            presented.content.some(block=>block.type === 'text' && block.text.includes(claim.credential)) ||
            verifyAdmission(stateDir,claim,readRole) !== claim.credential) return messages;
        return messages.map(message=>message === presented ? {...message,content:[
          {...message.content[0],text:message.content[0].text+`\n\n【会话令牌更新】${claim.credential}`},
          ...message.content.slice(1),
        ]} : message);
      }
      claim.signal = signal;
      const projected = messages.map(message=>{
        const withoutCredential = projectCredential(message,claim.credential);
        if (!claim.prequeue || message !== presented || firstText(withoutCredential) === '') return withoutCredential;
        const body = stripQqNativePrequeueMarker(firstText(withoutCredential));
        if (body === firstText(withoutCredential)) return withoutCredential;
        return {...withoutCredential,content:[{...withoutCredential.content[0],text:body},...withoutCredential.content.slice(1)]};
      });
      return projected.some((message,index)=>message !== messages[index]) ? projected : messages;
    },
  };
}
