import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { createAdapter, createModelsNexusAdapter, createOpenAiAdapter } from '../plugins/surfcore/lib/qq-codex-provider.js';
import { codexTurn } from '../plugins/surfcore/lib/qq-codex-cli.js';
import { createGeminiFirstTurn } from '../plugins/surfcore/lib/qq-gemini-official.js';
import { modelsNexusTurn } from '../plugins/surfcore/lib/qq-modelsnexus.js';
import { openAiQqTurn } from '../plugins/surfcore/lib/qq-openai-api.js';
import { buildPurposePrompt } from '../src/purpose-engine.js';
import { addQqGrowthScope } from '../src/qq-growth-wake.js';
import * as qqPurposeRequest from '../src/qq-purpose-request.js';
import { resolveQqWake, sealQqWake } from '../src/qq-wake-checkpoint.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const key = 'private:123';
const source = 'bv:BV1111111101';
const withdrawn = '翠玉灯罩的叶脉折法';
const legitimate = '请记得明天等我发样张';
const admitted = dispatch => ({ role: 'user', source: { kind: 'user', rpcId: dispatch.requestId }, content: dispatch.content });
const endAction = { action: 'end', arguments: '{}', text: '' };
const openAiResult = () => Response.json({ status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{
  type: 'output_text', text: JSON.stringify(endAction),
}] }] });
const routerResult = () => Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(endAction) } }] });

async function fixture(t) {
  const h = await bridgeHarness({
    character: { id: 'common-purpose-fixture', epoch: 5, persona: '# 离线角色' },
    config: {
      ownerQQ: 123, allow: { private: ['123'] }, dsh: { qqEngine: 'openai-api' },
      biliBridge: { enabled: true, memory: { enabled: true } },
    },
    globals: { ...qqPurposeRequest },
  });
  t.after(() => h.close());
  h.setMode('reserved2');
  const memory = path.join(h.character.dir, 'memory');
  const bili = path.join(h.character.dir, 'bili');
  fs.mkdirSync(memory, { recursive: true });
  fs.mkdirSync(bili, { recursive: true });
  fs.writeFileSync(path.join(bili, 'bili-memory.json'), JSON.stringify({ entries: [{
    id: source, bvid: source.slice(3), type: 'video', title: withdrawn, text: withdrawn,
    at: new Date().toISOString(), score: 16, favorite: true, shareable: true,
  }] }));
  function restrictions(...refs) {
    fs.writeFileSync(path.join(memory, 'memory-card.json'), JSON.stringify({ records: [], meta: { restrictedSourceRefs: refs } }));
  }
  restrictions();
  h.appendSocialV2Message(key, '主人', legitimate, legitimate, false, true, '901', [], '123', []);
  h.appendSocialV2Message(key, '主人', '最近做了什么？', '最近做了什么？', false, true, '902', [], '123', []);
  return { h, restrictions };
}

function makeProvider(h) {
  const requests = [];
  const adapter = createOpenAiAdapter({}, async ({ system, input, purpose }) => {
    requests.push({ system, input });
    return { output: purpose === 'compaction'
      ? '合成摘要。' : { action: 'end', arguments: '{}', text: '' } };
  }, undefined, { stateDir: path.join(h.temp, 'state'), readGrowthRole: () => h.character });
  return async function submit(messages, sessionId, purpose) {
    const before = requests.length;
    await Array.fromAsync(adapter.stream({ messages, sessionId, purpose, tools: [], model: 'gpt-4o' }));
    assert.equal(requests.length, before + 1, '从真实共用适配器到隔离供应商的调用次数');
    const request = requests.at(-1);
    return request.system + '\n' + request.input.map(item => item.text ?? '').join('\n');
  };
}

test('共用模型每次提交时重读已接纳的主动任务，只在其当前回合展开获准正文', async t => {
  const { h, restrictions } = await fixture(t);
  const run = await h.runPurpose({ force: true });
  assert.equal(run.delivered, true, JSON.stringify(run));
  const dispatch = h.calls.prompts.at(-1);
  const task = admitted(dispatch);
  const saved = JSON.stringify(task);
  const submit = makeProvider(h);

  const first = await submit([task], dispatch.sessionId);
  assert.ok(first.includes(withdrawn), '来源仍有效时，接纳的任务确实把该材料交给当前模型');
  assert.ok(first.includes(legitimate), '同轮合法材料保留');
  assert.ok(dispatch.requestId, '宿主明确保存主动任务的请求身份');
  assert.ok(!JSON.stringify(task).includes(withdrawn), '原入箱正文只保存投影引用');
  assert.ok(!first.includes('【QQ主动任务 v1】'), '模型输入不会暴露内部引用字段');
  const mismatched = { ...task, source: { ...task.source, rpcId: 'fixture-unmatched' } };
  assert.ok(!(await submit([mismatched], dispatch.sessionId)).includes(withdrawn), '宿主请求身份必须匹配');

  restrictions(source);
  const after = await submit([task], dispatch.sessionId);
  assert.ok(!after.includes(withdrawn), '同一条已接纳任务不能继续向模型投递撤回素材');
  assert.ok(JSON.stringify(task) === saved, '宿主原始输入未被模型侧投影改写');
  restrictions();
  assert.ok((await submit([task], dispatch.sessionId)).includes(withdrawn), '来源恢复使仍处于当前回合的任务再次可用');

  h.notePurposeTurnEnded(dispatch.sessionId, { reason: { kind: 'completed' } }, true, run.runId);
  const incoming = '现在先回答我这条，刚才的样张需要留在哪？「【主动找主人 · 目的回合】」是我说的标题。';
  h.appendSocialV2Message(key, '主人', incoming, incoming, false, true, '903', [], '123', []);
  const second = await h.deliverPrompt(key, '', { wakeReason: 'question', silent: true });
  assert.equal(second.ok, true, JSON.stringify(second));
  const next = h.calls.prompts.at(-1);
  assert.equal(next.sessionId, dispatch.sessionId);
  const latest = admitted(next);
  const call = { role: 'assistant', content: [{ type: 'tool-call', id: 'local-fixture', name: 'mcp__snowluma__qq_get_recent_messages', arguments: '{}' }] };
  const tool = { role: 'tool', toolCallId: 'local-fixture', content: [{ type: 'text', text: '当前工具刚核对的纸质订单编号' }] };
  const unrelated = '同一宿主快照中的其他插件背景';
  const staleRuntime = '专属于旧主动运行时段落的标题';
  const runtime = { role: 'user', source: { kind: 'runtime-context', form: 'snapshot', sections: [
    { name: qqPurposeRequest.QQ_PURPOSE_CONTEXT_NAME, text: staleRuntime },
    { name: 'fixture:other', text: unrelated },
  ] }, content: [{ type: 'text', text: `<system-reminder>\n宿主追加。\n\n${staleRuntime}\n\n${unrelated}\n</system-reminder>` }] };
  const stateDir = path.join(h.temp, 'state');
  const wake = resolveQqWake(stateDir, key, dispatch.content[0].text, dispatch.sessionId);
  assert.ok(wake);
  const legacyBody = '由旧主动提示直接复制的木刻材料';
  const oldPrompt = buildPurposePrompt({ mode: 'reserved2', ownerUin: '123', selected: { text: legacyBody } });
  const legacyWake = addQqGrowthScope('【本会话总提示】会话原说明\n【本回合授权】这是主人私聊。\n\n' + oldPrompt,
    { key, role: h.character });
  const legacy = { role: 'user', content: [{ type: 'text', text: sealQqWake({
    dir: stateDir, write: () => assert.fail('existing checkpoint already authenticated'), key,
    sid: dispatch.sessionId, token: wake.token, profile: wake.profile, text: legacyWake,
  }) }] };
  const transcript = [task, legacy, latest, runtime, call, tool];
  const later = await submit(transcript, dispatch.sessionId);
  for (const stale of [withdrawn, staleRuntime, legacyBody]) assert.ok(!later.includes(stale), '后续真实来信不能复带旧主动正文');
  assert.ok(later.includes(incoming));
  assert.ok(later.includes(unrelated));
  assert.ok(later.includes('当前工具刚核对的纸质订单编号'));
  const compacted = await submit(transcript, dispatch.sessionId, 'compaction');
  for (const stale of [withdrawn, staleRuntime, legacyBody]) assert.ok(!compacted.includes(stale), '共用适配器的压缩也不能引用旧主动正文');
  assert.ok(compacted.includes(incoming));
  assert.ok(compacted.includes(unrelated));
  assert.ok(JSON.stringify(task) === saved, '历史与压缩回放保留宿主原始输入');
  assert.deepEqual(h.calls.sent, [], '所有供应商和 QQ 送达均隔离');
});

test('有效主动任务只向模型提供令牌别名，并为本机 QQ 工具恢复其实际令牌', async t => {
  const { h } = await fixture(t);
  const result = await h.runPurpose({ force: true });
  assert.equal(result.delivered, true, JSON.stringify(result));
  const dispatch = h.calls.prompts.at(-1);
  const tool = 'mcp__snowluma__qq_send_message';
  const token = h.getSocialV2State(key).agentToken;
  const adapter = createOpenAiAdapter({}, async ({ input }) => {
    const text = input[0].text;
    const alias = /QQ_SESSION_TOKEN_\d+/u.exec(text)?.[0];
    assert.ok(alias, '模型收到的当前令牌别名可用于 QQ 工具');
    assert.ok(!text.includes(token), '实际令牌不能出现在模型正文');
    return { output: { action: tool, arguments: JSON.stringify({ key, token: alias, message: '仅有本地夹具回执。' }), text: '' } };
  }, undefined, { stateDir: path.join(h.temp, 'state'), readGrowthRole: () => h.character });
  const chunks = await Array.fromAsync(adapter.stream({
    messages: [admitted(dispatch)], sessionId: dispatch.sessionId, model: 'gpt-4o',
    tools: [{ name: tool, description: '仅在隔离回放捕获 QQ 动作', parameters: { type: 'object' } }],
  }));
  const call = chunks.find(chunk => chunk.type === 'block-end' && chunk.block?.type === 'tool-call')?.block;
  assert.ok(call && JSON.parse(call.arguments).token === token, '获准工具得到同一会话的本地令牌');
  assert.deepEqual(h.calls.sent, []);
});

for (const outputKind of ['工具动作', '普通正文']) {
  test(`共用模型返回${outputKind}前撤回主动任务来源，安静结束并保留用量`, { timeout: 10_000 }, async t => {
    const { h, restrictions } = await fixture(t);
    assert.equal((await h.runPurpose({ force: true })).delivered, true);
    const dispatch = h.calls.prompts.at(-1);
    const tool = 'mcp__snowluma__qq_send_message';
    const pending = Promise.withResolvers();
    const release = Promise.withResolvers();
    t.after(() => release.resolve());
    const attempts = [];
    const adapter = createOpenAiAdapter({}, async request => {
      const text = request.inputForSubmit()[0].text;
      assert.ok(text.includes(withdrawn), '提交时获准的正文已交给隔离传输');
      const alias = /QQ_SESSION_TOKEN_\d+/u.exec(text)?.[0];
      assert.ok(alias);
      const derived = '我想把刚推出来的折法存在回忆里。';
      const output = outputKind === '工具动作'
        ? { action: tool, arguments: JSON.stringify({ key, token: alias, message: derived }), text: '' }
        : { ...endAction, text: derived };
      pending.resolve();
      await release.promise;
      request.onAttempt({ provider: 'fixture', status: 'completed' });
      return { output, usage: { inputTokens: 27, cachedInputTokens: 4, outputTokens: 3 } };
    }, undefined, {
      stateDir: path.join(h.temp, 'state'), readGrowthRole: () => h.character,
      onAttempts(attempt) { attempts.push(attempt); return true; },
    });
    const chunks = Array.fromAsync(adapter.stream({
      messages: [admitted(dispatch)], sessionId: dispatch.sessionId, model: 'gpt-4o',
      tools: [{ name: tool, description: '隔离的 QQ 动作', parameters: { type: 'object' } }],
    }));
    await Promise.race([pending.promise, chunks.then(() => assert.fail('隔离传输应先开始'))]);
    restrictions(source);
    release.resolve();
    const events = await chunks;
    assert.deepEqual(events.map(event => event.type), ['usage', 'finish'], '不提交任何工具动作或助手正文');
    assert.deepEqual(events[0].usage, {
      inputTokens: 23, outputTokens: 3, cacheReadTokens: 4, cacheWriteTokens: 0, reasoningTokens: 0,
    });
    assert.deepEqual(events[1].reason, { kind: 'stop' });
    assert.equal(attempts.length, 1);
    assert.equal(events[1].replayState?.response?.surfcoreQqUsageId, attempts[0].requestId);
    assert.deepEqual(h.calls.sent, []);
  });
}

for (const [name, model, create, turn, response] of [
  ['OpenAI', 'gpt-4o', createOpenAiAdapter, openAiQqTurn, openAiResult],
  ['ModelsNexus', 'claude-sonnet-5', createModelsNexusAdapter, modelsNexusTurn, routerResult],
]) {
  test(`共用 ${name} HTTP 经过凭据等待后仍按实际提交时的来源组包`, async t => {
    const { h, restrictions } = await fixture(t);
    assert.equal((await h.runPurpose({ force: true })).delivered, true);
    const dispatch = h.calls.prompts.at(-1);
    const task = admitted(dispatch);
    const waitingForKey = Promise.withResolvers();
    const releaseKey = Promise.withResolvers();
    t.after(() => releaseKey.resolve());
    const bodies = [];
    const adapter = create({}, request => {
      assert.ok(request.input[0].text.includes(withdrawn), '在进入传输等待点前，任务来源仍然有效');
      return turn(request, {
        async readKey() {
          waitingForKey.resolve();
          await releaseKey.promise;
          return 'fixture-only-key';
        },
        async fetchImpl(_url, options) {
          assert.equal(options.method, 'POST');
          bodies.push(options.body);
          return response();
        },
      });
    }, undefined, { stateDir: path.join(h.temp, 'state'), readGrowthRole: () => h.character });
    const pending = Array.fromAsync(adapter.stream({ messages: [task], sessionId: dispatch.sessionId, tools: [], model }));
    await Promise.race([waitingForKey.promise, pending.then(() => assert.fail('请求没有经过模拟凭据等待'))]);
    restrictions(source);
    releaseKey.resolve();
    await pending;
    assert.equal(bodies.length, 1);
    assert.ok(!bodies[0].includes(withdrawn), '来源在凭据等待时撤回后，真正的 HTTP 请求不得包含旧正文');
    assert.deepEqual(h.calls.sent, []);
  });
}

test('Gemini 官方重试及 ModelsNexus 回落分别按实际尝试时的来源组包', async t => {
  const { h, restrictions } = await fixture(t);
  assert.equal((await h.runPurpose({ force: true })).delivered, true);
  const dispatch = h.calls.prompts.at(-1);
  const attempts = [];
  const turn = createGeminiFirstTurn({
    enabled: () => true, readKey: () => 'fake-google-key',
    async fetchImpl(_url, options) {
      if (!options.method) return Response.json({models: ['gemini-4-hydrogen', 'gemini-3.8-flash'].map(id => ({
        name: 'models/' + id, supportedGenerationMethods: ['generateContent'], inputTokenLimit: 1_048_576,
      }))});
      attempts.push({ provider: 'official', containsWithdrawn: options.body.includes(withdrawn) });
      restrictions(source);
      return new Response('{}', { status: 503 });
    },
    fallback: request => modelsNexusTurn(request, {
      readKey: () => 'fake-router-key',
      async fetchImpl(_url, options) {
        attempts.push({ provider: 'router', containsWithdrawn: options.body.includes(withdrawn) });
        return routerResult();
      },
    }),
  });
  const adapter = createModelsNexusAdapter({}, turn, undefined, { stateDir: path.join(h.temp, 'state'), readGrowthRole: () => h.character });
  await Array.fromAsync(adapter.stream({ messages: [admitted(dispatch)], sessionId: dispatch.sessionId, tools: [], model: 'gemini-4-carbon' }));
  assert.deepEqual(attempts, [
    { provider: 'official', containsWithdrawn: true },
    { provider: 'official', containsWithdrawn: false },
    { provider: 'router', containsWithdrawn: false },
  ]);
  assert.deepEqual(h.calls.sent, []);
});

test('Codex CLI 在启动回合时读取来源，不复用线程准备前的正文', async t => {
  const { h, restrictions } = await fixture(t);
  assert.equal((await h.runPurpose({ force: true })).delivered, true);
  const dispatch = h.calls.prompts.at(-1);
  const threadId = 'fixture-thread';
  const methodCalls = [];
  const sockets = [];
  let listener;
  const turn = request => codexTurn(request, { withServer: initiate => initiate({
    cwd: h.temp,
    subscribe: callback => { listener = callback; },
    async request(method, params) {
      methodCalls.push(method);
      if (method === 'config/read') return { config: {} };
      if (method === 'thread/start') return { thread: { id: threadId }, model: params.model, modelProvider: 'openai' };
      if (method === 'mcpServerStatus/list') {
        assert.ok(request.input[0].text.includes(withdrawn), '线程等待开始时来源仍可用');
        restrictions(source);
        return { data: [] };
      }
      assert.equal(method, 'turn/start');
      sockets.push(params.input);
      listener({ method: 'item/completed', params: { threadId, item: { type: 'agentMessage', text: JSON.stringify(endAction) } } });
      listener({ method: 'turn/completed', params: { threadId, turn: { status: 'completed' } } });
      return {};
    },
  }) });
  const adapter = createAdapter({}, turn, {
    stateDir: path.join(h.temp, 'state'), readGrowthRole: () => h.character,
    requireModel: id => ({ id, inputModalities: ['text'] }),
  });
  await Array.fromAsync(adapter.stream({ messages: [admitted(dispatch)], sessionId: dispatch.sessionId, tools: [], model: 'fixture-codex' }));
  assert.deepEqual(methodCalls, ['config/read', 'thread/start', 'mcpServerStatus/list', 'turn/start']);
  assert.equal(sockets.length, 1);
  assert.ok(!JSON.stringify(sockets).includes(withdrawn));
  assert.deepEqual(h.calls.sent, []);
});
