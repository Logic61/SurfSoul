import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const feedCommand = fileURLToPath(new URL('../plugins/surfcore/tools/commands/feed.mjs', import.meta.url));
const roleModule = new URL('../src/character-persona.js', import.meta.url).href;
const sourceVideos = ['BV11Source01', 'BV11Source02'];
const thought = '我喜欢看纪录片。';
const preference = '纪录片';
const owner = '123';
const day = 86_400_000;

function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
}

// Preload into the process that runs the actual Feed command. Every request is
// traced before validation so a network error caught by Feed still fails this test.
const mockedFetch = `
import fs from 'node:fs';
import assert from 'node:assert/strict';

const fixture = JSON.parse(fs.readFileSync(process.env.SURFCORE_FEED_TEST_SCENARIO, 'utf8'));
const response = data => Response.json({code:0,data});
globalThis.fetch = async (input, options) => {
  const url = new URL(input);
  const method = options?.method ?? 'GET';
  const query = new URLSearchParams(url.searchParams);
  query.delete('wts');
  query.delete('w_rid');
  query.sort();
  fs.appendFileSync(fixture.trace, JSON.stringify({origin:url.origin,path:url.pathname,method,query:[...query]})+'\\n');
  assert.equal(url.origin, 'https://api.bilibili.com');
  assert.equal(method, 'GET');
  if (url.pathname === '/x/web-interface/nav') {
    return response({wbi_img:{
      img_url:'https://i0.hdslb.com/bfs/wbi/'+'a'.repeat(32)+'.png',
      sub_url:'https://i0.hdslb.com/bfs/wbi/'+'b'.repeat(32)+'.png',
    }});
  }
  if (url.pathname === '/x/web-interface/wbi/search/type') {
    assert.equal(query.get('keyword'), '木刻');
    return response({result:[]});
  }
  assert.equal(url.pathname, '/x/web-interface/popular', 'unexpected outbound request');
  if (fixture.inFlightPreferences) {
    await new Promise(resolve => setImmediate(resolve));
    fs.writeFileSync(fixture.config, JSON.stringify({preferences:fixture.inFlightPreferences}));
  }
  if (fixture.mode === 'revoke-in-flight') {
    await new Promise(resolve => setImmediate(resolve));
    const card = JSON.parse(fs.readFileSync(fixture.card, 'utf8'));
    const source = card.records.find(row => row.source === 'bili-thought' && row.evidence?.messageId === fixture.sourceVideo);
    assert.ok(source);
    source.sensitive = true;
    fs.writeFileSync(fixture.card, JSON.stringify(card));
  }
  if (fixture.mode === 'switch-in-flight') {
    await new Promise(resolve => setImmediate(resolve));
    const {switchCharacter} = await import(fixture.roleModule);
    switchCharacter('role-b');
    switchCharacter('role-a');
  }
  return response({list:fixture.pool});
};
`;

const video = (suffix, title, danmaku, category = {}) => ({
  bvid: 'BV11Fixture' + suffix,
  title, duration: 120, stat: { danmaku, view: 6000 }, owner: { name: 'UP ' + suffix }, ...category,
});

test('the real Bili Feed promotes at most one near-ranked video after approved evidence and no additional requests', async t => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'surfcore-bili-feed-growth-'));
  const dshHome = path.join(scratch, 'dsh');
  const stateDir = path.join(dshHome, 'surfcore');
  const configRoot = path.join(scratch, 'repo');
  const biliConfig = path.join(scratch, 'bili.config.json');
  const preload = path.join(scratch, 'fake-fetch.mjs');
  const env = { DSH_HOME: dshHome, SURFCORE_ROOT: configRoot, SURFCORE_BILI_CONFIG: biliConfig };
  const originalEnv = Object.fromEntries(Object.keys(env).map(name => [name, process.env[name]]));
  t.after(() => {
    for (const [name, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    const target = fs.realpathSync(scratch);
    assert.equal(path.dirname(target), fs.realpathSync(os.tmpdir()));
    assert.match(path.basename(target), /^surfcore-bili-feed-growth-[\w-]+$/u);
    fs.rmSync(target, { recursive: true });
  });
  Object.assign(process.env, env);
  write(path.join(configRoot, 'src', 'bridge.js'), '// synthetic repository marker');
  write(path.join(configRoot, 'config.json'), { ownerQQ: 123 });
  write(path.join(stateDir, 'config.json'), { version: 1, memoryCard: { enabled: true } });
  write(path.join(stateDir, 'bili', 'credentials.json'), {});
  write(preload, mockedFetch);

  const [{createCharacter, switchCharacter, readCurrentCharacter, activeBiliDir, activeMemoryPaths},
    {boundCharacter, recordExperience}, {runMemoryCardMaintenance}, {ownerGrowthCommand}, {growthEvidence}] = await Promise.all([
    import(roleModule), import('../plugins/surfcore/lib/whale-memory.js'),
    import('../plugins/surfcore/lib/memory-card.js'), import('../src/role-growth.js'), import('../src/memory-use.js'),
  ]);
  createCharacter({ id: 'role-a', name: '角色甲', personaText: '# 纸鹤' });
  createCharacter({ id: 'role-b', name: '角色乙', personaText: '# 松枝' });
  switchCharacter('role-a');
  const startRole = readCurrentCharacter();
  const binding = { character: startRole.id };
  const start = boundCharacter(binding);
  const paths = activeMemoryPaths();

  const wood = video('1', '木刻拓印入门', 160);
  const documentary = video('2', '海湾的四个长镜头', 120, { tname: preference });
  const neutral = video('3', '街角雨景', 152);
  const spare = video('4', '黄油便利店', 145);
  const seen = video('5', '已看的高分候选', 4000, { tname: preference });
  const recent = video('6', '已推的高分候选', 3000, { tname: preference });
  const secondWood = video('7', '木刻颜色打样', 105);
  const pool = [wood, documentary, neutral, spare, seen, recent];
  const diary = path.join(activeBiliDir(), 'whale-diary.md');
  const picks = path.join(activeBiliDir(), 'feed-picks.json');
  const originalDiary = '已看过 ' + seen.bvid + '\n';
  const now = Date.now();
  const originalPicks = JSON.stringify({ version: 1, updatedAt: new Date(now).toISOString(), picks: { [recent.bvid]: new Date(now).toISOString() } });
  write(diary, originalDiary);
  write(picks, originalPicks);

  let run = 0;
  let baselineRequests;
  function feed({ mode, videos = pool, preferences = { like: ['木刻'], keywords: [], weights: {} }, inFlightPreferences, remember = false } = {}) {
    const scenario = path.join(scratch, 'scenario.json');
    const trace = path.join(scratch, 'requests-' + ++run + '.jsonl');
    write(biliConfig, { preferences });
    write(scenario, { mode, trace, pool: videos, card: paths.json, config: biliConfig, inFlightPreferences, sourceVideo: sourceVideos[1], roleModule });
    const args = ['--import', pathToFileURL(preload).href, feedCommand, '--source', 'popular', '--n', '2', '--per', '2',
      '--pages', '1', '--seed', '2026-11-28', '--json'];
    if (!remember) args.push('--no-remember');
    const inherited = Object.fromEntries(['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP']
      .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
    const child = spawnSync(process.execPath, args, {
      cwd: scratch, encoding: 'utf8', timeout: 12_000, windowsHide: true,
      env: { ...inherited, ...env, SURFCORE_FEED_TEST_SCENARIO: scenario },
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    const requests = fs.readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(requests.map(request => request.path), ['/x/web-interface/nav', '/x/web-interface/wbi/search/type', '/x/web-interface/popular']);
    assert.ok(requests.every(request => request.origin === 'https://api.bilibili.com' && request.method === 'GET'));
    assert.equal(new URLSearchParams(requests[1].query).get('keyword'), '木刻');
    baselineRequests ??= requests;
    assert.deepEqual(requests, baselineRequests, 'learning, a source withdrawal and a role switch must preserve search endpoints and normalized parameters');
    assert.equal(fs.readFileSync(diary, 'utf8'), originalDiary);
    assert.equal(fs.readFileSync(picks, 'utf8'), originalPicks);
    return JSON.parse(child.stdout);
  }

  function assertPicks(result, second, interest) {
    assert.equal(result.ok, true);
    assert.deepEqual(result.items.map(item => item.bv), [wood.bvid, second.bvid]);
    assert.deepEqual(result.items.map(item => item.interest), [undefined, interest]);
    assert.equal(result.stats.recentlyPickedSkipped, 1);
    assert.ok(result.stats.seen >= 1);
  }

  const baseline = feed();
  assertPicks(baseline, neutral);
  for (const [index, bvid] of sourceVideos.entries()) {
    const clock = t.mock.method(Date, 'now', () => now - (2 - index) * day);
    try {
      assert.equal(recordExperience(binding, start, { kind: 'frames', bvid, text: '取样 ' + index }), true);
      assert.equal(recordExperience(binding, start, { kind: 'shared-thought', bvid, text: thought }), true);
    } finally { clock.mock.restore(); }
  }
  assert.equal((await runMemoryCardMaintenance()).ok, true);

  let actionId = 0;
  const command = action => ownerGrowthCommand({
    dir: paths.dir, role: readCurrentCharacter(), owner, sender: owner, key: 'private:' + owner,
    message: String(++actionId), command: '/growth ' + action, currentRole: readCurrentCharacter,
    resolveEvidence: (refs, scene) => growthEvidence(paths, refs, scene),
  });
  const id = /^([a-f0-9]+) pending \[shared\] 选片时可以自然提起自己喜欢看纪录片。$/mu.exec(command('list'))?.[1];
  assert.ok(id, 'real memory maintenance staged a structural preference from two independently recorded videos');
  assertPicks(feed(), neutral);
  const nonce = /确认请发 \/growth approve [a-f0-9]+ ([a-f0-9]+)$/u.exec(command('preview ' + id))?.[1];
  assert.ok(nonce);
  assert.match(command('approve ' + id + ' ' + nonce), /已批准/u);
  assertPicks(feed(), neutral);
  assert.match(command('apply ' + id), /已应用/u);

  const promoted = feed();
  assertPicks(promoted, documentary, preference);
  assert.deepEqual(promoted.items[0], baseline.items[0]);
  assert.deepEqual(promoted.preferences, baseline.preferences);
  assert.deepEqual(promoted.quotas, baseline.quotas);
  assert.equal(promoted.items[1].score, Math.round(300 * Math.log10(2)) / 100);
  assert.equal(promoted.items[1].via, '__none__');
  assert.deepEqual(promoted.items[1].hits, []);
  const publicResult = JSON.stringify(promoted);
  for (const source of [...sourceVideos, thought]) assert.ok(!publicResult.includes(source));
  const { tname, ...noTname } = documentary;
  const typedPool = pool.map(item => item.bvid === documentary.bvid ? { ...noTname, typename: tname } : item);
  assertPicks(feed({ videos: typedPool }), documentary, preference);

  const disabledPreferences = { like: ['木刻', preference], keywords: [], weights: { [preference]: 0 } };
  const disabled = feed({ preferences: disabledPreferences });
  assertPicks(disabled, neutral);
  assert.deepEqual(disabled.disabled, [preference]);
  assertPicks(feed({ inFlightPreferences: disabledPreferences }), neutral);
  assertPicks(feed({ inFlightPreferences: { like: ['木刻'], dislike: [preference] } }), neutral);
  assert.equal(readCurrentCharacter({ fresh: true }).epoch, startRole.epoch);
  assertPicks(feed({ videos: [...pool, secondWood] }), secondWood);

  const broaderLeader = video('3', '街角雨景', 630);
  const broaderDocumentary = video('2', documentary.title, 300, { tname: preference });
  const firstFive = [wood, broaderLeader, video('8', '星光楼顶', 560), video('9', '街区地图', 500),
    video('a', '树下乘凉', 400), broaderDocumentary, seen, recent];
  // The fifth generic is over 0.5 below the leader, yet within 2.5 and above 65%.
  assertPicks(feed({ videos: firstFive }), broaderDocumentary, preference);
  const sixth = [...firstFive, video('b', '小路散步', 355)];
  assertPicks(feed({ videos: sixth }), broaderLeader);

  // Ensure either score floor, independently, is enough to exclude a candidate.
  const relativeLeader = video('3', '街角雨景', 390);
  assertPicks(feed({ videos: [wood, relativeLeader, documentary, seen, recent] }), relativeLeader);
  const absoluteLeader = video('3', '街角雨景', 120_000);
  const highDocumentary = video('2', documentary.title, 12_000, { tname: preference });
  assertPicks(feed({ videos: [wood, absoluteLeader, highDocumentary, seen, recent] }), absoluteLeader);

  const originalCard = fs.readFileSync(paths.json, 'utf8');
  assertPicks(feed({ mode: 'revoke-in-flight' }), neutral);
  assert.match(command('verify ' + id), /^inactive-evidence/u);
  write(paths.json, originalCard);

  switchCharacter('role-b');
  assert.deepEqual(feed().items.map(item => item.bv), [wood.bvid, seen.bvid], 'the other role has no A source or A seen history');
  switchCharacter('role-a');
  assertPicks(feed(), documentary, preference);
  const beforeSwitch = readCurrentCharacter().epoch;
  assert.deepEqual(feed({ mode: 'switch-in-flight', remember: true }), { ok: false, reason: 'stale-role', items: [] });
  assert.equal(readCurrentCharacter({ fresh: true }).id, 'role-a');
  assert.equal(readCurrentCharacter({ fresh: true }).epoch, beforeSwitch + 2);
  assertPicks(feed(), documentary, preference);
});
