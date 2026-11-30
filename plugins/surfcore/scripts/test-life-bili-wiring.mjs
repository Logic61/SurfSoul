// 生活参数 × B站 消费者接线回归（完全离线：不联网、不读真实 ~/.dsh、不跑真实 bili CLI）。
//
// 覆盖 IMPL-SPEC §5.2 / task-4 的 B站 侧断言：
//   1) life-runtime 纯函数：reconcile 保留当天已用次数/旧 slots；minGap、下次计划时间。
//   2) tools/lib/config.mjs：config() 返回前叠加 sidecar 覆盖值（不依赖基础文件 mtime），
//      返回副本不可污染缓存。
//   3) whale-night.mjs（真实 planner 子进程，只读/写临时 fixture 文件）：
//      overlay 生效、采用回执写进 whale-night.json 的 lifeSettings、
//      降低每日上限不抹掉已用次数/旧计划、cap=0 不回落到 12。
//   4) scheduler.js：revision 变化才触发 `night plan` 重排（用 stub 脚本，不真跑 bili CLI）；
//      每次 tick 发布 bili 运行时证据且节流（变更加急 / 45s 心跳）；坏 sidecar 不打断 tick。
//   5) 唤醒 prompt 尾部 append compactLifeState 状态板（不改静态前缀）。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { mock } from 'node:test'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
// 夹具全部落在系统临时目录：绝不读写真实 ~/.dsh 或真实仓库 config/state。
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'surfcore-life-bili-wiring-'))
const root = path.join(temp, 'isolated-root')
const dshHome = path.join(temp, 'isolated-dsh')
const isolatedProfile = path.join(temp, 'unrelated-profile')
const biliConfigFile = path.join(dshHome, 'surfcore', 'bili.config.json')
const stubLog = path.join(temp, 'stub-planner.log')
process.env.DSH_HOME = dshHome
process.env.USERPROFILE = isolatedProfile
process.env.HOME = isolatedProfile
process.env.SURFCORE_ROOT = root
process.env.DSH_NODE = process.execPath
process.env.SURFCORE_BILI_CONFIG = biliConfigFile
process.env.LIFE_STUB_LOG = stubLog
delete process.env.SURFCORE_QQBOT_ROOT

fs.mkdirSync(path.join(root, 'src'), { recursive: true })
fs.writeFileSync(path.join(root, 'src', 'bridge.js'), '// fixture only\n')
fs.writeFileSync(path.join(root, 'config.json'), '{}\n')
fs.mkdirSync(path.join(dshHome, 'surfcore'), { recursive: true })

const { scopePaths, emptyState, atomicWrite } = await import('../../../src/life-settings/file-store.js')
const paths = scopePaths()
assert.equal(paths.bili, biliConfigFile, 'DSH_HOME + SURFCORE_BILI_CONFIG 必须指向同一个 fixture 配置')
const stateFile = path.join(dshHome, 'surfcore', 'bili', 'whale-night.json')
const evidenceFile = path.join(dshHome, 'surfcore', 'life-runtime', 'bili.json')

const today = () => new Date().toLocaleDateString('sv-SE')
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))

{
  const {createBiliIdentityReceipt} = await import('../lib/scheduler.js')
  const receipt = createBiliIdentityReceipt()
  const before = ['角色一','公开资料']
  assert.deepEqual(receipt.prepare(before).revised, before)
  receipt.prepare(before).accept()
  assert.deepEqual(receipt.prepare(before).revised, [])
  const changed = receipt.prepare(['角色二',''])
  assert.match(changed.revised.join(' '), /角色二.*已撤回/)
  receipt.reset()
  changed.accept()
  assert.deepEqual(receipt.prepare(before).revised, before)
}

/** 写受管 sidecar（revision 单调递增，overrides 为 bili.* 覆盖值）。 */
function saveManaged(revision, overrides) {
  atomicWrite(paths.state, { ...emptyState(paths), revision, overrides })
}
function writeBiliConfig(value) {
  fs.mkdirSync(path.dirname(biliConfigFile), { recursive: true })
  fs.writeFileSync(biliConfigFile, JSON.stringify(value, null, 2) + '\n')
}

// ── 1. life-runtime 纯函数：保留已发生、不补跑错过窗口 ───────────────────────
{
  const fixedNow = new Date(2026, 10, 8, 12, 0)
  const {
    nightSettingsFingerprint, reconcileNightPlanState, nightNotBeforeMinute, plannedWakeTime,
  } = await import('../lib/life-runtime.js')
  const old = {
    date: fixedNow.toLocaleDateString('sv-SE'), wakes: 2, watchWakes: 1,
    wokeAt: new Date(2026, 10, 8, 11, 55).toISOString(),
    slots: [{ id: 'old-slot', status: 'fired' }], action: 'wake',
  }
  const replanned = reconcileNightPlanState(old, { windows: [{ start: '00:00', end: '24:00', wakes: 4 }], maxWakesPerDay: 3 }, { now: fixedNow, revision: 7 })
  assert.equal(replanned.wakes, 2, '重排不得抹掉当天已用次数')
  assert.equal(replanned.watchWakes, 1)
  assert.equal(replanned.slots, undefined, '新节奏重排时旧 slots 让位给新计划')
  assert.equal(replanned.scheduleChanges.at(-1).previousSlots[0].id, 'old-slot', '旧计划要留证而不是静默丢弃')
  assert.equal(replanned.scheduleChanges.at(-1).revision, 7)
  assert.equal(nightNotBeforeMinute(replanned, 20, fixedNow), 735, '距上次真实唤醒不足 minGap 时不得提前醒')
  const adopted = { ...old, scheduleSettingsFingerprint: nightSettingsFingerprint({ maxWakesPerDay: 3 }) }
  assert.deepEqual(
    reconcileNightPlanState(adopted, { maxWakesPerDay: 3 }, { now: fixedNow, revision: 8 }).slots,
    old.slots, '节奏没变时不能重掷当天计划',
  )
  assert.equal(plannedWakeTime({ date: old.date, action: 'wake', at: 1329.95 }, fixedNow),
    new Date(2026, 10, 8, 22, 10).toISOString(), '小数分钟 slot 归一到下一整分钟')
  assert.equal(plannedWakeTime({ date: '2000-01-01', action: 'wake', at: 100 }, fixedNow), null)
  console.log('✅ life-runtime：reconcile 保留已用次数/旧计划留证，minGap 与下次计划时间正确')
}

// ── 2. config()：受管 overlay 生效，且不依赖基础文件 mtime ───────────────────
writeBiliConfig({
  night: { windows: [{ start: '20:00', end: '24:00', wakes: 1 }], maxWakesPerDay: 2, skipChance: 0.3, maxVideos: 3, minGapMin: 20 },
  listen: { comment: false, dm: false, live: false },
})
{
  const { config, configPath } = await import('../tools/lib/config.mjs')
  assert.equal(configPath, biliConfigFile)
  saveManaged(1, {
    'bili.night.windows': [{ start: '00:00', end: '24:00', wakes: 4 }],
    'bili.night.maxWakesPerDay': 4,
    'bili.night.maxVideos': 7,
    'bili.night.skipChance': 0,
    'bili.night.minGapMin': 1,
  })
  assert.equal(config().night.maxVideos, 7, 'sidecar 覆盖值必须叠加到 config()')
  assert.equal(config().night.maxWakesPerDay, 4, '受管值优先于 bili.config.json 的旧值')
  // 只改 sidecar、不碰基础文件：仍然要立即生效（受管 revision 独立于 mtime 缓存）。
  saveManaged(2, {
    'bili.night.windows': [{ start: '00:00', end: '24:00', wakes: 4 }],
    'bili.night.maxWakesPerDay': 4,
    'bili.night.maxVideos': 9,
    'bili.night.skipChance': 0,
    'bili.night.minGapMin': 1,
  })
  assert.equal(config().night.maxVideos, 9, 'sidecar 热读不能依赖基础文件 mtime')
  const clone = config()
  clone.night.maxVideos = 1
  assert.equal(config().night.maxVideos, 9, '调用方改返回副本不得污染缓存的基础配置')
  console.log('✅ config()：受管 overlay 生效（含热读），缓存不被调用方污染')
}

// ── 3. whale-night planner：overlay 采用回执 + 上限降低保留已用次数 ─────────
{
  const planner = path.join(repo, 'plugins', 'surfcore', 'tools', 'commands', 'whale-night.mjs')
  const plan = () => readJsonText(execFileSync(process.execPath, [planner, 'plan'], {
    env: process.env, encoding: 'utf8', cwd: temp,
  }))
  saveManaged(2, {
    'bili.night.windows': [{ start: '00:00', end: '24:00', wakes: 4 }],
    'bili.night.maxWakesPerDay': 4,
    'bili.night.maxVideos': 9,
    'bili.night.skipChance': 0,
    'bili.night.minGapMin': 1,
  })
  const first = plan()
  assert.equal(first.lifeSettings.revision, 2, 'planner 必须记录本次采用的受管 revision')
  assert.equal(first.lifeSettings.values['bili.night.maxWakesPerDay'], 4, '采用值要写进 lifeSettings.values')
  assert.equal(first.lifeSettings.values['bili.night.maxVideos'], 9)
  assert.equal(first.scheduleSettingsFingerprint, first.lifeSettings.fingerprint)
  assert.ok(first.lifeSettings.values && typeof first.lifeSettings.values === 'object', '采用回执要带 values 对象')

  // 当天已用 3 次后把上限降到 2：已用次数/看过次数必须保留，不能再复活 slot。
  atomicWrite(stateFile, {
    ...first, date: today(), wakes: 3, watchWakes: 2,
    wokeAt: new Date().toISOString(), scheduleSettingsFingerprint: 'previous-real-plan',
  })
  saveManaged(3, {
    'bili.night.windows': [{ start: '00:00', end: '24:00', wakes: 4 }],
    'bili.night.maxWakesPerDay': 2,
    'bili.night.maxVideos': 9,
    'bili.night.skipChance': 0,
    'bili.night.minGapMin': 1,
  })
  const reduced = plan()
  assert.equal(reduced.wakes, 3, '降低每日上限不得抹掉当天已用次数')
  assert.equal(reduced.watchWakes, 2)
  assert.equal(reduced.action, 'done', '已用次数超过新上限 → 今天不再排新唤醒')
  assert.equal((reduced.slots ?? []).length, 0, '降低上限不能复活更多唤醒机会')
  assert.ok(Array.isArray(reduced.scheduleChanges) && reduced.scheduleChanges.length > 0, '重排要留证')

  // 上限 0 是「今天不自动浏览」的合法值：不能被 `|| 12` 吞成 12。
  saveManaged(4, {
    'bili.night.windows': [{ start: '00:00', end: '24:00', wakes: 4 }],
    'bili.night.maxWakesPerDay': 0,
    'bili.night.maxVideos': 9,
    'bili.night.skipChance': 0,
    'bili.night.minGapMin': 1,
  })
  const zero = plan()
  assert.equal(zero.action, 'done', 'maxWakesPerDay=0 必须真的不醒（不能回落 12）')
  assert.match(String(zero.reason), /maxWakesPerDay=0/)
  console.log('✅ whale-night：overlay 采用回执落 lifeSettings；降 cap 保留已用次数；cap=0 不回落')
}

// ── 4. scheduler：revision 变化才重排 + 证据发布/节流 + 坏 sidecar 不抛 ──────
const stubPlanner = path.join(temp, 'stub-bili-planner.mjs')
fs.writeFileSync(stubPlanner, [
  "import fs from 'node:fs'",
  "const file = process.env.LIFE_STUB_LOG",
  "try { fs.appendFileSync(file, JSON.stringify({ args: process.argv.slice(2), dshHome: process.env.DSH_HOME ?? null }) + '\\n') } catch {}",
  "process.stdout.write('{\"ok\":true}\\n')",
].join('\n') + '\n')
const stubCalls = () => (fs.existsSync(stubLog)
  ? fs.readFileSync(stubLog, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
  : [])
const { startScheduler, createEvidencePump } = await import('../lib/scheduler.js')
const { nightSettingsFingerprint, plannedWakeTime } = await import('../lib/life-runtime.js')
const { config: fixtureBiliConfig } = await import('../tools/lib/config.mjs')

function makeContext(prompts) {
  return {
    sessions: { get: id => ({ id }) },
    permissionPresets: { current: () => "workspace-write", set: () => {} },
    sessionController: {
      inspect: async () => ({ id: 'local-bili-wiring-fixture' }),
      create: async () => ({ id: 'local-bili-wiring-fixture' }),
      prompt: async (args) => { prompts.push(args); return { accepted: true } },
    },
  }
}
const schedulerOptions = (log) => ({
  dshHome,
  biliMjs: stubPlanner,
  cwd: root,
  sessionId: 'local-bili-wiring-fixture',
  log: (message) => log.push(String(message)),
})

// 证据节流器（纯函数）：revision 变化立即发；同 revision 至少隔 45s 心跳一次。
{
  const published = []
  let clock = 1000
  const pump = createEvidencePump({ publish: (snapshot) => published.push(snapshot), heartbeatMs: 45_000, now: () => clock })
  pump({ revision: 1 })
  clock += 10_000
  assert.equal(pump({ revision: 1 }), false, '同 revision 且未到心跳周期 → 不发')
  clock += 35_000
  assert.equal(pump({ revision: 1 }), true, '距上次发布 ≥45s → 发一次心跳')
  clock += 1_000
  assert.equal(pump({ revision: 5 }), true, 'revision 变化 → 立即发，不等心跳')
  assert.deepEqual(published.map((s) => s.revision), [1, 1, 5])
  console.log('✅ 证据节流器：变更加急 + 45s 心跳，水位只在成功后推进')
}

{
  // 受管 revision 6 的“已采用”状态：scheduler 读到的受管值来自 sidecar，采用回执来自计划状态文件。
  // Keep the staged future slot on the same day, even when the audit runs near midnight.
  const midday = new Date()
  midday.setHours(12, 0, 0, 0)
  mock.timers.enable({ apis: ['Date'], now: midday })
  saveManaged(6, {
    'bili.night.windows': [{ start: '00:00', end: '24:00', wakes: 2 }],
    'bili.night.maxWakesPerDay': 1,
    'bili.night.maxVideos': 9,
    'bili.night.skipChance': 0,
    'bili.night.minGapMin': 1,
  })
  const nowMin = new Date().getHours() * 60 + new Date().getMinutes()
  const futureState = () => ({
    date: today(), action: 'wake', fired: false, done: false,
    at: (nowMin + 30) % 1440, atText: 'fixture-future', slotId: 's1', wakes: 0, watchWakes: 0,
    slots: [{ id: 's1', action: 'wake', status: 'pending', at: (nowMin + 30) % 1440, end: 1440, start: 0, window: 'fixture', kind: 'base' }],
    lifeSettings: {
      revision: 6, fingerprint: 'fixture-fingerprint', plannedAt: new Date().toISOString(),
      values: { 'bili.night.maxWakesPerDay': 1, 'bili.night.maxVideos': 9 },
    },
    scheduleSettingsFingerprint: 'fixture-fingerprint',
  })
  atomicWrite(stateFile, futureState())
  const log = []
  let scheduler = startScheduler(makeContext([]), schedulerOptions(log))
  try {
    await scheduler.tick()
    assert.equal(stubCalls().length, 1, '启动后首次 tick 必须触发一次 night plan 采用新 revision')
    assert.deepEqual(stubCalls()[0].args, ['night', 'plan'], '重排命令必须是 bili.mjs night plan')
    assert.equal(stubCalls()[0].dshHome, dshHome, '子进程必须继承同一个 DSH_HOME（否则会读另一份 sidecar）')
    const evidence = readJson(evidenceFile)
    assert.equal(evidence.details.mode, 'runtime', '真实进程证据必须是 mode:runtime')
    assert.equal(evidence.details.running, true)
    assert.equal(evidence.revision, 6, '证据 revision 来自计划里记录的“已采用” revision')
    assert.equal(evidence.values['bili.night.maxVideos'], 9, '证据要带消费者实际采用的值')
    assert.equal(typeof evidence.details.plannedAt, 'string')
    assert.equal(evidence.details.nextPlan, plannedWakeTime(futureState()), '证据要带下一次计划时间')
    const firstSnapshot = fs.readFileSync(evidenceFile, 'utf8')

    await scheduler.tick()
    assert.equal(stubCalls().length, 1, 'revision 未变时不得重复重排')
    assert.equal(fs.readFileSync(evidenceFile, 'utf8'), firstSnapshot, '45s 心跳窗口内不重复发布同 revision 证据')

    // revision 变化 → 立即重排（再 tick 一次），且状态里采用新 revision 后证据立即更新。
    saveManaged(7, {
      'bili.night.windows': [{ start: '00:00', end: '24:00', wakes: 2 }],
      'bili.night.maxWakesPerDay': 1,
      'bili.night.maxVideos': 10,
      'bili.night.skipChance': 0,
      'bili.night.minGapMin': 1,
    })
    await scheduler.tick()
    assert.equal(stubCalls().length, 2, '受管 revision 变化必须触发重排')
    const adopted = futureState()
    adopted.lifeSettings = { ...adopted.lifeSettings, revision: 7, values: { 'bili.night.maxWakesPerDay': 1, 'bili.night.maxVideos': 10 } }
    atomicWrite(stateFile, adopted)
    await scheduler.tick()
    const updated = readJson(evidenceFile)
    assert.equal(updated.revision, 7, '已采用的 revision 变化 → 证据立即发布（不等 45s 心跳）')
    assert.equal(updated.values['bili.night.maxVideos'], 10)

    // 坏 sidecar：fail-safe 读回最后一次成功值；tick 不抛、证据不假报。
    fs.writeFileSync(paths.state, '{ this is not json')
    await assert.doesNotReject(() => scheduler.tick(), '坏 sidecar 不得打断 B站 tick')
    assert.ok(scheduler.status().lastTickAt, '坏 sidecar 后 tick 仍要完成并记录时间')
    const { config } = await import('../tools/lib/config.mjs')
    assert.doesNotThrow(() => config(), '坏 sidecar 不得让 B站 config() 整条抛错')
    assert.equal(config().night.maxVideos, 10, '坏 sidecar 沿用最后一次成功读取的 overlay')

    // stop()：证据必须标成 running:false，避免死后仍被 verify 当作采用证据。
    scheduler.stop()
    const stopped = readJson(evidenceFile)
    assert.equal(stopped.details.running, false)
    console.log('✅ scheduler：revision 变化才重排；证据按 45s 节流且变更加急；坏 sidecar 不打断 tick')
  } finally {
    scheduler.stop()
    mock.timers.reset()
  }
}

// ── 5. 唤醒 prompt：状态板 append 在尾部，不污染静态前缀 ─────────────────────
{
  saveManaged(7, {
    'bili.night.windows': [{ start: '00:00', end: '24:00', wakes: 2 }],
    'bili.night.maxWakesPerDay': 1,
    'bili.night.maxVideos': 10,
    'bili.night.skipChance': 0,
    'bili.night.minGapMin': 1,
  })
  const nowMin = new Date().getHours() * 60 + new Date().getMinutes()
  const fingerprint = nightSettingsFingerprint(fixtureBiliConfig().night)
  const duePlan = {
    date: today(), action: 'wake', fired: false, done: false,
    at: Math.min(1439, Math.max(0, nowMin)), atText: 'fixture-due', slotId: 'due', wakes: 0, watchWakes: 0,
    slots: [{ id: 'due', action: 'wake', status: 'pending', at: Math.min(1439, Math.max(0, nowMin)), end: 1440, start: 0, window: 'fixture', kind: 'base' }],
    lifeSettings: {
      revision: 7, fingerprint, plannedAt: new Date().toISOString(),
      values: { 'bili.night.maxWakesPerDay': 1, 'bili.night.maxVideos': 10 },
    },
    scheduleSettingsFingerprint: fingerprint,
  }
  atomicWrite(stateFile, duePlan)
  const persona = '仅供压缩回执回归测试的人格'
  const personaFile = path.join(root, 'bili-fixture-persona.md')
  fs.writeFileSync(personaFile, persona)
  atomicWrite(path.join(dshHome, 'surfcore', 'config.json'), { persona: { file: personaFile } })
  const prompts = []
  const log = []
  const ctx = makeContext(prompts)
  const listeners = new Map()
  ctx.on = (name, listener) => {
    listeners.set(name, listener)
    return () => listeners.delete(name)
  }
  const session = { id: 'local-bili-wiring-fixture' }
  let compressDuringDelivery = false
  const prompt = ctx.sessionController.prompt
  ctx.sessionController.prompt = async args => {
    if (compressDuringDelivery) {
      compressDuringDelivery = false
      listeners.get('session/event')(session, { type: 'compaction/end' })
    }
    return prompt(args)
  }
  let budgetUnavailable = false
  const scheduler = startScheduler(ctx, { ...schedulerOptions(log), tokenBudget: {
    block: async () => { if (budgetUnavailable) throw new Error('当日用量账本不可读'); return { blocked: false } },
  } })
  try {
    await scheduler.tick()
    assert.equal(prompts.length, 1, '到点的 wake slot 必须真的投递一次 prompt')
    const content = prompts[0].content
    assert.equal(content[0].type, 'text')
    assert.equal(String(content[0].text).includes('【生活状态｜系统事实】'), false, '状态板不得插入静态前缀')
    const last = content.at(-1)
    assert.equal(last.type, 'text')
    assert.match(String(last.text), /【生活状态｜系统事实】/, '状态板必须 append 到本次唤醒末尾')
    assert.match(String(last.text), /平台=bili/)
    assert.match(String(last.text), /设置=r7/, '状态板要带受管 revision 事实')
    assert.equal(readJson(stateFile).wakes, 1, '真实投递后当天唤醒次数 +1（失败才能重试）')
    console.log('✅ 唤醒 prompt：compactLifeState 状态板 append 在尾部，静态前缀逐字节不变')

    let testSlot = 0
    function stageWake() {
      const id = `projection-fixture-${++testSlot}`
      atomicWrite(stateFile, { ...duePlan, slotId: id, slots: [{ ...duePlan.slots[0], id }] })
    }
    async function nextPrompt() {
      stageWake()
      const previousCount = prompts.length
      await scheduler.tick()
      assert.equal(prompts.length, previousCount + 1)
      return prompts.at(-1).content.map(part => part.text).join('\n')
    }
    assert.ok(String(content[0].text).includes(persona), '首次投递带当前人格')
    const event = listeners.get('session/event')
    event({ id: 'another-session' }, { type: 'compaction/end' })
    event(session, { type: 'compaction/start' })
    assert.ok(!(await nextPrompt()).includes(persona), '只认当前会话压缩完成')
    event(session, { type: 'compaction/end' })
    compressDuringDelivery = true
    assert.ok((await nextPrompt()).includes(persona), '本会话压缩后补发相同人格')
    assert.ok((await nextPrompt()).includes(persona), '投递期间压缩，旧回执不能确认新上下文')
    assert.ok(!(await nextPrompt()).includes(persona), '补发确认后恢复增量投递')
    const beforeDenied = prompts.length
    ctx.permissionPresets.current = () => 'danger-full-access'
    stageWake()
    await scheduler.tick()
    assert.equal(prompts.length, beforeDenied, '宿主未确认下调权限，禁止自主投递')
    assert.equal(readJson(stateFile).wakes, duePlan.wakes, '失败不消费定时机会')
    ctx.permissionPresets.current = () => 'workspace-write'
    budgetUnavailable = true
    await scheduler.tick()
    assert.equal(prompts.length, beforeDenied, '无法核对额度时暂停后台投递')
    budgetUnavailable = false
    await nextPrompt()
    console.log('✅ B站身份回执與权限：在途压缩保持可恢复，权限不匹配暂停，恢复后才投递')
  } finally {
    scheduler.stop()
  }
  assert.equal(listeners.size, 0, '停用时注销会话监听')
}

// ── 6. Same-plan admission survives a lost acknowledgement and a scheduler restart. ──
{
  const noon = new Date()
  noon.setHours(12, 0, 0, 0)
  mock.timers.enable({ apis: ['Date'], now: noon })
  const calls = []
  const promptTexts = []
  const accepted = new Set()
  const proofs = []
  const ctx = makeContext([])
  let hostResult = 'lost'
  let replacement = null
  let scheduler = null
  const plan = (id, action = 'wake') => ({
    date: today(), action, at: 710, endAt: 1440, fired: false, done: false, wakes: 0, watchWakes: 0,
    ...(id ? { slotId: id, slots: [{ id, action, at: 710, end: 1440, status: 'pending' }] } : {}),
  })
  ctx.sessionController.prompt = async ({ sessionId, requestId, content }) => {
    calls.push({ sessionId, requestId })
    promptTexts.push(content.map((part) => part.text).join('\n'))
    const target = `${sessionId}/${requestId}`
    if (hostResult === 'rejected') return { accepted: false }
    if (accepted.has(target)) return { accepted: true }
    accepted.add(target)
    if (replacement) atomicWrite(stateFile, replacement)
    if (hostResult === 'lost') throw new Error('宿主受理后连接被中断')
    return { accepted: true }
  }
  ctx.sessionController.events = async ({ address }) => {
    proofs.push(address.sessionId)
    return { records: [...accepted].filter((id) => id.startsWith(`${address.sessionId}/`)).map((id) => ({
      event: { type: 'agent/inbox/spliced', data: { inserted: [{ source: { kind: 'user', rpcId: id.split('/').at(-1) } }] } },
    })) }
  }
  function restart(sessionId = 'night-fixture-role-1') {
    scheduler?.stop()
    scheduler = startScheduler(ctx, { ...schedulerOptions([]), sessionId })
  }
  try {
    atomicWrite(stateFile, plan('lost-wake'))
    restart()
    await scheduler.tick()
    assert.equal(readJson(stateFile).wakes, 0)
    const delayed = plan('lost-wake')
    atomicWrite(stateFile, { ...delayed, at: 721, slots: [{ ...delayed.slots[0], at: 721, scheduledAt: 710 }] })
    mock.timers.tick(60_000)
    const revisedPersona = '受理之后同一角色更新的人格说明'
    fs.writeFileSync(path.join(root, 'bili-fixture-persona.md'), revisedPersona)
    restart()
    await scheduler.tick()
    assert.equal(calls.length, 2)
    assert.deepEqual(calls[0], calls[1], '同一场次跨重启重试使用同一个宿主受理标识')
    assert.equal(accepted.size, 1, '宿主只受理一个有效唤醒')
    assert.ok(promptTexts[1].includes(revisedPersona))
    assert.equal(readJson(stateFile).wakes, 1)
    assert.equal(readJson(stateFile).watchWakes, 1)

    atomicWrite(stateFile, plan(null, 'skip'))
    hostResult = 'rejected'
    await scheduler.tick()
    assert.equal(readJson(stateFile).wakes, 0, '明确拒绝不消费轻醒的机会')
    hostResult = 'accepted'
    await scheduler.tick()
    assert.deepEqual(calls[2], calls[3])
    assert.ok(promptTexts[3].includes(revisedPersona), '去重回执不得让后续真实受理省略更新的人格说明')
    assert.equal(readJson(stateFile).wakes, 1)
    assert.equal(readJson(stateFile).watchWakes, 0)
    assert.equal(readJson(stateFile).done, true, '旧版无 slots 的轻醒继续保持完成语义')

    const old = plan('replaced')
    atomicWrite(stateFile, old)
    replacement = { ...plan('incoming'), at: 800, wakes: 4, watchWakes: 3 }
    await scheduler.tick()
    assert.deepEqual(readJson(stateFile), replacement, '宿主返回时不能拿旧计划覆盖新规划')
    atomicWrite(stateFile, old)
    replacement = null
    restart()
    await scheduler.tick()
    assert.equal(calls.length, 5, '有本地已受理凭据可直接结案，不再调用宿主')
    assert.equal(readJson(stateFile).wakes, 1)

    atomicWrite(stateFile, plan('old-session'))
    hostResult = 'lost'
    await scheduler.tick()
    restart('night-fixture-role-2')
    await scheduler.tick()
    assert.deepEqual(proofs, ['night-fixture-role-1'])
    assert.equal(calls.length, 6, '旧会话只读核对，用原受理回执结案')
    assert.equal(readJson(stateFile).wakes, 1)

    atomicWrite(stateFile, plan('changed-config'))
    await scheduler.tick()
    const admissionBeforeChange = calls.at(-1)
    saveManaged(8, { 'bili.night.maxWakesPerDay': 5 })
    ctx.sessionController.events = async () => ({ records: [] })
    await scheduler.tick()
    assert.equal(calls.length, 7, '设置变更而旧回执未知时不重投旧计划')
    assert.equal(readJson(stateFile).slots[0].status, 'missed')
    assert.equal(readJson(stateFile).wakes, 0)
    const ledger = readJson(path.join(path.dirname(stateFile), 'whale-night-admissions.json'))
    assert.ok(Object.values(ledger).some((entry) => entry.requestId === admissionBeforeChange.requestId && entry.status === 'pending'))
    atomicWrite(stateFile, plan('new-config'))
    hostResult = 'accepted'
    await scheduler.tick()
    assert.equal(calls.length, 8, '旧结果未知不阻塞后续场次')
    assert.equal(readJson(stateFile).wakes, 1)

    const missed = plan('not-open')
    atomicWrite(stateFile, { ...missed, slots: [{ ...missed.slots[0], status: 'missed' }] })
    await scheduler.tick()
    assert.equal(calls.length, 8, '排程已关闭的场次不能复活')

    const receiptFile = path.join(path.dirname(stateFile), 'whale-night-admissions.json')
    fs.writeFileSync(receiptFile, '{truncated')
    atomicWrite(stateFile, plan('damaged-receipt'))
    await scheduler.tick()
    assert.equal(calls.length, 8, '受理记录损坏时暂停夜间发起')
    assert.equal(fs.readFileSync(receiptFile, 'utf8'), '{truncated', '保留损坏文件供回查恢复')
    console.log('✅ 夜间唤醒：稳定受理、重启结案、轻醒拒绝复试、旧会话及改设置')
  } finally {
    scheduler?.stop()
    mock.timers.reset()
  }
}

/**
 * whale-night 的 `plan` 把 JSON 打到 stdout（pretty-printed，后面可能跟别的输出行）；
 * 整段解析失败时再退化成「第一个 { 到最后一个 }」的切片。
 * @param {string} text
 */
function readJsonText(text) {
  const raw = String(text ?? '').trim()
  try { return JSON.parse(raw) } catch { /* fall through */ }
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try { return JSON.parse(raw.slice(start, end + 1)) } catch { /* fall through */ }
  }
  throw new Error('whale-night plan 没有输出可解析的 JSON：' + raw.slice(0, 200))
}

{
  const { createCharacter, readCurrentCharacter, switchCharacter, characterPaths } = await import('../../../src/character-persona.js')
  const { ownerGrowthCommand } = await import('../../../src/role-growth.js')
  const { biliSessionWorkspace } = await import('../lib/bili-session-workspace.js')
  const { registerBiliGrowthContext } = await import('../lib/bili-growth-context.js')
  const midday = new Date()
  midday.setHours(12, 0, 0, 0)
  mock.timers.enable({ apis: ['Date'], now: midday })
  const roleId = 'bili-growth-a'
  const unified = path.join(dshHome, 'surfcore', 'config.json')
  const pointer = path.join(dshHome, 'surfcore', 'characters', 'current.json')
  let scheduler
  try {
    createCharacter({ id: roleId, name: '回归角色甲', personaText: '仅供 B 站成长回归。' })
    switchCharacter(roleId)
    const role = readCurrentCharacter()
    const character = characterPaths(roleId)
    const planFile = path.join(character.biliDir, 'whale-night.json')
    let nextSlot = 0
    const wakeDue = () => {
      const id = 'growth-test-' + ++nextSlot
      atomicWrite(planFile, {
        date: today(), action: 'wake', fired: false, done: false, at: 720, slotId: id, wakes: 0, watchWakes: 0,
        slots: [{ id, action: 'wake', at: 720, status: 'pending', start: 0, end: 1440 }],
        lifeSettings: { revision: 8, fingerprint: 'growth-test', plannedAt: new Date().toISOString() },
        scheduleSettingsFingerprint: nightSettingsFingerprint(fixtureBiliConfig().night),
      })
    }
    atomicWrite(unified, {})
    saveManaged(8, { 'bili.night.windows': [{ start: '00:00', end: '24:00', wakes: 2 }],
      'bili.night.maxWakesPerDay': 2, 'bili.night.skipChance': 0 })
    let message = 0
    const owner = command => ownerGrowthCommand({ dir: character.memoryDir, role, owner: '19', sender: '19',
      key: 'private:19', message: 'bili-growth-fixture-' + ++message, command: '/growth ' + command,
      resolveEvidence: () => [], currentRole: readCurrentCharacter })
    const habit = '先回应对方正在问的对象。'
    const proposal = /提案 ([\da-f]+)/u.exec(owner('propose shared ' + habit))[1]
    const preview = owner('preview ' + proposal)
    owner('approve ' + proposal + ' ' + preview.split(' ').at(-1))

    const calls = []
    const ctx = makeContext(calls)
    let entry
    let sessionId = biliSessionWorkspace(dshHome, role.id, role.epoch).sessionId
    const options = { dshHome, activeSessionId: () => sessionId }
    assert.equal(registerBiliGrowthContext(ctx, options), false, '没有宿主服务时应继续使用入队投影')
    const failures = []
    assert.equal(registerBiliGrowthContext({ get: () => ({ context() { throw Error('fixture registration failure') } }) },
      { ...options, log: (...args) => failures.push(args.join(' ')) }), false)
    assert.match(failures.join(' '), /保留入队读取/)
    ctx.get = name => name === 'systemPrompt' ? { context(value) { entry = value } } : undefined
    const growthAtRequest = registerBiliGrowthContext(ctx, options)
    assert.equal(growthAtRequest, true)
    assert.equal(entry.name, 'surfcore:bili-growth')
    assert.equal(entry.interpolate, false)
    assert.notEqual(entry.required, true, '宿主明确禁用可选运行时上下文时应尊重')

    const agentFor = id => ({ session: { header: { id } } })
    async function prepareFakeRequest(id, ready = Promise.resolve()) {
      await ready
      const agent = agentFor(id)
      const snapshot = entry.text({ agent, scope: agent })
      return [...calls.at(-1).content.map(part => part.text), snapshot].join('\n')
    }
    scheduler = startScheduler(ctx, { ...schedulerOptions([]), sessionId, growthAtRequest })
    wakeDue()
    await scheduler.tick()
    assert.equal(calls.length, 1)
    assert.doesNotMatch(JSON.stringify(calls[0].content), /当前成长投影|先回应对方/)
    const ready = Promise.withResolvers()
    const pending = prepareFakeRequest(sessionId, ready.promise)
    owner('apply ' + proposal)
    ready.resolve()
    assert.match(await pending, /先回应对方正在问的对象/)
    assert.match(await prepareFakeRequest(sessionId), /先回应对方正在问的对象/, '重试仍读有效成长')
    for (const settings of [{ memoryCard: { enabled: false } }, { persona: { injectInBili: false } }]) {
      atomicWrite(unified, settings)
      const disabled = await prepareFakeRequest(sessionId)
      assert.match(disabled, /当前无可用的已批准调整/)
      assert.doesNotMatch(disabled, /先回应对方/)
    }
    atomicWrite(unified, {})
    assert.equal(entry.text({ agent: agentFor('qq-fixture') }), '')
    assert.equal(entry.text({ agent: agentFor('bili-whale') }), '')
    assert.equal(entry.text({ agent: agentFor(sessionId), signal: AbortSignal.abort() }), '')
    owner('rollback ' + proposal)
    const withdrawn = await prepareFakeRequest(sessionId)
    assert.match(withdrawn, /旧对话或摘要中的调整若未列在这里/)
    assert.doesNotMatch(withdrawn, /先回应对方/)

    scheduler.stop()
    scheduler = startScheduler(ctx, { ...schedulerOptions([]), sessionId })
    wakeDue()
    await scheduler.tick()
    assert.equal(calls.length, 2)
    assert.match(JSON.stringify(calls[1].content), /当前成长投影/, '兼容回退保留真实入队投影')
    scheduler.stop()
    scheduler = undefined

    const before = fs.readFileSync(pointer, 'utf8')
    const sameTime = new Date('2026-11-28T03:00:00Z')
    fs.utimesSync(pointer, sameTime, sameTime)
    const oldAgent = agentFor(sessionId)
    assert.match(entry.text({ agent: oldAgent }), /当前成长投影/)
    // Keep the same ID, file length and timestamp while advancing its generation.
    const bumped = before.replace(/("epoch":\s*)\d+/, (_, prefix) => prefix + (role.epoch + 2))
    assert.equal(Buffer.byteLength(bumped), Buffer.byteLength(before))
    fs.writeFileSync(pointer, bumped)
    fs.utimesSync(pointer, sameTime, sameTime)
    assert.equal(entry.text({ agent: oldAgent }), '')
    sessionId = biliSessionWorkspace(dshHome, roleId, role.epoch + 2).sessionId
    assert.equal(entry.text({ agent: oldAgent }), '')
    assert.match(entry.text({ agent: agentFor(sessionId) }), /当前成长投影/)
    sessionId = null
    assert.equal(entry.text({ agent: oldAgent }), '')
    console.log('✅ 内置 B 站成长：脱离唤醒文本，按宿主请求读批准与撤回，隔离旧代次和其他会话，保留兼容路径')
  } finally {
    scheduler?.stop()
    mock.timers.reset()
  }
}

console.log('\n✅ 生活参数 × B站 消费者接线（overlay/重排/证据/坏 sidecar/状态板）全部通过')
console.log('fixture:', temp)
