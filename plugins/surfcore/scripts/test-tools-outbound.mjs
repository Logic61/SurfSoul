// 出站身份闸覆盖面回归（2026-10-30，P1-10）。
//
// 背景：闸门是「调用点约定」而不是「发送原语」，之前只有 comment / dynamic / dm /
// share-dynamic 接了。daily 的转发、edit-dynamic、danmaku、dynamic-image 四个公开出口
// 完全不过闸 → 一条含主人 QQ / 别人 mid 的动态发出去就收不回。
//
// 覆盖：
//   ① 闸门本身：受保护 ID（主人 QQ / owner mid / 对齐表里的 id）出现在文本里要抛错，
//      干净文本放行
//   ② 静态接线：4 个公开出口的源码里必须调用 assertOutboundIdentitySafe
//   ③ dynamic-image 的 @ mid 也要过受保护身份检查（collectProtectedIdentities）
import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { biliSessionWorkspace } from '../lib/bili-session-workspace.js'
import {
  assertOutboundIdentitySafe, collectProtectedIdentities,
} from '../tools/lib/outbound-guard.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const COMMANDS = path.join(ROOT, 'tools', 'commands')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sfc-outbound-'))
let passed = 0
const ok = (name) => { passed += 1; console.log(`  ✓ ${name}`) }

// ── ① 闸门正反例（临时 surfcoreDir，不碰真实配置） ─────────────────────────
{
  fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify({ admin: { qq: '12345678' } }))
  fs.writeFileSync(path.join(tmp, 'bili.config.json'), JSON.stringify({ owner: { mid: '99887766' }, self: { mid: '11112222' } }))
  fs.writeFileSync(path.join(tmp, 'alignments.json'), JSON.stringify({
    links: [{ identities: { qq: { id: '55556666' }, bili: { id: '77778888' } } }],
  }))
  const ids = collectProtectedIdentities({ surfcoreDir: tmp })
  assert.ok(ids.includes('12345678') && ids.includes('99887766') && ids.includes('55556666'), `受保护 ID 收集不对：${ids.join(',')}`)
  assert.ok(!ids.includes('11112222'), '自己的 B站 mid 不应被当成受保护（公开资料）')

  for (const [label, text] of [
    ['主人 QQ', '有事加我 QQ 12345678'],
    ['主人 B站 mid', '我主人是 space.bilibili.com/99887766'],
    ['对齐表里的别人', '那个 55556666 又来了'],
  ]) {
    assert.throws(() => assertOutboundIdentitySafe(text, { surface: '测试', surfcoreDir: tmp }), undefined, `${label} 应该被拦`)
  }
  assert.equal(assertOutboundIdentitySafe('今天看了个视频 BV1xx411c7mD，挺好看的', { surface: '测试', surfcoreDir: tmp }).ok, true)
  ok('闸门正反例正确（主人 QQ / owner mid / 对齐表 id 被拦，正文放行）')
}

// ── ② 4 个公开出口必须接线 ─────────────────────────────────────────────────
{
  const required = ['daily.mjs', 'edit-dynamic.mjs', 'danmaku.mjs', 'dynamic-image.mjs']
  for (const name of required) {
    const source = fs.readFileSync(path.join(COMMANDS, name), 'utf8')
    assert.ok(/assertOutboundIdentitySafe/.test(source), `${name} 必须调用 assertOutboundIdentitySafe`)
  }
  ok('4 个公开出口都已接出站身份闸（daily / edit-dynamic / danmaku / dynamic-image）')
}

// ── ③ dynamic-image 的 @mid 也过闸 ────────────────────────────────────────
{
  const source = fs.readFileSync(path.join(COMMANDS, 'dynamic-image.mjs'), 'utf8')
  assert.ok(/collectProtectedIdentities\(\)/.test(source), 'dynamic-image 必须检查 @ 的 mid 是否受保护')
  ok('dynamic-image 的 --at mid 走受保护身份检查')
}

// Run the public CLI and its real quota subprocess, with every HTTP response replaced.
function checkDispatchRole() {
  const fixture = path.join(tmp, 'platform.mjs')
  fs.writeFileSync(fixture, `
    import childProcess from 'node:child_process';
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import path from 'node:path';
    const root = process.env.DSH_HOME;
    const mode = process.env.BILI_ROLE_FIXTURE;
    let navCalls = 0;
    function switchRole(id, epoch) {
      fs.writeFileSync(path.join(root, 'surfcore', 'characters', 'current.json'), JSON.stringify({ id, epoch }));
    }
    if (mode === 'before-fallback') {
      const exec = childProcess.execFileSync;
      childProcess.execFileSync = (file, args, options) => {
        if (path.basename(args[0]) === 'dynamic.mjs') switchRole('role-b', 2);
        return exec(file, args, options);
      };
      syncBuiltinESMExports();
    }
    globalThis.fetch = async (input, options) => {
      const url = new URL(input);
      if (options?.method === 'POST') {
        fs.appendFileSync(path.join(root, 'writes.txt'), url.pathname + '\\n');
        if (url.pathname.endsWith('/upload_bfs')) {
          if (mode === 'after-upload') switchRole('role-b', 2);
          return Response.json({ code: 0, data: { image_url: 'https://fixture.invalid/img', image_width: 2, image_height: 2, img_size: 1 } });
        }
        if (mode === 'after-submit') switchRole('role-b', 2);
        if (mode === 'platform-rejected') return Response.json({ code: -509 });
        return Response.json({ code: 0, data: { rpid_str: '5454545454', dyn_id_str: '6464646464' } });
      }
      if (url.pathname === '/x/web-interface/nav') {
        navCalls += 1;
        if (navCalls === 2 && mode === 'before-submit') switchRole('role-b', 2);
        if (navCalls === 2 && mode === 'switch-return') {
          switchRole('role-b', 2);
          switchRole('role-a', 3);
        }
        const img_url = 'https://fixture.invalid/' + 'a'.repeat(32) + '.png';
        const sub_url = 'https://fixture.invalid/' + 'b'.repeat(32) + '.png';
        return Response.json({ code: 0, data: { uname: '测试账号', mid: 654321, wbi_img: { img_url, sub_url } } });
      }
      if (url.pathname === '/x/web-interface/view') return Response.json({ code: 0, data: { owner: { mid: 1 } } });
      if (url.pathname === '/x/polymer/web-dynamic/v1/feed/space') return Response.json({ code: 0, data: { items: [] } });
      throw new Error('unexpected mock request ' + url.pathname);
    };
  `)
  const picture = path.join(tmp, 'fixture.png')
  const png = Buffer.from('89504e470d0a1a0a0000000d494844520000000200000002', 'hex')
  fs.writeFileSync(picture, png)
  const cases = [
    { mode: 'same', accepted: true },
    { mode: 'before-submit' },
    { mode: 'switch-return' },
    { mode: 'after-submit', accepted: true },
    { mode: 'platform-rejected', rejected: true },
    { mode: 'late-old-session', staleSession: true },
    { mode: 'late-inherited-workspace', staleCwd: true },
    { mode: 'after-upload', image: true },
    { mode: 'image-same', image: true, accepted: true },
    { mode: 'before-fallback', share: true },
  ]
  const env = { ...process.env }
  delete env.SURFCORE_BILI_WRITE_ORIGIN
  for (const { mode, accepted, rejected, staleSession, staleCwd, image, share } of cases) {
    const profile = path.join(tmp, mode)
    const state = path.join(profile, 'surfcore')
    const chars = path.join(state, 'characters')
    const roleA = path.join(chars, 'role-a', 'bili')
    const roleB = path.join(chars, 'role-b', 'bili')
    for (const dir of [roleA, roleB]) {
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(path.dirname(dir), 'character.json'), '{}')
    }
    fs.writeFileSync(path.join(chars, 'current.json'), JSON.stringify({ id: 'role-a', epoch: staleSession || staleCwd ? 3 : 1 }))
    fs.mkdirSync(path.join(state, 'bili'), { recursive: true })
    fs.writeFileSync(path.join(state, 'bili', 'credentials.json'), JSON.stringify({ sessdata: 'fixture', bili_jct: 'fixture', buvid3: 'fixture' }))
    fs.writeFileSync(path.join(state, 'bili.config.json'), '{}')
    const original = biliSessionWorkspace(profile, 'role-a', 1)
    fs.mkdirSync(original.cwd, { recursive: true })
    const args = image ? ['dynamic-image', '--image', picture, '--text', '测试图片', '--go'] : share
      ? ['share-dynamic', '--bvid', 'BV1KXpN6QEJm', '--text', '测试分享', '--score', '18', '--reason', '离线回归验证降级子进程的角色', '--allow-text', '--go']
      : ['comment', '--oid', '123', '--bvid', 'BV1KXpN6QEJm', '--message', '离线测试评论', '--go', '--approval-receipt']
    const result = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'bili.mjs'), ...args], {
      cwd: staleCwd ? original.cwd : tmp,
      env: { ...env, DSH_HOME: profile, DSH_SESSION_ID: staleSession || accepted ? original.sessionId : '',
        SURFCORE_BILI_CONFIG: path.join(state, 'bili.config.json'),
        NODE_OPTIONS: `--import=${pathToFileURL(fixture).href}`, BILI_ROLE_FIXTURE: mode },
      encoding: 'utf8', timeout: 15000,
    })
    const details = `${mode} ${result.error?.message ?? ''}\n${result.stdout}\n${result.stderr}`
    assert.equal(result.status === 0, Boolean(accepted), details)
    const writesFile = path.join(profile, 'writes.txt')
    const writes = fs.existsSync(writesFile) ? fs.readFileSync(writesFile, 'utf8').trim().split('\n') : []
    assert.equal(writes.length, image && accepted ? 2 : (accepted || rejected || image ? 1 : 0), details)
    assert.equal(fs.existsSync(path.join(roleA, 'interaction-outcome.sqlite')), Boolean(accepted), details)
    assert.equal(fs.existsSync(path.join(roleB, 'interaction-outcome.sqlite')), false, details)
    assert.equal(fs.existsSync(path.join(roleB, 'quota.json')), false, details)
    if (!image && accepted) {
      assert.match(result.stderr, /^SURFCORE_BILI_APPROVAL sent$/m, details)
      const quota = JSON.parse(fs.readFileSync(path.join(roleA, 'quota.json'), 'utf8'))
      assert.equal(quota.log.length, 1, details)
    } else if (!image && rejected) {
      assert.match(result.stderr, /^SURFCORE_BILI_APPROVAL rejected$/m, details)
    } else if (!image) {
      assert.doesNotMatch(result.stderr, /^SURFCORE_BILI_APPROVAL dispatch$/m, details)
      assert.match(details, /角色或代次已过期/, details)
    }
  }
  ok('内置 B 站真实命令模拟平台提交、切回、延迟启动、上传、转发降级及原角色成功账本')
}

checkDispatchRole()

async function checkAttackReviewAdmission() {
  const profile = path.join(tmp, 'attack-review')
  const state = path.join(profile, 'surfcore')
  const chars = path.join(state, 'characters')
  const role = path.join(chars, 'role-a')
  const config = path.join(state, 'bili.config.json')
  const notifications = path.join(profile, 'notifications.txt')
  const preload = path.join(profile, 'notify-fixture.mjs')
  fs.mkdirSync(path.join(role, 'bili'), { recursive: true })
  fs.writeFileSync(path.join(role, 'character.json'), '{}')
  fs.writeFileSync(path.join(chars, 'current.json'), JSON.stringify({ id: 'role-a', epoch: 1 }))
  fs.writeFileSync(config, JSON.stringify({ notify: { type: 'webhook', url: 'https://fixture.invalid/review' } }))
  fs.writeFileSync(preload, `
    import fs from 'node:fs';
    const Clock = Date, at = Clock.parse('2026-11-30T03:00:00Z');
    globalThis.Date = class extends Clock {
      constructor(...args) { super(...(args.length ? args : [at])); }
      static now() { return at; }
    };
    globalThis.fetch = async (url, options) => {
      if (String(url) !== 'https://fixture.invalid/review' || options?.method !== 'POST') throw Error('Unexpected fetch in review fixture');
      fs.appendFileSync(${JSON.stringify(notifications)}, JSON.parse(options.body).title + '\\n');
      return new Response('ok');
    };
  `)
  const env = { ...process.env, DSH_HOME: profile, SURFCORE_BILI_CONFIG: config, DSH_SESSION_ID: '',
    NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` }
  delete env.SURFCORE_BILI_WRITE_ORIGIN
  const run = (args, extra = {}) => promisify(execFile)(process.execPath, args,
    { cwd: profile, env: { ...env, ...extra }, encoding: 'utf8', timeout: 15000, windowsHide: true })
  const attack = path.join(ROOT, 'tools', 'bili.mjs')
  const add = (type, text, parent = '301') => [attack, 'attack', 'add', '--type', type, '--oid', '101',
    '--root', '201', '--parent', parent, '--text', text]
  const reviewsFile = path.join(role, 'bili', 'attacks.json')
  const entries = () => Object.values(JSON.parse(fs.readFileSync(reviewsFile, 'utf8')))
    .flatMap(day => day.items)
  const countNotices = () => fs.readFileSync(notifications, 'utf8').trim().split('\n').length
  const attempts = await Promise.all([run(add('1', '待审原话')), run(add('1', '待审原话'))])
  assert.equal(entries().length, 1, '同一条通知并发重试只能记一个待审编号')
  assert.equal(countNotices(), 1, '同一待审只报备一次')
  assert.equal(attempts.filter(attempt => attempt.stdout.includes('已在待审记录')).length, 1)
  await run([attack, 'attack', 'reject', '1'])
  await run(add('1', '重试时提供的新文字'))
  assert.deepEqual(entries().map(({ status, text }) => ({ status, text })), [{ status: 'rejected', text: '待审原话' }])
  assert.equal(countNotices(), 1)

  await run(add('17', '另一个评论区的来信'))
  assert.deepEqual(entries().map(({ type, status }) => ({ type, status })), [
    { type: '1', status: 'rejected' }, { type: '17', status: 'pending' },
  ])
  const attacks = pathToFileURL(path.join(ROOT, 'tools', 'lib', 'attacks.mjs')).href
  const readStatuses = (target, types) => run(['--input-type=module', '--eval',
    `import {findByParent} from ${JSON.stringify(attacks)};
    console.log(JSON.stringify(${JSON.stringify(types)}.map(type=>findByParent('101',${JSON.stringify(target)},undefined,type)?.status??null)));`])
  const lookup = await readStatuses('301', ['1','17','11'])
  assert.deepEqual(JSON.parse(lookup.stdout), ['rejected', 'pending', null])
  assert.equal(countNotices(), 2)

  const saved = JSON.parse(fs.readFileSync(reviewsFile, 'utf8'))
  const day = Object.values(saved)[0]
  day.seq++
  day.items.push({seq:day.seq,oid:'101',parent:'390',type:'1',text:'旧库默认类型',status:'rejected'})
  fs.writeFileSync(reviewsFile, JSON.stringify(saved))
  assert.deepEqual(JSON.parse((await readStatuses('390', ['17'])).stdout), ['rejected'])
  await run(add('17', '旧记录并未放行', '390'))
  assert.equal(entries().length, 3)
  assert.equal(countNotices(), 2)

  const oldSession = biliSessionWorkspace(profile, 'role-a', 1).sessionId
  fs.writeFileSync(path.join(chars, 'current.json'), JSON.stringify({ id: 'role-a', epoch: 2 }))
  await assert.rejects(run(add('1', '来自旧代次', '302'), {DSH_SESSION_ID: oldSession}),
    error => error.stderr.includes('角色或代次已过期'))
  assert.equal(entries().length, 3)
  assert.equal(countNotices(), 2)
  ok('待审入队按评论区和发言编号去重，真实通知入口仅报备一次，保留审批和角色归属')
}

await checkAttackReviewAdmission()
const fixtureRoot = fs.realpathSync(tmp)
assert.equal(path.dirname(fixtureRoot), fs.realpathSync(os.tmpdir()))
assert.ok(path.basename(fixtureRoot).startsWith('sfc-outbound-'))
fs.rmSync(fixtureRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 70 })
console.log(`\n✅ 出站身份闸覆盖面测试通过（${passed} 项）`)
