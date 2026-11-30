import { normalizeCardMode } from './share-mode.js';

const defaultTimes = ['07:00', '11:00', '13:00', '15:00', '17:00', '19:00', '21:00', '23:00'];
const list = value => Array.isArray(value) ? value : String(value ?? '').split(/[\s,，;；]+/u);
const ids = value => [...new Set(list(value).map(x => String(x).trim()).filter(x => /^\d+$/u.test(x)))];
function bound(value, fallback, min, max) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
}

// Same QQ -> Bilibili bridge policy for the host, settings form and bridge.
export function normalizeQqBiliSettings(input = {}) {
  const b = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const raw = list(b.share?.times).filter(x => String(x).trim());
  const times = [...new Set((raw.length ? raw : defaultTimes).flatMap(value => {
    const m = /^(\d{1,2}):(\d{2})$/u.exec(String(value).trim());
    if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return [];
    return [m[1].padStart(2, '0') + ':' + m[2]];
  }))].sort();
  const cardMode = normalizeCardMode(b.share ?? {});
  return {
    ...b, enabled: b.enabled !== false,
    memory: { ...b.memory, enabled: b.memory?.enabled !== false, refreshIntervalMs: bound(b.memory?.refreshIntervalMs, 600000, 60000, 3600000) },
    dynamics: { ...b.dynamics, enabled: b.dynamics?.enabled !== false, groups: ids(b.dynamics?.groups), pollIntervalMs: bound(b.dynamics?.pollIntervalMs, 180000, 60000, 3600000) },
    share: { ...b.share, enabled: b.share?.enabled !== false && times.length > 0, times, groups: ids(b.share?.groups),
      gapMs: bound(b.share?.gapMs, 4000, 0, 60000), cardMode, card: cardMode !== 'off' },
  };
}
