const managedName = /^mcp__(?:snowluma__qq|life-settings__life)_[a-z0-9_]+$/u;
const sceneKey = /^(?:group|private):\d+$/u;
const sessionCredential = /^(?:[a-f0-9]{32}|[a-f0-9]{48})$/u;
const essential = ['mcp__snowluma__qq_send_message', 'mcp__snowluma__qq_get_recent_messages'];
const credentialFields = new Set(['token', 'agenttoken', 'sessiontoken', 'xagenttoken', 'authorization']);
const directTargets = new Map([
  ['mcp__snowluma__qq_reply', ['group', 'groupId']],
  ['mcp__snowluma__qq_send_group_message', ['group', 'groupId']],
  ['mcp__snowluma__qq_send_private_message', ['private', 'userId']],
]);
let ownedChanges = 0;

function requiresCredential(definition) {
  return managedName.test(definition.name) && definition.parameters?.type === 'object' &&
    definition.parameters.properties && Object.hasOwn(definition.parameters.properties, 'token');
}

function publicDescription(value) {
  if (typeof value !== 'string') return value;
  return value.split(/(?<=[。；，\n])/u)
    .filter(clause => !/(?:会话令牌|\btoken\b)/iu.test(clause)).join('').trim();
}

function redactExact(value, credential) {
  if (typeof value === 'string') return value.replaceAll(credential, '********');
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const next = value.map(item => redactExact(item, credential));
    return next.some((item, index) => item !== value[index]) ? next : value;
  }
  let changed = false;
  const next = Object.entries(value).map(([key, item]) => {
    const name = key.replaceAll(credential, '********');
    const redacted = redactExact(item, credential);
    changed ||= name !== key || redacted !== item;
    return [name, redacted];
  });
  return changed ? Object.fromEntries(next) : value;
}

function createScopedDefinition(source, canDispatch, resolveCredential) {
  const { token: _token, ...properties } = source.parameters.properties;
  const parameters = { ...source.parameters, properties };
  if (Array.isArray(parameters.required)) parameters.required = parameters.required.filter(name => name !== 'token');
  const usesKey = Object.hasOwn(properties, 'key');
  const byExecution = new WeakMap();
  const safeContent = (method, execution, result) => {
    try {
      const content = source[method]?.(execution, result);
      const token = byExecution.get(execution);
      return token ? redactExact(content, token) : content;
    } catch {
      throw Error('QQ 工具结果无法读取。');
    }
  };
  return {
    ...source,
    description: publicDescription(source.description),
    parameters,
    async execute(args, execution) {
      if (!canDispatch(execution) || !args || typeof args !== 'object' || Array.isArray(args) ||
          Object.keys(args).some(key => credentialFields.has(key.replace(/[-_]/gu, '').toLowerCase()))) {
        throw Error('QQ 工具的会话授权不可用。');
      }
      const [kind, field] = directTargets.get(source.name) ?? [];
      const target = args[field];
      if (field && typeof target !== 'string' && typeof target !== 'number') throw Error('QQ 工具的会话授权不可用。');
      const requestedKey = field ? `${kind}:${String(target).trim()}` : args.key;
      let binding;
      try { binding = resolveCredential(execution, { name: source.name, key: requestedKey }); }
      catch { throw Error('QQ 工具的会话授权不可用。'); }
      if (!binding || typeof binding.key !== 'string' || !sceneKey.test(binding.key) ||
          typeof binding.token !== 'string' || !sessionCredential.test(binding.token) ||
          (requestedKey !== undefined && requestedKey !== binding.key) ||
          redactExact(args, binding.token) !== args || execution.signal?.aborted || !canDispatch(execution)) {
        throw Error('QQ 工具的会话授权不可用。');
      }
      byExecution.set(execution, binding.token);
      try {
        const input = { ...args, ...(usesKey ? { key: binding.key } : {}), token: binding.token };
        return redactExact(await source.execute(input, execution), binding.token);
      } catch (error) {
        const message = typeof error?.message === 'string' ? error.message : 'QQ 工具调用失败。';
        const safeError = new Error(redactExact(message, binding.token));
        if (error?.name === 'AbortError') safeError.name = error.name;
        throw safeError;
      }
    },
    projectContent(execution, result) {
      return safeContent('projectContent', execution, result);
    },
    finalizeContent(execution, result) {
      return safeContent('finalizeContent', execution, result);
    },
  };
}

export function registerNativeQqToolCredentials(ctx, { resolveCredential } = {}) {
  const tools = ctx?.tools;
  if (typeof resolveCredential !== 'function' || typeof tools?.get !== 'function' ||
      typeof tools.definitions !== 'function' || typeof ctx.on !== 'function') return null;
  const entries = new Map();
  let queued = false;
  let disposed = false;

  function covers(agent) {
    const entry = entries.get(agent);
    return !!entry?.ready && essential.every(name => entry.wrappers.has(name)) &&
      [...entry.wrappers.values()].every(({ source, definition }) =>
        tools.get(source.name) === source && tools.get(source.name, agent) === definition) &&
      !tools.definitions(agent).some(requiresCredential);
  }

  function visibleSources(agent) {
    return tools.definitions(agent).filter(source => requiresCredential(source) && tools.get(source.name) === source);
  }

  function hasEssential(sources) {
    return essential.every(name => sources.some(source => source.name === name));
  }

  function canEnable(agent) {
    return !disposed && typeof agent?.ctx?.tools?.register === 'function' &&
      (covers(agent) || hasEssential(visibleSources(agent)));
  }

  function removeWrappers(entry) {
    entry.ready = false;
    for (const { remove } of entry.wrappers.values()) remove();
    entry.wrappers.clear();
  }

  function refresh(agent, entry) {
    ownedChanges++;
    try {
      removeWrappers(entry);
      // Look through this agent's normal global restrictions before a scoped
      // registration can shadow a hidden global definition.
      const sources = visibleSources(agent);
      if (!hasEssential(sources)) return false;
      for (const source of sources) {
        const definition = createScopedDefinition(source, execution => entry.ready && execution.agent === agent &&
          tools.get(source.name) === source && tools.get(source.name, agent) === definition, resolveCredential);
        const remove = agent.ctx.tools.register(definition, { when: context => entry.ready && context.agent === agent });
        entry.wrappers.set(source.name, { source, definition, remove });
      }
      entry.ready = true;
      if (covers(agent)) return true;
      removeWrappers(entry);
      return false;
    } catch {
      removeWrappers(entry);
      return false;
    } finally {
      ownedChanges--;
    }
  }

  const off = ctx.on('tools/change', () => {
    if (disposed || ownedChanges || !entries.size) return;
    for (const entry of entries.values()) entry.ready = false;
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      for (const [agent, entry] of entries) if (!entry.ready) refresh(agent, entry);
    });
  });

  function enable(agent) {
    if (disposed || typeof agent?.ctx?.tools?.register !== 'function') return false;
    if (covers(agent)) return true;
    const entry = entries.get(agent) ?? { ready: false, wrappers: new Map() };
    entries.set(agent, entry);
    return refresh(agent, entry);
  }

  function disable(agent) {
    const targets = agent === undefined ? [...entries.keys()] : [agent];
    ownedChanges++;
    try {
      for (const target of targets) {
        const entry = entries.get(target);
        if (!entry) continue;
        entries.delete(target);
        removeWrappers(entry);
      }
    } finally {
      ownedChanges--;
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (typeof off === 'function') off();
    disable();
  }

  return { canEnable, enable, disable, dispose, covers };
}
