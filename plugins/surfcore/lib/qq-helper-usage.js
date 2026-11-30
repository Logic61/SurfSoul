import { localDayKey, surfcoreDir } from '../../../src/token-budget.js';
import { recordUsageFacts } from '../../../src/daily-usage-ledger.js';
import { priceUsage, totalTokensOf } from '../../../src/model-prices.js';

export function recordQqHelperUsage(kind, data, { dir = surfcoreDir(), at = data?.at, receiptId = data?.receiptId, table } = {}) {
  if (!['jev', 'source-worker'].includes(kind) || !Number.isSafeInteger(data?.input) || data.input < 0 ||
      !Number.isSafeInteger(at) || typeof receiptId !== 'string' || !receiptId.trim()) return false;
  const output = Number.isSafeInteger(data.output) && data.output >= 0 ? data.output : 0;
  const hit = Number.isSafeInteger(data.hit) && data.hit >= 0 ? Math.min(data.input, data.hit) : 0;
  const buckets = { cacheMiss: data.input - hit, cacheHit: hit, output };
  const tokens = totalTokensOf(buckets);
  if (!tokens) return false;
  const { budgetCost } = priceUsage(buckets, { model: data.model, provider: kind, at, table });
  return recordUsageFacts(dir, localDayKey(at), [{ id: ['helper', kind, receiptId], source: 'qq-helper',
    category: 'qq', seq: 0, at, tokens, cost: budgetCost }]);
}
