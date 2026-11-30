const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
export function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

export function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 深度合并：对象递归，数组/标量直接替换；拒绝原型污染键。 */
export function deepMerge(base, patch) {
  const out = isPlainObject(base) ? { ...base } : {};
  if (!isPlainObject(patch)) return out;
  for (const [key, value] of Object.entries(patch)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    if (isPlainObject(value)) out[key] = deepMerge(out[key], value);
    else out[key] = clone(value);
  }
  return out;
}

export function finiteNumber(value, fallback, min, max, { integer = false } = {}) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.min(max, Math.max(min, n));
  return integer ? Math.round(clamped) : clamped;
}

