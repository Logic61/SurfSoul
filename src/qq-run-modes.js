const names = Object.freeze({ chat: 'chat', reserved: 'reserved', simulation: 'reserved2', reserved2: 'reserved2', 'closed-agent': 'closed-agent' });

export function resolveRunMode(value, { persisted = false, policy = process.env.SURFCORE_QQ_LEGACY_MODES } = {}) {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  if (!Object.hasOwn(names, name)) return null;
  if (name === 'chat' || name === 'reserved') {
    if (policy === 'off' || (!persisted && policy !== 'on')) return null;
  }
  return names[name];
}

export function selectableRunModes(policy = process.env.SURFCORE_QQ_LEGACY_MODES) {
  return Object.keys(names).filter(name => resolveRunMode(name, { policy }));
}
