const maxWork = 8192;
const messageEvents = new Set(['system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result']);

function isCheckpoint(event) {
  return event.type === 'user/message' && event.data?.source?.kind === 'compact-checkpoint';
}

function sameTextBlocks(left, right) {
  return Array.isArray(left) && Array.isArray(right) && left.length === right.length &&
    left.every((block, index) => block?.type === 'text' && typeof block.text === 'string' &&
      right[index]?.type === 'text' && block.text === right[index].text);
}

function checkpointInputs(checkpoint, read) {
  const { seq, surfaceOp, sourceEventSeqs, data } = checkpoint;
  const compactionId = data.source.compactionId;
  if (!compactionId || surfaceOp?.op !== 'replace' || !Array.isArray(sourceEventSeqs)) return null;
  const [startSeq, summarySeq] = sourceEventSeqs;
  if (summarySeq !== seq - 1 || !(startSeq < summarySeq)) return null;
  const start = read(startSeq);
  const summary = read(summarySeq);
  if (start?.type !== 'compaction/start' || summary?.type !== 'compaction/summary') return null;
  if (start.data?.compactionId !== compactionId || summary.data?.compactionId !== compactionId ||
      start.data.sourceCommandId !== data.source.sourceCommandId ||
      summary.data.sourceCommandId !== data.source.sourceCommandId) return null;
  const { shadowedRange, shadowedSeqs, summary: blocks } = summary.data;
  if (!Array.isArray(shadowedSeqs) || !shadowedSeqs.length || shadowedSeqs.length > maxWork ||
      sourceEventSeqs.length !== shadowedSeqs.length + 2 ||
      shadowedRange?.start !== surfaceOp.startSeq || shadowedRange?.end !== surfaceOp.endSeq ||
      shadowedSeqs[0] !== surfaceOp.startSeq || shadowedSeqs.at(-1) !== surfaceOp.endSeq ||
      new Set(shadowedSeqs).size !== shadowedSeqs.length ||
      !shadowedSeqs.every((source, index) => Number.isSafeInteger(source) && source >= 0 &&
        source < startSeq && source === sourceEventSeqs[index + 2])) return null;
  const content = data.content;
  if (!Array.isArray(content) || content.length < 3 ||
      content[0]?.type !== 'text' || !content[0].text?.endsWith('\n\n<compacted-summary>') ||
      content.at(-1)?.type !== 'text' || content.at(-1).text !== '</compacted-summary>' ||
      !sameTextBlocks(content.slice(1, -1), blocks)) return null;
  return { summary, shadowedSeqs };
}

function requestMessage(readInputMessage, summary, source, checkpoint, original) {
  let actual;
  try { actual = readInputMessage?.(summary, source, checkpoint); }
  catch { return original; }
  if (actual === null) return null;
  if (!actual || actual.id !== original.id || actual.role !== original.role) return original;
  if (original.role === 'tool' && actual.toolCallId === original.toolCallId && actual.isError === original.isError &&
      Array.isArray(actual.content) && actual.content.length === 1 &&
      actual.content[0]?.type === 'text' && typeof actual.content[0].text === 'string') return actual;
  return original;
}

/**
 * Check a DSH checkpoint in an already bound QQ session for changed recall input.
 * Traverses only the exact selected consecutive surface nodes, including nested
 * basic checkpoints. It does not attribute the content of ordinary assistant
 * messages to older requests. Scope and current source authorization stay with
 * the caller's recall projector.
 *
 * readEvent reads an immutable event by its absolute seq. toolName resolves the
 * call for a selected result and may use the same bounded read function.
 * projectRecall returns the message's original content reference if unchanged.
 * An optional trusted readInputMessage(summaryEvent, sourceEvent, checkpointEvent)
 * can return the tool message handed to the summarizer. A provider adapter may
 * narrow it further. null proves omission of a tool result or prior checkpoint.
 * Absent or invalid proof falls back to the immutable selected node. Ordinary
 * compaction records do not store this input projection.
 * isStaleUserMessage can check a bridge-authored message or a named runtime
 * context against caller-owned proof that its contribution was omitted.
 *
 * A broken or over-budget graph is 'unverifiable'; callers must not equate it
 * with 'unaffected'. 'unaffected' covers this direct recall check only.
 */
export function inspectQqCompactSummarySources(checkpointSeq, {
  readEvent, projectRecall, toolName, readInputMessage, isStaleUserMessage, isStaleToolMessage,
} = {}) {
  let remaining = maxWork;
  const events = new Map();
  const read = seq => {
    if (!Number.isSafeInteger(seq) || seq < 0) return undefined;
    if (!events.has(seq)) {
      if (remaining <= 0) throw new RangeError('QQ checkpoint source limit');
      remaining -= 1;
      const event = readEvent(seq);
      events.set(seq, event?.seq === seq ? event : undefined);
    }
    return events.get(seq);
  };
  try {
    const root = read(checkpointSeq);
    if (!root) return 'unverifiable';
    if (!isCheckpoint(root)) return 'unaffected';

    const visited = new Set([root.seq]);
    const pending = [root];
    let uncertain = false;
    while (pending.length) {
      const checkpoint = pending.pop();
      const selected = checkpointInputs(checkpoint, read);
      if (!selected) {
        uncertain = true;
        continue;
      }
      const { summary, shadowedSeqs } = selected;
      remaining -= shadowedSeqs.length;
      if (remaining < 0) return 'unverifiable';
      for (const seq of shadowedSeqs) {
        const event = read(seq);
        if (!event || !messageEvents.has(event.type)) {
          uncertain = true;
          continue;
        }
        if (event.type === 'user/message' &&
            isStaleUserMessage?.(event.data, { summary, event, checkpoint })) return 'stale';
        const priorCheckpoint = isCheckpoint(event);
        if (!priorCheckpoint && event.type !== 'tool/result') continue;
        const original = priorCheckpoint ? event.data : event.data?.message;
        if (event.data?.error || original?.isError) continue;
        if (!original?.id || !Array.isArray(original.content) ||
            (priorCheckpoint ? original.role !== 'user' : original.role !== 'tool' || !original.toolCallId)) {
          uncertain = true;
          continue;
        }
        const message = requestMessage(readInputMessage, summary, event, checkpoint, original);
        if (message === null) continue;
        if (priorCheckpoint) {
          if (!visited.has(seq)) {
            visited.add(seq);
            pending.push(event);
          }
        } else {
          const name=toolName?.(event,read);
          if (isStaleToolMessage?.(original,name,{summary,event,checkpoint}) || projectRecall(message,name)!==message.content) return 'stale';
        }
      }
    }
    return uncertain ? 'unverifiable' : 'unaffected';
  } catch {
    return 'unverifiable';
  }
}
