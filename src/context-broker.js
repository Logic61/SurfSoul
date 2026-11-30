// Costs use characters (or slots for tool lists). The caller chooses a single unit per selection.
// Current instructions, inbound requests and receipts required for the next action are mandatory.
export function chooseContextBlocks(blocks, { budget, limit = Infinity, measure } = {}) {
  if (!(budget >= 0) || !(limit >= 0)) throw new RangeError('invalid context budget');
  const candidates = blocks.map((block, index) => {
    if (!block.source || !Number.isFinite(block.cost) || block.cost < 0) throw new TypeError('invalid context block');
    return { block, index };
  });
  const selected = new Set();
  let cost = 0;
  const admit = ({ block, index }) => { selected.add(index); cost += block.cost; };
  for (const item of candidates) if (item.block.required) admit(item);
  const current = extra => candidates.filter(item => selected.has(item.index) || item === extra).map(item => item.block);
  if (measure) cost = measure(current());
  const blockedPrefixes = new Set();
  const optional = candidates.filter(({ block }) => !block.required && (!block.requireEvidence || block.verified));
  optional.sort((a, b) => (b.block.benefit ?? 0) - (a.block.benefit ?? 0) || a.index - b.index);
  for (const item of optional) {
    if (selected.size >= limit || blockedPrefixes.has(item.block.prefix)) continue;
    const nextCost = measure ? measure(current(item)) : cost + item.block.cost;
    if (nextCost <= budget) {
      admit(item);
      cost = nextCost;
    } else if (item.block.prefix) {
      // A cutoff in ordered unread context cannot acknowledge or jump over an unseen message.
      blockedPrefixes.add(item.block.prefix);
    }
  }
  return {
    selected: candidates.filter(({ index }) => selected.has(index)).map(({ block }) => block),
    omitted: candidates.filter(({ index }) => !selected.has(index)).map(({ block }) => block.source),
    cost, overflow: Math.max(0, cost - budget),
  };
}

export const QQ_CONTEXT_LIMITS = Object.freeze({
  wakeMaxChars: [6000, 500, 20000], wakeMessageLimit: [12, 1, 100], wakeRecentLimit: [4, 0, 20],
  previousChars: 4800, previousMessages: 30, menuThreshold: 24, loadTools: 12, receiptChars: 6000,
});

export function wakeContextLimits(values = {}) {
  const limits = {};
  for (const name of ['wakeMaxChars', 'wakeMessageLimit', 'wakeRecentLimit']) {
    const [fallback, min, max] = QQ_CONTEXT_LIMITS[name];
    const value = Number(values[name] ?? fallback);
    limits[name] = Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback;
  }
  return limits;
}
