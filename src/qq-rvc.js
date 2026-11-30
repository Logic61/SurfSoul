import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { pruneCache, wavDurationMs } from './voice-tts.js';

const script = fileURLToPath(new URL('./qq_rvc_worker.py', import.meta.url));
export const RVC_IDLE_MS = 5 * 60_000;
const STARTUP_MS = 120_000;
const SHUTDOWN_GRACE_MS = 6500;

export function createQqRvc({
  enabled, python, runtimeDir, model = 'woyanisha08', pitch, indexRate, cacheDir,
  log = () => {}, spawnWorker = spawn, idleMs = RVC_IDLE_MS, startupMs = STARTUP_MS,
} = {}) {
  const validModel = typeof model === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(model);
  const configured = enabled === true && Boolean(python && runtimeDir) && validModel;
  const semitones = Number.isInteger(pitch) && pitch >= -12 && pitch <= 12 ? pitch : 0;
  const retrieval = typeof indexRate === 'number' && indexRate >= 0 && indexRate <= 1 ? indexRate : 0.45;
  const profile = semitones === 0 && retrieval === 0.45
    ? model + '-index045-v1'
    : JSON.stringify([model, semitones, retrieval]);
  if (enabled === true && !validModel) log('[voice] RVC 模型名无效，语音使用原合成音色');
  let active, retiring, idleTimer, closed = false, completed = 0, nextId = 0;
  const conversions = new Map();

  function touchIdle() {
    clearTimeout(idleTimer);
    const state = active;
    if (closed || !state?.ready || conversions.size) return;
    idleTimer = setTimeout(() => {
      if (active !== state || conversions.size) return;
      log('[voice] RVC 空闲卸载，下一条未缓存语音按需加载');
      retire(state);
    }, idleMs);
    idleTimer.unref?.();
  }

  // Pipe EOF lets Python close the Faiss child and wait for it. The kill deadline
  // is for an unresponsive converter; its own index pipes close on process exit.
  function retire(state, { force = false, exited = false } = {}) {
    if (active !== state) return;
    active = undefined;
    clearTimeout(idleTimer);
    clearTimeout(state.startupTimer);
    state.finishReady(false);
    for (const job of state.jobs.values()) job(false);
    state.jobs.clear();
    const { child } = state;
    if (exited || state.exited || force) {
      if (force) { try { child.kill(); } catch {} }
      return;
    }
    const destroy = () => { try { child.kill(); } catch {} };
    let resolveExit;
    const wait = new Promise(resolve => { resolveExit = resolve; });
    const timer = setTimeout(destroy, SHUTDOWN_GRACE_MS);
    timer.unref?.();
    const finish = () => {
      clearTimeout(timer);
      child.off('exit', finish);
      child.off('close', finish);
      if (retiring?.state === state) retiring = undefined;
      resolveExit();
    };
    retiring = { state, wait, destroy };
    child.once('exit', finish);
    child.once('close', finish);
    try { child.stdin.end(); } catch { destroy(); }
  }

  function launch() {
    let child;
    try {
      child = spawnWorker(python, ['-B', '-u', script, runtimeDir, cacheDir, model], {
        windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONIOENCODING: 'utf-8',
          SURFCORE_RVC_PITCH: String(semitones), SURFCORE_RVC_INDEX_RATE: String(retrieval) },
      });
    } catch {
      log('[voice] RVC 无法启动，本句使用原合成音色');
      return;
    }
    let finishReady;
    const ready = new Promise(resolve => { finishReady = resolve; });
    const state = { child, ready: false, pendingReady: ready, finishReady, jobs: new Map() };
    active = state;
    const failed = (exited = false) => {
      if (active !== state) return;
      log('[voice] RVC 暂不可用，本句使用原合成音色；下一次需要时再加载');
      retire(state, { exited });
    };
    state.failed = failed;
    child.on('error', () => failed(child.pid == null));
    child.on('exit', () => { state.exited = true; failed(true); });
    child.on('close', () => { state.exited = true; failed(true); });
    child.stdin.on('error', () => failed());
    child.stderr.resume();
    state.startupTimer = setTimeout(() => failed(), startupMs);
    state.startupTimer.unref?.();
    createInterface({ input: child.stdout }).on('line', line => {
      if (active !== state) return;
      let result;
      try { result = JSON.parse(line); } catch { return; }
      if (result.ready === true) {
        clearTimeout(state.startupTimer);
        state.ready = true;
        state.device = result.device;
        state.finishReady(true);
        log('[voice] RVC 已按需加载（' + state.device + '）');
        return;
      }
      const job = state.jobs.get(result.id);
      if (!job) return;
      state.jobs.delete(result.id);
      if (result.ok === true) { completed++; job(true); }
      else { job(false); failed(); }
    });
    return state;
  }

  async function getReady() {
    if (retiring) await retiring.wait;
    if (closed) return;
    const state = active ?? launch();
    if (state && (state.ready || await state.pendingReady) && active === state && !closed) return state;
  }

  function stop({ force = false } = {}) {
    closed = true;
    clearTimeout(idleTimer);
    if (active) retire(active, { force });
    if (force) retiring?.destroy();
    return retiring?.wait;
  }

  const status = () => ({
    phase: !configured ? 'disabled' : active ? (active.ready ? 'ready' : 'warming') : 'idle',
    device: active?.device, pid: active?.child.pid, completed,
    ...(configured ? { model, pitch: semitones, indexRate: retrieval } : {}),
  });

  async function cached(file, cached) {
    const durationMs = wavDurationMs(await fs.readFile(file).catch(() => null));
    return durationMs > 0 ? { path: file, durationMs, cached, rvcApplied: true } : null;
  }

  async function convert(source) {
    if (!configured || closed || path.dirname(source.path) !== cacheDir) return source;
    const key = createHash('sha256').update(profile + '\0' + source.path).digest('hex');
    const output = path.join(cacheDir, 'rvc-' + key + '.wav');
    const hit = await cached(output, true);
    if (hit) return hit;
    const existing = conversions.get(output);
    if (existing) return existing;
    if (closed || conversions.size >= 2) return source;
    clearTimeout(idleTimer);
    const temp = path.join(cacheDir, 'rvc-' + randomUUID() + '.tmp.wav');
    const job = (async () => {
      const state = await getReady();
      if (!state) return source;
      const id = ++nextId;
      const ok = await new Promise(resolve => {
        const timer = setTimeout(() => state.failed(), 15_000);
        state.jobs.set(id, value => { clearTimeout(timer); resolve(value); });
        try { state.child.stdin.write(JSON.stringify({ id, source: source.path, output: temp }) + '\n'); }
        catch { state.failed(); }
      });
      if (!ok) return source;
      const result = await cached(temp, false);
      if (!result) return source;
      await fs.rename(temp, output);
      pruneCache(cacheDir);
      return { ...result, path: output };
    })().catch(() => source).finally(async () => {
      if (retiring) await retiring.wait;
      await fs.rm(temp, { force: true }).catch(() => {});
      conversions.delete(output);
      touchIdle();
    });
    conversions.set(output, job);
    return job;
  }

  return { stop, status, convert };
}
