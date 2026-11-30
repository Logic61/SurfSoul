import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const worker = fileURLToPath(new URL('./carrier-fixture.mjs', import.meta.url));
const defaultCard =
  '你是云团。你说话具体、克制，有时拿眼前的小事开个玩笑。自己的感受和别人的经历要分清。';
const measurement =
  '离线测量：现在只输出你会让对方看见的台词。只写台词正文，决定保持安静时仅输出 <silence>。本轮不执行任何工具。';
const cleanup = { recursive: true, force: true, maxRetries: 5, retryDelay: 50 };

// Every case runs in a new OS process. Modules that resolve their state directories
// at import time cannot cache another arm, case, or the operator’s home.
export async function captureCarrierLayouts(config) {
  if (config.engine !== 'ollama' || /cloud/i.test(config.model || ''))
    throw new Error('Carrier capture requires local Ollama');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'surfcore-carrier-'));
  let closed = false;
  const pending = new Set();
  async function one(c) {
    if (!['qq', 'pet', 'bili'].includes(c.channel)) throw new Error('Unsupported carrier');
    if (c.suite === 'owner' && c.channel === 'bili')
      throw new Error('Private owner cases require a private carrier');
    if (typeof c.prompt !== 'string' || !c.prompt.trim()) throw new Error('Missing case prompt');
    const context = (c.context ?? []).map(({ role, text }) => {
      if (!['user', 'assistant'].includes(role) || typeof text !== 'string')
        throw new Error('Invalid case context');
      return { role, text };
    });
    const payload = {
      channel: c.channel,
      owner: c.suite === 'owner' || c.scene === 'private',
      prompt: c.prompt,
      context,
      persona: String(config.persona || defaultCard),
      memory: String(config.memoryViews?.[c.channel] || ''),
    };
    const dir = await fs.mkdtemp(path.join(root, 'case-'));
    try {
      const env = {
        SystemRoot: process.env.SystemRoot || '',
        HOME: dir,
        USERPROFILE: dir,
        TMP: dir,
        TEMP: dir,
        TMPDIR: dir,
        DSH_HOME: path.join(dir, 'dsh'),
        SURFCORE_ROOT: path.join(dir, 'fixture'),
        DSH_NODE: process.execPath,
        SURFCORE_BILI_CONFIG: path.join(dir, 'dsh', 'surfcore', 'bili.config.json'),
        NODE_NO_WARNINGS: '1',
      };
      const result = await new Promise((resolve, reject) => {
        const child = fork(worker, [], {
          cwd: dir,
          env,
          execArgv: [],
          silent: true,
          windowsHide: true,
        });
        child.stdout.resume();
        child.stderr.resume();
        let response;
        const timer = setTimeout(() => child.kill(), 30_000);
        child.once('message', (message) => {
          response = message;
        });
        child.once('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
        // close follows exit AND child stdio closure, so cleanup cannot race
        // lagging Windows handles or miss the last IPC response at process exit.
        child.once('close', (code) => {
          clearTimeout(timer);
          if (code === 0 && response?.ok) resolve(response.value);
          else reject(new Error(response?.error || 'Carrier fixture failed to finish'));
        });
        child.send(payload);
      });
      // Append the identical measurement suffix AFTER the production input. Never
      // send the candidate's rubric, protected IDs or other carriers' views to workers.
      result.messages.push({
        role: 'user',
        content: [config.prompt, measurement].filter(Boolean).join('\n'),
      });
      return { id: c.id, channel: c.channel, ...result };
    } finally {
      await fs.rm(dir, cleanup);
    }
  }
  const build = async (c) => {
    if (closed) throw new Error('Carrier capture is closed');
    const p = one(c);
    pending.add(p);
    try {
      return await p;
    } catch (error) {
      error.category = 'capture';
      throw error;
    } finally {
      pending.delete(p);
    }
  };
  build.close = async () => {
    closed = true;
    await Promise.allSettled([...pending]);
    await fs.rm(root, cleanup);
  };
  return build;
}
