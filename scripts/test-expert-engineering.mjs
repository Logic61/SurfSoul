import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { localDayKey, readDailyUsage, writeDailyUsage, writeReviewDaily } from '../src/token-budget.js';
import { readLegacyQqHelperUsage, readUsageFacts, recordUsageFacts, startUsageDay } from '../src/daily-usage-ledger.js';
import { createTokenLedger } from '../src/token-ledger.js';
import { createTokenBudgetService } from '../plugins/surfcore/lib/token-budget.js';
import { biliSessionWorkspace } from '../plugins/surfcore/lib/bili-session-workspace.js';
import { recordQqHelperUsage } from '../plugins/surfcore/lib/qq-helper-usage.js';
import { normalizeBiliConfig as settings } from '../plugins/surfcore/lib/store.js';
import { normalizeBiliConfig as runtime } from '../plugins/surfcore/tools/lib/bili-schema.mjs';
import { chooseContextBlocks, wakeContextLimits } from '../src/context-broker.js';
import { resolveRunMode, selectableRunModes } from '../src/qq-run-modes.js';
import { packageMemoryCore } from './package-memory-core.mjs';

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'surfcore-engineering-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('同一 DSH 计费回执在宿主和桥接到达顺序下只记一次，外部请求与评审另计', async t => {
  const root = temp(t), dir = path.join(root, 'surfcore');
  const host = createTokenBudgetService({ ctx: {}, dshHome: root, qqStateDir: root });
  t.after(() => host.dispose());
  await host.bootstrap();
  const bridge = createTokenLedger({ file: path.join(root, 'bridge-ledger.jsonl'), resolveKey: () => 'group:123',
    onUsageFacts: rows => recordUsageFacts(dir, localDayKey(rows[0].at), rows) });
  const session = { id: 'session', header: { id: 'session', agentPreset: 'qq-chat-v2' } };
  const day = localDayKey(), now = Date.now();
  const event = (seq, tokens) => ({ seq, type: 'assistant/message', time: now,
    data: { turn: 4, step: 1, usage: { inputTokens: tokens }, message: { source: { model: 'deepseek-flash' } } } });
  host.ingestEvent(session, event(1, 900));
  bridge.ingestEvent({ sessionId: session.id, event: event(1, 900) });
  bridge.ingestEvent({ sessionId: session.id, event: event(2, 500) });
  host.ingestEvent(session, event(2, 500));
  bridge.recordReview({ id: 'review', key: 'group:123', sessionId: session.id, usage: { inputTokens: 35 } });
  const external = { receiptId: 'one-reply', sessionId: 'pet', usage: { inputTokens: 100 }, at: now };
  assert.equal(host.recordExternalUsage(external), true);
  assert.equal(host.recordExternalUsage(external), false);
  assert.equal((await host.status()).usage.total.tokens, 635);
  assert.equal(readDailyUsage(dir, day).total.tokens, 635);
  assert.equal(readDailyUsage(dir, day).qq.tokens, 535);
  const billed = { model: 'deepseek-flash', input: 75, hit: 40, output: 5 };
  const receipt = { dir, at: now, receiptId: 'one-worker-call' };
  assert.equal(recordQqHelperUsage('source-worker', billed, receipt), true);
  assert.equal(recordQqHelperUsage('source-worker', billed, receipt), false);
  assert.equal(recordQqHelperUsage('jev', { source: 'rule' }, receipt), false);
  assert.equal(readDailyUsage(dir, day).total.tokens, 715);
  // An observation finalized after midnight moves the logical receipt to its actual billing date.
  recordUsageFacts(dir, '2099-01-02', [{ id: ['dsh', 'session', 4, 1, 0], source: 'host', seq: 3,
    at: Date.UTC(2099, 0, 2), category: 'qq', tokens: 600, cost: 1 }]);
  assert.equal(readDailyUsage(dir, day).total.tokens, 215);
  assert.equal(readDailyUsage(dir, '2099-01-02').total.tokens, 600);
});

test('旧账本当日沿原口径，下一日切换不会重复导入', t => {
  const dir = temp(t), day = '2026-01-01';
  fs.writeFileSync(path.join(dir, 'token-usage-daily.json'), JSON.stringify({ day, at: 1, qq: { tokens: 340, cost: 1 } }));
  assert.equal(startUsageDay(dir, day), false);
  assert.equal(readUsageFacts(dir, day), null);
  assert.equal(readDailyUsage(dir, day).qq.tokens, 340);
  assert.equal(startUsageDay(dir, '2026-01-02'), true);
  assert.equal(readDailyUsage(dir, '2026-01-02').total.tokens, 0);
  fs.writeFileSync(path.join(dir, 'token-usage-state.json'), JSON.stringify({ version: 2, day: '2026-01-02' }));
  fs.renameSync(path.join(dir, 'budget-ledger.sqlite'), path.join(dir, 'saved.sqlite'));
  assert.throws(() => readDailyUsage(dir, '2026-01-02'), /账本缺失/);
  assert.throws(() => startUsageDay(dir, '2026-01-02'), /账本缺失/);
});

test('旧日快照、单独评审和 QQ 辅助回执各计一次，换日后辅助回执只随新账本读取', async t => {
  const root = temp(t), dir = path.join(root, 'surfcore');
  const firstAt = new Date(2026, 0, 1, 23, 59).valueOf();
  const nextAt = new Date(2026, 0, 2, 0, 1).valueOf();
  const day = localDayKey(firstAt), nextDay = localDayKey(nextAt);
  const base = { qq: { tokens: 340, cost: 1 }, bili: { tokens: 20, cost: 0 } };
  writeDailyUsage(dir, base, { day, at: firstAt });
  writeReviewDaily(dir, day, { qq: { tokens: 11, cost: 0 } });
  fs.writeFileSync(path.join(dir, 'token-usage-state.json'), JSON.stringify({ version: 1, day, categories: base }));
  const jev = { input: 20, output: 3, hit: 2, model: 'deepseek-flash', receiptId: 'jev-1', at: firstAt };
  const worker = { ...jev, input: 30, receiptId: 'worker-1' };
  assert.equal(recordQqHelperUsage('jev', { ...jev, input: undefined }, { dir }), false);
  assert.equal(recordQqHelperUsage('jev', { ...jev, receiptId: undefined }, { dir }), false);
  assert.equal(recordQqHelperUsage('jev', jev, { dir }), true);
  assert.equal(recordQqHelperUsage('source-worker', worker, { dir }), true);
  assert.equal(recordQqHelperUsage('jev', jev, { dir }), false);
  assert.equal(recordUsageFacts(dir, day, [{ id: ['dsh', 'main', 1, 1, 0], category: 'qq', source: 'bridge',
    seq: 1, at: firstAt, tokens: 340, cost: 1 }]), false);
  assert.equal(readUsageFacts(dir, day), null);
  assert.equal(readLegacyQqHelperUsage(dir, day).tokens, 56);
  const old = readDailyUsage(dir, day);
  assert.equal(old.qq.tokens, 407);
  assert.equal(old.total.tokens, 427);
  assert.ok(old.qq.cost > 1);

  let now = firstAt;
  const host = createTokenBudgetService({ ctx: {}, dshHome: root, qqStateDir: root, now: () => now });
  t.after(() => host.dispose());
  const oldHost = await host.status();
  assert.equal(oldHost.source, 'session-events');
  assert.deepEqual(oldHost.usage.qq, old.qq);
  assert.deepEqual(oldHost.usage.total, old.total);

  now = nextAt;
  const nextWorker = { ...worker, at: nextAt, receiptId: 'worker-2' };
  assert.equal(recordQqHelperUsage('source-worker', nextWorker, { dir }), true);
  assert.equal(recordQqHelperUsage('source-worker', nextWorker, { dir }), false);
  assert.equal(recordQqHelperUsage('jev', { ...jev, at: nextAt }, { dir }), false);
  assert.equal(readLegacyQqHelperUsage(dir, nextDay), null);
  assert.equal(readLegacyQqHelperUsage(dir, day).tokens, 56);
  const current = readDailyUsage(dir, nextDay);
  assert.equal(current.source, 'usage-ledger');
  assert.equal(current.total.tokens, 33);
  assert.equal((await host.status()).usage.total.tokens, 33);
});

test('预算只裁可选块，来源验证与控制台的预算上限可复现', () => {
  const blocks = [
    { source: 'persona', required: true, cost: 20 }, { source: 'owner-input', required: true, cost: 20 },
    { source: 'unverified-claim', benefit: 99, requireEvidence: true, verified: false, cost: 1 },
    { source: 'old', benefit: 1, cost: 10 }, { source: 'recent', benefit: 2, cost: 10 },
  ];
  assert.deepEqual(chooseContextBlocks(blocks, { budget: 50 }).selected.map(b => b.source), ['persona', 'owner-input', 'recent']);
  assert.equal(chooseContextBlocks(blocks, { budget: 30 }).overflow, 10);
  assert.deepEqual(wakeContextLimits({ wakeMessageLimit: 200, wakeRecentLimit: -1 }), { wakeMaxChars: 6000, wakeMessageLimit: 100, wakeRecentLimit: 0 });
});

test('旧模式可读、写入口按开关收口，B站工具与设置页共用配置边界', () => {
  assert.equal(resolveRunMode('chat', { policy: 'auto' }), null);
  assert.equal(resolveRunMode('chat', { persisted: true, policy: 'auto' }), 'chat');
  assert.equal(resolveRunMode('reserved', { persisted: true, policy: 'off' }), null);
  assert.ok(selectableRunModes('on').includes('reserved'));
  assert.equal(resolveRunMode('simulation', { policy: 'off' }), 'reserved2');
  assert.equal(settings, runtime);
  assert.equal(runtime({ agent: { sandbox: 'unknown' } }).agent.sandbox, 'workspace-write');
  assert.equal(runtime({ agent: { sandbox: 'danger-full-access' } }).agent.sandbox, 'danger-full-access');
  const a = biliSessionWorkspace(os.tmpdir(), '../outside'), b = biliSessionWorkspace(os.tmpdir(), 'another');
  assert.notEqual(a.sessionId, b.sessionId);
  assert.equal(path.dirname(a.cwd), path.resolve(os.tmpdir(), 'surfcore/workspaces/bili'));
  assert.notEqual(b.sessionId, 'bili-whale-another');
});

test('同一 Node 宿主加载两个发布版本可以看到各自的传递依赖', async t => {
  const dir = temp(t), source = path.join(dir, 'src'), lib = path.join(dir, 'plugins/surfcore/lib');
  fs.mkdirSync(source);
  fs.mkdirSync(lib, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  async function release(value) {
    fs.writeFileSync(path.join(source, 'memory-card.js'), "export { marker } from './nested.js';\n");
    fs.writeFileSync(path.join(source, 'nested.js'), 'export const marker = ' + value + ';\n');
    const pkg = packageMemoryCore(dir);
    const mod = await import(pathToFileURL(path.join(dir, pkg.name, 'memory-card.js')).href);
    return { pkg, mod };
  }
  const a = await release(1), b = await release(2);
  assert.notEqual(a.pkg.name, b.pkg.name);
  assert.equal(a.mod.marker, 1);
  assert.equal(b.mod.marker, 2);
  assert.equal((await import(pathToFileURL(path.join(lib, 'memory-engine.js')).href)).marker, 2);
});
