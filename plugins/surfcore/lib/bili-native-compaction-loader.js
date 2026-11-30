import { mountVerifiedBasicCompaction } from './qq-native-compaction-loader.js';
import { recordInputMetrics } from './input-metrics.js';
import { STATE_DIR } from './paths.js';

export const name = 'surfcore/bili-native-compaction';
export const inject = ['loader'];

export function apply(ctx, config) {
  return mountVerifiedBasicCompaction(ctx, config, async Basic => {
    const { createBiliCompactionEngine, createBiliCompactionReceipts } = await import('./bili-compaction.js');
    const receipts = createBiliCompactionReceipts();
    receipts.observe(ctx);
    return createBiliCompactionEngine(Basic, { receipts,
      recordMetrics: numbers => recordInputMetrics('bili-compaction', numbers, STATE_DIR) });
  });
}

export default { name, inject, apply };
