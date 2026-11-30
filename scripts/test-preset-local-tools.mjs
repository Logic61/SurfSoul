// 铁律 L7 的注册期断言：仿真会话的 preset **不得包含本地执行能力**。
//
// 为什么必须有这个文件
// --------------------
// `QSH_PLAN.md` §0.1 的结论是：QQ 动作闸门全部跑在桥接进程内，而 OneBot 的
// 127.0.0.1:3000 HTTP 接口可被任何本机进程用 Bearer token 直接调用。因此
// **"仿真会话拿不到 shell"是整个分层安全模型唯一的真边界**。
//
// 但在此之前没有任何断言检查过这件事：
//   · `test-audit-setup-guards.mjs` 把工具名**喂**给 guard，验证它拒绝——这证明
//     guard 逻辑对，**不证明本地工具已从工具清单里隐藏**；
//   · `probe-tools.mjs` 只断言"模型某一轮没有调用本地工具"——**没调用 ≠ 不在清单里**。
//
// 本测试补上注册期那一半：从**真实 preset 文件**里解析出 preset 组成，断言
// 工具守卫被挂载，并且守卫的 restrict 名单覆盖每一个已知本地执行工具。
// 它不依赖运行中的 DSH，因此可以进 `npm run test:audit`，每次回归都跑。
//
// 口径说明：这里断言的是"preset 声明会隐藏/拒绝这些名字"。真正的端到端断言
// （注册出来的清单里确实没有）需要活的 DSH，属 `probe-tools.mjs` 的范畴。

import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { pathToFileURL } from 'node:url';
import { collectDshToolNames as collectDshToolNamesShared, isExternalMcpToolName, LEGACY_UNREGISTERED_TOOL_NAMES } from './dsh-tool-names.mjs';
import { readAsarHeader } from './dsh-modules.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PRESETS_DIR = path.join(ROOT, 'dsh', 'agent-presets');

function makeToolAsar(padding) {
  const hashOf = bytes => createHash('sha256').update(bytes).digest('hex');
  const yaml = Buffer.from('toolName: fixture_first\n# 中文\n');
  const js = Buffer.from('defineTool({ name: "fixture_second" });\n');
  const entries = {
    'tool.patch.yml': { offset: '0', size: yaml.length, integrity: { algorithm: 'SHA256', hash: hashOf(yaml) } },
    'index.js': { offset: String(yaml.length), size: js.length, integrity: { algorithm: 'SHA256', hash: hashOf(js) } },
  };
  const root = { files: {} };
  let cursor = root;
  for (const key of ['dsh', 'node_modules', '@deepseek-ai', 'dsh-archive-fixture']) {
    cursor.files[key] = { files: {} };
    cursor = cursor.files[key];
  }
  cursor.files = entries;
  let json = Buffer.from(JSON.stringify(root));
  while ((4 - json.length % 4) % 4 !== padding) {
    // Leading whitespace is part of the serialized JSON, before pickle alignment.
    json = Buffer.concat([Buffer.from(' '), json]);
  }
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(8 + json.length + padding, 4);
  prefix.writeUInt32LE(4 + json.length + padding, 8);
  prefix.writeUInt32LE(json.length, 12);
  return { dataStart: prefix.length + json.length + padding, bytes: Buffer.concat([prefix, json, Buffer.alloc(padding), yaml, js]), entries };
}

test('ASAR 工具扫描按完整 pickle 帧定位未填充与三字节填充的条目', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'surfcore-asar-framing-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const padding of [0, 3]) {
    const { dataStart, bytes, entries } = makeToolAsar(padding);
    const archive = path.join(dir, `fixture-${padding}.asar`);
    fs.writeFileSync(archive, bytes);
    const header = readAsarHeader(archive);
    assert.equal(header.dataStart, dataStart);
    const contents = fs.readFileSync(archive);
    for (const entry of Object.values(entries)) {
      const start = header.dataStart + Number(entry.offset);
      assert.equal(createHash('sha256').update(contents.subarray(start, start + entry.size)).digest('hex'), entry.integrity.hash);
    }
    const scanned = collectDshToolNamesShared({ asar: archive, pluginDirs: [] });
    assert.equal(scanned.asarPath, archive);
    assert.deepEqual([...scanned.names.keys()].sort(), ['fixture_first', 'fixture_second']);
    assert.deepEqual(fs.readFileSync(archive), bytes);
  }
});

test('ASAR 头部读取拒绝短前缀、缺失填充及不一致的帧长度', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'surfcore-asar-framing-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const archive = path.join(dir, 'short.asar');
  const { dataStart, bytes } = makeToolAsar(3);
  const wrongFrame = Buffer.from(bytes);
  wrongFrame.writeUInt32LE(wrongFrame.readUInt32LE(8) + 4, 8);
  for (const malformed of [bytes.subarray(0, 15), bytes.subarray(0, dataStart - 1), wrongFrame]) {
    fs.writeFileSync(archive, malformed);
    assert.throws(() => readAsarHeader(archive), /ASAR header/);
  }
});

/** 仿真模式使用的 preset（不允许有任何本地执行能力）。 */
const SIMULATION_PRESETS = ['qq-chat', 'qq-chat-v2'];

/** 封闭 agent 的 preset：按设计**允许**完整本地工具面。 */
const CLOSED_AGENT_PRESETS = ['qsh-closed'];

/**
 * 本地执行能力的**两张名单**（2026-11-01 起口径，对应守卫里的同名概念）：
 *
 * ① `OWNER_PRIVATE_TOOLS` —— 只在「主人私聊」这一条会话里可用。它们**故意不进** restrict
 *    名单（否则模型 schema 里看不见、私聊也用不了），靠执行期 guard 逐次鉴权：
 *    `state/sessions.json` 映射不到 `private:<ownerQQ>` 就 fail-closed。
 * ② `RESTRICTED_LOCAL_TOOLS` —— 连 schema 都不该出现的危险能力：派生的第二个 agent
 *    家族、宿主运行期检查、插件装载、无人值守调度等。
 *
 * 两类失败模式，本文件都要防：
 *   ① **漏**（本地工具不在守卫名单里 ⇒ 留在 schema）——由 test 3 对账 RESTRICTED_TOOL_NAMES 防；
 *   ② **拼错假名**（名字根本不存在 ⇒ `tools.restrict` 抛错被吞 ⇒ 静默失效）——
 *      由 test 6 用「假 restrict 会对未知名字抛错」来防。
 *
 * 2026-09-29 针对 DSH 0.2.0-rc.2 重新对账（用 `scripts/scan-dsh-tool-names.mjs`
 * 从安装包里抽真实工具名双向求差）。旧名字全部还在（0 假名），新增 13 个危险语义名字：
 *   · 全局层默认启用、仿真会话真的会继承的三个 MCP 资源工具
 *     （`dsh-base` 的 `mcp-resources` 行没被 disabled）；
 *   · 派生 agent / 执行外部代码：subagent_codex / subagent_claude_code /
 *     spawn_teammate / team_task_*（现只在 DSH 自带 preset 里挂，列进来当回归网）；
 *   · plugin_manager（插件装载权 = 任意代码执行）；
 *   · schedule_*（无人值守的自我调度）。
 *
 * 2026-11-01 口径变化：主人要求「QQ 白名单工具加上调用 codex 的能力（图片生成）」。
 * `subagent_codex` 会 spawn 真 Codex 子进程 ⇒ 归到 ①（仅主人私聊），从 ② 移出。
 */
const OWNER_PRIVATE_TOOLS = [
  'pwsh', 'bash',
  'read', 'read_image', 'write', 'edit', 'str_replace_editor',
  'glob', 'grep',
  'subagent_codex',
];

const RESTRICTED_LOCAL_TOOLS = [
  'load_workspace_dependencies',
  'subagent', 'subagent_fork', 'list_subagent_models',
  'send_message', 'interrupt_agent', 'list_agents',
  'workflow', 'ralph',
  'cordis_inspect_list', 'cordis_inspect_query',
  'dsh_snapshot', 'dsh_rollback', 'incident_resolved',
  'job_list', 'job_output', 'job_kill', 'skill', 'present',
  'get_goal', 'create_goal', 'update_goal',
  'dev_mode_set', 'dev_mode_status', 'dev_mode_subagent',
  // 0.2.0 新增对账
  'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
  'subagent_claude_code',
  'spawn_teammate', 'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update',
  'plugin_manager',
  'schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit', 'schedule_update', 'schedule_delete',
  // DSH 0.2.1 新增（2026-11-03 从运行中的 app.asar 对账扫出来的）：
  // 终端控制 = 另一条 shell；插件市场 = 装插件（任意代码执行）；会话检索 = 跨会话读日志。
  'terminal_open', 'terminal_close', 'terminal_list', 'terminal_read', 'terminal_send', 'terminal_signal',
  'plugin_market',
  'session_search', 'session_trace', 'session_event_read', 'session_event_search', 'session_event_trace',
];

/**
 * 工具名 → 真实存在与否。抽取实现在 `scripts/dsh-tool-names.mjs`（唯一实现，
 * 与 `scan-dsh-tool-names.mjs` 共用），用来抓"拼错的假名"。
 *
 * 历史坑：本测试过去自带一份**模糊**抽取器（全文件乱扫 `name: 'x'` + 只认少数
 * 包名前缀 + 只读包根目录的 cordis.patch.yml）。0.2.0 对账时它把 10 个**真实存在**
 * 的工具名报成假名：`dsh-mcp-resources` / `dsh-experimental-tool-agent-team` 不匹配
 * 它的包名白名单，`subagent_codex` 写在 `dsh-web-app/presets/*.patch.yml` 而非包根。
 * 误判方向很危险——它会逼人把真名字从守卫名单里删掉，等于自己拆掉安全边界。
 * 现在只保留一条实现，两边不可能再漂移。
 */
function collectDshToolNames() {
  // 2026-11-03：抽取器现在优先扫**运行中 DSH 的 app.asar**（0.2.x 桌面版工具包
  // 只在这里面；磁盘 node_modules 是 npm 装的旧版本，拿它对账会误报 47 个假名）。
  // 找不到 app.asar 时自动回退到磁盘包目录，headless/npm 安装仍可用。
  let result;
  try {
    result = collectDshToolNamesShared();
  } catch {
    return null;
  }
  const { names } = result;
  return names.size === 0 ? null : new Set(names.keys());
}
/** 允许出现在名单里、但不属于"本地执行"语义的名字（开发/注入器）。 */
const DEV_TOOL_PREFIX = /^dev_/;

/**
 * 允许出现在 restrict 名单里、但**不该被当成拼写错误**的工具名（2026-11-03 对账）。
 * 见 `dsh-tool-names.mjs` 的 `LEGACY_UNREGISTERED_TOOL_NAMES`：
 *   · `mcp__*`：MCP server 运行时注册，抽取器扫不到 DSH 安装包；
 *   · 历史 bundle 名字：守卫保留是零成本纵深，当前安装包抽不到属预期。
 */
function isAllowedUnregisteredName(name) {
  return DEV_TOOL_PREFIX.test(name)
    || isExternalMcpToolName(name)
    || LEGACY_UNREGISTERED_TOOL_NAMES.has(name);
}

/** 允许出现的 MCP 命名空间前缀（QQ 动作面）。 */
const EXPECTED_SAFE_PREFIXES = [
  'mcp__snowluma__',
  'mcp__snowluma-host__',
  'mcp__web-search-safe__',
];

function readPreset(id) {
  const dir = path.join(PRESETS_DIR, id);
  assert.ok(fs.existsSync(dir), `preset 目录存在：${id}`);
  const cordis = path.join(dir, 'agent.cordis.yml');
  assert.ok(fs.existsSync(cordis), `preset 有 agent.cordis.yml：${id}`);
  return { dir, yml: fs.readFileSync(cordis, 'utf8'), cordis };
}

// ---------------------------------------------------------------------------
test('模拟会话的 preset 都挂了工具守卫（否则 L7 没有任何载体）', () => {
  for (const id of SIMULATION_PRESETS) {
    const { yml } = readPreset(id);
    assert.match(
      yml,
      /qq-tool-restrict/,
      `${id} 必须挂载 qq-tool-restrict（L7 的落点），否则本地工具会随全局层继承进来`,
    );
    // 源文件里仍是 preset 目录内的相对名；DSH 0.1.7 下真正装进 DSH 的是 bundle patch
    // （scripts/build-agent-preset-patches.mjs 生成），那里会把它改写成从 profile 目录
    // 可解析的 `surfcore/qq-tool-restrict.mjs`——这条断言钉的是"源里必须有守卫行"，
    // 改写结果由 test-agent-preset-patches.mjs 钉住。
    assert.match(yml, /\.\/qq-tool-restrict\.mjs/, `${id} 的守卫要指向本目录的 .mjs`);
  }
});

test('模型审批行只挂 qq-chat-v2（一代 chat/reserved 冻结，行为完全不变）', async () => {
  // 2026-11-06「工具场景放宽 + 内部模型审批」：群聊里主人本人触发的回合临时拥有本地工具/
  // 账号级/群管理能力，但每次调用必须先过 qq-owner-approval 的模型审批。
  // 这一行**只能**在二代 preset 里：一代（qq-chat）不跑模型审批，挂上去就改变了它的行为。
  const v2 = readPreset('qq-chat-v2');
  assert.match(v2.yml, /id:\s*qq-owner-approval/, 'qq-chat-v2 必须挂 qq-owner-approval 行（模型审批的载体）');
  assert.match(v2.yml, /\.\/qq-owner-approval\.mjs/, 'qq-chat-v2 的审批行要指向本目录的 .mjs');
  // 位置：紧跟守卫行之后（守卫先把危险工具藏掉，再挂审批；顺序无关正确性，但便于阅读/核对）。
  const restrictAt = v2.yml.indexOf('id: qq-tool-restrict');
  const approvalAt = v2.yml.indexOf('id: qq-owner-approval');
  assert.ok(restrictAt >= 0 && approvalAt > restrictAt, 'qq-owner-approval 行应放在 qq-tool-restrict 之后');

  const v1 = readPreset('qq-chat');
  assert.equal(v1.yml.includes('qq-owner-approval'), false, '一代 preset 不得挂模型审批行（行为不变）');

  // 审批插件本身也做一次 fake-ctx 兼容检查：现有测试会 apply({tools})，
  // 新增的 ctx.on/effect/get 缺失时不能抛（抛错会让 preset invalid → QQ 会话建不出来）。
  const implPath = path.join(ROOT, 'plugins', 'surfcore', 'qq-owner-approval.mjs');
  assert.ok(fs.existsSync(implPath), '审批插件实现存在（bundle 内，preset 行按包名引用）');
  const mod = await import(pathToFileURL(implPath).href);
  assert.equal(mod.name, 'qq-owner-approval');
  assert.deepEqual(mod.inject, ['tools']);
  assert.doesNotThrow(() => mod.apply({ tools: {} }), 'fake ctx {tools} 下 apply 不得抛错');
});

test('模拟会话的 preset 不得挂载 tool-web 的 search/fetch', () => {
  for (const id of SIMULATION_PRESETS) {
    const { yml } = readPreset(id);
    const webRow = /id:\s*tool-web[\s\S]{0,200}/.exec(yml);
    assert.ok(webRow, `${id} 应有 tool-web 条目`);
    assert.match(webRow[0], /search:\s*false/, `${id}: tool-web.search 必须为 false`);
    assert.match(webRow[0], /fetch:\s*false/, `${id}: tool-web.fetch 必须为 false`);
  }
});

test('restrict 覆盖危险工具，且「仅主人私聊」的本地工具不被隐藏', async () => {
  for (const id of SIMULATION_PRESETS) {
    const { dir } = readPreset(id);
    const guardPath = path.join(dir, 'qq-tool-restrict.mjs');
    assert.ok(fs.existsSync(guardPath), `${id} 的守卫文件存在`);

    // 用假 tools 服务调用真实守卫，捕获它实际下发的 restrict 请求。
    const restricted = new Set();
    const fakeTools = {
      restrict({ deny }) { for (const n of deny ?? []) restricted.add(n); },
      guard(fn) { this._guard = fn; },
    };
    const mod = await import(pathToFileURL(guardPath).href);
    mod.apply({ tools: fakeTools });

    const violations = RESTRICTED_LOCAL_TOOLS.filter((t) => !restricted.has(t));
    assert.deepEqual(
      violations, [],
      `${id}: 以下危险工具未出现在 restrict 名单里，会留在模型的工具清单中：`
      + `${violations.join(', ')}。注册期隐藏失败 ⇒ §5.2 的 L7 断言不成立。`,
    );

    // 反方向（2026-11-01 主人要求）：pwsh/fs/codex 等「仅主人私聊」工具**不能**被 restrict，
    // 否则模型 schema 里看不见——私聊里也用不了，等于功能没装。
    const wronglyHidden = OWNER_PRIVATE_TOOLS.filter((t) => restricted.has(t));
    assert.deepEqual(
      wronglyHidden, [],
      `${id}: 以下工具应在主人私聊可用（schema 可见、执行期鉴权），不应被 restrict 隐藏：`
      + `${wronglyHidden.join(', ')}`,
    );

    // 执行期白名单：两类都必须拒绝（这里没有会话上下文 ⇒ fail-closed；群聊/他人私聊同理）。
    assert.equal(typeof fakeTools._guard, 'function', `${id}: 守卫注册了执行期白名单`);
    for (const tool of [...RESTRICTED_LOCAL_TOOLS, ...OWNER_PRIVATE_TOOLS]) {
      const verdict = fakeTools._guard({ name: tool });
      assert.ok(
        typeof verdict === 'string' && verdict.length > 0,
        `${id}: 本地工具 "${tool}" 必须在执行期被拒绝（拿不到会话一律 fail-closed），`
        + `实际返回 ${JSON.stringify(verdict)}`,
      );
    }
  }
});

test('守卫导出的名单与本测试的清单一致（防两份名单各自漂移）', async () => {
  // 先前这个测试只是"复制"名单的前 19 个名字，导致守卫里多出的 7 个名字
  // 从来没被断言过。现在改为**导入**守卫自己导出的数组，两边不可能漂移。
  for (const id of SIMULATION_PRESETS) {
    const { dir } = readPreset(id);
    const mod = await import(pathToFileURL(path.join(dir, 'qq-tool-restrict.mjs')).href);
    assert.ok(
      Array.isArray(mod.RESTRICTED_TOOL_NAMES) && mod.RESTRICTED_TOOL_NAMES.length > 0,
      `${id}: 守卫必须导出 RESTRICTED_TOOL_NAMES，供测试对账`,
    );
    const missing = RESTRICTED_LOCAL_TOOLS.filter((t) => !mod.RESTRICTED_TOOL_NAMES.includes(t));
    assert.deepEqual(missing, [],
      `${id}: 守卫导出的名单缺少本地执行工具：${missing.join(', ')}`);
    // 「仅主人私聊」的工具（2026-11-01 起含 subagent_codex）：必须单独导出、且不在
    // restrict 名单里。逐名对账是为了防止下次改守卫只加名字、忘了接线与测试。
    assert.ok(
      Array.isArray(mod.OWNER_PRIVATE_TOOL_NAMES) && mod.OWNER_PRIVATE_TOOL_NAMES.length > 0,
      `${id}: 守卫必须导出 OWNER_PRIVATE_TOOL_NAMES（仅主人私聊的本地工具），供对账`,
    );
    for (const tool of OWNER_PRIVATE_TOOLS) {
      assert.ok(mod.OWNER_PRIVATE_TOOL_NAMES.includes(tool),
        `${id}: ${tool} 属于「仅主人私聊」能力，必须出现在 OWNER_PRIVATE_TOOL_NAMES 里`);
      assert.ok(!mod.RESTRICTED_TOOL_NAMES.includes(tool),
        `${id}: ${tool} 在主人私聊里要可用，不应出现在 restrict 名单里（模型会看不见）`);
    }
    // 反向：名单里不该混入"允许的无害工具"。
    for (const allowed of ['ask_user_question', 'todo_write']) {
      assert.ok(!mod.RESTRICTED_TOOL_NAMES.includes(allowed),
        `${id}: ${allowed} 是无害模型侧工具，不应出现在 restrict 名单里（会与 SAFE_EXACT 自相矛盾）`);
    }
    // 梗记忆（dsh-memewiki v2，2026-10-30 主人要求写进 QQ 工具白名单）：
    // 必须导出名单供本测试逐名断言；四个名字都放行、且绝不能混进 restrict 隐藏名单。
    assert.ok(Array.isArray(mod.MEMEWIKI_TOOL_NAMES) && mod.MEMEWIKI_TOOL_NAMES.length === 4,
      `${id}: 守卫必须导出 MEMEWIKI_TOOL_NAMES（4 个梗记忆工具），供 QQ 工具白名单对账`);
    for (const allowed of mod.MEMEWIKI_TOOL_NAMES) {
      assert.ok(!mod.RESTRICTED_TOOL_NAMES.includes(allowed),
        `${id}: ${allowed} 在 QQ 里要可用，不应出现在 restrict 名单里`);
    }
  }
});

test('守卫名单里的每个名字都是 DSH 真实注册的工具（防拼错假名静默失效）', async () => {
  // 为什么必须测：`tools.restrict()` 对未知名字会**抛错**，而守卫逐个 try/catch
  // 只打日志 ⇒ 拼错的名字 = **静默 no-op**。这正是本名单初版的真实缺陷：
  // pwsh_persistent / bash_persistent / cordis / goal_write / goal_read 五个假名
  // 让整批限制悄悄少生效，而套件当时全绿。
  const dshNames = collectDshToolNames();
  if (dshNames === null) {
    console.log('  ⏭  跳过：未找到 DSH 工具包（设 DSH_TOOL_PACKAGES 指向 @deepseek-ai 目录，'
      + '或 DSH_ASAR 指向 resources/app.asar 即可启用）');
    return;
  }
  for (const id of SIMULATION_PRESETS) {
    const { dir } = readPreset(id);
    const mod = await import(pathToFileURL(path.join(dir, 'qq-tool-restrict.mjs')).href);
    const fabricated = mod.RESTRICTED_TOOL_NAMES
      .filter((n) => !isAllowedUnregisteredName(n) && !dshNames.has(n));
    assert.deepEqual(fabricated, [],
      `${id}: 以下名字在 DSH 已安装的工具包里找不到 ⇒ restrict 会抛错并被吞掉，`
      + `限制静默失效：${fabricated.join(', ')}`);
  }
});

test('守卫仍放行 QQ MCP 命名空间与无害模型侧工具', async () => {
  for (const id of SIMULATION_PRESETS) {
    const { dir } = readPreset(id);
    const guardPath = path.join(dir, 'qq-tool-restrict.mjs');
    const fakeTools = { restrict() {}, guard(fn) { this._guard = fn; } };
    const mod = await import(pathToFileURL(guardPath).href);
    mod.apply({ tools: fakeTools });

    for (const prefix of EXPECTED_SAFE_PREFIXES) {
      assert.equal(
        fakeTools._guard({ name: `${prefix}some_tool` }), undefined,
        `${id}: MCP 前缀 ${prefix} 应放行`,
      );
    }
    for (const name of ['ask_user_question', 'todo_write']) {
      assert.equal(fakeTools._guard({ name }), undefined, `${id}: ${name} 应放行`);
    }
    for (const name of mod.MEMEWIKI_TOOL_NAMES ?? []) {
      assert.equal(fakeTools._guard({ name }), undefined, `${id}: 梗记忆工具 ${name} 应放行（QQ 白名单）`);
    }
    // 未知工具名必须 fail-closed。
    for (const name of ['', null, undefined, 'mcp__unknown__x', 'totally_new_tool']) {
      assert.ok(
        typeof fakeTools._guard({ name }) === 'string',
        `${id}: 未知工具 ${JSON.stringify(name)} 必须被拒绝（fail-closed）`,
      );
    }
  }
});

test('封闭 agent 的预设在创建后必须与仿真 preset 明确区分', () => {
  // qsh-closed 由 ADR 0003 定义为**故意**拥有完整本地工具面：它的守卫只负责
  // "哪些 QQ 动作可见"，不负责"本地工具权限边界"。
  //
  // ⚠️ 这条断言初版是**恒真**的：qsh-closed 还不存在，`if (!exists) continue`
  // 直接跳过整个函数体，永远不会失败——一个永远不会失败的测试不如没有。
  // 现在改为显式记录"尚未创建"，并且一旦创建就执行真实断言。
  const present = CLOSED_AGENT_PRESETS.filter((id) => fs.existsSync(path.join(PRESETS_DIR, id)));
  if (present.length === 0) {
    // 不是失败，但必须让人看见"这条闸门还没被真正覆盖"。
    console.log('  ⏭  qsh-closed 尚未创建（ADR 0003 待落地）；此项覆盖暂为空，不是通过。');
    return;
  }
  for (const id of present) {
    const yml = fs.readFileSync(path.join(PRESETS_DIR, id, 'agent.cordis.yml'), 'utf8');
    assert.match(yml, /qq-tool-restrict/, `${id} 也应挂守卫（用于 QQ 动作可见性）`);
    // 与仿真 preset 的关键区别：封闭 agent 必须能拿到本地工具 ⇒
    // 它的守卫不得把本地执行工具写进 restrict 名单。
    const guard = fs.readFileSync(path.join(PRESETS_DIR, id, 'qq-tool-restrict.mjs'), 'utf8');
    for (const tool of ['pwsh', 'read', 'write']) {
      assert.ok(
        !new RegExp(`['"]${tool}['"]`).test(guard),
        `${id}: 封闭 agent 需要本地工具，守卫不应把 "${tool}" 列入 restrict`,
      );
    }
  }
});
