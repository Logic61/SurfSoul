import { createHash } from 'node:crypto';

/** Growth projections contain one approved rule per bullet. Keep their text out of history metadata. */
export function studyGrowthRefs(growth = '') {
  return new Set(String(growth ?? '').split('\n').filter(line => line.startsWith('· '))
    .map(line => createHash('sha256').update(line).digest('hex')));
}

export function studyGrowthAllowed(refs, current) {
  return refs === undefined || (Array.isArray(refs) && refs.every(ref => current.has(ref)));
}
