import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const basicPackage = '@deepseek-ai/dsh-compaction-basic';
const verifiedBasicVersion = '0.2.2-rc.5';

export const name = 'surfcore/qq-native-compaction';
export const inject = ['loader'];

async function loadHostBasic(ctx, loader) {
  if (typeof loader.import === 'function') return loader.import(basicPackage);
  const anchor = ctx.get('profileContext')?.installAnchor ?? ctx.baseUrl;
  const entry = createRequire(anchor).resolve(basicPackage);
  return import(pathToFileURL(entry).href);
}

export async function mountVerifiedBasicCompaction(ctx, config, createPlugin) {
  const loader = ctx.loader;
  const module = await loadHostBasic(ctx, loader);
  const Basic = loader.unwrapExports?.(module) ?? module.default ?? module;
  const baseUrl = loader.ctx?.baseUrl ?? ctx.baseUrl;
  const installed = baseUrl && ctx.get('pluginPackages')?.packageOf?.(basicPackage, baseUrl);

  let plugin = Basic;
  if (installed?.version === verifiedBasicVersion && typeof Basic.prototype?.summarize === 'function') {
    plugin = await createPlugin(Basic);
  }

  // Use the host class's own Config validation and the enclosing preset's service realm.
  const fiber = ctx.plugin(plugin, config);
  await fiber.await();
}

export function apply(ctx, config) {
  return mountVerifiedBasicCompaction(ctx, config, async Basic => {
    const [{createQqCompactionEngine},{createQqCompactionReceipts}]=await Promise.all([
      import('./qq-native-compaction.js'),import('./qq-compaction-receipts.js'),
    ]);
    const receipts=createQqCompactionReceipts();
    receipts.observe(ctx);
    return createQqCompactionEngine(Basic,{receipts});
  });
}

export default { name, inject, apply };
