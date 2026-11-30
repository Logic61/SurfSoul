import { readPurposeStateSnapshot } from '../src/purpose-state-store.js';
import { localDayKey } from '../src/token-budget.js';

const [file, day] = process.argv.slice(2);
if (!file || (day && !/^\d{4}-\d{2}-\d{2}$/u.test(day))) {
  console.error('用法 node scripts/report-purpose-outreach.mjs <purpose-outreach.json> [YYYY-MM-DD]');
  process.exitCode = 2;
} else {
  try {
    const { state } = readPurposeStateSnapshot(file);
    if (!state || !Array.isArray(state.history)) throw new Error('invalid purpose history');
    const result = { day: day ?? null, scope: 'retained-purpose-history', rows: 0, cohorts: {} };
    for (const row of state.history) {
      if (!Number.isSafeInteger(row?.at) || row.at <= 0 || (day && localDayKey(row.at) !== day)) continue;
      const carrier = ['qq', 'pet'].includes(row.carrier) ? row.carrier : 'unknown';
      const origin = ['manual', 'scheduled', 'screen'].includes(row.origin) ? row.origin : 'unknown';
      const outcome = ['sent', 'silent', 'unconfirmed', 'failed', 'delivery-failed', 'interrupted'].includes(row.outcome)
        ? row.outcome : 'unknown';
      const cohort = result.cohorts[carrier + '/' + origin] ??= {};
      cohort[outcome] = (cohort[outcome] ?? 0) + 1;
      result.rows++;
    }
    console.log(JSON.stringify(result, null, 2));
  } catch {
    console.error('主动搭话历史无法读取。');
    process.exitCode = 1;
  }
}
