import fs from 'node:fs';
import { localDayKey } from '../src/token-budget.js';
import { readQqBudgetBreakdown, readQqProviderAttempts, summarizeQqProviderAttempts } from '../src/qq-provider-usage.js';
import { QQ_CONFIG, STATE_DIR } from '../plugins/surfcore/lib/paths.js';

const [day=localDayKey(),stateDir=STATE_DIR,configFile=QQ_CONFIG]=process.argv.slice(2);
if (!/^\d{4}-\d{2}-\d{2}$/u.test(day)) {
  console.error('用法 node scripts/report-qq-provider-cost.mjs [YYYY-MM-DD] [SurfCore 状态目录] [QQ 配置文件]');
  process.exitCode=2;
} else {
  try {
    const pricing=fs.existsSync(configFile) ? JSON.parse(fs.readFileSync(configFile,'utf8')).pricing : undefined;
    const attempts=readQqProviderAttempts(stateDir,day);
    console.log(JSON.stringify({day,scope:'observed-qq-http-attempts',billing:'configured-tariff-estimate',
      providerAttempts:summarizeQqProviderAttempts(attempts,pricing),qqBudget:readQqBudgetBreakdown(stateDir,day)},null,2));
  } catch (error) {
    console.error('QQ 供应商用量报告无法读取。',error.code ?? error.name);
    process.exitCode=1;
  }
}
