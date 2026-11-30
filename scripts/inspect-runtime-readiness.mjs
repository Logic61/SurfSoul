#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { listeningLoopbackPorts } from '../src/dsh-port.js';
import { readLegacyQqHelperUsage, readUsageFacts } from '../src/daily-usage-ledger.js';

const checkout = fileURLToPath(new URL('../', import.meta.url));
const surfcoreEntries = [
  'package.json', 'src/bridge.js', 'src/daily-usage-ledger.js', 'src/role-growth.js', 'src/qq-growth-wake.js',
  'src/memory-card.js', 'plugins/surfcore/lib/index.js', 'plugins/surfcore/lib/memory-engine.js',
  'plugins/surfcore/lib/pet-api.js', 'plugins/surfcore/lib/pet-chat.js',
  'plugins/surfcore/lib/qq-codex-provider.js', 'plugins/surfcore/lib/scheduler.js',
  'plugins/surfcore/lib/whale-memory.js',
];
const whaleEntries = ['package.json', 'lib/index.js', 'lib/scheduler.js', 'lib/session-delivery.js', 'lib/shared-memory.js'];
const sourcePluginEntries = ['package.json', ...surfcoreEntries.filter(file => file.startsWith('plugins/surfcore/'))
  .map(file => file.replace('plugins/surfcore/', ''))];

function missing(error) {
  return ['ENOENT', 'ENOTDIR'].includes(error?.code);
}

function smallFile(file, maxBytes = 1024 * 1024) {
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > maxBytes) throw new Error('unexpected file type or size');
  return fs.readFileSync(file, 'utf8');
}

function inside(root, rel) {
  const file = fs.realpathSync(path.join(root, rel));
  const relative = path.relative(root, file);
  if (path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`) || !fs.statSync(file).isFile()) {
    throw new Error('invalid package entry');
  }
  return file;
}

async function sha256(file) {
  if (!fs.statSync(file).isFile()) throw new Error('expected a regular file');
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

function entriesFor(root, layout) {
  if (layout === 'independent') return whaleEntries;
  if (layout === 'source-plugin') return sourcePluginEntries;
  const modulePath = 'plugins/surfcore/lib/memory-engine.js';
  const wrapper = smallFile(inside(root, modulePath));
  const revision = /(?:^|\/)\b(memory-core-[a-f0-9]{20})\/memory-card\.js/u.exec(wrapper)?.[1];
  if (!revision) return surfcoreEntries;
  return [...surfcoreEntries, `${revision}/memory-card.js`, `${revision}/role-growth.js`];
}

async function packageEvidence(dir, name) {
  if (!dir) return { status: 'not-requested' };
  let pkg, root;
  try {
    root = fs.realpathSync(dir);
    pkg = JSON.parse(smallFile(inside(root, 'package.json')));
  } catch (error) {
    return { status: missing(error) ? 'missing' : 'unreadable' };
  }
  if (pkg?.name !== name) return { status: 'unexpected-package' };
  const version = typeof pkg.version === 'string' && /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:[-+][a-z\d.-]{1,32})?$/iu.test(pkg.version)
    ? pkg.version : null;
  const layout = name !== 'surfcore' ? 'independent' :
    /^(?:\.\/)?lib\/index\.js$/u.test(pkg.main ?? '') ? 'source-plugin' : 'bundle';
  try {
    const checked = entriesFor(root, layout);
    const digest = createHash('sha256');
    for (const rel of checked) digest.update(JSON.stringify([rel, await sha256(inside(root, rel))]));
    return { status: 'present', version, layout, entryCount: checked.length, entryFingerprint: digest.digest('hex') };
  } catch {
    return { status: 'incomplete-entries', version, layout };
  }
}

function comparison(installed, candidate) {
  if (candidate.status === 'not-requested') return 'not-requested';
  if (installed.status !== 'present' || candidate.status !== 'present') return 'unverified';
  if (installed.layout !== candidate.layout) return 'different-layout';
  return installed.entryFingerprint === candidate.entryFingerprint ? 'matching-entries' : 'different-entries';
}

function directoryRelation(installed, candidate) {
  if (!candidate) return 'not-requested';
  try {
    return path.relative(fs.realpathSync(installed),fs.realpathSync(candidate)) === ''
      ? 'same-directory' : 'separate-directories';
  } catch { return 'unverified'; }
}

function entryWriteOrder(root, lock, pid, startedAt, now) {
  try {
    const files = [lock,inside(fs.realpathSync(root),'src/bridge.js')];
    const [lockTime,entryTime] = files.map(file=>fs.statSync(file).mtimeMs);
    const start = startedAt(pid);
    if (!Number.isFinite(start) || start <= 0 || lockTime < start || lockTime > now || entryTime > now) return 'unverified';
    return entryTime > start ? 'entry-newer-than-process' : 'entry-at-or-before-process';
  } catch { return 'unverified'; }
}

function bridgeLock(root, ports, checkPid, startedAt, now) {
  const noEvidence = { process: 'unverified', loopbackListener: 'unverified', entryWriteOrder: 'unverified' };
  try {
    const lock = path.join(root, 'state', 'bridge.lock');
    const raw = smallFile(lock, 32).trim();
    if (!/^\d{1,10}$/u.test(raw) || Number(raw) <= 0 || Number(raw) > 2147483647) {
      return { marker: 'invalid', ...noEvidence };
    }
    const pid = Number(raw);
    const process = checkPid(pid);
    const loopbackListener = ports?.some(row => String(row.pid) === raw) ? 'matching-pid' : 'unverified';
    return { marker:'present', process, loopbackListener, entryWriteOrder:process === 'present' && loopbackListener === 'matching-pid' ?
      entryWriteOrder(root,lock,pid,startedAt,now) : 'unverified' };
  } catch (error) {
    return { marker: missing(error) ? 'missing' : 'unreadable', ...noEvidence };
  }
}

function processPresence(pid) {
  try { process.kill(pid, 0); return 'present'; }
  catch (error) { return error?.code === 'ESRCH' ? 'absent' : 'unverified'; }
}

function windowsProcessStartedAt(pid) {
  if (process.platform !== 'win32') return undefined;
  try {
    const command = `([DateTimeOffset]((Get-Process -Id ${pid} -ErrorAction Stop).StartTime)).ToUnixTimeMilliseconds()`;
    const out = execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',command],{
      encoding:'utf8',windowsHide:true,timeout:4_000,maxBuffer:4096,stdio:['ignore','pipe','pipe'],
    }).trim();
    return /^\d{10,14}$/u.test(out) ? Number(out) : undefined;
  } catch { return undefined; }
}

function petHostDescriptor(dshHome, now) {
  try {
    // host.json contains the desktop pet token. Its metadata is enough for this check.
    const stat = fs.statSync(path.join(dshHome, 'surfcore', 'pet', 'host.json'));
    if (!stat.isFile()) return 'unreadable';
    const ageMs = now - stat.mtimeMs;
    return ageMs < 0 ? 'unverified' : ageMs <= 240_000 ? 'recent' : 'stale';
  } catch (error) { return missing(error) ? 'missing' : 'unreadable'; }
}

async function artifactEvidence(artifact, manifest) {
  if (!artifact) return { status: 'not-requested' };
  try {
    const expected = JSON.parse(smallFile(manifest)).tarball;
    if (!/^[a-f0-9]{64}$/u.test(expected?.sha256 ?? '')) return { status: 'unverified' };
    const actual = await sha256(artifact);
    return { status: actual === expected.sha256 ? 'matching-sha256' : 'different-sha256', sha256: actual };
  } catch { return { status: 'unverified' }; }
}

function ledgerEvidence(dshHome, day) {
  if (!day) return { status: 'not-requested' };
  const dir = path.join(dshHome, 'surfcore');
  try {
    const ledger = readUsageFacts(dir, day);
    if (ledger) return { status: 'canonical', day, basis: 'budget-estimate', qq: ledger.qq, bili: ledger.bili, other: ledger.other, total: ledger.total };
    const helpers = readLegacyQqHelperUsage(dir, day);
    return helpers ? { status: 'legacy-day', day, qqHelpers: { ...helpers } } : { status: 'unverified', day };
  } catch { return { status: 'unavailable', day }; }
}

export async function inspectRuntimeReadiness({
  root = process.env.SURFCORE_ROOT || process.env.SURFCORE_QQBOT_ROOT || checkout,
  dshHome = process.env.DSH_HOME || path.join(process.env.USERPROFILE || os.homedir(), '.dsh'),
  profile = process.env.DSH_PROFILE || 'web', candidate, whaleCandidate, artifact, manifest, day,
  processes = false, now = Date.now(), checkPid = processPresence, startedAt = windowsProcessStartedAt,
  listPorts = process.platform === 'win32' ? listeningLoopbackPorts : () => null,
} = {}) {
  if (!/^[a-z\d][a-z\d._-]{0,63}$/iu.test(profile) || profile.endsWith('.') || profile.toLowerCase() === 'node_modules') {
    throw new Error('invalid profile name');
  }
  if (Boolean(artifact) !== Boolean(manifest)) throw new Error('artifact and build manifest must be supplied together');
  if (day && !/^\d{4}-\d{2}-\d{2}$/u.test(day)) throw new Error('invalid ledger day');
  const nodeModules = path.join(dshHome, 'profiles', profile, 'node_modules');
  const installedSurfcore = path.join(nodeModules, 'surfcore');
  const installedWhale = path.join(nodeModules, 'dsh-bili-whale');
  const [surfcore, staged, whale, stagedWhale, distribution] = await Promise.all([
    packageEvidence(installedSurfcore, 'surfcore'), packageEvidence(candidate, 'surfcore'),
    packageEvidence(installedWhale, 'dsh-bili-whale'),
    packageEvidence(whaleCandidate, 'dsh-bili-whale'), artifactEvidence(artifact, manifest),
  ]);
  const ports = processes ? listPorts() : null;
  const pid = processes ? checkPid : () => 'unverified';
  const starts = new Map();
  const startTime = pid => {
    if (!starts.has(pid)) starts.set(pid,startedAt(pid));
    return starts.get(pid);
  };
  return {
    schema: 1,
    surfcore: { installed: surfcore, candidate: staged, comparison: comparison(surfcore, staged),
      directoryRelation:directoryRelation(installedSurfcore,candidate) },
    qq: { selectedRoot: bridgeLock(root,ports,pid,startTime,now), installed: bridgeLock(installedSurfcore,ports,pid,startTime,now), hostAcceptance:'unverified' },
    pet: { hostDescriptor: petHostDescriptor(dshHome, now), hostAcceptance: 'unverified' },
    builtInBili: { scheduler: 'unverified', hostAcceptance: 'unverified' },
    independentBili: { installed: whale, candidate: stagedWhale, comparison: comparison(whale, stagedWhale),
      directoryRelation:directoryRelation(installedWhale,whaleCandidate), hostAcceptance:'unverified' },
    artifact: distribution,
    ledger: ledgerEvidence(dshHome, day),
    pendingHostChecks: {
      surfcore: '/dsh-surfcore/health and loaded artifact identity',
      qq: 'filtered /api/status dshReady, plus separate active-turn and queue evidence',
      pet: 'desktop pet status chat.busy and host version',
      builtInBili: 'running scheduler and host permissions for the active session',
      independentBili: '/dsh-bili/api/context-status sharedMemory and current delivery status',
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: {
      'dsh-home': { type: 'string' }, 'bridge-root': { type: 'string' }, profile: { type: 'string' }, candidate: { type: 'string' },
      'whale-candidate': { type: 'string' }, artifact: { type: 'string' }, 'build-manifest': { type: 'string' },
      day: { type: 'string' }, processes: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    } });
    if (values.help) {
      console.log('node scripts/inspect-runtime-readiness.mjs [--dsh-home DIR] [--profile NAME] [--bridge-root DIR] [--processes]\n  [--candidate UNPACKED_SURFCORE_DIR] [--whale-candidate UNPACKED_WHALE_DIR]\n  [--artifact TARBALL --build-manifest FILE] [--day YYYY-MM-DD]\n\nChecks file fingerprints, directory identity, and optional Windows bridge startup ordering without requests or writes.\nThe loaded version and carrier activity still need host evidence.');
    } else {
      const result = await inspectRuntimeReadiness({ ...values, dshHome: values['dsh-home'], root: values['bridge-root'],
        whaleCandidate: values['whale-candidate'], manifest: values['build-manifest'] });
      console.log(JSON.stringify(result, null, 2));
      if ((values.candidate && result.surfcore.comparison !== 'matching-entries') ||
          (values['whale-candidate'] && result.independentBili.comparison !== 'matching-entries') ||
          (values.artifact && result.artifact.status !== 'matching-sha256')) process.exitCode = 2;
    }
  } catch {
    console.error('读取失败。请用 --help 检查参数。');
    process.exitCode = 1;
  }
}
