import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { BILI_SESSION_PREFIX } from './bili-session-workspace.js';
import { BILI_DIR } from './paths.js';
import { inspectQqCompactSummarySources } from './qq-compact-summary-sources.js';
import { createQqCompactionReceipts } from './qq-compaction-receipts.js';
import { qqCompactionContentHash } from './qq-recall-receipts.js';
import { whaleRecallContextName } from './whale-recall-tool.js';
import { biliActionContextName } from './bili-action-packet.js';
import { prepareBiliCompactionMetrics } from './bili-compaction-metrics.js';

const biliContexts = new Set(['surfcore:bili-growth', 'surfcore:whale-shared', whaleRecallContextName, biliActionContextName]);
const independentSession = /^bili-whale-scope-(?:local|[0-9a-f]{24})-[0-9a-f-]{36}$/u;
const omittedSummary = '早先的 B 站摘要包含已经停用的记忆背景。需要旧事实时，请重新查证。';
const originalContent = message => message.content;
export const biliCheckpointOmissionSource = 'surfcore:bili-compact-checkpoint-omitted';

export function isBiliCompactionSession(id) {
  return typeof id === 'string' && (id.startsWith(BILI_SESSION_PREFIX) || independentSession.test(id));
}

export function createBiliCompactionReceipts({ stateDir = path.join(BILI_DIR, 'compaction') } = {}) {
  return createQqCompactionReceipts({ stateDir });
}

function isBiliContext(section) {
  return biliContexts.has(section?.name);
}

function snapshotSections(message) {
  const source = message.source;
  return message.role === 'user' && source?.kind === 'runtime-context' && source.form === 'snapshot' &&
    Array.isArray(source.sections) ? source.sections : [];
}

function renderedBody(sections) {
  return sections.map(section => section?.text ?? '').join('\n\n')
    .replace(/<\/system-reminder\s*>/gi, tag => `<\\${tag.slice(1)}`);
}

function stripBiliContext(message, sections) {
  const remaining = sections.filter(section => !isBiliContext(section));
  if (remaining.length === 0) return null;
  // Rebuild from the remaining structured contributions so no part of the old rendered body is replayed.
  const text = `<system-reminder>\nThe following information describes your current session:\n\n${renderedBody(remaining)}\n</system-reminder>`;
  return { ...message, source: { ...message.source, sections: remaining }, content: [{ type: 'text', text }] };
}

export function createBiliSummaryProjector({ session, receipts = createBiliCompactionReceipts(),
  acceptsSession = isBiliCompactionSession } = {}) {
  const sessionId = session?.header?.id ?? session?.id;
  if (!acceptsSession(sessionId) || typeof session?.eventAt !== 'function') return originalContent;
  const readEvent = seq => session.eventAt(seq);
  const changesByCheckpoint = new Map();
  let nodes;

  function omittedFromInput(message, summary, checkpoint) {
    if (!changesByCheckpoint.has(checkpoint.seq)) {
      const start = readEvent(checkpoint.sourceEventSeqs[0]);
      const end = readEvent(checkpoint.seq + 1);
      const committed = end?.type === 'compaction/end' && end.seq === checkpoint.seq + 1 && end.data?.error === undefined &&
        end.data?.compactionId === summary.data.compactionId && end.data?.sourceCommandId === summary.data.sourceCommandId &&
        end.data?.turn === start?.data?.turn;
      const changes = committed ? receipts.read(sessionId, summary, checkpoint) ?? [] : [];
      changesByCheckpoint.set(checkpoint.seq, new Map(changes.filter(change => change.omitted).map(change => [change.messageId, change.sourceHash])));
    }
    const expected = changesByCheckpoint.get(checkpoint.seq).get(message.id);
    return expected !== undefined && expected === qqCompactionContentHash(message.content);
  }

  return (message, seq) => {
    if (message.role !== 'user' || message.source?.kind !== 'compact-checkpoint' || !message.id) return message.content;
    if (seq === undefined) {
      if (!nodes) {
        nodes = new Map();
        for (const node of session.surface?.nodes ?? []) {
          const event = readEvent(node);
          if (event?.type === 'user/message' && event.data?.source?.kind === 'compact-checkpoint') nodes.set(event.data.id, node);
        }
      }
      seq = nodes.get(message.id);
    }
    const checkpoint = Number.isSafeInteger(seq) ? readEvent(seq) : undefined;
    if (checkpoint?.type !== 'user/message' || checkpoint.data?.id !== message.id ||
        checkpoint.data?.source?.compactionId !== message.source.compactionId ||
        qqCompactionContentHash(checkpoint.data.content) !== qqCompactionContentHash(message.content)) return message.content;
    const status = inspectQqCompactSummarySources(seq, {
      readEvent,
      projectRecall: originalContent,
      isStaleUserMessage: (original, { summary, checkpoint: destination }) =>
        snapshotSections(original).some(isBiliContext) && !omittedFromInput(original, summary, destination),
      readInputMessage: (summary, event, destination) =>
        event.type === 'user/message' && omittedFromInput(event.data, summary, destination) ? null : undefined,
    });
    return status === 'stale' ? [{ type: 'text', text: omittedSummary }] : message.content;
  };
}

export function createBiliCheckpointReplacer({ receipts = createBiliCompactionReceipts(),
  acceptsSession = isBiliCompactionSession } = {}) {
  const checked = new WeakMap();
  return session => {
    if (!acceptsSession(session?.header?.id ?? session?.id) || !Array.isArray(session?.surface?.nodes) ||
        typeof session.eventAt !== 'function' || typeof session.append !== 'function') return;
    const { nodes, contentGeneration } = session.surface;
    const previous = checked.get(session);
    if (Number.isSafeInteger(contentGeneration) && previous?.contentGeneration === contentGeneration &&
        previous.tail === nodes.at(-1)) return;
    const project = createBiliSummaryProjector({ session, receipts, acceptsSession });
    for (const seq of [...nodes]) {
      const original = session.eventAt(seq);
      if (original?.type !== 'user/message' || original.data?.source?.kind !== 'compact-checkpoint') continue;
      const content = project(original.data, seq);
      if (content === original.data.content) continue;
      session.append('user/message', { ...original.data, id: randomUUID(), source: { kind: biliCheckpointOmissionSource }, content },
        { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] });
    }
    checked.set(session, { contentGeneration: session.surface.contentGeneration, tail: session.surface.nodes.at(-1) });
  };
}

export function createBiliCompactionEngine(BasicCompactionEngine, { receipts = createBiliCompactionReceipts(),
  acceptsSession = isBiliCompactionSession, recordMetrics } = {}) {
  return class BiliCompactionEngine extends BasicCompactionEngine {
    summarize(input, agent, signal) {
      const session = agent.session;
      if (signal?.aborted || !acceptsSession(session?.header?.id ?? session?.id)) return super.summarize(input, agent, signal);
      const projectSummary = createBiliSummaryProjector({ session, receipts, acceptsSession });
      const changes = [];
      let changed = false;
      const messages = [];
      for (const message of input.messages) {
        const sections = snapshotSections(message);
        const content = projectSummary(message);
        const projected = sections.some(isBiliContext) ? stripBiliContext(message, sections)
          : content !== message.content ? { ...message, content } : message;
        if (projected !== message) {
          changed = true;
          if (message.id) changes.push({ messageId: message.id, sourceHash: qqCompactionContentHash(message.content), omitted: true });
        }
        if (projected) messages.push(projected);
      }
      const projected = changed ? { ...input, messages } : input;
      const report = prepareBiliCompactionMetrics(input, projected, recordMetrics);
      let result;
      try {
        result = super.summarize(projected, agent, signal);
      } catch (error) {
        report?.('failed');
        throw error;
      }
      if (!changes.length && !report) return result;
      return Promise.resolve(result).then(summary => {
        if (changes.length) receipts.stage(session, summary, changes);
        report?.('returned', summary);
        return summary;
      }, error => {
        report?.('failed');
        throw error;
      });
    }
  };
}
