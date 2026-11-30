import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { normalizePresendReviewConfig } from '../src/presend-review.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const group = '456';
const key = `group:${group}`;
const marker = '【DSH小记】';
const localOnly = '夹具私记：这句话只留在宿主。';
const draft = `${marker}${localOnly}\n\n胶装。`;
const publicReply = '胶装。抽屉那份小记我还留着，别拿去当书签。';

// Exercise the actual console request handler with an in-memory HTTP transport.
// Both QQ and the review provider are fixtures. This starts no socket listener.
async function fixture(t, extra = {}) {
  let handle;
  const http = { createServer(callback) {
    handle = callback;
    return Object.assign(new EventEmitter(), {
      listen() {}, address: () => ({ port: 25900 }),
    });
  } };
  const h = await bridgeHarness({
    character: { id: 'qq-internal-note-fixture', epoch: 1 },
    config: {
      fishGuard: { enabled: false }, sendDelayMs: 0,
      socialV2: { review: { enabled: false }, ...extra.socialV2 },
    },
    globals: { http, normalizePresendReviewConfig, ...extra.globals },
  });
  t.after(() => h.close());
  h.setMode('reserved2');
  h.setSelfIdentity('夹具角色', '99');
  h.startConsoleServer();
  const state = h.getSocialV2State(key);
  const inbox = path.join(h.character.dir, 'memory', 'memory-inbox.jsonl');
  const posted = () => h.calls.http.filter(({ url }) => url.endsWith('/send_group_msg'));

  async function post(url, body, agentToken = state.agentToken) {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]);
    Object.assign(req, { url, method: 'POST', headers: {
      host: '127.0.0.1:25900', 'content-type': 'application/json',
      'x-console-token': 'fixture-console-token', 'x-agent-call': '1', 'x-agent-token': agentToken,
    } });
    const res = new EventEmitter();
    let status, json;
    res.writeHead = (code) => { status = code; };
    res.end = (raw) => { json = JSON.parse(raw); res.emit('finish'); };
    await handle(req, res);
    return { status, json };
  }

  return { h, state, inbox, posted, post };
}

test('QQ text, quote, burst and cross-scene tools reject marked drafts before gateway, memory or quota', async (t) => {
  const { h, state, inbox, posted, post } = await fixture(t, {
    socialV2: { crossSceneSend: { enabled: true, allowTargets: [group] } },
  });
  const sessionId = await h.ensureSession(key);
  const original = { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: draft }] } } };
  h.trackTurnEvent(sessionId, { type: 'turn/start', data: { turn: 1 } });
  h.trackTurnEvent(sessionId, original);
  const { ended, draftOnly } = h.trackTurnEvent(sessionId, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  assert.equal(original.data.message.content[0].text, draft, 'the DSH-side journal remains on its original event');
  assert.equal(ended.text.trim(), '胶装。');
  assert.equal(draftOnly, true);

  const quote = { groupId: group, replyToMessageId: '772', token: state.agentToken };
  const ownerKey = 'private:123';
  const owner = h.getSocialV2State(ownerKey);
  let quoteLookups = 0;
  h.bot.getMessage = async (id) => {
    quoteLookups++;
    return { group_id: Number(group), message_id: id, sender: { user_id: 7, nickname: '问话人' },
      message: [{ type: 'text', data: { text: '手册最后怎么装订？' } }] };
  };
  const blocked = [
    await post('/api/socialV2/send-message', { key, messages: [draft] }),
    await post('/api/socialV2/send-burst', { key, messages: [publicReply, `顺手带上一句${marker}${localOnly}`] }),
    await post('/api/send/reply', { ...quote, message: draft }),
    await post('/api/socialV2/send-cross', { key: ownerKey, target: key, message: draft }, owner.agentToken),
  ];
  for (const { status, json } of blocked) {
    assert.equal(status, 422);
    assert.equal(json.ok, false);
    assert.doesNotMatch(json.error, /【DSH小记】|夹具私记/u);
  }
  assert.equal(quoteLookups, 0);
  assert.equal(posted().length, 0);
  assert.equal(state.sendTimes.length, 0);
  assert.equal(owner.crossSendTimes?.length ?? 0, 0);
  assert.equal(fs.existsSync(inbox), false);

  const good = await post('/api/send/reply', { ...quote, message: publicReply });
  assert.equal(good.status, 200, JSON.stringify(good));
  assert.equal(good.json.sent, 1);
  const sent = posted()[0].body.message;
  assert.deepEqual(sent[0], { type: 'reply', data: { id: '772' } });
  assert.equal(sent.at(-1).data.text, publicReply);
  const events = fs.readFileSync(inbox, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.ok(events.some(({ text }) => text === publicReply));
  assert.ok(events.every(({ text }) => !text.includes(marker)));
});

test('the deterministic check runs before review and also when a waiting fallback reaches the send queue', async (t) => {
  let reviewCalls = 0;
  let pending;
  const { state, inbox, posted, post } = await fixture(t, {
    socialV2: { review: { enabled: true, rejectFallbackMs: 90000 } },
    globals: {
      createPresendReviewer: () => ({ review: async () => {
        reviewCalls++;
        return { allow: false, action: 'revise', category: 'style', score: 45, threshold: 80, error: '夹具退回' };
      } }),
      createRejectFallback: ({ send }) => ({ schedule(scene, messages, { delivery }) {
        pending = { fire: (texts = messages) => send(scene, texts, delivery) };
        return { scheduled: true };
      } }),
    },
  });

  assert.equal((await post('/api/socialV2/send-message', { key, messages: [draft] })).status, 422);
  assert.equal(reviewCalls, 0);
  assert.equal(pending, undefined);

  const rejectedForStyle = await post('/api/socialV2/send-message', { key, messages: [publicReply] });
  assert.equal(rejectedForStyle.json.review.action, 'revise');
  assert.equal(reviewCalls, 1);
  assert.ok(pending);

  await pending.fire([publicReply, draft]);
  assert.equal(posted().length, 0);
  assert.equal(state.sendTimes.length, 0);
  assert.equal(fs.existsSync(inbox), false);

  await pending.fire();
  assert.equal(posted().length, 1);
  assert.equal(posted()[0].body.message.at(-1).data.text, publicReply);
  assert.equal(reviewCalls, 1);
});
