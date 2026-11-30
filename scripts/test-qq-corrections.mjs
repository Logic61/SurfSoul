import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { createModelsNexusAdapter } from '../plugins/surfcore/lib/qq-codex-provider.js';
import { maintainMemoryCard, readInboxSince, resolveMemoryCardPaths } from '../src/memory-card.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const group = '456';
const otherGroup = '457';
const botId = '99';
const peer = '8';
const otherPeer = '9';
const correctionText = '不是蓝纸，是灰纸。';
const wrongPeerText = '不是灰纸，是紫纸。';
const marker = '【本轮引用更正】';
const text = (body) => ({ type: 'text', data: { text: body } });
const reply = (id) => ({ type: 'reply', data: { id: String(id) } });

function send(port, body, agentToken) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      hostname: '127.0.0.1', port, agent: false, method: 'POST',
      path: '/api/socialV2/send-message',
      headers: {
        'content-type': 'application/json', 'x-console-token': 'fixture-console-token',
        'x-agent-call': '1', 'x-agent-token': agentToken,
      },
    }, (response) => {
      let raw = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { raw += chunk; });
      response.on('error', reject);
      response.on('end', () => {
        try { resolve({ status: response.statusCode, data: JSON.parse(raw) }); }
        catch (error) { reject(error); }
      });
    });
    request.on('error', reject);
    request.setTimeout(5000, () => request.destroy(new Error('fixture bridge request timed out')));
    request.end(JSON.stringify(body));
  });
}

test('a delivered QQ reply can carry the original author’s correction across host sessions only in scope', async (t) => {
  const gatewayMessages = new Map();
  const providerRequests = [];
  let incomingId = 100;
  let outgoingId = 9000;
  const makeEvent = (groupId, author, id, message) => ({
    group_id: Number(groupId), user_id: Number(author), self_id: Number(botId), message_id: id,
    sender: { user_id: Number(author), nickname: `夹具成员${author}` }, message,
  });

  const h = await bridgeHarness({
    character: { id: 'corrections-fixture', epoch: 3, persona: '# 合成 QQ 角色' },
    config: {
      dsh: { qqEngine: 'modelsnexus', modelsNexusModel: 'gemini-4-carbon' },
      allow: { private: ['123'], groups: [group, otherGroup] },
      snowluma: { httpUrl: 'https://corrections-fixture.invalid' },
      fishGuard: { enabled: false },
      sendDelayMs: 0,
      socialV2: { interactionLearning: { enabled: true }, send: { burstIntervalMinMs: 100 } },
    },
    globals: {
      fetch: async (url, init) => {
        assert.equal(String(url), 'https://corrections-fixture.invalid/send_group_msg');
        const message = JSON.parse(init.body);
        const id = ++outgoingId;
        gatewayMessages.set(id, makeEvent(message.group_id, botId, id, message.message));
        return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: id } }) };
      },
    },
  });
  t.after(() => h.close());
  h.bot.getMessage = async (id) => gatewayMessages.get(Number(id));
  h.setMode('reserved2');
  h.setSelfIdentity('夹具机器人', botId);
  const server = h.startConsoleServer();
  t.after(() => new Promise((resolve) => server.close(resolve)));
  if (!server.listening) await once(server, 'listening');

  const adapter = createModelsNexusAdapter({}, async ({ system, input }) => {
    const { messages } = JSON.parse(input[0].text);
    const modelText = messages.flatMap((message) => message.content.map((part) => part.text ?? ''));
    providerRequests.push([system, ...modelText].join('\n'));
    return { output: { action: 'end', arguments: '{}', text: '' } };
  }, undefined, { stateDir: path.join(h.temp, 'state'), readGrowthRole: () => h.character });

  async function incoming(body, { groupId = group, author = peer, quote, atBot = false } = {}) {
    const id = ++incomingId;
    const message = [];
    if (quote) message.push(reply(quote));
    if (atBot) message.push({ type: 'at', data: { qq: botId } });
    message.push(text(body));
    const event = makeEvent(groupId, author, id, message);
    const key = `group:${groupId}`;
    gatewayMessages.set(id, event);
    await h.handleIncoming('group', groupId, event, h.cfg);
    const state = h.getSocialV2State(key);
    const { pendingWakeReason, pendingWakeSeq } = state;
    if (state.pendingWakeTimer) clearTimeout(state.pendingWakeTimer);
    state.pendingWakeTimer = null;
    state.pendingWakeReason = '';
    state.pendingWakeSeq = 0;
    return { id, state, key, pendingWakeReason, pendingWakeSeq };
  }

  async function queueWake(body, options) {
    const current = await incoming(body, options);
    const { id, key, state, pendingWakeReason, pendingWakeSeq } = current;
    assert.equal(state.recentMessages.at(-1).messageId, String(id));
    assert.equal(pendingWakeSeq, state.recentMessages.at(-1).seq);
    assert.ok(pendingWakeReason, 'the real gateway event scheduled a wake');
    const before = h.calls.prompts.length;
    const result = await h.deliverPrompt(key, '', { wakeReason: pendingWakeReason, wakeSeq: pendingWakeSeq, silent: true });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(h.calls.prompts.length, before + 1);
    const { sessionId, content } = h.calls.prompts.at(-1);
    h.alignTurnTriggerStart(sessionId, key);
    return { ...current, sessionId, content };
  }

  async function submit(turn) {
    const { sessionId, content } = turn;
    const requestsBefore = providerRequests.length;
    await Array.fromAsync(adapter.stream({ messages: [{ role: 'user', content }], sessionId, model: 'gemini-4-carbon', tools: [] }));
    assert.equal(providerRequests.length, requestsBefore + 1, 'exactly one request reached the provider boundary');
    const evidence = providerRequests.at(-1).split(/\r?\n/u).filter((row) => row.startsWith(marker));
    return { ...turn, evidence };
  }

  const wake = async (body, options) => submit(await queueWake(body, options));
  const end = ({ sessionId, key }) => h.alignTurnTriggerEnd(sessionId, key);
  const first = await wake('帮我看看这张纸是什么颜色？', { atBot: true });
  assert.deepEqual(first.evidence, []);
  const sent = await send(server.address().port, {
    key: first.key, messages: ['这张是蓝纸。'], replyToMessageId: String(first.id),
  }, first.state.agentToken);
  assert.equal(sent.status, 200, JSON.stringify(sent));
  assert.equal(sent.data.sent, 1);
  const [firstReply] = sent.data.messageIds;
  assert.equal(firstReply, String(outgoingId));
  assert.deepEqual(gatewayMessages.get(outgoingId).message[0], reply(first.id));
  end(first);

  const corrected = await incoming(correctionText, { quote: firstReply });
  await incoming(wrongPeerText, { author: otherPeer, quote: firstReply });
  const formerBotReply = 8999;
  gatewayMessages.set(formerBotReply, makeEvent(group, botId, formerBotReply, [text('这张是白纸。')]));
  await incoming('不是白纸，是黄纸。', { quote: formerBotReply });
  const paths = resolveMemoryCardPaths(path.join(h.character.dir, 'memory'));
  const savedCorrection = readInboxSince(paths, null).lines.map(line => JSON.parse(line))
    .find(row => row.messageId === String(corrected.id));
  assert.equal(savedCorrection?.text, correctionText);
  fs.appendFileSync(paths.inbox, JSON.stringify({ ...savedCorrection, text:'不是蓝纸，是红纸。' }) + '\n');
  const beforeArchive = await wake('原来的颜色再确认一下？', { quote: firstReply });
  assert.equal(beforeArchive.evidence.length, 1, 'the same scope can read the exact source from the inbox');
  assert.ok(beforeArchive.evidence[0].includes(correctionText), beforeArchive.evidence[0]);
  assert.doesNotMatch(beforeArchive.evidence[0], /红纸/u);
  assert.doesNotMatch(JSON.stringify(beforeArchive.content), /本轮引用更正/u,
    'the projection marker and copied context do not enter host history');
  end(beforeArchive);
  const oldWake = await submit(beforeArchive);
  assert.deepEqual(oldWake.evidence, [], 'an ended wake cannot project even if its source is still present');

  const isolatedInbox = paths.inbox + '.source-isolated';
  fs.renameSync(paths.inbox, isolatedInbox);
  try {
    const missingSource = await wake('原来的颜色再确认一下？', { quote: firstReply });
    assert.deepEqual(missingSource.evidence, [], 'an edge alone cannot replace missing source text');
    end(missingSource);
  } finally {
    if (fs.existsSync(paths.inbox)) fs.renameSync(paths.inbox, paths.inbox + '.temporary-followup');
    fs.renameSync(isolatedInbox, paths.inbox);
  }
  const inbox = readInboxSince(paths, null);
  assert.ok(inbox.lines.length >= 3);
  maintainMemoryCard({ paths, inboxLines: inbox.lines, inboxCursor: inbox.nextCursor });
  fs.renameSync(paths.inbox, paths.inbox + '.maintained-fixture');

  h.retireSession(first.key);
  assert.equal(h.state.sessions[first.key], undefined);
  const continued = await wake('请再确认这张纸的颜色？', { quote: corrected.id, atBot: true });
  assert.notEqual(continued.sessionId, first.sessionId, 'the provider received a fresh host session');
  assert.equal(continued.evidence.length, 1);
  assert.ok(continued.evidence[0].includes(correctionText), continued.evidence[0]);
  assert.ok(!continued.evidence[0].includes(wrongPeerText), continued.evidence[0]);
  end(continued);

  const original = await wake('原来的颜色再确认一下？', { quote: firstReply });
  assert.equal(original.sessionId, continued.sessionId);
  assert.equal(original.evidence.length, 1);
  assert.ok(original.evidence[0].includes(correctionText), original.evidence[0]);
  end(original);

  const memoryConfig = path.join(h.temp, 'dsh', 'surfcore', 'config.json');
  const waitingForModel = await queueWake('记忆卡排队时，请重新看纸色。', { quote: firstReply });
  fs.writeFileSync(memoryConfig, '{"memoryCard":{"enabled":false}}');
  const withoutMemory = await submit(waitingForModel);
  assert.deepEqual(withoutMemory.evidence, []);
  assert.match(providerRequests.at(-1), /请重新看纸色/);
  end(withoutMemory);
  fs.writeFileSync(memoryConfig, '{"memoryCard":{"enabled":true}}');
  const memoryRestored = await wake('记忆卡恢复后确认纸色。', { quote: firstReply });
  assert.equal(memoryRestored.evidence.length, 1);
  assert.ok(memoryRestored.evidence[0].includes(correctionText));
  end(memoryRestored);

  const pendingRestriction = await queueWake('可以再说下当时怎么更正的吗？', { quote: firstReply });
  const card = JSON.parse(fs.readFileSync(paths.json, 'utf8'));
  const sourceId = `qq:${first.key}:${corrected.id}`;
  fs.writeFileSync(paths.json, JSON.stringify({ ...card, meta:{...card.meta, restrictedSourceRefs:[sourceId]} }));
  const restricted = await submit(pendingRestriction);
  assert.deepEqual(restricted.evidence, [], 'a restriction applied after wake must hide the archived quote at model submission');
  assert.doesNotMatch(providerRequests.at(-1), /不是蓝纸，是灰纸/u);
  end(restricted);
  fs.writeFileSync(paths.json, JSON.stringify(card));

  const events = path.join(paths.dir, 'events');
  const archive = path.join(events, fs.readdirSync(events).find(name => /^\d{4}-\d\d\.jsonl$/u.test(name)));
  const archivedText = fs.readFileSync(archive, 'utf8');
  fs.writeFileSync(archive, archivedText.split('\n').map(line => {
    if (!line) return line;
    const row = JSON.parse(line);
    return row.messageId === String(corrected.id) ? JSON.stringify({ ...row, localOnly:true }) : line;
  }).join('\n'));
  try {
    const privateSource = await wake('再确认这张纸。', { quote: firstReply });
    assert.deepEqual(privateSource.evidence, [], 'a source with late local-only protection no longer projects');
    end(privateSource);
  } finally { fs.writeFileSync(archive, archivedText); }

  const queuedBeforeDisable = await queueWake('再确认这张纸。', { quote: firstReply });
  const configPath = path.join(h.temp, 'config.json');
  const configText = fs.readFileSync(configPath, 'utf8');
  const disabled = JSON.parse(configText);
  disabled.socialV2.interactionLearning.enabled = false;
  fs.writeFileSync(configPath, JSON.stringify(disabled));
  try {
    const afterDisable = await submit(queuedBeforeDisable);
    assert.deepEqual(afterDisable.evidence, [], 'a queued request rechecks the current learning toggle');
    end(afterDisable);
  } finally { fs.writeFileSync(configPath, configText); }

  const negatives = [
    { author: otherPeer, quote: firstReply },
    { author: otherPeer, quote: corrected.id, atBot: true },
    { groupId: otherGroup, quote: corrected.id, atBot: true },
    { quote: formerBotReply },
    { atBot: true },
  ];
  for (const options of negatives) {
    const unrelated = await wake('这张纸是什么颜色？', options);
    assert.deepEqual(unrelated.evidence, [], JSON.stringify(options));
    end(unrelated);
  }

  const initialRoleEpoch = h.character.epoch;
  h.character.epoch += 1;
  const nextRoleEpoch = await wake('这张纸是什么颜色？', { quote: firstReply });
  assert.deepEqual(nextRoleEpoch.evidence, [], 'a new role epoch cannot adopt the old correction');
  end(nextRoleEpoch);
  h.character.epoch = initialRoleEpoch;

  const newerText = '不是灰纸，是米色纸。';
  const newerCorrection = await incoming(newerText, { quote: corrected.id, atBot: true });
  const revised = await wake('原来的颜色再确认一下？', { quote: firstReply });
  assert.equal(revised.evidence.length, 1);
  assert.ok(revised.evidence[0].includes(newerText), revised.evidence[0]);
  assert.ok(!revised.evidence[0].includes(correctionText), revised.evidence[0]);
  end(revised);

  const withdrawal = '撤回刚才的更正';
  await incoming(withdrawal, { author: otherPeer, quote: firstReply });
  const unauthorizedWithdrawal = await wake('原来的颜色再确认一下？', { quote: firstReply });
  assert.equal(unauthorizedWithdrawal.evidence.length, 1, 'one participant cannot withdraw another person’s correction');
  assert.ok(unauthorizedWithdrawal.evidence[0].includes(newerText), unauthorizedWithdrawal.evidence[0]);
  end(unauthorizedWithdrawal);

  const queuedBeforeWithdrawal = await queueWake('原来的颜色再确认一下？', { quote: firstReply });
  await incoming(withdrawal, { quote: newerCorrection.id, atBot: true });
  const afterWithdrawal = await submit(queuedBeforeWithdrawal);
  assert.deepEqual(afterWithdrawal.evidence, [], 'a provider call that starts after withdrawal omits the old correction');
  end(afterWithdrawal);

  const withdrawn = await wake('这张纸是什么颜色？', { quote: firstReply });
  assert.deepEqual(withdrawn.evidence, [], 'the original reply also resolves to the withdrawn state');
  end(withdrawn);

  const recallFeedback = (id, overrides = {}) => h.handleQqFeedbackRecall({
    post_type:'notice', notice_type:'group_recall', group_id:Number(group), self_id:Number(botId),
    user_id:Number(peer), operator_id:Number(peer), message_id:id, time:Math.floor(Date.now()/1000),
    ...overrides,
  });
  const replacementText = '不是蓝纸，是棕纸。';
  const replacement = await incoming(replacementText, { quote:firstReply });
  for (const overrides of [{ self_id:222 }, { group_id:Number(otherGroup) }, { user_id:Number(otherPeer) }]) {
    assert.equal(recallFeedback(replacement.id, overrides), false);
  }
  const beforeRecall = await wake('最后是什么颜色？', { quote:firstReply });
  assert.equal(beforeRecall.evidence.length, 1);
  assert.ok(beforeRecall.evidence[0].includes(replacementText));
  end(beforeRecall);

  const queuedBeforeRecall = await queueWake('我再核对一下颜色。', { quote:firstReply });
  recallFeedback(newerCorrection.id);
  const afterOlderRecall = await submit(queuedBeforeRecall);
  assert.equal(afterOlderRecall.evidence.length, 1, 'recalling an older revision preserves the current correction');
  assert.ok(afterOlderRecall.evidence[0].includes(replacementText));
  recallFeedback(replacement.id);
  const afterRecall = await submit(queuedBeforeRecall);
  assert.deepEqual(afterRecall.evidence, [], 'the same admitted request prepared after platform recall withholds the correction');
  assert.doesNotMatch(providerRequests.at(-1), /棕纸|米色纸/u);
  assert.equal(recallFeedback(replacement.id), false, 'replayed notices are idempotent');
  end(queuedBeforeRecall);

  h.retireSession(first.key);
  const reopened = await wake('还是那张纸，这次继续看一下。', { quote:firstReply });
  assert.notEqual(reopened.sessionId, queuedBeforeRecall.sessionId);
  assert.deepEqual(reopened.evidence, [], 'host rotation cannot bring back an older correction');
  end(reopened);

  const recalledBeforeRegistration = incomingId + 1;
  recallFeedback(recalledBeforeRegistration);
  const reordered = await incoming('不是蓝纸，是绿纸。', { quote:firstReply });
  assert.equal(reordered.id, recalledBeforeRegistration);
  const afterReordered = await wake('再确认一下之前的颜色。', { quote:firstReply });
  assert.deepEqual(afterReordered.evidence, [], 'a notice arriving before the inbound correction prevents its registration');
  end(afterReordered);

  const reassertedText = '不是蓝纸，是橙纸。';
  await incoming(reassertedText, { quote:firstReply });
  const reasserted = await wake('现在确认这张纸的颜色。', { quote:firstReply });
  assert.equal(reasserted.evidence.length, 1);
  assert.ok(reasserted.evidence[0].includes(reassertedText));
  end(reasserted);
});
