// Runs the installed scheduler path against in-memory Bilibili feeds and a fake DSH prompt service.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, mock } from 'node:test';

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'surfcore-bili-listen-'));
const home = path.join(profile, 'isolated-dsh');
const root = path.join(profile, 'isolated-root');
const account = path.join(home, 'surfcore', 'bili');
const originalFetch = globalThis.fetch;
const startTime = new Date('2026-11-26T12:00:00Z');
const second = Math.floor(startTime.getTime() / 1000);

function write(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data));
}

Object.assign(process.env, {
  DSH_HOME: home, USERPROFILE: profile, HOME: profile, SURFCORE_ROOT: root,
  SURFCORE_BILI_CONFIG: path.join(home, 'surfcore', 'bili.config.json'),
});
write(path.join(root, 'config.json'), {});
fs.mkdirSync(path.join(root, 'src'), { recursive: true });
fs.writeFileSync(path.join(root, 'src', 'bridge.js'), '// offline fixture');
write(path.join(account, 'credentials.json'), {});
const configFile = process.env.SURFCORE_BILI_CONFIG;
const baseConfig = {
  self: { mid: '1234' }, owner: { mid: '5678' },
  listen: { comment: true, scope: 'both', allDay: true, onlyOwner: false, commentIntervalSec: 60, dm: false, live: false },
};
write(configFile, baseConfig);

// The only replacement for fetch is inside each fixture. No genuine HTTP endpoint is used.
globalThis.fetch = async () => { throw new Error('Unexpected HTTP during test setup'); };
const { startScheduler } = await import('../lib/scheduler.js');
const { characterPaths, createCharacter, switchCharacter } = await import('../../../src/character-persona.js');
after(() => {
  globalThis.fetch = originalFetch;
  const temp = path.resolve(os.tmpdir());
  assert.ok(profile.startsWith(temp + path.sep) && path.basename(profile).startsWith('surfcore-bili-listen-'));
  fs.rmSync(profile, { recursive: true, force: true });
});

function notice(kind, id, at, parent, sender = '29001') {
  return {
    id, [kind === 'reply' ? 'reply_time' : 'at_time']: at,
    user: { mid: sender, nickname: '同一个读者' },
    item: {
      business_id: 17, subject_id_str: '1261813571425140745', root_id_str: '9007199254783001',
      source_id: Number(parent), source_id_str: parent, target_id_str: '9007199254783011',
      uri: 'https://t.bilibili.com/1261813571425140745#reply' + parent,
      source_content: '来信正文 ' + id, target_reply_content: '被引用的前文', title: '不应误用的旧标题',
    },
  };
}

const promptText = (request) => request.content.map((part) => part.text ?? '').join('\n');

function fixture(t, id, { canFlush = false } = {}) {
  mock.timers.enable({ apis: ['Date'], now: startTime });
  write(configFile, baseConfig);
  createCharacter({ id, name: id, personaText: '# fixture' });
  const active = switchCharacter(id);
  const state = path.join(characterPaths(id).biliDir, 'whale-listen.json');
  write(state, { lastSeen: second - 120 });
  const feeds = new Map();
  const http = [];
  const promptCalls = [];
  const deliveries = [];
  const attempts = new Set();
  const flushes = [];
  const receiptChecks = [];
  let losesNextAck = false;
  let nextFlushFailure;
  let nextAdmission;
  let showReceipts = false;
  let currentContext;
  globalThis.fetch = async (url, options) => {
    const endpoint = new URL(url);
    assert.equal(endpoint.origin, 'https://api.bilibili.com');
    assert.equal(options?.method ?? 'GET', 'GET');
    const kind = /^\/x\/msgfeed\/(reply|at)$/.exec(endpoint.pathname)?.[1];
    assert.ok(kind, `Unexpected request ${endpoint.pathname}`);
    const cursor = endpoint.searchParams.get('cursor') ?? '';
    const id = endpoint.searchParams.get('id') ?? '';
    const time = endpoint.searchParams.get('reply_time') ?? '';
    http.push({ kind, cursor, id, time });
    const payload = feeds.get(kind + ':' + (id || cursor));
    if (payload instanceof Error) throw payload;
    return Response.json({ code: 0, data: payload ?? { items: [], cursor: '' } });
  };

  function start() {
    currentContext = {
      sessions: {
        get: (id) => ({ id }),
        ...(canFlush ? { flush: async (...args) => {
          flushes.push(args);
          const failure = nextFlushFailure;
          nextFlushFailure = undefined;
          if (failure === 'throw') throw new Error('Could not persist the accepted inbox entry');
          return failure !== 'false';
        } } : {}),
      },
      permissionPresets: { current: () => 'workspace-write', set: () => {} },
      sessionController: {
        inspect: async () => ({}), create: async () => ({}),
        prompt: async (request) => {
          promptCalls.push(request);
          const response = nextAdmission;
          nextAdmission = undefined;
          if (response === 'reject') return { accepted: false };
          const logical = `${request.sessionId}/${request.requestId}`;
          if (!attempts.has(logical)) {
            attempts.add(logical);
            deliveries.push(request);
          }
          if (losesNextAck) {
            losesNextAck = false;
            throw new Error('DSH admitted the prompt before the response timed out');
          }
          return response === 'missing' ? {} : { accepted: true };
        },
        events: async ({ address }) => {
          receiptChecks.push(address);
          const matching = showReceipts ? deliveries.filter((request) => request.sessionId === address.sessionId) : [];
          // An unrelated accepted input is not confirmation of this batch.
          return { records: [{ event: { type: 'user/message', data: { source: { kind: 'user', rpcId: 'unrelated' } } } },
            ...matching.map(({ requestId }) => ({ event: { type: 'agent/inbox/spliced',
              data: { inserted: [{ source: { kind: 'user', rpcId: requestId } }] } } }))] };
        },
      },
    };
    return startScheduler(currentContext, {
      dshHome: home, cwd: root, biliMjs: path.join(root, 'not-a-real-bili-tool.mjs'),
      sessionId: `fixture-${id}-${active.current?.epoch ?? 1}`,
    });
  }

  let scheduler = start();
  t.after(() => { scheduler.stop(); mock.timers.reset(); });
  return {
    http, promptCalls, deliveries, flushes, receiptChecks,
    page(kind, items, { cursor = '', next = '' } = {}) { feeds.set(kind + ':' + cursor, { items, cursor: next }); },
    incompletePage(kind, cursor) { feeds.set(kind + ':' + cursor, {}); },
    fail(kind) { feeds.set(kind + ':', new Error(`${kind} inbox temporarily unavailable`)); },
    loseAck() { losesNextAck = true; },
    failFlush(mode = 'throw') { nextFlushFailure = mode; },
    respondOnce(mode) { nextAdmission = mode; },
    exposeReceipts() { showReceipts = true; },
    listenSettings(override) { write(configFile, { ...baseConfig, listen: { ...baseConfig.listen, ...override } }); },
    switchAccount(mid) { write(configFile, { ...baseConfig, self: { ...baseConfig.self, mid } }); },
    readObserver() { return JSON.parse(fs.readFileSync(state, 'utf8')); },
    invalidate() {
      // Exercise synchronous invalidation while suppressing unrelated night/DM/live timers.
      const controller = currentContext.sessionController;
      currentContext.sessionController = undefined;
      try { scheduler.invalidate(); }
      finally { currentContext.sessionController = controller; }
    },
    restart() { scheduler.stop(); scheduler = start(); },
    async tick() { await scheduler.listenTick(); mock.timers.tick(61_000); },
  };
}

test('late arrival with the same second and sender gets its own wake', async (t) => {
  const app = fixture(t, 'late-same-second');
  const first = notice('reply', '40002', second - 10, '9007199254760101');
  const late = notice('reply', '40001', second - 10, '9007199254760103');
  app.page('reply', [first]);
  await app.tick();
  app.page('reply', [late, first]);
  await app.tick();
  await app.tick();
  assert.equal(app.deliveries.length, 2, 'the second notice is new even if its timestamp equals the watermark');
  assert.match(promptText(app.deliveries[1]), /9007199254760103/);
  assert.doesNotMatch(promptText(app.deliveries[1]), /9007199254760101/);
});

test('a repaired mention feed can deliver messages older than the reply watermark', async (t) => {
  const app = fixture(t, 'repair-mention');
  const reply = notice('reply', '41001', second - 9, '9007199254760201');
  const mention = notice('at', '41001', second - 50, '9007199254760203');
  app.page('reply', [reply]);
  app.fail('at');
  await app.tick();
  assert.equal(app.deliveries.length, 1, 'a failing mention endpoint cannot block a healthy reply feed');
  app.page('at', [mention]);
  await app.tick();
  await app.tick();
  assert.equal(app.deliveries.length, 2, 'reply cannot advance the watermark for the failed endpoint');
  assert.match(promptText(app.deliveries[1]), /9007199254760203/);
  assert.doesNotMatch(promptText(app.deliveries[1]), /9007199254760201/);
});

function pageRows(kind, number, age, parentSeed) {
  return Array.from({ length: 20 }, (_, i) => notice(kind, String(number - i), second - (age + i),
    String(parentSeed + BigInt(i) * 2n)));
}

test('full reply and mention pages use the structural cursor and retain unread items on page two', async (t) => {
  const app = fixture(t, 'full-inbox-page');
  const reply = pageRows('reply', 42030, 1, 9007199254770001n);
  const at = pageRows('at', 42330, 2, 9007199254771001n);
  const stillNew = [notice('reply', '42009', second - 22, '9007199254770131'), notice('at', '42309', second - 23, '9007199254771131')];
  const baseline = [notice('reply', '41999', second - 121, '9007199254770133'), notice('at', '42299', second - 121, '9007199254771133')];
  const cursors = [
    { id: '9007199254710021', time: second - 20, is_end: false },
    { id: '9007199254710043', time: second - 21, is_end: false },
  ];
  for (const [i, kind] of ['reply', 'at'].entries()) {
    const first = [reply, at][i];
    const next = cursors[i];
    app.page(kind, first, { next });
    app.page(kind, [first.at(-1), stillNew[i], baseline[i]], { cursor: next.id, next: { id: '8', time: second - 121, is_end: true } });
  }
  for (let i = 0; i < 9; i += 1) await app.tick();
  for (const [i, kind] of ['reply', 'at'].entries()) {
    assert.ok(app.http.some(({ kind: got, cursor, id, time }) => got === kind && !cursor
      && id === cursors[i].id && time === String(cursors[i].time)), `${kind} uses the exact id and reply_time cursor parameters`);
  }
  assert.ok(!app.http.some(({ id }) => id === '8'), 'the structural end marker stops pagination');
  const delivered = app.deliveries.map(promptText);
  const expected = [...reply, ...at, ...stillNew].map((item) => item.item.source_id_str);
  for (const id of expected) assert.equal(delivered.filter((text) => text.includes(id)).length, 1, `unread ${id} reaches exactly one batch`);
  for (const item of baseline) assert.ok(delivered.every((text) => !text.includes(item.item.source_id_str)), 'old history stays below the watermark');
  assert.ok(delivered.every((text) => expected.filter((id) => text.includes(id)).length <= 8), 'combined wake includes at most eight notices');
});

test('a scalar continuation that needs more than three pages resumes after a scheduler restart', async (t) => {
  const app = fixture(t, 'persist-inbox-cursor');
  const cursor = ['', 'legacy-page-2', 'legacy-page-3', 'legacy-page-4'];
  for (let i = 0; i < 3; i += 1) {
    const rows = pageRows('reply', 45090 - i * 20, 1 + i * 20, 9007199254772001n + BigInt(i * 100));
    app.page('reply', rows, { cursor: cursor[i], next: cursor[i + 1] });
  }
  const deep = '9007199254772401';
  app.page('reply', [notice('reply', '45001', second - 65, deep)], { cursor: cursor[3] });
  await app.tick();
  const beforeRestart = app.http.length;
  assert.deepEqual(app.http.filter(({ kind }) => kind === 'reply').map((call) => call.cursor), cursor.slice(0, 3));
  app.restart();
  for (let i = 0; i < 12; i += 1) await app.tick();
  const firstAfterRestart = app.http.slice(beforeRestart).find(({ kind }) => kind === 'reply');
  assert.equal(firstAfterRestart?.cursor, cursor[3], 'continuation state survives reload before the next feed fetch');
  assert.equal(app.deliveries.filter((request) => promptText(request).includes(deep)).length, 1);
});

for (const mode of ['malformed', 'repeated']) {
  test(`a ${mode} cursor cannot skip older unread items after the feed recovers`, async (t) => {
    const app = fixture(t, `${mode}-inbox-cursor`);
    const first = pageRows('reply', 46080, 1, 9007199254773001n);
    const continuation = { id: '46059', time: second - 20, is_end: false };
    app.page('reply', first, { next: mode === 'malformed' ? { id: '', time: 'invalid', is_end: false } : continuation });
    if (mode === 'repeated') app.page('reply', first, { cursor: continuation.id, next: continuation });
    await app.tick();
    const attempted = app.http.filter(({ kind }) => kind === 'reply');
    assert.ok(attempted.length <= 3, 'an invalid or cyclic cursor cannot monopolize one tick');
    assert.ok(!attempted.some(({ cursor }) => cursor === '[object Object]'), 'malformed cursor cannot be coerced into a query');

    const missed = '9007199254773501';
    app.page('reply', first, { next: continuation });
    app.page('reply', [notice('reply', '46001', second - 65, missed)], { cursor: continuation.id });
    for (let i = 0; i < 8; i += 1) await app.tick();
    assert.equal(app.deliveries.filter((request) => promptText(request).includes(missed)).length, 1,
      'an older unread notification is still eligible when traversal succeeds');
  });
}

test('a successful envelope without items is not an end marker for an incomplete traversal', async (t) => {
  const app = fixture(t, 'incomplete-inbox-page');
  const first = pageRows('reply', 46500, 1, 9007199254774001n);
  const continuation = { id: '46479', time: second - 20, is_end: false };
  app.page('reply', first, { next: continuation });
  app.incompletePage('reply', continuation.id);
  await app.tick();
  assert.ok(app.http.some(({ kind, id }) => kind === 'reply' && id === continuation.id), 'read the incomplete second page');
  assert.equal(app.promptCalls.length, 0, 'a missing items list cannot settle the observed first page');

  const deep = '9007199254774501';
  app.page('reply', [notice('reply', '46401', second - 83, deep)], { cursor: continuation.id });
  app.restart();
  for (let i = 0; i < 5; i += 1) await app.tick();
  const delivered = app.deliveries.map(promptText);
  assert.equal(delivered.filter((text) => text.includes(deep)).length, 1, 'the restored second page still includes its older unread notice');
  for (const row of first) assert.equal(delivered.filter((text) => text.includes(row.item.source_id_str)).length, 1);
});

test('wake carries the precise incoming comment ID from the notification', async (t) => {
  const app = fixture(t, 'notification-identity');
  const sourceId = '9007199254760401';
  app.page('reply', [notice('reply', '43001', second - 8, sourceId)]);
  await app.tick();
  assert.equal(app.deliveries.length, 1);
  const wake = promptText(app.deliveries[0]);
  assert.ok(wake.includes(sourceId), 'the model sees the exact incoming comment ID');
  assert.ok(!wake.includes('9007199254760400'), 'the rounded JSON number is never used');
  assert.doesNotMatch(wake,/【本批亲历问句】/u);
});

test('a stored listening batch carries only a video-anchored action question across receipt retry', async (t) => {
  const app = fixture(t, 'listen-action-question');
  const bvid = 'BV1zbxZ6fEE4';
  const first = notice('reply','43011',second-8,'9007199254760411');
  const secondNotice = notice('reply','43012',second-7,'9007199254760412');
  const question = '你真的亲自看完这条视频了吗？';
  for (const row of [first,secondNotice]) {
    Object.assign(row.item,{business_id:1,subject_id_str:'42',
      uri:`https://www.bilibili.com/video/${bvid}/#reply${row.item.source_id_str}`});
  }
  first.item.source_content = question;
  secondNotice.item.source_content = '你真的亲自看过BV1WhHT6DEin吗？';
  app.page('reply',[first,secondNotice]);
  app.loseAck();
  await app.tick();
  const pending = app.readObserver().pending;
  const raw = pending.content.at(-1).text;
  assert.match(raw,/^【本批亲历问句】\n/u);
  assert.deepEqual(JSON.parse(raw.split('\n')[1]),[{rpid:first.item.source_id_str,bvid,query:question}]);
  assert.doesNotMatch(promptText(app.deliveries[0]),/【B站回忆核对】|确认取过/u);
  app.restart();
  await app.tick();
  assert.equal(app.promptCalls[1].content.find(part=>part.text.startsWith('【本批亲历问句】')).text,raw);
  assert.equal(app.deliveries.length,1);
});

test('host timeout after admission retries the same request after restart and never redelivers', async (t) => {
  const app = fixture(t, 'lost-listen-ack');
  app.page('reply', [notice('reply', '44001', second - 10, '9007199254760501')]);
  app.loseAck();
  await app.tick();
  app.restart();
  await app.tick();
  await app.tick();
  assert.equal(app.promptCalls.length, 2);
  assert.ok(app.promptCalls[0].requestId);
  assert.equal(app.promptCalls[1].requestId, app.promptCalls[0].requestId);
  assert.equal(app.deliveries.length, 1);
});

for (const failure of ['throw', 'false']) {
  test(`host flush ${failure} keeps the accepted batch pending and retries the same request ID`, async (t) => {
    const app = fixture(t, `listen-host-flush-${failure}`, { canFlush: true });
    app.page('reply', [notice('reply', '47001', second - 10, '9007199254760601')]);
    app.failFlush(failure);
    await app.tick();
    assert.equal(app.flushes.length, 1);
    assert.equal(app.deliveries.length, 1, 'host accepted the prompt before flushing the inbox failed');
    app.restart();
    await app.tick();
    await app.tick();
    assert.equal(app.promptCalls.length, 2, 'the local observer advances only after the inbox flush succeeds');
    assert.equal(app.promptCalls[1].requestId, app.promptCalls[0].requestId);
    assert.equal(app.flushes.length, 2);
    assert.equal(app.deliveries.length, 1, 'host deduplicates the retried request');
  });
}

test('settings invalidation and restart preserve the acknowledged observer cursor', async (t) => {
  const app = fixture(t, 'listen-invalidate-restart');
  const original = notice('reply', '48002', second - 10, '9007199254760701');
  const late = notice('reply', '48001', second - 10, '9007199254760703');
  app.page('reply', [original]);
  await app.tick();
  const confirmed = app.readObserver();
  const readsBeforeInvalidate = app.http.length;
  app.listenSettings({ commentIntervalSec: 61 });
  app.invalidate();
  assert.deepEqual(app.readObserver(), confirmed, 'settings invalidation must not reset the inbox baseline');
  assert.equal(app.http.length, readsBeforeInvalidate);
  app.restart();
  app.page('reply', [late, original]);
  await app.tick();
  await app.tick();
  assert.equal(app.deliveries.length, 2);
  assert.match(promptText(app.deliveries[1]), /9007199254760703/);
  assert.doesNotMatch(promptText(app.deliveries[1]), /9007199254760701/);
});

test('changing the configured Bilibili account keeps each account’s unread backlog separate', async (t) => {
  const app = fixture(t, 'listen-account-switch');
  const accountA = pageRows('reply', 48500, 1, 9007199254775001n).slice(0, 9);
  const ninth = accountA[0].item.source_id_str;
  app.page('reply', accountA);
  await app.tick();
  assert.equal(app.deliveries.length, 1);
  assert.equal(accountA.filter((item) => promptText(app.deliveries[0]).includes(item.item.source_id_str)).length, 8);
  assert.ok(!promptText(app.deliveries[0]).includes(ninth), 'the ninth notice remains ready in account A');

  const changedAt = Math.floor(Date.now() / 1000);
  const historyB = notice('reply', '48601', changedAt - 1, '9007199254775501');
  const newB = notice('reply', '48602', changedAt + 1, '9007199254775503');
  app.page('reply', [historyB]);
  app.switchAccount('3333');
  app.invalidate();
  app.restart();
  await app.tick();
  assert.equal(app.deliveries.length, 1, 'account B starts at its observation time and does not inherit A’s ready notices');
  app.page('reply', [newB, historyB]);
  await app.tick();
  await app.tick();
  assert.equal(app.deliveries.length, 2);
  assert.match(promptText(app.deliveries[1]), /9007199254775503/);
  assert.ok(!promptText(app.deliveries[1]).includes(ninth), 'account A’s remaining notice never reaches account B');
  assert.doesNotMatch(promptText(app.deliveries[1]), /9007199254775501/);

  app.page('reply', accountA);
  app.switchAccount(baseConfig.self.mid);
  app.invalidate();
  app.restart();
  await app.tick();
  await app.tick();
  assert.equal(app.deliveries.length, 3, 'returning to account A can drain its original queue');
  assert.ok(promptText(app.deliveries[2]).includes(ninth));
  assert.equal(accountA.filter((item) => promptText(app.deliveries[2]).includes(item.item.source_id_str)).length, 1);
  assert.doesNotMatch(promptText(app.deliveries[2]), /9007199254775503/);
});

for (const narrowing of ['owner', 'scope']) {
  test(`narrowing ${narrowing} waits for the original receipt without blocking the other inbox`, async (t) => {
    const app = fixture(t, `listen-narrow-${narrowing}`);
    const earlier = notice('at', '49001', second - 10, '9007199254760801');
    app.page('at', [earlier]);
    app.loseAck();
    await app.tick();
    assert.equal(app.deliveries.length, 1);
    const oldRequest = app.promptCalls[0];

    app.listenSettings(narrowing === 'owner' ? { onlyOwner: true } : { scope: 'reply' });
    app.invalidate();
    app.restart();
    const later = notice('reply', '49002', second + 1, '9007199254760803', baseConfig.owner.mid);
    const reserved = notice('at', '49003', second + 2, '9007199254760805', baseConfig.owner.mid);
    app.page('reply', [later]);
    app.page('at', [reserved, earlier]);
    await app.tick();
    await app.tick();
    assert.equal(app.deliveries.length, 2, 'the reply inbox can progress while the earlier mention stays unresolved');
    assert.match(promptText(app.deliveries[1]), /9007199254760803/);
    assert.doesNotMatch(promptText(app.deliveries[1]), /9007199254760801|9007199254760805/);
    assert.notEqual(app.promptCalls[1].requestId, oldRequest.requestId);
    assert.equal(app.promptCalls.length, 2, 'the ambiguous old prompt has not been resubmitted under a different policy');
    assert.ok(app.receiptChecks.length > 0 && app.receiptChecks.every(({ sessionId }) => sessionId === oldRequest.sessionId));
    assert.ok(app.readObserver().held.some(({ requestId }) => requestId === oldRequest.requestId));

    app.exposeReceipts();
    if (narrowing === 'scope') {
      const nextReply = notice('reply', '49004', second + 3, '9007199254760807', baseConfig.owner.mid);
      app.page('reply', [nextReply, later]);
    }
    await app.tick();
    await app.tick();
    await app.tick();
    assert.equal(app.deliveries.length, 3, 'another eligible notification wakes after reconciliation');
    assert.equal(app.promptCalls.filter(({ requestId }) => requestId === oldRequest.requestId).length, 1);
    assert.ok(!(app.readObserver().held ?? []).some(({ requestId }) => requestId === oldRequest.requestId));
    assert.doesNotMatch(promptText(app.deliveries[2]), /9007199254760801|9007199254760803/);
    assert.match(promptText(app.deliveries[2]), narrowing === 'owner' ? /9007199254760805/ : /9007199254760807/);
  });
}

test('explicit first-call refusal does not advance the cursor or hold re-selection under new settings', async (t) => {
  const app = fixture(t, 'listen-acceptance-reject', { canFlush: true });
  const refused = notice('reply', '50001', second - 10, '9007199254760901');
  app.page('reply', [refused]);
  app.respondOnce('reject');
  await app.tick();
  assert.equal(app.deliveries.length, 0);
  assert.equal(app.flushes.length, 0);
  assert.equal(app.readObserver().feeds.reply.time, second - 120);
  assert.equal(app.readObserver().pending, undefined);

  app.listenSettings({ onlyOwner: true });
  app.invalidate();
  app.restart();
  const allowed = notice('reply', '50002', second + 1, '9007199254760903', baseConfig.owner.mid);
  app.page('reply', [allowed, refused]);
  await app.tick();
  await app.tick();
  assert.equal(app.promptCalls.length, 2);
  assert.equal(app.receiptChecks.length, 0, 'known rejection does not need reconciliation');
  assert.equal(app.flushes.length, 1);
  assert.equal(app.deliveries.length, 1);
  assert.match(promptText(app.deliveries[0]), /9007199254760903/);
  assert.doesNotMatch(promptText(app.deliveries[0]), /9007199254760901/);
});

test('missing accepted flag leaves the same request pending until explicit confirmation', async (t) => {
  const app = fixture(t, 'listen-acceptance-missing', { canFlush: true });
  app.page('reply', [notice('reply', '50011', second - 10, '9007199254760911')]);
  app.respondOnce('missing');
  await app.tick();
  assert.equal(app.flushes.length, 0, 'an ambiguous host result does not confirm the inbox');
  assert.equal(app.deliveries.length, 1);
  app.restart();
  await app.tick();
  await app.tick();
  assert.equal(app.promptCalls.length, 2);
  assert.equal(app.promptCalls[1].requestId, app.promptCalls[0].requestId);
  assert.equal(app.flushes.length, 1);
  assert.equal(app.deliveries.length, 1);
});
