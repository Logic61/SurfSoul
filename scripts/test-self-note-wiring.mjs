// selfNote 自我认知层（2026-11-02）「接线」回归：真实 bridge.js + 夹具网关 + 临时 DSH_HOME，绝不连真 QQ。
//
// 覆盖：
//   1. 模型提交走成长提案，旧记录留在管理台；
//   2. 真实管理 HTTP 写入、去重、脱敏、查询、删除和清空；
//   3. 会话重建和工具边界阻止旧记录进入三种 QQ 场合的模型视图。
//
// 运行：node scripts/test-self-note-wiring.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { fixedQqContext } from '../src/qq-session-context.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONSOLE_TOKEN = 'fixture-console-token';
const OWNER = 'private:123';
const GUEST = 'private:124';
const GROUP = 'group:456';
const NOTE_A = '我最近好像更能接受「不知道」了，不会硬答。';
const NOTE_A_NORMALIZED = '我最近好像更能接受「不知道」了，不会硬答';
const NOTE_B = '我发现自己在群里更愿意主动接话了。';
const BLOCK_HEADER = '【你对自己的记录（你自己写下的，不是别人给你的设定）】';

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function post(port, route, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: `/api/socialV2/${route}`,
      method: 'POST',
      headers: { 'x-console-token': CONSOLE_TOKEN, 'content-type': 'application/json', ...headers }
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => {
        let data = null;
        try { data = JSON.parse(raw); } catch {}
        resolve({ status: res.statusCode, data, raw });
      });
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error(`fixture request timed out: ${route}`)));
    req.end(JSON.stringify(body));
  });
}

function get(port, route, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: `/api/socialV2/${route}`,
      method: 'GET',
      headers: { 'x-console-token': CONSOLE_TOKEN, ...headers }
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => {
        let data = null;
        try { data = JSON.parse(raw); } catch {}
        resolve({ status: res.statusCode, data, raw });
      });
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error(`fixture request timed out: ${route}`)));
    req.end();
  });
}

async function withServer(h) {
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  return { port: server.address().port, close: () => new Promise((resolve) => server.close(resolve)) };
}

const selfNotesFile = (h) => path.join(h.temp, 'dsh', 'surfcore', 'memory', 'self-notes.json');
const memoryRoute = (category) => `memory?key=${encodeURIComponent(OWNER)}${category ? `&category=${category}` : ''}`;

test('源码接线：模型能提议习惯，旧记录提供控制台管理端点', () => {
  const bridge = read('src/bridge.js');
  const mcp = read('src/mcp-snowluma-safe.js');
  assert.match(bridge, /from '\.\/self-notes\.js'/, '桥接没有引入 selfNote 模块');
  assert.match(bridge, /if \(category === 'selfNote'\)/, '写入/删除端点没有 selfNote 分支');
  assert.match(bridge, /qq_memory_append\(category="selfNote"/, 'bootstrap 提示没有告诉她怎么写');
  assert.match(mcp, /'rule', 'selfNote'\]/, 'qq_memory_* 工具的参数枚举缺 selfNote');
  assert.match(mcp, /selfNote=/, '工具描述里没有 selfNote 的说明');
  // 清空「全部」不能顺手动按角色共享的自我记录（见 bridge 里的注释与端点实现）。
  assert.match(bridge, /if \(category === 'selfNote'\) clearSelfNotes\(/, '清空端点没有单独的 selfNote 分支');
  // 控制台（桥接 3100）：角色级接口 + 页面区块（2026-11-02 用户要求补上）。
  assert.match(bridge, /url\.pathname === '\/api\/socialV2\/self-notes'/, '缺少控制台 selfNote 列表/添加接口');
  assert.match(bridge, /url\.pathname === '\/api\/socialV2\/self-notes\/remove'/, '缺少控制台 selfNote 删除接口');
  assert.match(bridge, /url\.pathname === '\/api\/socialV2\/self-notes\/clear'/, '缺少控制台 selfNote 清空接口');
  const consoleHtml = read('public/console.html');
  assert.match(consoleHtml, /自我记录（selfNote/, '控制台页面缺少 selfNote 区块');
  assert.match(consoleHtml, /id="v2SelfNoteOutput"/, '控制台缺少 selfNote 列表容器');
  assert.match(consoleHtml, /\/api\/socialV2\/self-notes/, '控制台 JS 没接 selfNote 接口');
});

test('端到端：管理台写入、查询、清空与去重', async () => {
  const h = await bridgeHarness({ config: { ownerQQ: 123, allow: { private: ['123'], groups: ['456'] } } });
  const server = await withServer(h);
  try {
    // 0) 空状态：bootstrap 只给「怎么写」的引导，不注入空块
    const emptyBoot = h.buildWakePromptV2(OWNER, 'bootstrap');
    assert.ok(emptyBoot.includes('qq_memory_append(category="selfNote"'), 'bootstrap 应告诉她怎么记自己');
    assert.equal(emptyBoot.includes(BLOCK_HEADER), false, '没有记录时不应注入空块');

    // 1) 写入（走真实 HTTP 端点，和 qq_memory_append 工具同一条路）
    const appended = await post(server.port, 'memory-append', { key: OWNER, category: 'selfNote', content: NOTE_A });
    assert.equal(appended.status, 200);
    assert.equal(appended.data.ok, true);
    assert.equal(appended.data.added, true);
    assert.equal(appended.data.total, 1);
    assert.ok(fs.existsSync(selfNotesFile(h)), 'self-notes.json 应落在记忆目录');

    // 2) 同一句再写：只刷新时间，不占条数
    const again = await post(server.port, 'memory-append', { key: OWNER, category: 'selfNote', content: NOTE_A.replace(/。$/, '') });
    assert.equal(again.status, 200);
    assert.equal(again.data.added, false);
    assert.equal(again.data.touched, true);
    assert.equal(again.data.total, 1, '整句去重后不应变成 2 条');

    // 2b) 脱敏：内容里带上真实会话令牌，落盘前应被抹掉（和 appendMemoryV2 同一条闸门）
    const token = h.getSocialV2State(OWNER).agentToken;
    const secretNote = `我记住了一个令牌 ${token}`;
    assert.equal((await post(server.port, 'memory-append', { key: OWNER, category: 'selfNote', content: secretNote })).data.ok, true);
    assert.equal(fs.readFileSync(selfNotesFile(h), 'utf8').includes(token), false, '自我记录落盘前必须脱敏');
    assert.equal((await post(server.port, 'memory-remove', {
      key: OWNER, category: 'selfNote', content: secretNote.replace(token, '***')
    })).data.ok, true);

    // 3) 主人的模型会话也只使用证据明确的成长条目。
    const boot = h.buildWakePromptV2(OWNER, 'bootstrap');
    assert.equal(boot.includes(BLOCK_HEADER), false);
    assert.equal(boot.includes(NOTE_A_NORMALIZED), false);
    for (const reason of ['question', 'replyCheck', 'timeout', 'proactiveCheck', 'atMention']) {
      assert.equal(h.buildWakePromptV2(OWNER, reason).includes(BLOCK_HEADER), false, `${reason} 不该每轮注入自我记录`);
    }
    assert.equal(h.buildWakePromptV2(GROUP, 'bootstrap').includes(NOTE_A_NORMALIZED), false);

    // 4) 查询：分类查 / 全部查
    const byCategory = await get(server.port, memoryRoute('selfNote'));
    assert.equal(byCategory.status, 200);
    assert.ok(byCategory.data.formatted.includes(BLOCK_HEADER));
    assert.equal(byCategory.data.raw.selfNotes.length, 1);
    const all = await get(server.port, memoryRoute(''));
    assert.ok(all.data.formatted.includes(BLOCK_HEADER), '不传 category 时也应带上自我记录');
    assert.equal(all.data.raw.selfNotes.length, 1);

    // 5) 清空「全部轻记忆」不能顺手抹掉按角色共享的自我记录
    const clearedAll = await post(server.port, 'memory-clear', { key: OWNER });
    assert.equal(clearedAll.status, 200);
    assert.ok(fs.existsSync(selfNotesFile(h)), '清空全部不应删除 self-notes.json');
    assert.equal((await get(server.port, memoryRoute('selfNote'))).data.raw.selfNotes.length, 1);

    // 6) 删除单条（归一化匹配）
    const removed = await post(server.port, 'memory-remove', { key: OWNER, category: 'selfNote', content: NOTE_A });
    assert.equal(removed.status, 200);
    assert.equal(removed.data.ok, true);
    assert.equal((await get(server.port, memoryRoute('selfNote'))).data.raw.selfNotes.length, 0);
    assert.equal(h.buildWakePromptV2(OWNER, 'bootstrap').includes(BLOCK_HEADER), false, '删空后 bootstrap 不再注入块');

    // 7) 显式清空 selfNote
    assert.equal((await post(server.port, 'memory-append', { key: OWNER, category: 'selfNote', content: NOTE_B })).data.ok, true);
    assert.equal((await post(server.port, 'memory-clear', { key: OWNER, category: 'selfNote' })).status, 200);
    assert.equal((await get(server.port, memoryRoute('selfNote'))).data.raw.selfNotes.length, 0);
  } finally {
    await server.close();
    await h.close();
  }
});

test('控制台接口：角色级 self-notes 列表/添加/删除/清空（不依赖会话 key）', async () => {
  const h = await bridgeHarness({ config: { ownerQQ: 123, allow: { private: ['123'], groups: ['456'] } } });
  const server = await withServer(h);
  try {
    const empty = await get(server.port, 'self-notes');
    assert.equal(empty.status, 200);
    assert.equal(empty.data.ok, true);
    assert.deepEqual(empty.data.notes, []);

    const added = await post(server.port, 'self-notes', { text: NOTE_A });
    assert.equal(added.status, 200);
    assert.equal(added.data.ok, true);
    assert.equal(added.data.added, true);
    assert.equal(added.data.total, 1);

    const duplicated = await post(server.port, 'self-notes', { text: NOTE_A.replace(/。$/, '') });
    assert.equal(duplicated.data.added, false);
    assert.equal(duplicated.data.total, 1, '控制台重复添加也应去重');

    const removed = await post(server.port, 'self-notes/remove', { text: NOTE_A });
    assert.equal(removed.status, 200);
    assert.equal(removed.data.removed, 1);
    assert.equal((await get(server.port, 'self-notes')).data.total, 0);

    assert.equal((await post(server.port, 'self-notes', { text: NOTE_B })).data.total, 1);
    const cleared = await post(server.port, 'self-notes/clear', {});
    assert.equal(cleared.status, 200);
    assert.equal(cleared.data.total, 0);
    assert.equal((await get(server.port, 'self-notes')).data.total, 0);
  } finally {
    await server.close();
    await h.close();
  }
});

test('旧会话退休，新的 QQ 会话和普通工具无法读取或管理旧记录', async () => {
  const keys = [OWNER, GUEST, GROUP];
  const policy = key => JSON.stringify(['reserved2', 'qq-chat-v2', null, ...(key === GUEST ? ['shared-memory-docs'] : [])]);
  const h = await bridgeHarness({
    config: { ownerQQ: 123, allow: { private: ['123', '124'], groups: ['456'] } },
    savedState: {
      sessions: Object.fromEntries(keys.map((key, index) => [key, `old-self-note-${index}`])),
      sessionPolicies: Object.fromEntries(keys.map(key => [key, policy(key)])),
    },
  });
  const server = await withServer(h);
  try {
    h.setMode('reserved2');
    await h.reconcileSessionPolicies();
    assert.deepEqual(keys.map(key => h.state.sessions[key]), [undefined, undefined, undefined]);
    const added = await post(server.port, 'self-notes', { text: NOTE_A });
    assert.equal(added.data.total, 1);
    for (const key of keys) {
      await h.deliverPrompt(key, '', { wakeReason: 'bootstrap', silent: true });
      const actual = h.calls.prompts.at(-1).content[0].text;
      assert.match(actual, /【本会话总提示】/);
      assert.equal(actual.includes(NOTE_A_NORMALIZED), false);
      const headers = { 'x-agent-call': '1', 'x-agent-token': h.getSocialV2State(key).agentToken };
      const memoryUrl = `memory?key=${encodeURIComponent(key)}`;
      for (const route of [memoryUrl, memoryUrl + '&category=selfNote']) {
        const result = await get(server.port, route, headers);
        assert.equal(result.status, 200);
        assert.deepEqual(result.data.raw.selfNotes, []);
        assert.equal(result.raw.includes(NOTE_A_NORMALIZED), false);
      }
      const removed = await post(server.port, 'memory-remove', { key, category: 'activeTopic', content: '无关话题' }, headers);
      const cleared = await post(server.port, 'memory-clear', { key }, headers);
      for (const result of [removed, cleared]) {
        assert.equal(result.status, 200);
        assert.equal(result.data.block, '');
      }
      assert.equal((await get(server.port, 'self-notes', headers)).status, 403);
      assert.equal((await post(server.port, 'self-notes/clear', {}, headers)).status, 403);
    }
    assert.equal((await get(server.port, 'self-notes')).data.total, 1);
    assert.doesNotMatch(fixedQqContext(`【你的身份】云团\n${BLOCK_HEADER}\n${NOTE_A_NORMALIZED}\n【反AI味】自然`), /更能接受/u);
  } finally {
    await server.close();
    await h.close();
  }
});

test('坏文件不炸唤醒：self-notes.json 内容坏了，bootstrap 照常生成', async () => {
  const h = await bridgeHarness({ config: { ownerQQ: 123, allow: { private: ['123'], groups: ['456'] } } });
  try {
    const file = selfNotesFile(h);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{{ 坏 JSON', 'utf8');
    const boot = h.buildWakePromptV2(OWNER, 'bootstrap');
    assert.ok(boot.includes('【引导唤醒】'), '坏文件不应影响唤醒提示生成');
    assert.equal(boot.includes(BLOCK_HEADER), false);
  } finally {
    await h.close();
  }
});

