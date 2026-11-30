import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { createOpenAiAdapter } from '../plugins/surfcore/lib/qq-codex-provider.js';
import { currentQqGrowthForRequest, rememberQqGrowthProjection } from '../src/qq-growth-wake.js';

const group = '456';
const anotherGroup = '457';
const botId = '99';
const peer = '8';
const otherPeer = '9';
const correction = /核对清楚后用一句话接住纠正/u;
const noProposals = '没有待处理的成长记录。';

function postJson(port, body, token) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      hostname: '127.0.0.1', port, agent: false, method: 'POST',
      path: '/api/socialV2/send-message',
      headers: {
        'content-type': 'application/json', 'x-console-token': 'fixture-console-token',
        'x-agent-call': '1', 'x-agent-token': token,
      },
    }, (response) => {
      let raw = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { raw += chunk; });
      response.on('error', reject);
      response.on('end', () => {
        try { resolve({ status: response.statusCode, json: JSON.parse(raw) }); }
        catch (error) { reject(error); }
      });
    });
    request.on('error', reject);
    request.setTimeout(5000, () => request.destroy(new Error('fixture bridge request timed out')));
    request.end(JSON.stringify(body));
  });
}

function currentGrowth(content) {
  const line = content.find((part) => part.type === 'text').text
    .split(/\r?\n/u).find((row) => row.startsWith('【本轮角色成长】'));
  if (!line) return { approved: [], trial: '', present: false };
  const view = /已生效 (\[.*?\])。/u.exec(line);
  assert.ok(view, 'each current growth marker must provide the complete approved view');
  const trial = / 本轮试行 ("(?:\\.|[^"\\])*")/u.exec(line);
  return { approved: JSON.parse(view[1]), trial: trial ? JSON.parse(trial[1]) : '', present: true };
}

for (const engine of ['openai-api', 'deepseek']) test(`${engine}: QQ expression growth uses scoped delivery evidence and owner approval`, async (t) => {
  const native = engine === 'deepseek';
  const recorded = new Map();
  const gatewayCalls = [];
  let nextIncoming = 100;
  let nextOutgoing = 9000;
  let rejectSend = false;

  function eventFor(groupId, user, messageId, message) {
    return {
      group_id: Number(groupId), user_id: Number(user), self_id: Number(botId),
      message_id: Number(messageId), sender: { user_id: Number(user), nickname: `夹具成员${user}` }, message,
    };
  }

  const h = await bridgeHarness({
    character: { id: 'expression-qq-fixture', epoch: 4, persona: '# 脱敏合成角色' },
    config: {
      dsh: { qqEngine: engine, provider: 'deepseek-official' },
      allow: { private: ['123'], groups: [group, anotherGroup] },
      snowluma: { httpUrl: 'https://expression-fixture.invalid' },
      fishGuard: { enabled: false },
      sendDelayMs: 0,
      socialV2: { interactionLearning: { expressionTrials: true }, send: { burstIntervalMinMs: 100 } },
    },
    globals: {
      fetch: async (url, init) => {
        assert.equal(String(url), 'https://expression-fixture.invalid/send_group_msg');
        const sent = JSON.parse(init.body);
        gatewayCalls.push(sent);
        if (rejectSend) return { ok: true, status: 200, json: async () => ({ status: 'failed', retcode: 1 }) };
        const id = ++nextOutgoing;
        recorded.set(id, eventFor(sent.group_id, botId, id, sent.message));
        return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: id } }) };
      },
    },
  });
  t.after(() => h.close());
  h.bot.getMessage = async (id) => recorded.get(id);
  h.setMode('reserved2');
  h.setSelfIdentity('夹具机器人', botId);
  const stateDir = path.join(h.temp,'state');
  const readRole = () => h.character;
  const providerRequests = [];
  const adapter = createOpenAiAdapter({}, async ({input}) => {
    providerRequests.push(input.map(item => item.text ?? '').join('\n'));
    return {output:{action:'end',arguments:'{}',text:''}};
  },
    undefined, {stateDir,readGrowthRole:readRole});

  const server = h.startConsoleServer();
  t.after(() => new Promise((resolve) => server.close(resolve)));
  if (!server.listening) await once(server, 'listening');

  const textSegment = (text) => ({ type: 'text', data: { text } });
  const replySegment = (id) => ({ type: 'reply', data: { id: String(id) } });
  const seed = (groupId, user, id) => recorded.set(id, eventFor(groupId, user, id, [textSegment('合成历史消息')]));
  seed(group, botId, 801);
  seed(anotherGroup, botId, 802);
  seed(group, otherPeer, 803);
  seed(group, botId, 804);

  async function incoming(text, { groupId = group, user = peer, replyTo, atSelf = false, id = ++nextIncoming } = {}) {
    const key = `group:${groupId}`;
    const message = [];
    if (replyTo) message.push(replySegment(replyTo));
    if (atSelf) message.push({ type: 'at', data: { qq: botId } });
    message.push(textSegment(text));
    const event = eventFor(groupId, user, id, message);
    recorded.set(id, event);
    await h.handleIncoming('group', groupId, event, h.cfg);
    const state = h.getSocialV2State(key);
    const { pendingWakeReason, pendingWakeSeq } = state;
    // Deliver the scheduled packet directly, without the production batch clock.
    if (state.pendingWakeTimer) clearTimeout(state.pendingWakeTimer);
    state.pendingWakeTimer = null;
    state.pendingWakeReason = '';
    state.pendingWakeSeq = 0;
    return { id: String(id), key, state, pendingWakeReason, pendingWakeSeq };
  }

  async function owner(command) {
    const count = h.calls.sent.length;
    await h.handleIncoming('private', '123', {
      user_id: 123, self_id: Number(botId), message_id: ++nextIncoming,
      message: [textSegment('/growth ' + command)],
    }, h.cfg);
    assert.equal(h.calls.sent.length, count + 1, 'the fixture owner gets a private command reply');
    return h.calls.sent.at(-1).text;
  }

  const recallFeedback = (id, overrides = {}) => h.handleQqFeedbackRecall({post_type:'notice',notice_type:'group_recall',
    group_id:Number(group),self_id:Number(botId),user_id:Number(peer),operator_id:Number(peer),
    message_id:Number(id),time:Math.floor(Date.now()/1000),...overrides});

  const nativeContext = ({content,sessionId}) => currentQqGrowthForRequest(content[0].text, {
    dir:stateDir,sid:sessionId,readRole,native:true,nativeExpression:true,
  });

  async function submit(turn) {
    const {content,sessionId} = turn;
    if (native) {
      const projection = nativeContext(turn);
      turn.receipt = projection?.receipt;
      return content[0].text + '\n' + (projection?.text ?? '');
    }
    const before = providerRequests.length;
    await Array.fromAsync(adapter.stream({messages:[{role:'user',content}],sessionId,model:'gpt-4o',tools:[]}));
    assert.equal(providerRequests.length, before + 1);
    return providerRequests.at(-1);
  }

  async function wake(text, options = { replyTo: 801 }, { useProvider = true } = {}) {
    const incomingMessage = await incoming(text, options);
    const { id, key, state, pendingWakeReason, pendingWakeSeq } = incomingMessage;
    const anchor = state.recentMessages.at(-1);
    assert.equal(anchor.messageId, id, 'the current message entered through normal ingress');
    assert.equal(anchor.seq, state.lastUnreadSeq, 'the selected message is the latest unread anchor');
    assert.equal(pendingWakeSeq, anchor.seq, 'the real wake scheduler targeted the same message');
    assert.ok(pendingWakeReason);
    const before = h.calls.prompts.length;
    const result = await h.deliverPrompt(key, '', { wakeReason: pendingWakeReason, wakeSeq: pendingWakeSeq, silent: true });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(h.calls.prompts.length, before + 1, 'the response gets exactly one current DSH prompt');
    const { sessionId, content } = h.calls.prompts.at(-1);
    h.alignTurnTriggerStart(sessionId, key);
    const turn = { ...incomingMessage, sessionId, content, growth: currentGrowth(content) };
    if (native) {
      assert.equal(turn.growth.trial,'', 'native compatibility input never stores the experimental rule');
      turn.growth = currentGrowth([{type:'text',text:nativeContext(turn)?.text ?? ''}]);
    }
    if (useProvider) turn.request = await submit(turn);
    return turn;
  }

  async function modelReply(turn, message, { replyTo = turn.id, success = true, wrongReceiptId = false } = {}) {
    const before = gatewayCalls.length;
    const result = await postJson(server.address().port,
      { key: turn.key, messages: [message], replyToMessageId: replyTo }, turn.state.agentToken);
    assert.equal(gatewayCalls.length, before + 1, JSON.stringify(result));
    const forwarded = gatewayCalls.at(-1);
    assert.equal(String(forwarded.group_id), turn.key.split(':')[1]);
    assert.deepEqual(forwarded.message[0], replySegment(replyTo));
    if (!success) {
      assert.equal(result.json.ok, false, JSON.stringify(result));
      assert.deepEqual(result.json.messageIds ?? [], []);
      return;
    }
    assert.equal(result.status, 200, JSON.stringify(result));
    assert.equal(result.json.sent, 1);
    assert.deepEqual(result.json.messageIds, [String(nextOutgoing)], 'the API exposes the unique gateway reply ID');
    if (native && turn.receipt) {
      const replyId = wrongReceiptId ? String(nextOutgoing + 1000) : result.json.messageIds[0];
      // Simulate the host observation after QQ delivery. The real native stream and tool result are tested by the installed-driver fixture.
      rememberQqGrowthProjection(stateDir,{...turn.receipt,replyId});
      h.trackTurnEvent(turn.sessionId,{type:'tool/result',data:{}});
      h.trackTurnEvent(turn.sessionId,{type:'tool/result',data:{}});
    }
    return Number(result.json.messageIds[0]);
  }

  const end = ({ sessionId, key }) => h.alignTurnTriggerEnd(sessionId, key);
  const assertInactive = ({ growth }) => {
    assert.deepEqual(growth.approved, []);
    assert.equal(growth.trial, '');
  };
  const assertTrial = ({ growth }) => {
    assert.deepEqual(growth.approved, []);
    assert.match(growth.trial, correction);
  };

  const unaddressed = await wake('不是木纹，是灰纸。', {});
  assertInactive(unaddressed);
  end(unaddressed);

  const failed = await wake('不是棉布，是白纸。');
  assertTrial(failed);
  rejectSend = true;
  await modelReply(failed, '收到，是白纸。', { success: false });
  rejectSend = false;
  end(failed);

  const wrongTarget = await wake('不是铜片，是铁片。');
  assertTrial(wrongTarget);
  const wrongReply = await modelReply(wrongTarget, '说的是铁片。', { replyTo: 803 });
  end(wrongTarget);

  const queuedOnly = await wake('不是玻璃，是磨砂纸。', { replyTo: 801 }, { useProvider:false });
  assertTrial(queuedOnly);
  const memoryConfig = path.join(h.temp, 'dsh', 'surfcore', 'config.json');
  fs.writeFileSync(memoryConfig, '{"memoryCard":{"enabled":false}}');
  const disabledTrial = await submit(queuedOnly);
  assert.doesNotMatch(disabledTrial, correction);
  assert.match(disabledTrial, /不是玻璃，是磨砂纸/);
  fs.writeFileSync(memoryConfig, '{"memoryCard":{"enabled":true}}');
  const unprojectedReply = await modelReply(queuedOnly, '是磨砂纸。');
  end(queuedOnly);
  await incoming('就是这个意思。', { replyTo: unprojectedReply });

  const first = await wake('不是蓝纸，是灰纸。');
  assertTrial(first);
  assert.match(first.request, correction, 'a new wake projects the trial again after re-enabling memory');
  const firstReply = await modelReply(first, '收到，是灰纸。');
  end(first);
  const firstFeedback = await incoming('就是这个意思。', { replyTo: firstReply });

  const mismatched = await wake('不是方框，是圆框。');
  assertTrial(mismatched);
  const receiptName = createHash('sha256').update(mismatched.key).digest('hex') + '.json';
  if (!native) {
    const receiptPath = path.join(stateDir, 'qq-growth-projections', receiptName);
    const actualReceipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    assert.match(actualReceipt.version, /^[0-9a-f]{64}$/u);
    const oldVersion = createHash('sha256').update('older simulated trial wording').digest('hex');
    assert.notEqual(actualReceipt.version, oldVersion);
    fs.writeFileSync(receiptPath, JSON.stringify({ ...actualReceipt, version:oldVersion }));
  }
  const mismatchedReply = await modelReply(mismatched, '收到，是圆框。', {wrongReceiptId:native});
  end(mismatched);
  await incoming('就是这个意思。', { replyTo: mismatchedReply });

  // None of these can turn the one recorded positive into a proposal.
  await incoming('就是这个意思。', { replyTo: firstReply, id: Number(firstFeedback.id) });
  await incoming('就是这个意思。', { replyTo: firstReply });
  await incoming('就是这个意思。', { replyTo: wrongReply });
  await incoming('就是这个意思。', { replyTo: 804 });
  assert.equal(await owner('list'), noProposals);

  const second = await wake('我刚才说的是窄框。', { atSelf: true });
  assertTrial(second);
  const secondReply = await modelReply(second, '明白，刚才讲的是窄框。');
  assert.notEqual(secondReply, firstReply);
  end(second);

  await incoming('就是这个意思。', { replyTo: secondReply, user: otherPeer });
  await incoming('就是这个意思。', { replyTo: secondReply, user: '42' });
  await incoming('就是这个意思。', { replyTo: secondReply, groupId: anotherGroup });
  await incoming('就是这个意思。', { replyTo: 803 });
  await incoming('就是这个意思。', { replyTo: secondReply, id: Number(firstFeedback.id) });
  await incoming('就是这个意思。');
  await incoming('哈哈。', { replyTo: secondReply });
  await incoming('👍', { replyTo: secondReply });
  assert.equal(await owner('list'), noProposals);
  const recalledBeforeClaim=++nextIncoming;
  recallFeedback(recalledBeforeClaim);
  await incoming('就是这个意思。', { replyTo: secondReply, id:recalledBeforeClaim });
  assert.equal(await owner('list'), noProposals, 'a recall can arrive while the quote is still being resolved');
  const secondFeedback=await incoming('就是这个意思。', { replyTo: secondReply });

  const listed = await owner('list');
  const proposal = /^([0-9a-f]+) pending \[group:456（当事人与语境限定）\]/u.exec(listed)?.[1];
  assert.ok(proposal, listed);
  assert.match(listed, correction);
  const acknowledgements = h.calls.sent.length;
  await incoming('/growth apply ' + proposal, { user: otherPeer });
  assert.equal(h.calls.sent.length, acknowledgements, 'a group participant cannot use the owner flow');
  assert.match(await owner('apply ' + proposal), /需要先由本人批准/u);
  const pending = await wake('不是空框，是旧框。');
  assertInactive(pending);
  end(pending);

  const preview = await owner('preview ' + proposal);
  assert.match(preview, /两条不同回合的当事人引用确认/u);
  assert.match(preview, correction);
  assert.doesNotMatch(preview, /灰纸|窄框/u, 'the owner sees the template and provenance kind without other users’ words');
  const ticket = / (\p{ASCII_Hex_Digit}{16})$/u.exec(preview)?.[1];
  assert.ok(ticket, 'the owner preview supplies a confirmation ticket');
  const card=path.join(h.character.dir,'memory','memory-card.json');
  const setRestrictions=restrictedSourceRefs=>fs.writeFileSync(card,JSON.stringify({records:[],meta:{restrictedSourceRefs}}));
  setRestrictions([`qq:${first.key}:${first.id}`]);
  assert.match(await owner('verify ' + proposal), /^inactive-evidence /u);
  assert.match(await owner('list'), new RegExp(`^${proposal} inactive-evidence`, 'u'));
  assert.match(await owner('approve ' + proposal + ' ' + ticket), /两次独立肯定/u);
  setRestrictions([]);
  assert.match(await owner('approve ' + proposal + ' ' + ticket), /已批准/u);
  assert.match(await owner('apply ' + proposal), /已应用/u);

  const adopted = await wake('我刚才说的是双层纸。');
  assert.equal(adopted.sessionId, first.sessionId);
  assert.equal(adopted.growth.approved.length, 1);
  assert.match(adopted.growth.approved[0], correction);
  assert.equal(adopted.growth.trial, '');
  const appliedReply = await modelReply(adopted, '是双层纸，明白了。');
  end(adopted);

  const sameGroupOtherPeer = await wake('我刚才说的是重纸。', { user: otherPeer, replyTo: 801 });
  assertTrial(sameGroupOtherPeer);
  end(sameGroupOtherPeer);
  const samePeerOtherGroup = await wake('我刚才说的是薄纸。', { groupId: anotherGroup, replyTo: 802 });
  assertTrial(samePeerOtherGroup);
  end(samePeerOtherGroup);
  const otherCue = await wake('开个玩笑。');
  assert.deepEqual(otherCue.growth.approved, []);
  assert.match(otherCue.growth.trial, /对方明确是在开玩笑时/u);
  end(otherCue);

  recallFeedback(secondFeedback.id,{user_id:Number(otherPeer)});
  recallFeedback(secondFeedback.id,{group_id:Number(anotherGroup)});
  recallFeedback(secondFeedback.id,{self_id:36});
  assert.match(await owner('verify ' + proposal), /^applied /u);
  h.setMode('closed-agent');
  assert.equal(recallFeedback(secondFeedback.id),true,'owner-only mode still records withdrawals of previously used group feedback');
  h.setMode('reserved2');
  recallFeedback(secondFeedback.id);
  assert.match(await owner('verify ' + proposal), /^inactive-evidence /u);
  const afterRecall=await wake('我刚才说的是新封面。');
  assert.equal(afterRecall.sessionId,adopted.sessionId);
  assertInactive(afterRecall);
  assert.doesNotMatch(afterRecall.request,correction,'the next real provider request no longer uses the recalled confirmation');
  end(afterRecall);

  await incoming('这次没接对。', { replyTo: appliedReply, user: otherPeer });
  assert.match(await owner('verify ' + proposal), /^inactive-evidence /u);
  await incoming('这次没接对。', { replyTo: appliedReply });
  assert.match(await owner('verify ' + proposal), /^reverted /u);
  const reverted = await wake('不是盒底，是盒盖。');
  assert.equal(reverted.sessionId, adopted.sessionId);
  assert.equal(reverted.growth.present, true, 'the next request carries an explicit replacement for the old policy');
  assertInactive(reverted);
  end(reverted);
});
