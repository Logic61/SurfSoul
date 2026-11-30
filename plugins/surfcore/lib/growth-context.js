import { randomUUID } from 'node:crypto';

/** Persistent conversations may still contain earlier versions of this block. */
export function currentGrowthContext(approved = '') {
  return [
    '【当前成长投影】以下是当前全部可用的已批准调整。旧对话或摘要中的调整若未列在这里，停止沿用。',
    approved || '当前无可用的已批准调整。',
  ].join('\n');
}

export function canReplaceGrowthContext(session) {
  return Array.isArray(session?.surface?.nodes) && typeof session.eventAt === 'function' && typeof session.append === 'function';
}

function runtimeBody(sections) {
  return sections.map(section => section.text).join('\n\n')
    .replace(/<\/system-reminder\s*>/gi, tag => `<\\${tag.slice(1)}`);
}

export function createGrowthContextReplacer(contextName) {
  const checked = new WeakMap();
  return function replaceExpiredContext(session, current) {
    const { nodes, contentGeneration } = session.surface;
    const lastCheck = checked.get(session);
    if (Number.isSafeInteger(contentGeneration) && lastCheck?.contentGeneration === contentGeneration &&
        lastCheck.tail === nodes.at(-1) && lastCheck.current === current) return;
    for (const seq of [...nodes]) {
      const event = session.eventAt(seq);
      const message = event?.data;
      if (event?.type !== 'user/message' || message?.source?.kind !== 'runtime-context' || message.source.form !== 'snapshot') continue;
      const sections = message.source.sections;
      const own = sections?.find(section => section.name === contextName);
      if (!own || own.text === current) continue;
      const next = sections.filter(section => section !== own);
      const content = message.content[0];
      const before = `\n\n${runtimeBody(sections)}\n</system-reminder>`;
      if (message.content.length !== 1 || content?.type !== 'text' || !content.text.endsWith(before)) {
        throw Error(`Unrecognized runtime context snapshot for ${contextName}`);
      }
      const text = next.length ? content.text.slice(0, -before.length) + `\n\n${runtimeBody(next)}\n</system-reminder>`
        : '<system-reminder>Earlier SurfCore context is no longer active.</system-reminder>';
      // Replace the model-facing node while retaining the original event and the other named contexts.
      session.append('user/message', { ...message, id: randomUUID(), source: { ...message.source, sections: next },
        content: [{ ...content, text }] }, { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] });
    }
    checked.set(session, { contentGeneration: session.surface.contentGeneration, tail: session.surface.nodes.at(-1), current });
  };
}
