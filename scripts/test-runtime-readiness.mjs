import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { inspectRuntimeReadiness } from './inspect-runtime-readiness.mjs';
import { recordUsageFacts } from '../src/daily-usage-ledger.js';
import { writeDailyUsage } from '../src/token-budget.js';

const surfcoreFiles = [
  'src/bridge.js', 'src/daily-usage-ledger.js', 'src/role-growth.js', 'src/qq-growth-wake.js', 'src/memory-card.js',
  'plugins/surfcore/lib/index.js', 'plugins/surfcore/lib/memory-engine.js', 'plugins/surfcore/lib/pet-api.js',
  'plugins/surfcore/lib/pet-chat.js', 'plugins/surfcore/lib/qq-codex-provider.js', 'plugins/surfcore/lib/scheduler.js',
  'plugins/surfcore/lib/whale-memory.js',
];
const whaleFiles = ['lib/index.js', 'lib/scheduler.js', 'lib/session-delivery.js', 'lib/shared-memory.js'];
const script = fileURLToPath(new URL('./inspect-runtime-readiness.mjs', import.meta.url));

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'surfcore-runtime-readiness-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, dshHome: path.join(dir, 'home'), root: path.join(dir, 'checkout'), profile: 'web' };
}

function write(dir, name, value) {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value);
  return file;
}

function writePackage(dir, name, files) {
  write(dir, 'package.json', JSON.stringify({ name, version: '0.6.22' }));
  for (const file of files) write(dir, file, `// fixture ${file}\n`);
}

test('operator snapshot remains strictly offline, omits private fields, and keeps host acceptance unknown', async t => {
  const options = fixture(t);
  const { dir, root, dshHome, profile } = options;
  const installed = path.join(dshHome, 'profiles', profile, 'node_modules');
  writePackage(path.join(installed, 'surfcore'), 'surfcore', surfcoreFiles);
  writePackage(path.join(installed, 'dsh-bili-whale'), 'dsh-bili-whale', whaleFiles);
  const lock = write(root, 'state/bridge.lock', '9221');
  const host = write(dshHome, 'surfcore/pet/host.json', '{"token":"never-report-this-token","baseUrl":"https://private.fixture"}');
  const privateConfig = write(root, 'config.json', '{"ownerQQ":"do-not-use-qq-list","consoleToken":"do-not-use-console-token"}');
  const candidate = path.join(dir, 'candidate');
  writePackage(candidate, 'surfcore', surfcoreFiles);
  const whaleCandidate = path.join(dir, 'whale-candidate');
  writePackage(whaleCandidate, 'dsh-bili-whale', whaleFiles);
  const files = [lock, host, privateConfig];
  const before = files.map(file => [fs.readFileSync(file, 'utf8'), fs.statSync(file).mtimeMs]);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => assert.fail('no network is allowed');
  t.after(() => { globalThis.fetch = originalFetch; });
  const report = await inspectRuntimeReadiness({ ...options, candidate, whaleCandidate, processes: true,
    now: Math.ceil(fs.statSync(host).mtimeMs), listPorts: () => [{ port: 19001, pid: '9221' }],
    checkPid: pid => { assert.equal(pid, 9221); return 'present'; }, startedAt: () => undefined,
  });
  assert.equal(report.surfcore.comparison, 'matching-entries');
  assert.equal(report.surfcore.directoryRelation, 'separate-directories');
  assert.equal(report.independentBili.comparison, 'matching-entries');
  assert.equal(report.independentBili.directoryRelation, 'separate-directories');
  assert.equal(report.qq.selectedRoot.loopbackListener, 'matching-pid');
  assert.equal(report.qq.selectedRoot.process, 'present');
  assert.equal(report.qq.selectedRoot.entryWriteOrder, 'unverified');
  assert.equal(report.pet.hostDescriptor, 'recent');
  for (const carrier of [report.qq, report.pet, report.builtInBili, report.independentBili]) {
    assert.equal(carrier.hostAcceptance, 'unverified');
  }
  assert.doesNotMatch(JSON.stringify(report), /9221|19001|never-report-this|private\.fixture|do-not-use/u);
  assert.deepEqual(files.map(file => [fs.readFileSync(file, 'utf8'), fs.statSync(file).mtimeMs]), before);
});

test('identical disk paths and startup ordering do not imply that the candidate was loaded', async t => {
  const options = fixture(t);
  const { root, dshHome, profile } = options;
  const nodeModules = path.join(dshHome,'profiles',profile,'node_modules');
  writePackage(root,'surfcore',surfcoreFiles);
  fs.mkdirSync(nodeModules,{recursive:true});
  fs.symlinkSync(root,path.join(nodeModules,'surfcore'),process.platform==='win32' ? 'junction' : 'dir');
  const entry=path.join(root,'src','bridge.js');
  const lock=write(root,'state/bridge.lock','9221');
  const startup=Date.UTC(2030,0,1,10);
  const stamp=(file,offset)=>fs.utimesSync(file,new Date(startup+offset),new Date(startup+offset));
  stamp(lock,1_000);
  stamp(entry,6_000);
  const query={...options,candidate:root,now:startup+10_000,processes:true,checkPid:()=> 'present',
    listPorts:()=>[{port:19001,pid:'9221'}],startedAt:pid=>{assert.equal(pid,9221); return startup;}};
  const recent=await inspectRuntimeReadiness(query);
  assert.equal(recent.surfcore.comparison,'matching-entries');
  assert.equal(recent.surfcore.directoryRelation,'same-directory');
  assert.equal(recent.qq.selectedRoot.entryWriteOrder,'entry-newer-than-process');
  assert.equal(recent.qq.installed.entryWriteOrder,'entry-newer-than-process');
  assert.equal(recent.qq.hostAcceptance,'unverified');
  assert.doesNotMatch(JSON.stringify(recent),/9221|19001|surfcore-runtime-readiness-/u);

  stamp(entry,-6_000);
  assert.equal((await inspectRuntimeReadiness(query)).qq.selectedRoot.entryWriteOrder,'entry-at-or-before-process');
  assert.equal((await inspectRuntimeReadiness({...query,processes:false})).qq.selectedRoot.entryWriteOrder,'unverified');
  assert.equal((await inspectRuntimeReadiness({...query,listPorts:()=>[]})).qq.selectedRoot.entryWriteOrder,'unverified');
  stamp(lock,-1_000);
  assert.equal((await inspectRuntimeReadiness(query)).qq.selectedRoot.entryWriteOrder,'unverified');
});

test('same declared version with different immutable core bytes cannot verify the candidate', async t => {
  const options = fixture(t);
  const installed = path.join(options.dshHome, 'profiles', options.profile, 'node_modules', 'surfcore');
  const candidate = path.join(options.dir, 'candidate');
  const revision = 'memory-core-0123456789abcdeffedc';
  for (const root of [candidate, installed]) {
    writePackage(root, 'surfcore', surfcoreFiles);
    write(root, 'plugins/surfcore/lib/memory-engine.js', `export * from '../../../${revision}/memory-card.js';\n`);
    write(root, `${revision}/memory-card.js`, 'export const card = true;');
    write(root, `${revision}/role-growth.js`, `export const growth = ${root === candidate};`);
  }
  const report = await inspectRuntimeReadiness({ ...options, candidate });
  assert.equal(report.surfcore.installed.version, report.surfcore.candidate.version);
  assert.equal(report.surfcore.comparison, 'different-entries');
  assert.equal(report.surfcore.candidate.entryCount, 15);
  assert.equal(report.independentBili.installed.status, 'missing');
  const cli = spawnSync(process.execPath, [script, '--dsh-home', options.dshHome, '--profile', options.profile, '--candidate', candidate],
    { encoding: 'utf8' });
  assert.equal(cli.status, 2);
  assert.equal(JSON.parse(cli.stdout).surfcore.comparison, 'different-entries');
});

test('the legacy linked plugin is inspected without treating its parent as a distributable bundle', async t => {
  const options = fixture(t);
  const installed = path.join(options.dshHome, 'profiles', options.profile, 'node_modules', 'surfcore');
  const candidate = path.join(options.dir, 'candidate');
  const localPlugin = path.join(options.dir, 'plugin');
  const pluginFiles = surfcoreFiles.filter(file => file.startsWith('plugins/surfcore/'))
    .map(file => file.replace('plugins/surfcore/', ''));
  writePackage(candidate, 'surfcore', surfcoreFiles);
  writePackage(localPlugin, 'surfcore', pluginFiles);
  write(localPlugin, 'package.json', JSON.stringify({ name: 'surfcore', version: '0.6.22', main: './lib/index.js' }));
  fs.mkdirSync(path.dirname(installed), { recursive: true });
  fs.cpSync(localPlugin, installed, { recursive: true });
  const report = await inspectRuntimeReadiness({ ...options, candidate });
  assert.equal(report.surfcore.installed.status, 'present');
  assert.equal(report.surfcore.installed.layout, 'source-plugin');
  assert.equal(report.surfcore.comparison, 'different-layout');
  const sameLayout = await inspectRuntimeReadiness({ ...options, candidate: localPlugin });
  assert.equal(sameLayout.surfcore.comparison, 'matching-entries');
});

test('the explicit artifact and new or legacy ledger preserve unknowns and expose only aggregate usage', async t => {
  const options = fixture(t);
  const { dir, dshHome } = options;
  const day = '2030-01-01', legacyDay = '2030-01-02', ledgerDir = path.join(dshHome, 'surfcore');
  const artifact = write(dir, 'candidate.tgz', 'artifact bytes');
  const manifest = write(dir, 'build-manifest.json', JSON.stringify({
    tarball: { path: 'ignored-manifest-path', sha256: createHash('sha256').update('artifact bytes').digest('hex') },
  }));
  const noData = await inspectRuntimeReadiness({ ...options, day, artifact, manifest });
  assert.equal(noData.artifact.status, 'matching-sha256');
  assert.deepEqual(noData.ledger, { status: 'unverified', day });
  assert.equal(fs.existsSync(ledgerDir), false, 'the report must not create the ledger');

  recordUsageFacts(ledgerDir, day, [{ id: ['dsh', 'private-session-marker'], category: 'bili', tokens: 37, cost: 0.1,
    seq: 1, at: 1, source: 'host' }]);
  writeDailyUsage(ledgerDir, { qq: { tokens: 100, cost: 1 } }, { day: legacyDay });
  recordUsageFacts(ledgerDir, legacyDay, [{ id: ['helper', 'jev', 'private-call-marker'], category: 'qq', tokens: 23, cost: 0.02,
    seq: 0, at: 2, source: 'qq-helper' }]);
  const sqlite = path.join(ledgerDir, 'budget-ledger.sqlite');
  const before = fs.readFileSync(sqlite);
  const files = fs.readdirSync(ledgerDir).sort();
  const report = await inspectRuntimeReadiness({ ...options, day });
  assert.equal(report.ledger.status, 'canonical');
  assert.deepEqual(report.ledger.total, { tokens: 37, cost: 0.1 });
  const legacy = await inspectRuntimeReadiness({ ...options, day: legacyDay });
  assert.deepEqual(legacy.ledger, { status: 'legacy-day', day: legacyDay, qqHelpers: { tokens: 23, cost: 0.02 } });
  assert.doesNotMatch(JSON.stringify([report, legacy]), /private-session-marker|private-call-marker|ignored-manifest-path/u);
  assert.deepEqual(fs.readFileSync(sqlite), before);
  assert.deepEqual(fs.readdirSync(ledgerDir).sort(), files);
  write(dir, 'candidate.tgz', 'edited artifact bytes');
  assert.equal((await inspectRuntimeReadiness({ ...options, artifact, manifest })).artifact.status, 'different-sha256');
});
