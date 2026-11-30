import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { recordUsageFacts } from './daily-usage-ledger.js';
import { priceUsage } from './model-prices.js';
import { evaluateBudget, localDayKey } from './token-budget.js';

// This provider is fixed to the Beijing qwen3.8-flash compatibility endpoint.
// Only numeric usage and a digest of the provider's request ID survive a restart.
export function createRecallBudget({ dir, usage, limits, table, clock = Date.now, write = recordUsageFacts }) {
  const spool = path.join(dir, 'qq-recall-pending');
  let pending;
  function commit(fact) {
    if (fact.source !== 'qq-helper' || fact.category !== 'qq' ||
        fact.id?.[0] !== 'helper' || fact.id?.[1] !== 'qwen-recall' || !/^[a-f0-9]{64}$/u.test(fact.id[2]))
      throw Error('Invalid Qwen recall receipt');
    write(dir, localDayKey(fact.at), [fact]);
  }
  function persist(fact) {
    fs.mkdirSync(spool, { recursive: true, mode: 0o700 });
    const file = path.join(spool, fact.id[2] + '.json');
    // Replaying a receipt is safe even if the earlier commit succeeded and cleanup failed.
    if (!fs.existsSync(file)) {
      const tmp = path.join(spool, randomUUID() + '.tmp');
      fs.writeFileSync(tmp, JSON.stringify(fact), { flag: 'wx', mode: 0o600 });
      fs.renameSync(tmp, file);
    }
    commit(fact);
    fs.unlinkSync(file);
  }
  function canCall() {
    try {
      if (pending) { persist(pending); pending = undefined; }
      if (fs.existsSync(spool)) {
        for (const name of fs.readdirSync(spool)) {
          if (!/^[a-f0-9]{64}\.json$/u.test(name)) continue;
          const file = path.join(spool, name);
          const fact = JSON.parse(fs.readFileSync(file, 'utf8'));
          commit(fact);
          fs.unlinkSync(file);
        }
      }
      return !evaluateBudget(usage(), limits(), { scopes: ['qq', 'total'] }).blocked;
    } catch { return false; }
  }
  function onUsage({ requestId, model, inputTokens, outputTokens, cachedInput }) {
    // A cache breakdown is optional. Unreported hits do not earn a discount.
    const cached = cachedInput ?? 0;
    if (!/^qwen3\.8-flash(?:-\d{4}-\d{2}-\d{2})?$/u.test(model) ||
        typeof requestId !== 'string' || !requestId.trim() ||
        ![inputTokens, outputTokens, cached].every(n => Number.isSafeInteger(n) && n >= 0) ||
        cached > inputTokens) throw Error('Missing or invalid Qwen recall usage');
    const at = clock();
    const receipt = createHash('sha256').update(requestId).digest('hex');
    const buckets = { cacheMiss: inputTokens - cached, cacheHit: cached, output: outputTokens };
    const { budgetCost } = priceUsage(buckets, { model:'qwen3.8-flash', provider:'qwen-recall', at, table });
    const fact = { id:['helper','qwen-recall',receipt], source:'qq-helper', category:'qq', seq:0, at,
      tokens:inputTokens + outputTokens, cost:budgetCost };
    pending = fact;
    persist(fact);
    pending = undefined;
  }
  return { canCall, onUsage };
}
