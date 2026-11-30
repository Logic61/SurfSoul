import { readDailyUsageBreakdown } from '../src/daily-usage-ledger.js';
import { localDayKey } from '../src/token-budget.js';
import { STATE_DIR } from '../plugins/surfcore/lib/paths.js';

const [day = localDayKey(), dir = STATE_DIR] = process.argv.slice(2);
if (!/^\d{4}-\d{2}-\d{2}$/u.test(day)) {
  console.error('用法 node scripts/report-daily-usage.mjs [YYYY-MM-DD] [SurfCore 状态目录]');
  process.exitCode = 2;
} else {
  try {
    const usage = readDailyUsageBreakdown(dir, day);
    console.log(JSON.stringify({ day, scope: 'recorded-budget-receipts', currency: 'CNY', usage }, null, 2));
  } catch (error) {
    console.error('日用量账本无法读取。', error.code ?? error.name);
    process.exitCode = 1;
  }
}
