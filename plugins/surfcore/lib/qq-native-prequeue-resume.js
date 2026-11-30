import fs from 'node:fs';
import path from 'node:path';
import { isCurrentQqNativeWakeRole } from '../../../src/qq-growth-wake.js';
import { isQqNativePrequeue, readQqNativePrequeueReceipt } from '../../../src/qq-native-prequeue-receipts.js';

const required = ['mcp__snowluma__qq_send_message', 'mcp__snowluma__qq_get_recent_messages'];

function sameHead(left, right) {
  return left && right && left.id === right.id && left.requestId === right.requestId && left.content === right.content;
}

function sceneAllowed(configFile, key) {
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8').replace(/^\uFEFF/u, ''));
  const [kind, id] = key.split(':');
  const allow = config.allow?.[kind] ?? config.allow?.[kind + 's'] ?? [];
  const deny = config.deny?.[kind] ?? config.deny?.[kind + 's'] ?? [];
  return !deny.map(String).includes(id) && (allow.length ? allow.map(String).includes(id) : config.allowAllWhenEmpty === true);
}

export function createQqNativePrequeueResume(ctx, { stateDir, readRole, isReady, wakeDriver }) {
  const configFile = path.resolve(stateDir, '..', 'config.json');
  const tracked = new Map();
  const attempts = new WeakMap();
  const currentTools = () => required.map(name => ctx.tools.get(name));
  let sources = currentTools();
  let generation = 0;
  let disposed = false;

  function authorizedHead(agent) {
    try {
      const sessionId = agent?.session?.header?.id;
      const message = agent?.inbox?.nextTurn?.[0];
      if (!sessionId || typeof message?.id !== 'string' || message.role !== 'user' || message.source?.kind !== 'user' ||
          message.content?.length !== 1 || message.content[0]?.type !== 'text' || !isQqNativePrequeue(message.content[0].text)) return null;
      const head = { id: message.id, requestId: message.source.rpcId, content: message.content[0].text, message };
      const receipt = readQqNativePrequeueReceipt({stateDir, sessionId, requestId:head.requestId, content:head.content});
      if (!receipt || !sceneAllowed(configFile, receipt.key) || !isCurrentQqNativeWakeRole(head.content, receipt.key, readRole())) return null;
      return head;
    } catch { return null; }
  }

  function attempted(agent, head) {
    const previous = attempts.get(agent);
    return previous?.generation === generation && sameHead(previous.head, head);
  }

  function schedule(agent, entry) {
    if (entry.waiting || agent.status !== 'idle' || attempted(agent, entry.head) || !sources.every(Boolean) ||
        typeof agent.whenIdle !== 'function') return;
    entry.waiting = true;
    queueMicrotask(async () => {
      try {
        if (disposed || tracked.get(agent) !== entry || agent.status !== 'idle') return;
        await agent.whenIdle();
        if (disposed || tracked.get(agent) !== entry) return;
        const current = authorizedHead(agent);
        if (!sameHead(entry.head, current)) {
          tracked.delete(agent);
          return;
        }
        // Starting the native driver can drain the entire FIFO. Leave any
        // other turn or steering input for its own genuine wake.
        if (agent.status !== 'idle' || agent.inbox.nextTurn.length !== 1 || agent.inbox.nextStep.length !== 0 ||
            !sources.every(Boolean) || !isReady(agent) || attempted(agent, current)) return;
        // The version-gated driver repeats the raw head and genuine idle checks.
        if (wakeDriver(agent, current.message)) attempts.set(agent, {generation, head:current});
      } catch {
        if (tracked.get(agent) === entry) tracked.delete(agent);
      } finally {
        entry.waiting = false;
      }
    });
  }

  function observe(agent) {
    if (disposed) return;
    const head = authorizedHead(agent);
    if (!head) { tracked.delete(agent); return; }
    const previous = tracked.get(agent);
    const entry = sameHead(previous?.head, head) ? previous : {head, waiting:false};
    tracked.set(agent, entry);
    schedule(agent, entry);
  }

  const off = ctx.on('tools/change', () => {
    if (disposed) return;
    const next = currentTools();
    if (next.every((source,index) => source === sources[index])) return;
    sources = next;
    generation++;
    for (const [agent, entry] of tracked) schedule(agent, entry);
  });

  return {
    observe,
    park: observe,
    forget(agent) {
      tracked.delete(agent);
      attempts.delete(agent);
    },
    dispose() {
      disposed = true;
      tracked.clear();
      if (typeof off === 'function') off();
    },
  };
}
