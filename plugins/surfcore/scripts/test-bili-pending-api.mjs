// Exercise the admin handler, dispatcher and draft transactions with a stubbed comment child.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { biliSessionWorkspace } from '../lib/bili-session-workspace.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'surfcore-bili-pending-'));
const root = path.join(temp, 'root');
const dshHome = path.join(temp, 'dsh');
const state = path.join(dshHome, 'surfcore');
const characters = path.join(state, 'characters');
const current = path.join(characters, 'current.json');
const pending = (id) => path.join(characters, id, 'bili', 'pending-replies.json');
const fixtureFile = path.join(temp, 'comment-stub.mjs');
const posts = path.join(temp, 'posts.txt');
const switchTo = (id, epoch) => write(current, { id, epoch });
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

const roleA = 'role-a';
const roleB = 'role-b';
const draft = { id: 'abcd1234', oid: '123', root: '456', parent: '789', message: 'ok' };
for (const id of [roleA, roleB]) {
  write(path.join(characters, id, 'character.json'), {});
  write(pending(id), { items: [{ ...draft, message: id }] });
}
switchTo(roleA, 1);
write(path.join(root, 'config.json'), { platforms: { start: { bili: false, qq: false } } });
write(path.join(state, 'config.json'), { updates: { enabled: false }, platforms: { start: { bili: false, qq: false } } });
fs.mkdirSync(path.join(root, 'src'));
fs.writeFileSync(path.join(root, 'src', 'bridge.js'), '// fixture');
fs.writeFileSync(fixtureFile, `
  import fs from 'node:fs';
  globalThis.fetch = async () => { throw new Error('Unexpected external request'); };
  if (process.argv[1]?.endsWith('comment.mjs')) {
    if (!process.argv.includes('--approval-receipt')) process.exit(88);
    const mode = process.env.SURFCORE_PENDING_TEST_MODE;
    const { biliWrite } = await import(${JSON.stringify(new URL('../tools/lib/write-role.mjs', import.meta.url).href)});
    const switchTo = (id, epoch) => fs.writeFileSync(${JSON.stringify(current)}, JSON.stringify({ id, epoch }));
    if (mode === 'stale') switchTo('${roleA}', 2);
    biliWrite.assertCurrent();
    fs.appendFileSync(${JSON.stringify(posts)}, mode + '\\n');
    console.error('SURFCORE_BILI_APPROVAL dispatch');
    console.log('code=0'); // Stdout is informative even when no receipt can be trusted.
    if (mode === 'sent') {
      switchTo('${roleB}', 3);
      console.error('SURFCORE_BILI_APPROVAL sent');
    }
    if (mode === 'rejected') console.error('SURFCORE_BILI_APPROVAL rejected');
    process.exit(mode === 'sent' ? 0 : 6);
  }
`);

Object.assign(process.env, {
  SURFCORE_ROOT: root, DSH_HOME: dshHome, USERPROFILE: dshHome, DSH_NODE: process.execPath,
  SURFCORE_SKIP_AUTOSTART: '1', SURFCORE_DISABLE_CHARACTER_MIGRATION: '1',
  NODE_OPTIONS: `--import=${pathToFileURL(fixtureFile).href}`,
});
delete process.env.DSH_SESSION_ID;
delete process.env.SURFCORE_BILI_WRITE_ORIGIN;
const { apply } = await import('../lib/index.js');
const routes = [];
const effects = [];
const middleware = new Map();
apply({
  webServer: { register(route) { routes.push(route); return () => {}; } },
  on(event, handler) { middleware.set(event, handler); return () => middleware.delete(event); },
  get: () => null, effect(fn) { effects.push(fn); return () => {}; }, settings: null,
});

async function invoke(action, id, onReadBody) {
  const req = Object.assign(new EventEmitter(), {
    method: action ? 'POST' : 'GET', url: '/dsh-surfcore/api/bili/pending',
    headers: { host: '127.0.0.1', 'content-type': 'application/json' },
  });
  if (action) process.nextTick(() => {
    onReadBody?.();
    req.emit('data', Buffer.from(JSON.stringify({ action, id })));
    req.emit('end');
  });
  const res = {
    writeHead(status) { this.status = status; },
    end(body) { this.data = JSON.parse(body); },
  };
  await routes.find((route) => route.path === '/dsh-surfcore/api').handler(req, res);
  return res;
}

const approve = 'pending-approve';
const reject = 'pending-reject';
try {
  const originalSession = biliSessionWorkspace(dshHome, roleA, 1).sessionId;
  const returningSession = biliSessionWorkspace(dshHome, roleA, 3).sessionId;
  const gate = (id) => middleware.get('tools/pre-execute')({ agent: { session: { header: { id } } } }, () => 'continues');
  assert.equal(gate(originalSession), 'continues');
  switchTo(roleB, 2);
  assert.equal(gate(originalSession).kind, 'deny');
  switchTo(roleA, 3);
  assert.equal(gate(originalSession).kind, 'deny');
  assert.equal(gate(returningSession), 'continues');
  assert.equal(gate('unrelated-session'), 'continues');
  switchTo(roleA, 1);
  const fromA = (await invoke()).data.items[0];
  assert.equal(fromA.message, roleA);
  assert.equal((await invoke(reject, fromA.id, () => switchTo(roleB, 2))).status, 409);
  assert.equal((await invoke(reject, fromA.id)).status, 409);
  assert.equal((await invoke()).data.items[0].message, roleB);
  assert.equal(read(pending(roleB)).items.length, 1);

  switchTo(roleA, 1);
  process.env.SURFCORE_PENDING_TEST_MODE = 'stale';
  assert.equal((await invoke(approve, fromA.id)).data.ok, false);
  assert.equal(fs.existsSync(posts), false);
  const currentA = (await invoke()).data.items[0];
  assert.equal(currentA.approvalStatus, undefined);
  assert.notEqual(currentA.id, fromA.id);

  process.env.SURFCORE_PENDING_TEST_MODE = 'rejected';
  assert.equal((await invoke(approve, currentA.id)).data.ok, false);
  assert.equal((await invoke()).data.items[0].approvalStatus, undefined);

  process.env.SURFCORE_PENDING_TEST_MODE = 'sent';
  const concurrent = await Promise.all([invoke(approve, currentA.id), invoke(approve, currentA.id)]);
  assert.equal(concurrent.filter((r) => r.data.ok).length, 1);
  assert.deepEqual(read(pending(roleA)).items, []);
  assert.equal(read(pending(roleB)).items.length, 1);

  process.env.SURFCORE_PENDING_TEST_MODE = 'unknown';
  const fromB = (await invoke()).data.items[0];
  assert.equal((await invoke(approve, fromB.id)).data.ok, false);
  const blocked = (await invoke()).data.items[0];
  assert.equal(blocked.approvalStatus, 'unknown');
  assert.equal(blocked.approval, undefined);
  assert.equal((await invoke(approve, fromB.id)).data.ok, false);
  assert.equal((await invoke(reject, fromB.id)).data.ok, true);
  assert.deepEqual((await invoke()).data.items, []);

  const interrupted = { ...draft, approval: { token: 'interrupted', status: 'sending', at: new Date().toISOString() } };
  write(pending(roleB), { items: [interrupted] });
  assert.equal((await invoke(reject, fromB.id)).data.ok, false);
  interrupted.approval.at = new Date(Date.now() - 12 * 60 * 1000).toISOString();
  write(pending(roleB), { items: [interrupted] });
  const expired = await invoke(approve, fromB.id);
  assert.equal(expired.data.ok, false);
  assert.match(expired.data.error, /去 B站核对/);
  assert.equal((await invoke(reject, fromB.id)).data.ok, true);
  assert.deepEqual((await invoke()).data.items, []);
  assert.deepEqual(fs.readFileSync(posts, 'utf8').trim().split('\n'), ['rejected', 'sent', 'unknown']);
  console.log('PASS 审批从读取到回执保持同角色，挡住双批并区分未发送、明确拒绝和未知结果');
} finally {
  for (const effect of effects) effect()?.();
  fs.rmSync(temp, { recursive: true, force: true });
}
