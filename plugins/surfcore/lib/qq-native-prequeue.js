import { isIP } from 'node:net';
import { recordQqNativePrequeueReceipt, verifyQqNativePrequeueOffer } from '../../../src/qq-native-prequeue-receipts.js';
import { isLoopbackReq, json, readBody, sameOrigin } from './http-guard.js';
import { QQ_STATE_DIR } from './paths.js';
import { isQqNativePrequeueReady } from './qq-native-tool-admission.js';

export const QQ_NATIVE_PREQUEUE_PATH = '/dsh-surfcore/api/qq-native-prequeue';

const requestIdPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/u;
const refuse = code => ({ ok:false,code });
const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key=>Object.hasOwn(value,key));

function fromLocalSocket(req) {
  const remote = req.socket?.remoteAddress;
  if (typeof remote !== 'string') return false;
  if (remote === '::1') return true;
  const address = remote.toLowerCase().replace(/^::ffff:/u,'');
  return isIP(address) === 4 && address.startsWith('127.');
}

export async function admitQqNativePrompt(ctx, body, {stateDir=QQ_STATE_DIR,signal=AbortSignal.timeout(15000)}={}) {
  if (!exactKeys(body,['sessionId','requestId','content']) || typeof body.sessionId !== 'string' ||
      !body.sessionId || body.sessionId.length > 180 || /[\0\r\n]/u.test(body.sessionId) ||
      typeof body.requestId !== 'string' || !requestIdPattern.test(body.requestId) ||
      !Array.isArray(body.content) || !body.content.length) return refuse('not_admitted');
  if (body.content.length !== 1 || body.content[0]?.type !== 'text') return refuse('unsupported');
  const part = body.content[0];
  if (!exactKeys(part,['type','text']) || typeof part.text !== 'string' || !part.text.trim()) return refuse('not_admitted');

  const {sessionId,requestId} = body;
  const evidence = {stateDir,sessionId,requestId,content:part.text};
  let offer;
  const beforePrompt = code => {
    const alreadyRecorded = offer?.previouslyRecorded || (offer && verifyQqNativePrequeueOffer(evidence)?.previouslyRecorded);
    return refuse(alreadyRecorded ? 'uncertain' : code);
  };
  let dispatched = false;
  try {
    offer = verifyQqNativePrequeueOffer(evidence);
    if (!offer) return refuse('not_admitted');
    const controller = ctx.get('sessionController');
    const presets = ctx.get('agentPresets');
    const agents = ctx.get('agents');
    if (typeof controller?.resolveAgent !== 'function' || typeof controller.prompt !== 'function' ||
        typeof presets?.composedPreset !== 'function' || typeof agents?.get !== 'function') return beforePrompt('unsupported');
    if (signal.aborted) return beforePrompt('not_admitted');
    const {agent} = await controller.resolveAgent(sessionId);
    if (signal.aborted || !agent || agent.session?.header?.id !== sessionId || agents.get(sessionId) !== agent) {
      return beforePrompt('not_admitted');
    }
    if (presets.composedPreset(agent.ctx) !== 'qq-chat-v2' || !isQqNativePrequeueReady(agent)) {
      return beforePrompt('unsupported');
    }
    if (recordQqNativePrequeueReceipt(evidence)?.key !== offer.key) return beforePrompt('not_admitted');
    dispatched = true;
    const value = await controller.prompt({sessionId,requestId,mode:'queue',content:[{type:'text',text:part.text}]},signal);
    return value?.accepted === true ? {ok:true,value:{accepted:true}} : refuse('uncertain');
  } catch {
    return dispatched ? refuse('uncertain') : beforePrompt('not_admitted');
  }
}

export async function handleQqNativePrequeue(ctx, req, res, {stateDir=QQ_STATE_DIR}={}) {
  if (req.method !== 'POST') { json(res,405,refuse('not_admitted')); return; }
  if (!fromLocalSocket(req) || !isLoopbackReq(req) || !sameOrigin(req)) { json(res,403,refuse('not_admitted')); return; }
  if (!/^application\/json(?:\s*;|\s*$)/iu.test(String(req.headers?.['content-type'] ?? ''))) {
    json(res,415,refuse('not_admitted'));
    return;
  }
  try {
    const connection = ctx.get('connection');
    if (typeof connection?.requestRejection !== 'function') { json(res,403,refuse('not_admitted')); return; }
    const rejection = connection.requestRejection(req);
    if (rejection != null && rejection !== false) {
      json(res,rejection === 401 ? 401 : 403,refuse('not_admitted'));
      return;
    }
  } catch {
    json(res,403,refuse('not_admitted'));
    return;
  }

  const abort = new AbortController();
  const onClose = () => abort.abort();
  req.once('aborted',onClose);
  res.once?.('close',onClose);
  try {
    let body;
    try { body = JSON.parse(await readBody(req)); }
    catch { json(res,400,refuse('not_admitted')); return; }
    const signal = AbortSignal.any([abort.signal,AbortSignal.timeout(15000)]);
    if (req.aborted || res.destroyed) return;
    json(res,200,await admitQqNativePrompt(ctx,body,{stateDir,signal}));
  } finally {
    req.off('aborted',onClose);
    res.off?.('close',onClose);
  }
}
