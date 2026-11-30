// B站「观看历史」离线回归：追加 / 去重 / 轮转 / 旧记忆回填 / 评分合并 / 查询。
// 不联网、不碰真实 ~/.dsh 状态（全部用临时目录）。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { appendWatch, readWatchHistory } from '../plugins/surfcore/tools/lib/watch-history.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'surfcore-watch-'));
const file = path.join(dir, 'watch-history.jsonl');
const memoryFile = path.join(dir, 'bili-memory.json');
const scoresFile = path.join(dir, 'scores.json');
const at = (iso) => new Date(iso).toISOString();

function checkDebriefReceipt() {
  const home = path.join(dir, 'debrief');
  const account = path.join(home, 'surfcore', 'bili');
  const history = path.join(account, 'watch-history.jsonl');
  const fixture = path.join(dir, 'debrief-fixture.mjs');
  const script = path.join(root, 'plugins/surfcore/tools/commands/debrief.mjs');
  const bvid = 'BV1KXpN6QEJm';
  const legacy = {at:new Date().toISOString(),bvid,title:'旧取帧失败',mode:'full',frames:false,source:'debrief'};
  fs.mkdirSync(account, {recursive:true});
  fs.writeFileSync(path.join(account, 'credentials.json'), '{}');
  fs.writeFileSync(history, JSON.stringify(legacy)+'\n');
  assert.equal(readWatchHistory({file:history,memoryFile}).items.find(row=>row.bvid===bvid).mode,'meta');
  fs.writeFileSync(fixture, `
    import childProcess from 'node:child_process';
    import fs from 'node:fs';
    import path from 'node:path';
    import { syncBuiltinESMExports } from 'node:module';
    childProcess.execFileSync = (node, args, {env}) => {
      if (node !== process.execPath || path.basename(args[0]) !== 'bili-watch.mjs' || env.SURFCORE_WATCH_PARENT !== 'debrief')
        throw Error('unexpected child process');
      const mode = process.env.SURFCORE_TEST_DEBRIEF_FRAME;
      if (mode === 'failed') throw Error('child failed');
      const sheet = path.join(process.env.DSH_HOME, 'sheet.jpg');
      fs.writeFileSync(sheet, mode === 'success' ? 'fixture image' : '');
      return 'SHEET: ' + sheet;
    };
    syncBuiltinESMExports();
    globalThis.fetch = async input => {
      const target = new URL(input);
      if (target.pathname === '/x/web-interface/view') return Response.json({code:0,data:{
        aid:123, cid:456, title:'复盘材料夹具', duration:50, pic:'https://fixture.invalid/cover',
        owner:{name:'测试 UP'}, stat:{},
      }});
      if (target.hostname === 'api.bilibili.com') return Response.json({code:0,data:{}});
      return new Response('');
    };
  `);
  const run = (mode, id) => {
    const env = {...process.env,DSH_HOME:home,USERPROFILE:home,HOME:home,SURFCORE_TEST_DEBRIEF_FRAME:mode};
    delete env.SURFCORE_WATCH_ROLE;
    const result = spawnSync(process.execPath,['--import',pathToFileURL(fixture).href,script,id], {env,encoding:'utf8',timeout:10000});
    assert.equal(result.status,0,result.error?.message || result.stderr);
    return result.stdout;
  };
  assert.match(run('failed','BV1111111125'),/抽帧失败.*child failed/);
  const empty = run('empty','BV1111111126');
  assert.match(empty,/查过资料/);
  assert.doesNotMatch(empty,/^SHEET:/m);
  assert.match(run('success',bvid),/复盘素材（含抽帧）/);
  const rows = fs.readFileSync(history,'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(rows.map(row=>[row.bvid,row.mode,row.frames]),[
    [bvid,'full',false],
    ['BV1111111125','meta',false],
    ['BV1111111126','meta',false],
    [bvid,'full',true],
  ]);
  const final = readWatchHistory({file:history,memoryFile});
  assert.equal(final.stats.deep,1);
  assert.ok(final.items.some(row=>row.bvid===bvid && row.mode==='full'));
}

function checkWatchRoleChange() {
  const script = path.join(root, 'plugins/surfcore/tools/commands/watch-storyboard.mjs');
  const directScript = path.join(root, 'plugins/surfcore/tools/commands/bili-watch.mjs');
  const debriefScript = path.join(root, 'plugins/surfcore/tools/commands/debrief.mjs');
  const networkFixture = path.join(dir, 'storyboard-fetch.mjs');
  const frameFixture = path.join(dir, 'storyboard-frame.mjs');
  const bvid = 'BV1KXpN6QEJm';
  fs.writeFileSync(networkFixture, `
    import childProcess from 'node:child_process';
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import path from 'node:path';
    const trace = data => fs.appendFileSync(process.env.SURFCORE_TEST_WATCH_TRACE, JSON.stringify(data)+String.fromCharCode(10));
    if (process.env.SURFCORE_TEST_WATCH_FALLBACK === '1') {
      const exists = fs.existsSync;
      fs.existsSync = file => !String(file).endsWith(path.join('dsh-video-storyboard','bin','storyboard.mjs')) && exists(file);
      const exec = childProcess.execFileSync;
      childProcess.execFileSync = (file, args, options) => {
        if (file === process.execPath && path.basename(args[0]) === 'bili-watch.mjs')
          return exec(file, ['--import', import.meta.url, ...args], options);
        if (file !== process.env.FFMPEG) return exec(file, args, options);
        trace({ffmpeg:args});
        if (args.includes('-y')) fs.writeFileSync(args.at(-1), 'mock image');
        return options?.encoding ? '' : Buffer.alloc(0);
      };
      syncBuiltinESMExports();
    }
    globalThis.fetch = async (input, options) => {
      if (options?.method && options.method !== 'GET') throw Error('unexpected write');
      const url = new URL(input);
      trace({fetch:url.pathname});
      if (url.hostname === 'api.bilibili.com' && url.pathname === '/x/web-interface/view')
        return Response.json({ code:0,data:{ aid:123,cid:456,title:'角色归属夹具',duration:50,tname:'日常',
          owner:{name:'测试 UP'},stat:{},pic:'https://fixture.invalid/cover' } });
      if (process.env.SURFCORE_TEST_DEBRIEF_CHAIN === '1') {
        if (url.href === 'https://fixture.invalid/cover' || url.hostname === 'comment.bilibili.com') return new Response('');
        if (['/x/web-interface/nav','/x/player/wbi/v2','/x/v2/reply'].includes(url.pathname))
          return Response.json({code:0,data:{}});
      }
      if (url.hostname === 'api.bilibili.com' && url.pathname === '/x/player/playurl')
        return Response.json({ code:0,data:{ quality:64,durl:[{url:'https://fixture.invalid/video'}] } });
      if (url.href === 'https://fixture.invalid/video') {
        await new Promise(resolve => setImmediate(resolve));
        const mode = process.env.SURFCORE_TEST_WATCH_ROLE_CHANGE;
        if (mode !== 'same') {
          const file = path.join(process.env.DSH_HOME,'surfcore','characters','current.json');
          fs.writeFileSync(file, JSON.stringify({id:'role-b',epoch:2}));
          if (mode === 'return') fs.writeFileSync(file, JSON.stringify({id:'role-a',epoch:3}));
        }
        return new Response('mock mp4');
      }
      throw Error('unexpected mocked request: '+url);
    };
  `);
  fs.writeFileSync(frameFixture, `
    import fs from 'node:fs';
    if (process.env.SURFCORE_TEST_DROP_FRAME !== '1') fs.writeFileSync(process.argv[process.argv.indexOf('--out')+1], 'mock image');
    fs.writeFileSync(process.argv[process.argv.indexOf('--manifest')+1], '{}');
    console.log('cell 1 mocked frame');
  `);
  const cases = [
    { mode:'same' }, { mode:'switch' }, { mode:'return' },
    { mode:'switch', fallback:true }, { mode:'same', fallback:true }, { mode:'same', fallback:true, skipHistory:true },
    { mode:'same', fallback:true, skipHistory:true, window:true },
    { mode:'same', direct:true },
    { mode:'same', debrief:true }, { mode:'same', debrief:true, skipHistory:true },
    { mode:'switch', debrief:true }, { mode:'same', direct:true, skipHistory:true },
    { mode:'same', downloadOnly:true }, { mode:'same', dropFrame:true },
  ];
  for (const [index,{ mode, fallback, direct, debrief, skipHistory, downloadOnly, dropFrame, window }] of cases.entries()) {
    const profile = path.join(dir, `profile-${index}`);
    const characters = path.join(profile, 'surfcore', 'characters');
    const credentials = path.join(profile, 'surfcore', 'bili', 'credentials.json');
    const out = debrief || (direct && skipHistory)
      ? path.join(profile, '.dsh', 'shots', 'video') : path.join(profile, 'output');
    const traceFile = path.join(profile, 'trace.jsonl');
    for (const id of ['role-a', 'role-b']) {
      const roleDir = path.join(characters, id);
      fs.mkdirSync(roleDir, { recursive:true });
      fs.writeFileSync(path.join(roleDir, 'character.json'), '{}');
    }
    fs.writeFileSync(path.join(characters, 'current.json'), JSON.stringify({id:'role-a',epoch:1}));
    fs.mkdirSync(path.dirname(credentials), { recursive:true });
    fs.writeFileSync(credentials, '{}');
    const watchEnv = {...process.env,DSH_HOME:profile,USERPROFILE:profile,HOME:profile,FFMPEG:process.execPath,
      SURFCORE_WATCH_PARENT:'',SURFCORE_STORYBOARD_CLI:'',SURFCORE_TEST_DEBRIEF_CHAIN:debrief ? '1' : '',
      SURFCORE_BILI_WRITE_ORIGIN:'role-a:1',DSH_SESSION_ID:'',SURFCORE_TEST_DROP_FRAME:dropFrame ? '1' : '0',
      SURFCORE_TEST_WATCH_TRACE:traceFile,
      SURFCORE_TEST_WATCH_ROLE_CHANGE:mode,SURFCORE_TEST_WATCH_FALLBACK:fallback || direct || debrief ? '1' : ''};
    delete watchEnv.SURFCORE_WATCH_ROLE;
    const args=debrief ? [debriefScript,bvid,...(skipHistory ? ['--no-history'] : [])] :
      direct ? [directScript,bvid,'3x3',...(skipHistory ? ['--no-history'] : [out,'--uniform'])] :
      [script, bvid, '--no-subs', '--out', out,
        ...(fallback ? [] : ['--storyboard-cli', frameFixture]), ...(skipHistory ? ['--no-history'] : []),
        ...(window ? ['--from', '35', '--to', '42'] : []),
        ...(downloadOnly ? ['--download-only'] : [])];
    const result = spawnSync(process.execPath,['--import',pathToFileURL(networkFixture).href,...args], {
        env:watchEnv,
      cwd:profile,
        encoding:'utf8',timeout:10000,
      });
    assert.equal(result.status, dropFrame ? 7 : 0, result.error?.message || result.stderr);
    assert.match(result.stdout, /角色归属夹具/);
    if (fallback) assert.match(result.stdout, /\[fallback\]/);
    const trace=fs.readFileSync(traceFile,'utf8').trim().split('\n').map(JSON.parse);
    const prep = debrief ? ['/x/web-interface/nav','/x/web-interface/view','/cover','/x/player/wbi/v2','/456.xml','/x/v2/reply'] : [];
    assert.deepEqual(trace.filter(item=>item.fetch).map(item=>item.fetch),
      [...prep,'/x/web-interface/view','/x/player/playurl','/video'],'取材链中只下载一次原片');
    assert.equal(fs.readdirSync(out).filter(file=>file.endsWith('.mp4')).length,1);
    if (window) {
      const args=trace.flatMap(item=>item.ffmpeg ? [item.ffmpeg] : []);
      const at=args.filter(cmd=>cmd.includes('-ss')).map(cmd=>Number(cmd[cmd.indexOf('-ss')+1]));
      assert.equal(at.length,9);
      assert.ok(at.every(second=>second>35 && second<42),'降级抽样仍在实际指定的时间范围内');
      assert.ok(!args.some(cmd=>cmd.some(value=>String(value).includes('metadata=print'))),'定位窗口不预扫完整原片');
    }
    if (!downloadOnly && !dropFrame) {
      assert.ok(fs.readdirSync(out).some(file => file.endsWith(fallback || direct || debrief ? '.jpg' : '.png')), '返回分镜产物');
    }
    const roleAHistory = path.join(characters, 'role-a', 'bili', 'watch-history.jsonl');
    const roleBHistory = path.join(characters, 'role-b', 'bili', 'watch-history.jsonl');
    const roleAInbox = path.join(characters, 'role-a', 'memory', 'memory-inbox.jsonl');
    const roleBInbox = path.join(characters, 'role-b', 'memory', 'memory-inbox.jsonl');
    if (mode === 'same' && !skipHistory && !downloadOnly && !dropFrame) {
      const item = JSON.parse(fs.readFileSync(roleAHistory, 'utf8'));
      assert.equal(item.bvid, bvid);
      assert.equal(item.title, '角色归属夹具');
      assert.equal(item.frames, true);
      assert.equal(item.mode, debrief ? 'full' : 'frames', '复盘父进程和抽帧子进程只登记一次历史');
      const rows = fs.readFileSync(roleAInbox,'utf8').trim().split('\n').map(line=>JSON.parse(line));
      assert.deepEqual(rows.map(row=>[row.kind,row.reason,row.messageId,row.text]),[['frames','frames',bvid,'角色归属夹具']]);
    } else {
      assert.equal(fs.existsSync(roleAHistory), false, `切换角色或关闭历史时不登记分镜（${mode}）`);
      assert.equal(fs.existsSync(roleAInbox), false, `跳过登记时不写角色记忆（${debrief ? 'debrief' : direct ? 'watch-video' : 'watch-storyboard'}，${mode}）`);
    }
    assert.equal(fs.existsSync(roleBHistory), false, '新角色的观看历史没有收到旧分镜');
    assert.equal(fs.existsSync(roleBInbox), false, '新角色的记忆收件箱没有收到旧分镜');
  }
}

try {
  // ── 追加 + 读回 ─────────────────────────────────────────────────────────
  const r1 = appendWatch({
    at: at('2026-10-23T06:00:00+08:00'),
    bvid: 'BV1KXpN6QEJm',
    aid: '123',
    title: '杀戮尖塔2 蓝色大肥鱼替换鸡煲皮肤',
    up: '某个UP',
    duration: 321,
    mode: 'meta',
    source: 'debrief',
  }, { file });
  assert.equal(r1.ok, true, JSON.stringify(r1));
  assert.equal(r1.item.bvid, 'BV1KXpN6QEJm');

  // 同一条视频、同一种读法、30 分钟内 → 只留一条
  const dup = appendWatch({
    at: at('2026-10-23T06:05:00+08:00'),
    bvid: 'BV1KXpN6QEJm',
    title: '重复调用',
    mode: 'meta',
  }, { file });
  assert.equal(dup.ok, false);
  assert.equal(dup.reason, 'duplicate');

  // 同一条视频、换成深看 → 允许记（浅看→深看是一次升级）
  const full = appendWatch({
    at: at('2026-10-23T06:10:00+08:00'),
    bvid: 'BV1KXpN6QEJm',
    title: '杀戮尖塔2 蓝色大肥鱼替换鸡煲皮肤',
    up: '某个UP',
    duration: 321,
    mode: 'full',
    frames: true,
    sheet: 'C:/tmp/sheet.jpg',
    source: 'debrief',
  }, { file });
  assert.equal(full.ok, true, JSON.stringify(full));

  // 非法 BV 不写，但标题还在时允许（用于旧数据/异形投稿）
  const bad = appendWatch({ at: at('2026-10-23T06:20:00+08:00'), bvid: 'not-a-bv', title: '异形投稿', mode: 'meta' }, { file });
  assert.equal(bad.ok, true);
  assert.equal(bad.item.bvid, '');

  // ── 旧记忆回填 + 评分合并 ──────────────────────────────────────────────
  fs.writeFileSync(memoryFile, JSON.stringify({
    entries: [
      { type: 'video', bvid: 'BV1JaJo6jEqH', title: '偷看DeepSeek娘的深度思考', at: at('2026-10-22T06:01:45+08:00'), score: 16, reason: '动情' },
      // 已经在 JSONL 里的不应重复回填
      { type: 'video', bvid: 'BV1KXpN6QEJm', title: '旧记忆里的同名视频', at: at('2026-10-21T06:00:00+08:00') },
      // 2026-10-23 回归：at 是空字符串时不能回落到 Date.now()（否则每次刷新都像刚看过）
      { type: 'video', bvid: 'BV1DateOnly6', title: '只有日期的旧记忆', at: '', date: '2026-10-20' },
      { type: 'video', bvid: 'BV1NoDate666', title: '连日期都没有的旧记忆', at: '' },
    ],
  }), 'utf8');
  fs.writeFileSync(scoresFile, JSON.stringify({
    '2026-10-23': [{ bv: 'BV1KXpN6QEJm', score: 15, reason: '自己做 mod' }],
  }), 'utf8');

  const read = readWatchHistory({ file, memoryFile, scoresFile, now: new Date('2026-10-23T12:00:00+08:00').getTime() });
  assert.equal(read.ok, undefined, 'readWatchHistory 不需要 ok 字段');
  assert.equal(read.items.some((x) => x.bvid === 'BV1JaJo6jEqH'), true, '旧记忆应回填');
  assert.equal(read.items.filter((x) => x.bvid === 'BV1KXpN6QEJm').length, 1, '同一视频只出现一次');
  assert.equal(read.items.find((x) => x.bvid === 'BV1KXpN6QEJm').score, 15, '评分应合并且以详细记录为主');
  assert.equal(read.stats.backfilled >= 1, true);
  assert.equal(read.stats.today >= 1, true);
  assert.equal(read.stats.deep >= 1, true);
  // 空 at + 有 date：按 date 回填并标 dateOnly，不能变成“刚刚看过”
  const dateOnly = read.items.find((x) => x.bvid === 'BV1DateOnly6');
  assert.equal(dateOnly?.dateOnly, true);
  assert.equal(new Date(dateOnly.at).getFullYear(), 2026);
  assert.equal(new Date(dateOnly.at).getMonth(), 9, '10 月');
  assert.equal(new Date(dateOnly.at).getDate(), 20);
  // 连 date 都没有：1970 + unknownDate，页面显示“日期未知”，不计入今天
  const unknown = read.items.find((x) => x.bvid === 'BV1NoDate666');
  assert.equal(unknown?.unknownDate, true);
  assert.equal(unknown.at.startsWith('1970-'), true);
  assert.equal(read.stats.today >= 1, true, '今天计数来自真实 at，不应被无日期旧记忆污染');

  // 查询 / 天数 / 条数
  const q = readWatchHistory({ file, memoryFile, scoresFile, q: 'deepseek', now: Date.now() });
  assert.ok(q.items.every((x) => `${x.title} ${x.up} ${x.bvid}`.toLowerCase().includes('deepseek')));
  const limited = readWatchHistory({ file, memoryFile, scoresFile, limit: 1, now: Date.now() });
  assert.equal(limited.items.length, 1);
  assert.ok(limited.total >= 2);
  const recent = readWatchHistory({ file, memoryFile, scoresFile, days: 1, now: new Date('2026-10-23T12:00:00+08:00').getTime() });
  assert.equal(recent.items.every((x) => new Date(x.at).getTime() >= new Date('2026-10-22T12:00:00+08:00').getTime()), true);

  // ── 轮转：超过 2MB 时当前文件改名为 .1，读取仍能合并 ─────────────────────
  const big = path.join(dir, 'big.jsonl');
  // 前面塞满 2MB 无效行，最后一行放一条有效旧记录；轮转后 readTail 仍能读到它。
  fs.writeFileSync(big, `${'x'.repeat(2 * 1024 * 1024)}\n`);
  fs.appendFileSync(big, `${JSON.stringify({ at: at('2026-10-20T00:00:00+08:00'), bvid: 'BV1xx411c7mD', title: '旧的' })}\n`);
  const rotated = appendWatch({ at: at('2026-10-23T00:00:00+08:00'), bvid: 'BV1KXpN6QEJm', title: '新的' }, { file: big });
  assert.equal(rotated.ok, true, JSON.stringify(rotated));
  assert.equal(fs.existsSync(path.join(dir, 'big.1.jsonl')), true, '2MB 后应轮转');
  const merged = readWatchHistory({ file: big, memoryFile, scoresFile, now: Date.now() });
  assert.ok(merged.items.some((x) => x.bvid === 'BV1xx411c7mD'), '轮转文件里的旧记录仍要读得到');
  assert.ok(merged.items.some((x) => x.bvid === 'BV1KXpN6QEJm'));

  // ── 接线契约：debrief / bili-watch / 角色迁移都要带上它 ─────────────────
  const debrief = fs.readFileSync(path.join(root, 'plugins/surfcore/tools/commands/debrief.mjs'), 'utf8');
  assert.ok(debrief.includes('bindWatchHistory') && debrief.includes('watchHistory.append'), 'debrief 没有按任务开始的角色记录观看历史');
  assert.ok(debrief.includes('SURFCORE_WATCH_PARENT'), 'debrief 调 bili-watch 时没有传防重复标记');
  const watch = fs.readFileSync(path.join(root, 'plugins/surfcore/tools/commands/bili-watch.mjs'), 'utf8');
  assert.ok(watch.includes('bindWatchHistory') && watch.includes('watchHistory.append'), 'bili-watch 没有按任务开始的角色记录观看历史');
  assert.ok(watch.includes('SURFCORE_WATCH_PARENT'), 'bili-watch 没有识别 debrief 的防重复标记');
  const persona = fs.readFileSync(path.join(root, 'src/character-persona.js'), 'utf8');
  assert.ok(persona.includes('watch-history.jsonl'), '角色迁移/快照没有带上观看历史');
  const client = fs.readFileSync(path.join(root, 'plugins/surfcore/lib/client.js'), 'utf8');
  assert.ok(client.includes('"/watch-history'), '设置页没有调用观看历史接口');
  assert.ok(client.includes('function WatchTab') || client.includes('const WatchTab'), '设置页没有观看历史页');

  checkDebriefReceipt();
  checkWatchRoleChange();

  console.log('watch history tests OK');
} finally {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}
