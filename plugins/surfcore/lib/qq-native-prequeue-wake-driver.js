import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const supportedVersion = '0.2.2-rc.5';
const supportedWakeMethods = new Set([
  '436020a2bf46c654cd64276b214a148faa010ebc1291679f7f5fb8071f4025bb', // Packaged agent-loop lib/index.js.
  '2ddcc5373f31ccc15216e88a1fadbb46e39a02fc9026bb3ab9d684ea05c9b5d1', // Installed source after TypeScript stripping.
]);
const agentLoopPackage = path.join('dsh', 'node_modules', '@deepseek-ai', 'dsh-agent-loop', 'package.json');

function installedArchive() {
  const runtime = process.argv[2];
  // The packaged desktop launches its Host with ELECTRON_RUN_AS_NODE. The
  // executable passes the exact bundled runtime beside the host entry.
  if (process.env.ELECTRON_RUN_AS_NODE === '1' && typeof runtime === 'string' && path.isAbsolute(runtime)) {
    const archive = path.dirname(runtime);
    const host = path.join(runtime, 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'index.js');
    if (path.basename(runtime) === 'dsh' && path.basename(archive) === 'app.asar' && process.argv[1] &&
        path.normalize(process.argv[1]) === host) return archive;
  }
  const resources = process.resourcesPath;
  if (process.versions.electron && typeof resources === 'string' && path.isAbsolute(resources)) {
    return path.join(resources, 'app.asar');
  }
  return undefined;
}

function readHostVersion() {
  const archive = installedArchive();
  if (!archive) return undefined;
  const desktop = JSON.parse(fs.readFileSync(path.join(archive, 'package.json'), 'utf8'));
  const agentLoop = JSON.parse(fs.readFileSync(path.join(archive, agentLoopPackage), 'utf8'));
  return desktop.name === '@deepseek-ai/dsh-desktop' && agentLoop.name === '@deepseek-ai/dsh-agent-loop' &&
    desktop.version === agentLoop.version ? desktop.version : undefined;
}

function ownValue(object, key) {
  return Object.getOwnPropertyDescriptor(object, key)?.value;
}

function nativeWakeMethod(agent) {
  const prototype = Object.getPrototypeOf(agent);
  if (!prototype || Object.hasOwn(agent, 'wakeDriver')) return undefined;
  const constructor = ownValue(prototype, 'constructor');
  const wake = ownValue(prototype, 'wakeDriver');
  if (typeof constructor !== 'function' || constructor.name !== 'ReactLoopAgent' || constructor.prototype !== prototype ||
      typeof wake !== 'function' || wake.name !== 'wakeDriver') return undefined;
  const hash = createHash('sha256').update(Function.prototype.toString.call(wake).replace(/\s+/gu, '')).digest('hex');
  return supportedWakeMethods.has(hash) ? wake : undefined;
}

export function createQqParkedWakeDriver({readHostVersion: detectVersion = readHostVersion} = {}) {
  let supported;
  return (agent, expectedHead) => {
    if (!agent || typeof agent !== 'object' || !expectedHead || typeof expectedHead !== 'object') return false;
    try {
      const phase = ownValue(agent, 'phase');
      const signal = ownValue(agent, 'lifetimeSignal');
      if (phase?.kind !== 'idle' || signal?.aborted !== false || agent.status !== 'idle') return false;
      supported ??= detectVersion() === supportedVersion;
      if (!supported) return false;
      const wake = nativeWakeMethod(agent);
      if (!wake) return false;
      const inbox = ownValue(agent, 'inbox');
      const nextTurn = inbox?.nextTurn;
      const nextStep = inbox?.nextStep;
      if (!Array.isArray(nextTurn) || nextTurn.length !== 1 || nextTurn[0] !== expectedHead ||
          !Array.isArray(nextStep) || nextStep.length !== 0 ||
          ownValue(agent, 'phase') !== phase || signal.aborted) return false;
      wake.call(agent);
      return ownValue(agent, 'phase')?.kind === 'running';
    } catch {
      return false;
    }
  };
}
