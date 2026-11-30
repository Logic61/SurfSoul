import { rememberQqGrowthProjection } from '../../../src/qq-growth-wake.js';

const nativeProvider = 'deepseek-official';
const sendTools = new Set([
  'mcp__snowluma__qq_send_message',
  'mcp__snowluma__qq_reply',
  'mcp__snowluma__qq_send_group_message',
  'mcp__snowluma__qq_send_private_message',
]);

function usesProjection(request, binding, contextName) {
  if (!Array.isArray(request.messages)) return false;
  const incoming = request.messages.findLast(message => message?.role === 'user' && message.source?.kind === 'user');
  if (incoming?.id !== binding.messageId) return false;
  const snapshot = request.messages.findLast(message => message?.role === 'user' &&
    message.source?.kind === 'runtime-context' && message.source.form === 'snapshot');
  const sections = snapshot?.source.sections;
  if (!Array.isArray(sections) || !sections.some(section => section?.name === contextName && section.text === binding.text)) return false;
  const block = snapshot.content?.length === 1 && snapshot.content[0];
  // The host escapes reminder terminators when rendering named sections.
  const rendered = binding.text.replace(/<\/system-reminder\s*>/gi, tag => `<\\${tag.slice(1)}`);
  return block?.type === 'text' && typeof block.text === 'string' && block.text.includes(rendered);
}

async function* observeStream(stream, attempt) {
  for await (const chunk of stream) {
    if (attempt.finish !== undefined) attempt.invalid = true;
    if (chunk?.type === 'finish') attempt.finish = chunk.reason?.kind ?? null;
    if (chunk?.type === 'block-end') {
      const block = chunk.block;
      if (block?.type === 'tool-call' && typeof block.id === 'string') {
        attempt.calls.set(block.id, !attempt.calls.has(block.id) && sendTools.has(block.name) ? block.name : null);
      }
    }
    yield chunk;
  }
  attempt.drained = true;
}

function deliveredReply(result, key) {
  if (!result || result.isError || result.error || result.approval) return null;
  const block = result.content?.length === 1 && result.content[0];
  if (block?.type !== 'text' || typeof block.text !== 'string' || block.text.length > 65536) return null;
  try {
    const reply = JSON.parse(block.text);
    const id = reply?.messageIds?.[0];
    return reply?.ok === true && reply.key === key && reply.sent === 1 && reply.failed === 0 &&
      Array.isArray(reply.messageIds) && reply.messageIds.length === 1 && typeof id === 'string' && /^-?[1-9]\d*$/u.test(id)
      ? id : null;
  } catch { return null; }
}

export function registerNativeQqExpressionReceipts(ctx, { stateDir, contextName } = {}) {
  if (typeof ctx.on !== 'function' || typeof ctx.get?.('llm')?.stream !== 'function' ||
      typeof ctx.get?.('tools')?.execute !== 'function') return null;
  const byAgent = new WeakMap();
  const bySignal = new WeakMap();

  function current(binding) {
    return binding && byAgent.get(binding.agent) === binding && !binding.signal.aborted &&
      binding.agent.session === binding.session && binding.session.header?.id === binding.receipt.sid;
  }

  ctx.on('llm/stream', (request, next) => {
    const binding = bySignal.get(request?.signal);
    if (!current(binding) || request.provider !== nativeProvider || request.model !== binding.model ||
        request.sessionId !== binding.receipt.sid || request.purpose !== undefined) return next();
    binding.attempt = null;
    if (!usesProjection(request,binding,contextName)) return next();
    const attempt = { calls:new Map() };
    binding.attempt = attempt;
    return observeStream(next(),attempt);
  }, { prepend:true });

  ctx.on('agent/assistant-stream', ({agent,frame}) => {
    const binding = byAgent.get(agent);
    const attempt = binding?.attempt;
    if (!current(binding) || !attempt) return;
    if (frame?.type === 'start') {
      if (attempt.start || typeof frame.attemptId !== 'string' || !Number.isSafeInteger(frame.turn) ||
          !Number.isSafeInteger(frame.step)) attempt.invalid = true;
      attempt.start = { id:frame.attemptId, turn:frame.turn, step:frame.step };
      return;
    }
    const outcome = frame?.outcome;
    if (frame?.type !== 'end' || !attempt.start || frame.attemptId !== attempt.start.id || !attempt.drained ||
        attempt.invalid || attempt.finish !== 'tool-calls' || outcome?.kind !== 'committed' ||
        outcome.eventType !== 'assistant/message' || !Number.isSafeInteger(outcome.seq)) return;
    const event = binding.session.eventAt?.(outcome.seq);
    const result = event?.data;
    if (event?.type !== 'assistant/message' || result?.interrupted || result?.turn !== attempt.start.turn ||
        result?.step !== attempt.start.step || result?.message?.source?.provider !== nativeProvider ||
        result?.message?.source?.model !== binding.model) return;
    // This durable output is committed before the host dispatches its tools.
    const sends = (result.message.content ?? []).filter(block => block?.type === 'tool-call' && sendTools.has(block.name));
    if (sends.length !== 1) return;
    const [send] = sends;
    if (attempt.calls.get(send.id) === send.name) attempt.accepted = {id:send.id,name:send.name};
  });

  ctx.on('tools/result', (exec,result) => {
    const binding = byAgent.get(exec?.agent);
    const attempt = binding?.attempt;
    const accepted = attempt?.accepted;
    if (!current(binding) || exec.signal !== binding.signal || exec.parent !== undefined ||
        (exec.rootCallId !== undefined && exec.rootCallId !== exec.callId) || !sendTools.has(exec.name) ||
        accepted?.id !== exec.callId || accepted?.name !== exec.name) return;
    attempt.accepted = undefined;
    const replyId = deliveredReply(result,binding.receipt.key);
    if (replyId) rememberQqGrowthProjection(stateDir,{...binding.receipt,replyId});
  });

  function refresh({agent,signal,model,messageId,receipt,text}) {
    if (!agent) return;
    const previous = byAgent.get(agent);
    if (previous) bySignal.delete(previous.signal);
    byAgent.delete(agent);
    const session = agent.session;
    if (!signal || signal.aborted || !receipt || session?.header?.id !== receipt.sid ||
        typeof session?.eventAt !== 'function' || !model || !messageId || !text) return;
    const binding = {agent,session,signal,model,messageId,receipt,text};
    byAgent.set(agent,binding);
    bySignal.set(signal,binding);
  }

  return { refresh };
}
