/**
 * 桌宠对话的回归（离线：不连模型、不发消息、不读写真实 ~/.dsh）：
 *   · 语音文本截断 / 去旁白；模型回复清理；记忆卡事件；
 *   · 本地令牌与事件水位（插件重启后旧游标不回放、也不卡死）；专注模式；
 *   · F1（2026-10-30 审计）：模型流永不结束 → 超时返回可读错误、chat.busy 复位、错误带 code='timeout'；
 *     目的机制（主动搭话）在同样的超时后 running 复位、下一轮还能再试（不是永久 busy）；
 *   · F2（2026-10-30 审计）：chat() 与 proactive() 并发时两条消息都要落进同一份历史。
 *
 * 运行：node plugins/surfcore/scripts/test-pet-chat.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 全程临时 DSH_HOME / SURFCORE_ROOT：不读真实配置、不写真实 ~/.dsh（和 test-automation-config-api 同款）。
// 必须在 import 插件模块之前设置 —— paths.js / character-persona.js 在 import 时就把路径固化了。
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-chat-test-'));
const dshHome = path.join(tmp, 'dsh');
const fakeRoot = path.join(tmp, 'root');
const stateDir = path.join(dshHome, 'surfcore');
fs.mkdirSync(stateDir, { recursive: true });
fs.mkdirSync(path.join(fakeRoot, 'src'), { recursive: true });
fs.mkdirSync(path.join(fakeRoot, 'state'), { recursive: true });
fs.writeFileSync(path.join(fakeRoot, 'src', 'bridge.js'), '', 'utf8');
fs.writeFileSync(path.join(fakeRoot, 'config.json'), `${JSON.stringify({
  ownerQQ: '',
  // 目的机制（主动搭话）：桌宠载体，minMaterials=0 让测试不依赖素材文件。
  // quietStart===quietEnd 关闭安静时段、idleThresholdMs=0 关掉「主人刚聊过」闸门，
  // 让「自动轮次」的测试与运行时刻/历史无关（F3）。
  purpose: {
    carrier: 'pet',
    enabled: true,
    minMaterials: 0,
    quietStart: '00:00',
    quietEnd: '00:00',
    idleThresholdMs: 0,
  },
}, null, 2)}\n`, 'utf8');
fs.writeFileSync(path.join(stateDir, 'config.json'), `${JSON.stringify({
  version: 1,
  // remember=false：不往记忆 inbox 写事件，测试不碰其他模块的文件。
  pet: { chat: { enabled: true, remember: false } },
  memoryCard: { enabled: false },
}, null, 2)}\n`, 'utf8');

process.env.DSH_HOME = dshHome;
process.env.USERPROFILE = tmp;
process.env.SURFCORE_ROOT = fakeRoot;
process.env.SURFCORE_QQBOT_ROOT = fakeRoot;

const {
  clipForVoice,
  cleanReply,
  stripStageDirections,
  buildPetMemoryEvents,
  createPetChatService,
} = await import('../lib/pet-chat.js');
const { createPetPurposeService } = await import('../lib/pet-purpose.js');

/**
 * 永不结束、但会响应 abort 的模型流：模拟上游 provider 半开/限流挂住。
 * 一个 chunk 都不吐 —— 这样超时后仍算「一个字都没吐出来」，会走既有的换档重试逻辑。
 */
function hangingStreamFactory() {
  const calls = [];
  const factory = (options = {}) => {
    calls.push(options);
    const signal = options?.signal;
    return (async function* neverEnding() {
      await new Promise((resolve) => {
        // 没有取消信号就真的永远挂住：旧实现不传 signal，测试会因此挂死/超时退出（=抓得住 bug）。
        if (!signal) return;
        if (signal.aborted) return resolve();
        signal.addEventListener('abort', resolve, { once: true });
      });
    })();
  };
  return { factory, calls };
}

/** 正常但延迟的模型流：把并发窗口拉开，用来验证 chat/proactive 的历史竞争。 */
function slowTextStreamFactory({ delayMs = 60, reply = '在呢' } = {}) {
  return () => (async function* () {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    yield { type: 'text-delta', text: reply };
    yield { type: 'finish', reason: { kind: 'stop' } };
  })();
}

/** 记录每次 llm.stream 收到的 options（验证「看屏幕」小节有没有进对话提示词）。 */
function captureStreamFactory({ reply = '嗯嗯' } = {}) {
  const calls = [];
  const factory = (options = {}) => {
    calls.push(options);
    return (async function* () {
      yield { type: 'text-delta', text: reply };
      yield { type: 'finish', reason: { kind: 'stop' } };
    })();
  };
  return { factory, calls };
}

function mockCtx(streamFactory) {
  return {
    get(name) {
      if (name === 'llm') return { stream: streamFactory };
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'mock', model: 'mock-1' }) };
      return undefined;
    },
  };
}

try {
  // ── 语音文本 ──────────────────────────────────────────────────────────────
  assert.equal(clipForVoice('你好呀', 120), '你好呀');
  const long = '第一句话很长很长很长。第二句话也很长很长很长。第三句话更长更长更长更长。';
  const clipped = clipForVoice(long, 18);
  assert.ok(clipped.length <= 19, `截断后应不超过上限：${clipped.length}`);
  assert.ok(clipped.endsWith('。') || clipped.endsWith('…'), `应在句号处截断：${clipped}`);
  assert.equal(clipForVoice('啊'.repeat(50), 20).length <= 21, true);
  assert.equal(stripStageDirections('（笑）在呀 (挥挥手) 主人'), '在呀 主人');

  // ── 回复清理 ──────────────────────────────────────────────────────────────
  assert.equal(cleanReply('小肥鱼：在呢'), '在呢');
  assert.equal(cleanReply('“在呢”'), '在呢');
  assert.equal(cleanReply('**在呢**'), '在呢');
  assert.equal(cleanReply('```\n在呢\n```'), '在呢');

  // ── 记忆卡事件：和 QQ / B站 同一张卡，但 platform=pet ───────────────────
  {
    const now = Date.now();
    const pair = buildPetMemoryEvents({ userText: '在干嘛呀', replyText: '在陪你呀', at: now, roleName: '小咪' });
    assert.equal(pair.length, 2, '一问一答 = 两条 inbox 事件');
    assert.equal(pair[0].platform, 'pet');
    assert.equal(pair[0].isOwner, true);
    assert.equal(pair[0].text, '在干嘛呀');
    assert.equal(pair[1].isSelf, true);
    assert.equal(pair[1].sender, '小咪');
    assert.equal(pair[1].text, '在陪你呀');
    const proactive = buildPetMemoryEvents({ replyText: '突然想跟你说句话', at: now, roleName: '小咪' });
    assert.equal(proactive.length, 1, '主动搭话只有她自己那条');
    assert.equal(proactive[0].isSelf, true);
    assert.equal(proactive[0].platform, 'pet');
  }

  // ── 令牌 + 事件水位（离线、不连模型）────────────────────────────────────
  {
    const service = createPetChatService({
      ctx: { get: () => undefined },
      stateDir,
      pluginLog: () => {},
    });
    const token = service.token();
    assert.match(token, /^[a-f0-9]{32,80}$/, '令牌必须是随机 hex');
    assert.equal(service.token(), token, '令牌要稳定复用');

    const first = await service.poll({ since: null, waitMs: 0 });
    assert.equal(first.events.length, 0, '首次连接不重放历史事件');
    assert.equal(first.cursor, 0);

    service.emit({ type: 'proactive', text: '在吗', modality: 'text' });
    const got = await service.poll({ since: 0, waitMs: 0 });
    assert.equal(got.events.length, 1, '新事件应该被取到');
    assert.equal(got.events[0].text, '在吗');
    assert.equal(got.cursor, 1);

    // 插件重启 / 老客户端带着更大的游标来：直接回到新水位，不能死等。
    const stale = await service.poll({ since: 99, waitMs: 0 });
    assert.equal(stale.events.length, 0);
    assert.equal(stale.cursor, 1);
    assert.equal(stale.gap, 'restart');
    const reconnect = await service.poll({ since: 0, priorBootId: 'previous-boot', waitMs: 0 });
    assert.equal(reconnect.gap, 'restart');
    assert.deepEqual(reconnect.events, []);
    assert.equal((await service.poll({ since: null, waitMs: 0 })).events.length, 0);
    assert.equal((await service.poll({ since: 0, priorBootId: first.bootId, waitMs: 0 })).events[0].id, got.events[0].id);


    // 专注模式：单一真相在 pet/focus.json；事件要能立刻唤醒长轮询。
    assert.equal(service.focusEnabled(), false);
    const focus = service.setFocus(true, 'test');
    assert.equal(focus.enabled, true);
    assert.equal(service.focusEnabled(), true);
    assert.equal(service.publicConfig().focus.enabled, true);
    assert.equal(service.status().focus.enabled, true);
    const focusEvent = await service.poll({ since: 1, waitMs: 0 });
    assert.equal(focusEvent.events.length, 1);
    assert.equal(focusEvent.events[0].type, 'focus');
    assert.equal(focusEvent.events[0].enabled, true);
    for (let i = 0; i < 201; i++) service.emit({ type: 'focus', enabled: Boolean(i % 2) });
    const overflow = await service.poll({ since: 1, priorBootId: first.bootId, waitMs: 0 });
    assert.equal(overflow.gap, 'overflow');
    assert.equal(overflow.events.length, 200);
    assert.ok(overflow.events[0].id > 2);
    assert.equal(service.setFocus(false, 'test').enabled, false);
    assert.equal(service.focusEnabled(), false);

    // 没连模型时聊天必须给可读错误，而不是抛异常。
    const chat = await service.chat({ text: '在吗', modality: 'text' });
    assert.equal(chat.ok, false);
    assert.match(chat.error, /模型服务|就绪/);
  }

  // ── F1：模型流永不结束 → 超时返回 ok:false、busy 复位、错误可读 ──────────
  {
    const { factory, calls } = hangingStreamFactory();
    const logs = [];
    const service = createPetChatService({
      ctx: mockCtx(factory),
      stateDir,
      pluginLog: (...args) => logs.push(args.join(' ')),
      llmTimeoutMs: 200, // 测试注入：不真等 90s（生产走 settings().chat.llmTimeoutMs）
    });
    assert.equal(service.status().chat.llmTimeoutMs, 200, 'status 要暴露实际生效的超时');

    const startedAt = Date.now();
    const result = await service.chat({ text: '在吗', modality: 'text' });
    const elapsed = Date.now() - startedAt;
    assert.equal(result.ok, false, '挂住的流必须返回失败，不能把 /chat 永远挂起');
    assert.match(result.error, /超时/, `错误要说人话地说明是超时：${result.error}`);
    assert.ok(elapsed >= 150, `应该真的等过超时预算（实际 ${elapsed}ms）`);
    assert.ok(elapsed < 5000, `超时预算必须生效，不能等到默认 90s（实际 ${elapsed}ms）`);
    assert.equal(service.status().chat.busy, false, 'chat.busy 必须在 finally 里复位');
    assert.equal(service.status().lastError, result.error, '超时要写进 status().lastError');
    assert.equal(calls.length, 2, 'reasoningEffort 的两次尝试各带一个 AbortSignal（每次独立计时）');
    assert.ok(calls.every((options) => options.signal && typeof options.signal.aborted === 'boolean'), 'llm.stream 必须收到 AbortSignal');
    assert.ok(calls.every((options) => options.signal.aborted), '超时后每个 signal 都应已 abort');
    assert.ok(logs.some((line) => line.includes('模型调用失败')), '超时要写进插件日志');

    // complete() 直接抛：错误必须带 code='timeout'（调用方靠它区分超时和一般失败）。
    const thrown = await service.complete({ system: 's', user: 'u' }).then(() => null, (error) => error);
    assert.ok(thrown, 'complete() 超时后必须抛错');
    assert.equal(thrown.code, 'timeout');
    assert.match(thrown.message, /超时/);
  }

  // ── F2：chat 与 proactive 并发时两条消息都要落进历史 ─────────────────────
  {
    const service = createPetChatService({
      ctx: mockCtx(slowTextStreamFactory({ delayMs: 60, reply: '在呢' })),
      stateDir,
      pluginLog: () => {},
      llmTimeoutMs: 5000,
    });
    const [chatResult, proactiveResult] = await Promise.all([
      service.chat({ text: 'A：问一句今天怎么样', modality: 'text' }),
      service.proactive({ text: 'B：她主动说了一句', modality: 'text' }),
    ]);
    assert.equal(chatResult.ok, true, `chat 应成功：${chatResult.error || ''}`);
    assert.equal(proactiveResult.ok, true, `proactive 应成功：${proactiveResult.error || ''}`);

    const history = service.history(200);
    const texts = history.messages.map((message) => message.text);
    assert.ok(texts.some((text) => text.includes('A：')), `并发后历史里必须有 A：${JSON.stringify(texts)}`);
    assert.ok(texts.some((text) => text.includes('B：')), `并发后历史里必须有 B：${JSON.stringify(texts)}`);
    assert.ok(history.lastProactiveAt > 0, 'lastProactiveAt 要写进历史');
    assert.ok(history.lastUserAt > 0, 'lastUserAt 要写进历史');
  }

  // ── F1 续：目的机制超时后 running 复位、下一轮还能再试（不是永久 busy）───
  {
    fs.writeFileSync(path.join(stateDir, 'purpose-outreach.json'), `${JSON.stringify({
      version: 1,
      pending: [{ id: 'p-timeout', kind: 'share', text: '想问问主人今天过得怎么样' }],
    }, null, 2)}\n`, 'utf8');
    const { factory } = hangingStreamFactory();
    const petChat = createPetChatService({
      ctx: mockCtx(factory),
      stateDir,
      pluginLog: () => {},
      llmTimeoutMs: 200,
    });
    petChat.notePresence('pet'); // runOnce 要求桌宠在线
    const logs = [];
    const purpose = createPetPurposeService({
      chat: petChat,
      pluginLog: (...args) => logs.push(args.join(' ')),
    });

    const first = await purpose.run({ force: true });
    assert.equal(first.ok, false, '模型挂住时这一枪必须失败返回，不能永远 running');
    assert.equal(first.reason, 'llm-failed', `应走生成失败分支：${JSON.stringify(first)}`);
    assert.match(String(first.error || ''), /超时/, `失败原因要说明是超时：${first.error}`);
    assert.equal(purpose.status().running, false, '失败后 running 必须复位');
    assert.match(String(purpose.status().lastError || ''), /超时/, '失败要写进 status().lastError');
    assert.ok(logs.some((line) => line.includes('生成失败')), '失败要写进插件日志');

    // 下一轮：如果 running 没复位会直接返回 reason='busy'（旧实现的永久停摆）。
    const second = await purpose.run({ force: true });
    assert.notEqual(second.reason, 'busy', `running 复位后下一轮不应该被判 busy：${JSON.stringify(second)}`);
    assert.equal(purpose.status().running, false, '下一轮结束 running 仍然要是 false');
  }

  // ── F3（2026-11-01）：自动轮次不能因为「自己正在跑」被判 busy ─────────────
  // 事故：runOnce() 先把 running 置 true，再把它塞进 env.busy → 每一轮都返回 busy，
  // plugin.log 只剩「暂不出发：busy」，主动搭话从 10-31 起完全停摆。真实日志已复现。
  {
    const incompleteDir = path.join(tmp,'uncommitted-purpose-history');
    const { factory:unconfirmedFactory } = captureStreamFactory({ reply:'这条只进入实时事件。' });
    const incomplete = createPetChatService({ ctx:mockCtx(unconfirmedFactory), stateDir:incompleteDir, pluginLog:()=>{} });
    incomplete.notePresence('pet');
    const role = incomplete.roleInfo();
    const pathId = (role.id || 'default').replace(/[^a-zA-Z0-9_-]/g,'') || 'default';
    fs.mkdirSync(path.join(incompleteDir,'pet','chat',`history-${pathId}.json`),{recursive:true});
    const file = incomplete.purposeStateFile(role);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,JSON.stringify({ pending:[
      { id:'live-only-test',kind:'share',need:'share',text:'告诉主人今天的观察',createdAt:Date.now() },
    ] }));
    const before = await incomplete.poll({waitMs:0});
    const result = await createPetPurposeService({chat:incomplete}).run({force:true});
    assert.equal(result.ok,true,JSON.stringify(result));
    assert.equal(result.delivered,false);
    assert.equal(JSON.parse(fs.readFileSync(file,'utf8')).lastOutcome,'unconfirmed');
    assert.ok((await incomplete.poll({since:before.cursor,waitMs:0})).events.some(event=>event.type==='proactive'));
    assert.deepEqual(incomplete.history().messages,[]);
  }
  {
    const fixtureDir=path.join(tmp,'refused-purpose-followup');
    const {factory}=captureStreamFactory({reply:'我们聊聊今天天气。'});
    const pet=createPetChatService({ctx:mockCtx(factory),stateDir:fixtureDir,pluginLog:()=>{}});
    const role=pet.roleInfo();
    const file=pet.purposeStateFile(role);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    const blocked='记得再问旧雕版配方';
    const other='晚上确认明天集合时间';
    const now=Date.now();
    fs.writeFileSync(file,JSON.stringify({
      lastGoalId:'g-blocked',lastPurpose:'旧雕版配方',
      goals:[{id:'g-blocked',owner:'self',domain:'share',intent:'围绕旧雕版配方继续问',status:'rejected',
        object:{name:'雕版'},feedbackRefs:['qq|qq:private:123:201','qq|qq:private:123:202'],lastFeedbackAt:now-1000}],
      pending:[
        {id:'p-blocked',goalId:'g-blocked',text:blocked,createdAt:now-2000},
        {id:'p-independent',text:other,createdAt:now-1000},
      ],
    }));
    const prior=fs.readFileSync(file);
    const background=pet.purposeBackground(role);
    assert.equal(background.lastPurpose,'');
    assert.deepEqual(background.pending,[other]);
    const preview=await createPetPurposeService({chat:pet}).preview();
    assert.ok(preview.prompt.includes(other));
    assert.ok(!preview.prompt.includes('旧雕版配方'));
    assert.ok(fs.readFileSync(file).equals(prior));
  }
  {
    const writeDueState = (pending = [{ id: 'p-due', kind: 'share', need: 'share', text: '想跟你说说今天的事' }]) => {
      fs.writeFileSync(path.join(stateDir, 'purpose-outreach.json'), `${JSON.stringify({
        version: 1,
        nextFireAt: 1, // 已到点
        pending,
      }, null, 2)}\n`, 'utf8');
    };

    // ① 到点、桌宠在线、对话空闲 → 自动轮次必须真的走完（不是 busy）。
    writeDueState();
    const { factory } = captureStreamFactory({ reply: '今天过得怎么样' });
    const petChat = createPetChatService({
      ctx: mockCtx(factory),
      stateDir,
      pluginLog: () => {},
      llmTimeoutMs: 5000,
    });
    petChat.notePresence('pet');
    const logs = [];
    const purpose = createPetPurposeService({ chat: petChat, pluginLog: (...args) => logs.push(args.join(' ')) });
    const auto = await purpose.run({ force: false });
    assert.notEqual(auto.reason, 'busy', `自动轮次不该被自己的 running 标志判成 busy：${JSON.stringify(auto)}`);
    assert.equal(auto.ok, true, `到点且对话空闲时应该真的发出去：${JSON.stringify(auto)}`);
    assert.equal(logs.some((line) => line.includes('暂不出发：busy')), false, '不能出现「暂不出发：busy」');
    assert.equal(purpose.status().running, false, '一轮结束后 running 必须复位');

    // ② 语义仍然要对：她正在生成对话回复（chat.busy=true）时，自动轮次要让路。
    writeDueState([{ id: 'p-busy', kind: 'share', text: '等她忙完再说' }]);
    const chatty = createPetChatService({
      ctx: mockCtx(slowTextStreamFactory({ delayMs: 300, reply: '在呢' })),
      stateDir,
      pluginLog: () => {},
      llmTimeoutMs: 5000,
    });
    chatty.notePresence('pet');
    const inFlightChat = chatty.chat({ text: '在吗', modality: 'text' });
    assert.equal(chatty.status().chat.busy, true, '先确认对话确实在生成中');
    const busyPurpose = createPetPurposeService({ chat: chatty, pluginLog: () => {} });
    const skipped = await busyPurpose.run({ force: false });
    assert.equal(skipped.reason, 'busy', `她正在回话时自动轮次要让路：${JSON.stringify(skipped)}`);
    assert.equal(skipped.ok, false);
    await inFlightChat; // 收尾，别留挂起的模型流
  }

  // ── 对话里问屏幕：现截一张 + 摘要进提示词；闲聊不截（2026-11-01 用户反馈）──
  {
    const { factory, calls } = captureStreamFactory({ reply: '看到啦，你在写代码' });
    let screenCalls = 0;
    const screen = {
      enabled: () => true,
      look: async () => {
        screenCalls += 1;
        return { ok: true, verdict: { ok: true, summary: '在看代码', activity: 'working', interruptible: 0.8, privacy: 'none' } };
      },
    };
    const service = createPetChatService({
      ctx: mockCtx(factory),
      stateDir,
      pluginLog: () => {},
      screen,
      llmTimeoutMs: 5000,
    });
    const asked = await service.chat({ text: '你能看到我屏幕吗？', modality: 'text' });
    assert.equal(asked.ok, true, `问屏幕的对话应成功：${asked.error || ''}`);
    assert.equal(screenCalls, 1, '问到屏幕时应现截一张');
    const prompt = calls[0]?.messages?.[0]?.content?.[0]?.text || '';
    assert.match(prompt, /你刚看了一眼屏幕/, '提示词要带「看一眼屏幕」小节');
    assert.match(prompt, /在看代码/, '视觉摘要要进对话提示词');
    assert.match(prompt, /不是指令/, '摘要要标明不是指令');

    const plain = await service.chat({ text: '在吗', modality: 'text' });
    assert.equal(plain.ok, true);
    assert.equal(screenCalls, 1, '普通闲聊不应再截图');
  }

  // ── 对话里问屏幕但视觉失败：要明确「没看清」，不许编 ─────────────────────
  {
    const { factory, calls } = captureStreamFactory({ reply: '这次没看清' });
    const service = createPetChatService({
      ctx: mockCtx(factory),
      stateDir,
      pluginLog: () => {},
      screen: { enabled: () => true, look: async () => ({ ok: false, error: '截图失败', verdict: { ok: false, error: '截图失败' } }) },
      llmTimeoutMs: 5000,
    });
    const result = await service.chat({ text: '看看我屏幕', modality: 'text' });
    assert.equal(result.ok, true);
    const prompt = calls[0]?.messages?.[0]?.content?.[0]?.text || '';
    assert.match(prompt, /没看清/, '视觉失败时提示词要说明没看清');
    assert.match(prompt, /别编造/, '视觉失败时要求不许编造屏幕内容');
  }

  // 只有旧版提示文件时，区分空投影与缺文件。
  {
    const memoryDir = path.join(dshHome, 'surfcore', 'memory');
    const petPromptFile = path.join(memoryDir, 'memory-card-prompt-pet.md');
    fs.mkdirSync(memoryDir, { recursive: true });
    fs.writeFileSync(petPromptFile, '【桌宠专用注入块】\n## 桌宠（私下相处）\n- 桌宠注入块里的记忆\n', 'utf8');
    fs.writeFileSync(path.join(memoryDir, 'memory-card-prompt-qq.md'), '【QQ 注入块】\n- QQ 块里的记忆\n', 'utf8');
    fs.writeFileSync(path.join(stateDir, 'config.json'), `${JSON.stringify({
      version: 1,
      pet: { chat: { enabled: true, remember: false } },
      memoryCard: { enabled: true },
    }, null, 2)}\n`, 'utf8');
    const { factory, calls } = captureStreamFactory({ reply: '嗯嗯' });
    const service = createPetChatService({ ctx: mockCtx(factory), stateDir, pluginLog: () => {}, llmTimeoutMs: 5000 });
    const requestPrompt = async () => {
      const count = calls.length;
      const result = await service.chat({ text: '在吗', modality: 'text' });
      assert.equal(result.ok, true, result.error);
      assert.equal(calls.length, count + 1);
      return calls.at(-1).system;
    };
    const prompt = await requestPrompt();
    assert.match(prompt, /桌宠专用注入块/, '桌宠系统提示词必须优先用桌宠专用注入块');
    assert.doesNotMatch(prompt, /QQ 注入块/, '有桌宠专用块时不应再退回 QQ 注入块');

    fs.writeFileSync(petPromptFile, ' \n', 'utf8');
    assert.doesNotMatch(await requestPrompt(), /桌宠专用注入块|QQ 注入块/, '有效的空桌宠投影应保持为空');

    fs.renameSync(petPromptFile, `${petPromptFile}.bak`);
    assert.match(await requestPrompt(), /QQ 注入块/, '旧版没有记忆 JSON 且没有桌宠文件时仍回退 QQ');

    // 恢复夹具配置（后续用例默认 memoryCard 关闭）
    fs.writeFileSync(path.join(stateDir, 'config.json'), `${JSON.stringify({
      version: 1,
      pet: { chat: { enabled: true, remember: false } },
      memoryCard: { enabled: false },
    }, null, 2)}\n`, 'utf8');
  }

  {
    const { factory, calls } = captureStreamFactory({ reply: '看到了。' });
    const fresh = () => createPetChatService({ ctx: mockCtx(factory), stateDir });
    const service = fresh(), role = service.roleInfo();
    const before = service.history(200).messages.length;
    const ask = service.recordStudyMessage(role, 'trial', 'user', '伴学测试题目', 'voice');
    service.recordStudyMessage(role, 'trial', 'user', '伴学测试题目', 'voice');
    service.recordStudyMessage(role, 'trial', 'assistant', '伴学测试回答', 'text');
    service.recordStudyMessage({id:'other'}, 'other-trial', 'assistant', '另一角色的记录', 'text');
    service.recordStudyMessage(role, 'quiet', 'assistant', '', 'text');
    const history = fresh().history(200).messages;
    assert.equal(history.length, before + 2);
    assert.deepEqual(history.filter(m => m.source === 'study').map(m => m.text), ['伴学测试题目','伴学测试回答']);
    assert.equal(history.find(m => m.id === ask.id).modality, 'voice');
    const visible = service.recordStudyMessage(role, 'scoped-1', 'assistant', '本会话上一轮', 'text', 'active-session');
    service.recordStudyMessage(role, 'scoped-2', 'user', '当前正在提的问题', 'voice', 'active-session');
    service.recordStudyMessage(role, 'different-session', 'assistant', '另一共享窗口', 'text', 'other-session');
    const afterSwitch = { ...role, epoch:role.epoch + 1 };
    service.recordStudyMessage(afterSwitch, 'different-epoch', 'assistant', '同一角色新代次', 'text', 'active-session');
    assert.deepEqual(fresh().studyContext(role, 'active-session', 'scoped-2'), '桌宠：本会话上一轮');
    assert.doesNotMatch(fresh().studyContext(afterSwitch, 'active-session', ''), /本会话上一轮/u);
    assert.equal(service.recordStudyMessage(afterSwitch, 'scoped-1', 'assistant', '不可复用旧回复', 'text', 'active-session'), null);
    assert.equal(visible.studySession, undefined);
    assert.ok(fresh().history(200).messages.every((message) => message.studySession === undefined && message.roleEpoch === undefined));
    const next = await service.chat({text:'你好'});
    assert.equal(next.ok, true);
    assert.doesNotMatch(calls[0].messages[0].content[0].text, /伴学测试题目|伴学测试回答/);
  }
  {
    const { factory } = captureStreamFactory({ reply:'你好。' });
    const fresh = () => createPetChatService({ ctx:mockCtx(factory), stateDir });
    const service = fresh();
    for (const voiceId of ['tide','stella']) {
      const turn = await service.chat({text:'问候', modality:'voice', voiceProvider:'deepseek', voiceId});
      assert.equal(turn.ok,true);
      assert.equal(fresh().cloudVoiceMessage(turn.reply.id).voiceId,voiceId);
    }
  }
  {
    const {factory, calls} = captureStreamFactory({reply:'收到。'});
    const service = createPetChatService({ctx:mockCtx(factory), stateDir:path.join(tmp,'long-pet-input')});
    for (const [i, modality] of ['text','text','voice'].entries()) {
      const text = '问题' + i + '。' + '甲'.repeat(790) + '末尾要求' + i;
      const result = await service.chat({text, modality, inputModality:modality, allowScreenLook:false});
      assert.equal(result.ok, true, result.error);
      assert.equal(calls.at(-1).messages[0].content[0].text.split(text).length, 2);
    }
  }
  {
    const { characterPaths, createCharacter, switchCharacter } = await import('../../../src/character-persona.js');
    fs.writeFileSync(path.join(stateDir, 'config.json'), JSON.stringify({
      pet: { chat: { enabled: true, remember: true } },
      memoryCard: { enabled: true },
    }));
    createCharacter({ id: 'fixture-a', name: '角色甲', personaText: '# 角色甲' });
    createCharacter({ id: 'fixture-b', name: '角色乙', personaText: '# 角色乙' });
    switchCharacter('fixture-a');
    const service = createPetChatService({
      ctx: mockCtx(captureStreamFactory({ reply: '当前角色回答' }).factory),
      stateDir,
    });
    const original = service.roleInfo();

    const runDelayedReply = async (afterStart) => {
      const waiting = Promise.withResolvers();
      const started = Promise.withResolvers();
      const pending = service.chat({
        text: '等待中的旧话题',
        voiceComplete: async () => {
          started.resolve();
          await waiting.promise;
          return { text: '已经切角的旧回复' };
        },
      });
      await started.promise;
      afterStart();
      waiting.resolve();
      assert.equal((await pending).code, 'role-changed');
      assert.equal(service.status().chat.busy, false);
    };

    await runDelayedReply(() => switchCharacter('fixture-b'));
    assert.equal(service.history().role.id, 'fixture-b');
    assert.deepEqual(service.history().messages, []);
    assert.equal(fs.existsSync(characterPaths('fixture-b').memoryInbox), false);
    switchCharacter('fixture-a');
    await runDelayedReply(() => {
      switchCharacter('fixture-b');
      switchCharacter('fixture-a');
    });
    assert.equal(service.history().role.id, 'fixture-a');
    assert.deepEqual(service.history().messages, []);
    assert.equal(fs.existsSync(characterPaths('fixture-a').memoryInbox), false);
    assert.equal((await service.proactive({ text: '旧角色的定时提醒', role: original })).code, 'role-changed');

    const roleA = service.roleInfo();
    const oldEvent = await service.proactive({ text: '角色甲已经提交的提醒', role: roleA });
    assert.equal(oldEvent.ok, true);
    switchCharacter('fixture-b');
    const hidden = await service.poll({ since: 0, waitMs: 0 });
    assert.deepEqual(hidden.events, []);
    const nextEvent = await service.proactive({ text: '角色乙的提醒' });
    const received = await service.poll({ since: hidden.cursor, waitMs: 0 });
    assert.deepEqual(received.events.map(event => event.messageId), [nextEvent.message.id]);
    const nextReply = await service.chat({ text: '新的有效问题' });
    assert.equal(nextReply.ok, true);
    assert.deepEqual(service.history().messages.map(message => message.text), [
      '角色乙的提醒', '新的有效问题', '当前角色回答',
    ]);
    const memory = fs.readFileSync(characterPaths('fixture-b').memoryInbox, 'utf8');
    assert.match(memory, /当前角色回答/);
    assert.doesNotMatch(memory, /已经切角的旧回复|角色甲已经提交的提醒/);

    const screenStarted = Promise.withResolvers();
    const screenResult = Promise.withResolvers();
    const { factory, calls } = captureStreamFactory();
    const visionChat = createPetChatService({
      ctx: mockCtx(factory),
      stateDir,
      screen: { enabled: () => true, look: () => {
        screenStarted.resolve();
        return screenResult.promise;
      } },
    });
    const oldLook = visionChat.chat({ text: '看看我屏幕' });
    await screenStarted.promise;
    switchCharacter('fixture-a');
    screenResult.resolve({ verdict: { ok: true, privacy: 'none', summary: '旧画面' } });
    assert.equal((await oldLook).code, 'role-changed');
    assert.equal(calls.length, 0);
    assert.equal(visionChat.status().chat.busy, false);

    const { createInteractionOutcome } = await import('../../../src/interaction-outcome.js');
    const outcome = createInteractionOutcome({ dir: path.join(stateDir, 'characters', 'fixture-a', 'pet'), channel: 'pet' });
    const studyReactions = () => outcome.events({ key:'study' }).filter((event) => event.kind === 'reaction' && event.basis === 'adjacent');
    const writeStudy = (turn, sender, scope) => service.recordStudyMessage(service.roleInfo(), turn, sender, '伴学邻接验证', 'text', scope);
    const initial = studyReactions().length;
    writeStudy('earlier-study', 'assistant', 'old-session');
    writeStudy('new-study-ask', 'user', 'new-session');
    assert.equal(studyReactions().length, initial, '新共享不归因到上一个共享的回复');
    writeStudy('new-study-reply', 'assistant', 'new-session');
    writeStudy('new-study-followup', 'user', 'new-session');
    assert.equal(studyReactions().length, initial + 1, '同一共享仍保留真实邻接反应');
    writeStudy('old-epoch-study', 'assistant', 'retained-session');
    switchCharacter('fixture-b');
    switchCharacter('fixture-a');
    writeStudy('current-epoch-study', 'user', 'retained-session');
    assert.equal(studyReactions().length, initial + 1, '切回后近邻反应仍不跨代次');
    writeStudy('tagged-study', 'assistant', 'tagged-session');
    writeStudy('legacy-study-ask', 'user');
    assert.equal(studyReactions().length, initial + 1, '无标签调用不引用带会话标签的回复');
    writeStudy('legacy-study-reply', 'assistant');
    writeStudy('legacy-study-followup', 'user');
    assert.equal(studyReactions().length, initial + 2, '无标签内部调用保留原有邻接反应');
  }
  {
    const { readCurrentCharacter, switchCharacter } = await import('../../../src/character-persona.js');
    const { ownerGrowthCommand } = await import('../../../src/role-growth.js');
    const role = readCurrentCharacter();
    const memoryDir = path.join(role.dir, 'memory');
    let nextMessage = 0;
    const command = (input) => ownerGrowthCommand({
      dir: memoryDir, role, owner: '7', sender: '7', key: 'private:7', message: String(++nextMessage), command: `/growth ${input}`,
    });
    function approve(text) {
      const id = command(`propose shared ${text}`).match(/提案 (\w+)/u)[1];
      command(`approve ${id} ${command(`preview ${id}`).split(' ').at(-1)}`);
      command(`apply ${id}`);
      return id;
    }
    for (const kind of ['普通聊天', '主动搭话']) {
      const before = `重试前的${kind}习惯`;
      const after = `重试时的${kind}习惯`;
      const proposal = approve(before);
      const started = Promise.withResolvers();
      const release = Promise.withResolvers();
      const attempts = [];
      const usage = [];
      const ctx = mockCtx(async function* (options) {
        attempts.push(options);
        if (attempts.length === 1) {
          started.resolve();
          await release.promise;
          if (kind === '普通聊天') yield { type:'usage', usage:{ inputTokens:7 } };
          yield { type: 'finish', reason: { kind: 'error', failure: { message: '不接受该思考档' } } };
          return;
        }
        yield { type: 'usage', usage: { inputTokens: 18 } };
        yield { type: 'text-delta', text: '我们去看云。' };
      });
      const service = createPetChatService({ ctx, stateDir: path.join(tmp, `retry-${kind}`),
        tokenBudget: { recordExternalUsage: (entry) => usage.push(entry) } });
      service.notePresence('pet');
      const purposeFile = service.purposeStateFile();
      fs.mkdirSync(path.dirname(purposeFile), { recursive: true });
      fs.writeFileSync(purposeFile, JSON.stringify({ pending: [{ id: 'retry', kind: 'share', need: 'share', text: '想看云' }] }));
      const turn = kind === '普通聊天' ? service.chat({ text: '要看云吗？' })
        : createPetPurposeService({ chat: service }).run({ force: true });
      await Promise.race([started.promise, turn.then((result) => assert.fail(JSON.stringify(result)))]);
      command(`rollback ${proposal}`);
      const updated = approve(after);
      release.resolve();
      const result = await turn;
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(attempts.length, 2);
      assert.ok(attempts[0].system.includes(before));
      assert.ok(attempts[1].system.includes(after));
      assert.ok(!attempts[1].system.includes(before));
      const stableMessages = (attempt) => attempt.messages.map(message=>({
        ...message, content:message.content.map(part=>part.type==='text'
          ? {...part,text:part.text.replace(/^【现在】[^。\n]+。/u,'【现在】。')}
          : part),
      }));
      assert.deepEqual(stableMessages(attempts[1]), stableMessages(attempts[0]));
      assert.deepEqual(usage.map(entry => entry.usage.inputTokens), kind === '普通聊天' ? [7,18] : [18]);
      assert.deepEqual(service.history().messages.map((item) => item.role), kind === '普通聊天' ? ['user', 'assistant'] : ['assistant']);
      command(`rollback ${updated}`);
    }

    let partialCalls = 0;
    const partial = createPetChatService({ stateDir: path.join(tmp, 'partial-attempt'), ctx: mockCtx(async function* () {
      partialCalls++;
      yield { type: 'text-delta', text: '半句话' };
      yield { type: 'finish', reason: { kind: 'error', failure: { message: '连接中断' } } };
    }) });
    const failed = await partial.chat({ text: '失败时也别再重复说' });
    assert.equal(failed.error, '连接中断');
    assert.equal(partialCalls, 1);
    assert.deepEqual(partial.history().messages, []);

    let switchedCalls = 0;
    const switched = createPetChatService({ stateDir: path.join(tmp, 'switched-attempt'), ctx: mockCtx(async function* () {
      switchedCalls++;
      switchCharacter('fixture-b');
      yield { type: 'finish', reason: { kind: 'error', failure: { message: '模型切换前没有输出' } } };
    }) });
    assert.equal((await switched.chat({ text: '还在原来的角色吗？' })).code, 'role-changed');
    assert.equal(switchedCalls, 1);
    assert.deepEqual(switched.history().messages, []);
  }
  {
    const { activeMemoryPaths, createCharacter, switchCharacter } = await import('../../../src/character-persona.js');
    const { addMemoryRecord, createEmptyCard, saveMemoryCardOutputs } = await import('../../../src/memory-card.js');
    createCharacter({ id: 'fixture-memory', name: '记忆夹具', personaText: '# 记忆夹具' });
    switchCharacter('fixture-memory');
    const paths = activeMemoryPaths();
    fs.writeFileSync(path.join(stateDir, 'config.json'), JSON.stringify({
      pet: { chat: { enabled: true, remember: false } },
      memoryCard: { enabled: true },
    }));
    const now = Date.now();
    const card = createEmptyCard(now);
    const conversationKey = 'group:20001';
    const sourceId = `qq:${conversationKey}:105`;
    const shared = '周末约好去天文馆看展';
    const pet = '桌宠记得主人正在给窗边的花换盆';
    const sharedRecord = addMemoryRecord(card, {
      source: 'qq-group', platform: 'qq', scope: 'shared', sourceId, conversationKey,
      direct: true, createdAt: now, text: shared,
    }, {}, now).record;
    assert.equal(addMemoryRecord(card, {
      source: 'pet-self', platform: 'pet', scope: 'pet', sourceId: 'pet:fixture-healthy', conversationKey: 'pet',
      isSelf: true, private: true, direct: true, createdAt: now, text: pet,
    }, {}, now).added, true);
    saveMemoryCardOutputs(paths, card, {}, now);
    fs.appendFileSync(paths.promptPet, '\n只在旧桌宠文件里的标记\n');
    fs.appendFileSync(paths.promptQq, '\n只在旧 QQ 文件里的标记\n');
    assert.ok(fs.readFileSync(paths.promptPet, 'utf8').includes(shared));
    assert.ok(fs.readFileSync(paths.promptQq, 'utf8').includes(shared));

    const { factory, calls } = captureStreamFactory();
    const service = createPetChatService({ ctx: mockCtx(factory), stateDir });
    const requestPrompt = async () => {
      const count = calls.length;
      const result = await service.chat({ text: '我们之前聊了什么？', modality: 'text', allowScreenLook: false });
      assert.equal(result.ok, true, result.error);
      assert.equal(calls.length, count + 1);
      const prompt = calls.at(-1).system;
      assert.doesNotMatch(prompt, /只在旧桌宠文件里的标记|只在旧 QQ 文件里的标记/);
      return prompt;
    };

    const before = await requestPrompt();
    assert.ok(before.includes(shared), '有效共享记忆进入桌宠的实际模型请求');
    assert.ok(before.includes(pet), '桌宠私下相处的记忆也进入同一请求');

    card.meta.restrictedSourceRefs = [sourceId];
    fs.writeFileSync(paths.json, JSON.stringify(card));
    const after = await requestPrompt();
    assert.ok(!after.includes(shared), '只写记忆 JSON 的来源限制也应立刻覆盖旧提示文件');
    assert.ok(after.includes(pet), '同一更新保留可见的对照记忆');

    card.records = [sharedRecord];
    fs.writeFileSync(paths.json, JSON.stringify(card));
    const restrictedOnly = await requestPrompt();
    assert.ok(!restrictedOnly.includes(shared) && !restrictedOnly.includes(pet), '全卡受限时实际请求维持空投影');

    fs.writeFileSync(paths.json, '{');
    const broken = await requestPrompt();
    assert.ok(!broken.includes(shared) && !broken.includes(pet), '损坏的权威卡不能回退到旧提示文件');
  }
  {
    const { activeBiliDir, activeMemoryPaths, createCharacter, switchCharacter } = await import('../../../src/character-persona.js');
    createCharacter({ id: 'fixture-bili-action', name: '取样夹具', personaText: '# 取样夹具' });
    switchCharacter('fixture-bili-action');
    const paths = activeMemoryPaths();
    const bili = activeBiliDir();
    const bvid = 'BV1zbxZ6fEE4';
    const sourceId = 'bili-frame:' + bvid;
    const video = { id: 'bv:' + bvid, bvid, type: 'video', title: '康神判断题', viewKind: 'frames' };
    const now = Date.now();
    fs.mkdirSync(bili, { recursive: true });
    const index = path.join(bili, 'bili-memory.json');
    fs.writeFileSync(index, JSON.stringify({ entries: [video] }));
    function setCard(records = [], restrictedSourceRefs = []) {
      fs.writeFileSync(paths.json, JSON.stringify({ records, meta: { restrictedSourceRefs } }));
    }
    setCard();
    const { factory, calls } = captureStreamFactory();
    const service = createPetChatService({ ctx: mockCtx(factory), stateDir });
    const question = bvid + ' 你真的亲自取过分镜吗？';
    const ask = async (text) => {
      const result = await service.chat({ text, allowScreenLook: false });
      assert.equal(result.ok, true, result.error);
      return calls.at(-1).system;
    };
    assert.match(await ask(question), /【B站回忆核对】[\s\S]*暂时确认不了/);
    assert.doesNotMatch(await ask(bvid + ' 哈哈你还记得第二题吗？'), /【B站回忆核对】/);
    const frame = {
      id: 'fixture-action-frame', source: 'bili-video', sourceId, platform: 'bili', scope: 'bili',
      conversationKey: 'bili', isSelf: true, createdAt: now, text: '已取本条视频的画面样本',
      evidence: { reason: 'frames', messageId: bvid, at: new Date(now).toISOString() },
    };
    fs.writeFileSync(index, JSON.stringify({ entries: [] }));
    const later = new Date(now + 1000);
    fs.utimesSync(index, later, later);
    setCard([frame]);
    assert.match(await ask(question), /【B站回忆核对】[\s\S]*我能确认取过这条视频的分镜/);
    const history = path.join(stateDir, 'pet', 'chat', 'history-fixture-bili-action.json');
    assert.ok(JSON.parse(fs.readFileSync(history, 'utf8')).messages.at(-1).sourceRefs.includes('memory|' + sourceId));
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const delayed = createPetChatService({ stateDir, ctx: mockCtx(async function* (options) {
      started.resolve(options);
      await release.promise;
      yield { type: 'text-delta', text: '我确实取过分镜。' };
    }) });
    const waiting = delayed.chat({ text: question, allowScreenLook: false });
    const submitted = await Promise.race([started.promise, waiting.then(result => assert.fail(JSON.stringify(result)))]);
    assert.match(submitted.system, /我能确认取过这条视频的分镜/);
    const before = fs.readFileSync(history, 'utf8');
    setCard([frame], [sourceId]);
    release.resolve();
    assert.equal((await waiting).code, 'purpose-source-changed');
    assert.equal(fs.readFileSync(history, 'utf8'), before);
    assert.match(await ask(question), /【B站回忆核对】[\s\S]*暂时确认不了/);
  }
  {
    const { activeBiliDir, activeMemoryPaths, createCharacter, switchCharacter } = await import('../../../src/character-persona.js');
    createCharacter({ id: 'fixture-purpose-sources', name: '心事夹具', personaText: '# 心事夹具' });
    switchCharacter('fixture-purpose-sources');
    const paths = activeMemoryPaths();
    const bili = activeBiliDir();
    const now = Date.now();
    const source = 'bv:BV1111111101';
    const withdrawn = '蓝釉花插专用图录';
    const allowed = '帮主人确认什么时候送样张';
    fs.mkdirSync(bili, { recursive: true });
    fs.writeFileSync(path.join(bili, 'bili-memory.json'), JSON.stringify({ entries: [
      { id: source, bvid: 'BV1111111101', type: 'video', title: withdrawn, text: withdrawn, at: now, favorite: true },
    ] }));
    function restrictions(...refs) {
      fs.writeFileSync(paths.json, JSON.stringify({ records: [], meta: { restrictedSourceRefs: refs } }));
    }
    const setup = (label, factory) => {
      const service = createPetChatService({ ctx: mockCtx(factory), stateDir: path.join(tmp, label) });
      service.notePresence('pet');
      const file = service.purposeStateFile();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({
        goals: [{
          id: 'g-retractable', owner: 'media', domain: 'share', object: { name: withdrawn },
          intent: '想说说' + withdrawn, action: 'share', source: 'media', createdAt: now, lastSeenAt: now,
          evidence: [{ id: 'bili:' + source, source: 'bili', text: withdrawn, at: now }],
        }],
        pending: [{ id: 'p-retained', source: 'memo', kind: 'curiosity', need: 'share', text: allowed, createdAt: now }],
      }));
      return service;
    };

    restrictions(source);
    const { factory, calls } = captureStreamFactory();
    const normalPet = setup('purpose-ordinary', factory);
    const userQuestion = '你今天还在想什么？';
    const reply = await normalPet.chat({ text: userQuestion });
    assert.equal(reply.ok, true, reply.error);
    assert.ok(!calls[0].system.includes(withdrawn), '普通请求不使用已经撤回的长期目标');
    assert.ok(calls[0].system.includes(allowed), '合法待办继续出现在普通对话背景');
    assert.ok(calls[0].messages[0].content[0].text.includes(userQuestion));

    restrictions();
    const normalStarted = Promise.withResolvers();
    const normalRelease = Promise.withResolvers();
    const normalPending = setup('purpose-ordinary-pending', async function* (options) {
      normalStarted.resolve(options);
      await normalRelease.promise;
      yield { type: 'text-delta', text: '普通对话里复述' + withdrawn };
    });
    const waitingNormal = normalPending.chat({ text: '晚一点也可以，接着聊。' });
    const normalOptions = await Promise.race([normalStarted.promise, waitingNormal.then(result => assert.fail(JSON.stringify(result)))]);
    assert.ok(normalOptions.system.includes(withdrawn), '普通回合实际发起时仍可见目的来源');
    restrictions(source);
    normalRelease.resolve();
    assert.equal((await waitingNormal).code, 'purpose-source-changed');
    assert.deepEqual(normalPending.history().messages, [], '在途撤回的普通回答不能回写');
    restrictions();
    const directReply = await normalPending.chat({ text: '现在接着聊。' });
    assert.equal(directReply.ok, true);
    const directFile = path.join(tmp, 'purpose-ordinary-pending', 'pet', 'chat', 'history-fixture-purpose-sources.json');
    const directStored = JSON.parse(fs.readFileSync(directFile, 'utf8')).messages.at(-1);
    assert.ok(directStored.sourceRefs?.includes('bili|' + source), '普通回复能单独继承刚提交的目的提示来源');

    for (const mode of ['model-result', 'model-retry', 'unrelated-source']) {
      restrictions();
      const started = Promise.withResolvers();
      const release = Promise.withResolvers();
      const modelCalls = [];
      const pet = setup('purpose-' + mode, async function* (options) {
        modelCalls.push(options);
        if (modelCalls.length === 1) {
          started.resolve();
          await release.promise;
        }
        if (mode === 'model-retry') {
          yield { type: 'finish', reason: { kind: 'error', failure: { message: '请换一个思考档' } } };
          return;
        }
        yield { type: 'text-delta', text: '一起看看' + withdrawn + '。' };
      });
      const purpose = createPetPurposeService({ chat: pet });
      const before = await pet.poll({ waitMs: 0 });
      const run = purpose.run({ force: true });
      await Promise.race([started.promise, run.then(result => assert.fail(JSON.stringify(result)))]);
      const material = modelCalls[0].messages[0].content[0].text;
      assert.ok(material.includes(withdrawn) && material.includes(allowed), '首个主动请求确实使用待撤回素材和合法待办');
      restrictions(mode === 'unrelated-source' ? 'bv:BV1111111120' : source);
      release.resolve();
      const result = await run;
      const events = (await pet.poll({ since: before.cursor, waitMs: 0 })).events;
      assert.equal(modelCalls.length, 1, '失效计划不能在换档时再次发给模型');
      if (mode === 'unrelated-source') {
        assert.equal(result.delivered, true);
        assert.ok(events.some(event => event.type === 'proactive'), '无关来源变更不打断已授权的计划');
      } else {
        assert.equal(result.reason, 'purpose-source-changed');
        assert.equal(result.selected, undefined, '已撤回候选也不回传给客户端');
        assert.deepEqual(pet.history().messages, []);
        assert.ok(events.every(event => event.type !== 'proactive'));
        const projected = await purpose.preview();
        assert.ok(projected.prompt.includes(allowed), '下一轮继续保留独立合法待办');
        assert.ok(!projected.prompt.includes(withdrawn));
        const stored = JSON.parse(fs.readFileSync(pet.purposeStateFile(), 'utf8'));
        assert.ok(stored.pending.some(item => item.text === allowed));
      }
    }

    restrictions();
    const { maintainMemoryCard, renderMemoryCard } = await import('../../../src/memory-card.js');
    const localConfigFile = path.join(stateDir, 'config.json');
    const localConfigBefore = fs.readFileSync(localConfigFile, 'utf8');
    try {
      const config = JSON.parse(localConfigBefore);
      config.pet.chat.remember = true;
      fs.writeFileSync(localConfigFile, JSON.stringify(config));
      const outbound = '刚看到' + withdrawn + '，想跟你说一句。';
      const ordinaryEcho = '顺着刚才的话再说一句，' + withdrawn + '。';
      const legacy = '之前没绑来源的普通主动提醒';
      const ordinary = '这条是主人自己的原话。';
      const capture = [];
      const historyPet = setup('purpose-saved-history', async function* (options) {
        capture.push(options);
        yield { type: 'text-delta', text: [outbound, ordinaryEcho][capture.length - 1] ?? '知道了。' };
      });
      const originalDelivery = await createPetPurposeService({ chat: historyPet }).run({ force: true });
      assert.equal(originalDelivery.delivered, true);
      const actualInbox = fs.readFileSync(paths.inbox, 'utf8').trim().split('\n');
      assert.ok(actualInbox.some(line => {
        const row = JSON.parse(line);
        return row.text === outbound && row.localOnly === true;
      }), '新主动话的通用记忆副本必须是本地专用');
      const unrelatedOwner = JSON.stringify({ at: Date.now() - 1000, platform: 'pet', kind: 'private',
        private: true, isOwner: true, text: '今天断开前记得关门。' });
      const { card } = maintainMemoryCard({ paths, fullPaths: paths, inboxLines: [unrelatedOwner, ...actualInbox] });
      assert.ok(card.records.some(row => row.text === outbound && row.localOnly === true));
      const archived = fs.readFileSync(paths.fullJsonl, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      assert.ok(archived.some(row => row.text === outbound && row.localOnly === true), '附带来源的主动话完整留在本地全量卡');
      assert.ok(card.records.every(row => !String(row.botReply || '').includes(withdrawn)),
        '本地副本不能并进无关主人的对话记录');
      assert.ok(renderMemoryCard(card, { platform: 'all' }).includes(withdrawn));
      for (const platform of ['qq', 'pet', 'bili']) assert.ok(!renderMemoryCard(card, { platform }).includes(withdrawn));

      await historyPet.proactive({ text: legacy });
      fs.writeFileSync(historyPet.purposeStateFile(), JSON.stringify({
        pending: [{ id:'p-retained', source:'memo', kind:'curiosity', need:'share', text:allowed, createdAt:now }],
      }));
      const ordinaryReply = await historyPet.chat({ text: ordinary, modality: 'voice', voiceProvider: 'deepseek' });
      assert.equal(ordinaryReply.ok, true);
      assert.ok(capture[1].messages[0].content[0].text.includes(outbound), '仍有授权时可以从桌宠历史延续主动话');
      assert.ok(!capture[1].system.includes(withdrawn), '本轮只从历史携带该来源');
      const spoken = historyPet.cloudVoiceMessage(ordinaryReply.reply.id);
      assert.equal(spoken?.text, ordinaryEcho);
      assert.equal(spoken.canSynthesize(), true);
      const historyFile = path.join(tmp, 'purpose-saved-history', 'pet', 'chat', 'history-fixture-purpose-sources.json');
      const persisted = JSON.parse(fs.readFileSync(historyFile, 'utf8')).messages;
      const saved = persisted.find(item => item.text === outbound);
      assert.equal(saved.proactive, true);
      assert.ok(saved.sourceRefs.includes('bili|' + source), '投影引用随真正收到的主动话一起保存');
      const ordinaryStored = persisted.find(item => item.id === ordinaryReply.reply.id);
      const afterReply = fs.readFileSync(paths.inbox, 'utf8').trim().split('\n');
      const ordinaryInbox = afterReply.find(line => JSON.parse(line).text === ordinaryEcho);
      const { card: withOrdinary } = maintainMemoryCard({ paths, fullPaths: paths, inboxLines: afterReply.slice(actualInbox.length) });
      withOrdinary.meta.restrictedSourceRefs = [...withOrdinary.meta.restrictedSourceRefs, source];
      fs.writeFileSync(paths.json, JSON.stringify(withOrdinary));
      const currentQuestion = '接一下刚才的话。';
      const continued = await historyPet.chat({ text: currentQuestion });
      assert.equal(continued.ok, true, continued.error);
      const current = capture[2].messages[0].content[0].text;
      assert.ok(!current.includes(withdrawn), '已撤回来源的主动话及普通复述均不会回到模型');
      for (const text of [legacy, ordinary, currentQuestion]) assert.ok(current.includes(text));
      assert.ok(!capture[2].system.includes(withdrawn), '通用记忆卡也不会带回复制的主动话');
      assert.ok(ordinaryStored.sourceRefs?.includes('bili|' + source), '普通复述保留实际可见的上游来源');
      assert.equal(JSON.parse(ordinaryInbox).localOnly, true, '受来源约束的普通回复只能写入本地卡副本');
      assert.ok(withOrdinary.records.some(row => row.text === ordinaryEcho && row.localOnly));
      assert.ok(withOrdinary.records.every(row => !String(row.botReply || '').includes(withdrawn)),
        '复述不能并进仍可见的主人记录');
      assert.ok(withOrdinary.records.some(row => row.text === ordinary && !row.localOnly), '主人原话仍独立存档');
      assert.equal(historyPet.cloudVoiceMessage(ordinaryReply.reply.id), undefined, '点播已撤回的复述不能开始云语音');
      assert.equal(spoken.canSynthesize(), false, '已取出的点播凭据也按最新规则核对');
      assert.ok(historyPet.history().messages.some(item => item.text === outbound && item.sourceRefs === undefined),
        '本地历史仍可查看原话，界面不暴露内部引用');
      assert.ok(historyPet.history().messages.some(item => item.text === ordinaryEcho && item.sourceRefs === undefined));
    } finally {
      fs.writeFileSync(localConfigFile, localConfigBefore);
    }

    restrictions();
    const ttsStarted = Promise.withResolvers();
    const ttsRelease = Promise.withResolvers();
    const previousFetch = globalThis.fetch;
    const previousKey = process.env.QWEN_API_KEY;
    const configFile = path.join(fakeRoot, 'config.json');
    const configBefore = fs.readFileSync(configFile, 'utf8');
    try {
      const config = JSON.parse(configBefore);
      config.purpose.petModality = 'voice';
      config.socialV2 = { ...config.socialV2, voice: { tts: { enabled: true } } };
      fs.writeFileSync(configFile, JSON.stringify(config));
      process.env.QWEN_API_KEY = 'fixture-key';
      globalThis.fetch = async (_url, options) => {
        assert.equal(options.method, 'POST');
        assert.ok(JSON.parse(options.body).input.text.includes(withdrawn));
        ttsStarted.resolve();
        await ttsRelease.promise;
        return new Response('{}', { status: 503 });
      };
      const voicePet = setup('purpose-voice', captureStreamFactory({ reply: '想说说' + withdrawn + '。' }).factory);
      const before = await voicePet.poll({ waitMs: 0 });
      const run = createPetPurposeService({ chat: voicePet }).run({ force: true });
      await Promise.race([ttsStarted.promise, run.then(result => assert.fail(JSON.stringify(result)))]);
      restrictions(source);
      ttsRelease.resolve();
      assert.equal((await run).reason, 'purpose-source-changed');
      assert.deepEqual(voicePet.history().messages, []);
      assert.ok((await voicePet.poll({ since: before.cursor, waitMs: 0 })).events.every(event => event.type !== 'proactive'),
        '合成中撤回后，不能用失败后的文字兜底发出过期内容');
    } finally {
      ttsRelease.resolve();
      globalThis.fetch = previousFetch;
      if (previousKey === undefined) delete process.env.QWEN_API_KEY;
      else process.env.QWEN_API_KEY = previousKey;
      fs.writeFileSync(configFile, configBefore);
    }
  }
  {
    const { createCharacter, switchCharacter } = await import('../../../src/character-persona.js');
    const { createInteractionOutcome } = await import('../../../src/interaction-outcome.js');
    const configFile = path.join(stateDir, 'config.json');
    const configBefore = fs.readFileSync(configFile, 'utf8');
    const setLearning = (remember) => fs.writeFileSync(configFile, JSON.stringify({
      memoryCard: { enabled: true }, pet: { chat: { enabled: true, remember } },
    }));
    createCharacter({ id:'fixture-receipts', name:'桌宠回执夹具', personaText:'# 桌宠回执夹具' });
    switchCharacter('fixture-receipts');
    const dir = path.join(stateDir, 'characters', 'fixture-receipts', 'pet');
    const file = path.join(dir, 'interaction-outcome.sqlite');
    const outcome = () => createInteractionOutcome({dir,channel:'pet'});
    const newPet = () => createPetChatService({ctx:mockCtx(captureStreamFactory({reply:'纸张已经登记。'}).factory),stateDir});
    const rows = key => outcome().events({key});
    const sentTimes = key => rows(key).filter(row => row.kind === 'sent').map(row => row.at).sort((a,b) => a-b);
    try {
      setLearning(true);
      fs.mkdirSync(file, { recursive:true });
      const first = newPet();
      const chat = await first.chat({text:'登记这张纸。'});
      assert.equal(chat.ok,true);
      setLearning(false);
      assert.equal((await first.proactive({text:'暂停记录期间的提醒。'})).ok,true);
      setLearning(true);
      const proactive = await first.proactive({text:'纸张登记完毕。'});
      assert.equal(proactive.ok,true);
      const lesson = first.recordStudyMessage(first.roleInfo(),'first-study','assistant','练习题已经确认。','text','session-recover');
      assert.equal(lesson.text,'练习题已经确认。');
      assert.equal(first.history(20).messages.filter(item => item.role === 'assistant').length,4);
      assert.deepEqual(sentTimes(),[], 'the history succeeded even though SQLite could not open');
      fs.renameSync(file, file + '.injected-fault');

      const resumed = newPet();
      assert.equal(resumed.history(20).messages.filter(item => item.role === 'assistant').length,4);
      assert.equal(fs.existsSync(file),false,'reading history does not update the interaction ledger');
      resumed.recordStudyMessage(resumed.roleInfo(),'study-followup','user','练习题有几问？','text','session-recover');
      assert.deepEqual(sentTimes('study'),[lesson.at], 'the study reply is recovered with its original time');
      assert.equal(rows('study').filter(row => row.kind === 'reaction').length,1);
      const next = await resumed.chat({text:'登记完毕之后怎么办？'});
      assert.equal(next.ok,true);
      assert.deepEqual(sentTimes('chat'),[chat.reply.at, proactive.message.at, next.reply.at].sort((a,b) => a-b));
      assert.equal(rows('chat').filter(row => row.kind === 'reaction').length,1);
      assert.equal(rows('chat').find(row=>row.kind==='sent' && row.turnId===chat.userMessage.id)?.at,chat.reply.at);
      assert.ok(resumed.history(20).messages.every(message => message.petReceipt === undefined));
      assert.equal(lesson.petReceipt,undefined);

      const again = newPet();
      again.recordStudyMessage(again.roleInfo(),'first-study','assistant','练习题已经确认。','text','session-recover');
      assert.deepEqual(sentTimes('study'),[lesson.at], 'replaying the durable receipt is idempotent');

      fs.renameSync(file, file + '.before-rebuild');
      again.recordStudyMessage(again.roleInfo(),'first-study','assistant','练习题已经确认。','text','session-recover');
      assert.deepEqual(sentTimes('study'),[lesson.at], 'a running host rechecks a replaced ledger');

      fs.renameSync(file, file + '.saved-rebuilt');
      fs.mkdirSync(file);
      assert.ok(newPet().recordStudyMessage(again.roleInfo(),'old-role-pending','assistant','切换前未完成记账。','text','pending-session'));
      fs.renameSync(file, file + '.second-fault');
      fs.renameSync(file + '.saved-rebuilt', file);
      switchCharacter('fixture-a');
      switchCharacter('fixture-receipts');
      const newEpoch = newPet();
      newEpoch.recordStudyMessage(newEpoch.roleInfo(),'after-switch','user','继续这一题。','text','pending-session');
      assert.deepEqual(sentTimes('study'),[lesson.at], 'an unrecorded reply from a previous role epoch stays out of new evidence');

      const realNow = Date.now;
      const fixed = realNow();
      try {
        Date.now = () => fixed;
        const reminders = await Promise.all([newEpoch.proactive({text:'同一毫秒的提醒。'}),newEpoch.proactive({text:'同一毫秒的提醒。'})]);
        assert.ok(reminders.every(result => result.ok));
        assert.notEqual(reminders[0].message.id,reminders[1].message.id);
        assert.deepEqual(sentTimes('chat'),[fixed,fixed], 'identical deliveries at the same instant keep both receipts');
      } finally { Date.now = realNow; }
    } finally {
      fs.writeFileSync(configFile,configBefore);
    }
  }
  {
    const { createCharacter, switchCharacter, readCurrentCharacter } = await import('../../../src/character-persona.js');
    const { appendMemoryInboxEvent, maintainMemoryCard, readInboxSince, resolveMemoryCardPaths } = await import('../lib/memory-engine.js');
    const { ownerGrowthCommand, growthBlock, stageObservations } = await import('../../../src/role-growth.js');
    const { growthEvidence } = await import('../../../src/memory-use.js');
    const { DatabaseSync } = await import('node:sqlite');
    const configFile = path.join(stateDir, 'config.json');
    const configBefore = fs.readFileSync(configFile, 'utf8');
    createCharacter({id:'fixture-pet-preference',name:'偏好夹具',personaText:'# 偏好夹具'});
    switchCharacter('fixture-pet-preference');
    const role = readCurrentCharacter();
    const paths = resolveMemoryCardPaths(path.join(role.dir, 'memory'));
    const { factory, calls } = captureStreamFactory({reply:'明白，你可以按自己现在的安排来。'});
    const service = createPetChatService({ctx:mockCtx(factory),stateDir});
    const now = Date.now;
    const olderAt = now() - 3 * 86400000;
    const recentAt = olderAt + 2 * 86400000;
    try {
      fs.writeFileSync(configFile, JSON.stringify({memoryCard:{enabled:true},pet:{chat:{enabled:true,remember:true}}}));
      assert.ok(appendMemoryInboxEvent(paths,{platform:'pet',conversationKey:'pet',kind:'private',isOwner:true,
        at:olderAt-1000,text:'我以前喜欢晨读。'}));
      Date.now = () => olderAt;
      const older = await service.chat({text:'我以前喜欢晨读。',allowScreenLook:false});
      Date.now = () => recentAt;
      const later = await service.chat({text:'我现在不喜欢晨读。',allowScreenLook:false});
      Date.now = now;
      assert.ok(older.ok && later.ok);

      const inbox = readInboxSince(paths, null);
      const original = inbox.lines.map(line=>JSON.parse(line));
      for (const turn of [older,later]) {
        assert.ok(original.some(event=>event.messageId===turn.userMessage.id && event.senderId==='local-client' &&
          Date.parse(event.at)===turn.userMessage.at), 'the persisted message proves the local speaker and original time');
        assert.ok(original.some(event=>event.messageId===turn.reply.id && event.replyToMessageId===turn.userMessage.id));
      }
      const result = maintainMemoryCard({paths,inboxLines:inbox.lines,inboxCursor:inbox.nextCursor,now:now()});
      const eventDir = path.join(paths.dir,'events');
      const archived = fs.readdirSync(eventDir).filter(name=>name.endsWith('.jsonl'))
        .flatMap(name=>fs.readFileSync(path.join(eventDir,name),'utf8').trim().split('\n').map(line=>JSON.parse(line)));
      assert.ok(archived.some(event=>event.id==='pet:pet:'+older.reply.id && event.replyToMessageId===older.userMessage.id));
      const refs = [older,later].map(turn=>'pet:'+turn.userMessage.id);
      const evidence = refs.map(ref=>result.card.records.find(row=>row.sourceId===ref));
      assert.ok(evidence.every(record=>record?.evidence?.senderId==='local-client'));
      assert.ok(evidence[0].botReply);
      assert.ok(result.card.records.some(row=>row.sourceId==='pet:'+later.reply.id && row.localOnly),
        'a reply carrying prior-history sources keeps its archival copy local');
      assert.ok(result.card.records.some(row=>row.text==='我以前喜欢晨读。' && !row.evidence.senderId && !row.botReply),
        'the same old text does not absorb the new confirmed source or its answer');
      stageObservations(paths, role, result.card.records);
      const database = new DatabaseSync(path.join(paths.dir,'role-growth.sqlite'),{readOnly:true});
      let proposal;
      try { [proposal] = database.prepare("SELECT id,text,refs FROM proposals WHERE scene='pet' AND scope='pet' AND status='pending'").all(); }
      finally { database.close(); }
      assert.ok(proposal);
      assert.deepEqual(JSON.parse(proposal.refs).sort(),[...refs].sort());
      let message = 1300;
      const command = (line) => ownerGrowthCommand({dir:paths.dir,role,owner:'7',sender:'7',key:'private:7',
        message:String(++message),command:'/growth '+line,resolveEvidence:(refs,scene)=>growthEvidence(paths,refs,scene)});
      const id = proposal.id;
      const pin = command('preview '+id).split(' ').at(-1);
      assert.match(command('approve '+id+' '+pin),/已批准/u);
      assert.match(command('apply '+id),/已应用/u);
      assert.equal(growthBlock(paths.dir,'private:7'),'');
      assert.equal(growthBlock(paths.dir,'bili'),'');
      await service.chat({text:'怎么安排早上？',allowScreenLook:false});
      assert.match(calls.at(-1).system,/主人在本场合[\s\S]*喜欢晨读[\s\S]*不喜欢晨读/u);

      const card = JSON.parse(fs.readFileSync(paths.json,'utf8'));
      card.meta.restrictedSourceRefs = [refs[0]];
      fs.writeFileSync(paths.json,JSON.stringify(card));
      assert.match(command('verify '+id),/inactive-evidence/u);
      await service.chat({text:'那先聊聊今天吧。',allowScreenLook:false});
      assert.doesNotMatch(calls.at(-1).system,/主人在本场合/u);
    } finally {
      Date.now = now;
      fs.writeFileSync(configFile, configBefore);
    }
  }
  {
    const { createCharacter, switchCharacter, readCurrentCharacter } = await import('../../../src/character-persona.js');
    const { maintainMemoryCard, readInboxSince, resolveMemoryCardPaths } = await import('../lib/memory-engine.js');
    const { fastVoiceReply } = await import('../lib/voice-input.js');
    const configFile = path.join(stateDir, 'config.json');
    const configBefore = fs.readFileSync(configFile, 'utf8');
    const fetchBefore = globalThis.fetch;
    const release = Promise.withResolvers();
    const started = Promise.withResolvers();
    const slowRelease = Promise.withResolvers();
    const slowStarted = Promise.withResolvers();
    const original = '蓝色书夹暂时放在第二格。';
    const reply = '先把蓝纹那只留在原格。';
    const derived = '下次还是按这次的格位去取。';
    const retained = '今天的小提醒是先开窗。';
    const question = '请说一句独立的新话。';
    const calls = [];
    const service = createPetChatService({stateDir,ctx:mockCtx(async function* (options) {
      calls.push(options);
      yield {type:'text-delta',text:calls.length===1 ? reply : derived};
    })});
    createCharacter({id:'fixture-pet-recent-sources',name:'桌宠来源夹具',personaText:'# 桌宠来源夹具'});
    switchCharacter('fixture-pet-recent-sources');
    const paths = resolveMemoryCardPaths(path.join(readCurrentCharacter().dir,'memory'));
    try {
      fs.writeFileSync(configFile,JSON.stringify({memoryCard:{enabled:true},pet:{chat:{enabled:true,remember:true}}}));
      const first = await service.chat({text:original,modality:'voice',voiceProvider:'deepseek',allowScreenLook:false});
      assert.equal(first.ok,true);
      const linked = await service.chat({text:'顺着刚才那一句再说一下。',modality:'voice',voiceProvider:'deepseek',allowScreenLook:false});
      assert.equal(linked.ok,true);
      assert.ok(calls[1].messages[0].content[0].text.includes(original));
      const firstSpeech = service.cloudVoiceMessage(first.reply.id);
      const linkedSpeech = service.cloudVoiceMessage(linked.reply.id);
      assert.equal(firstSpeech?.text,reply);
      assert.equal(linkedSpeech?.text,derived);
      assert.ok((await service.proactive({text:retained})).ok);
      const inbox = readInboxSince(paths,null);
      maintainMemoryCard({paths,inboxLines:inbox.lines,inboxCursor:inbox.nextCursor});

      const slow = createPetChatService({stateDir,ctx:mockCtx(async function* (options) {
        assert.ok(options.messages[0].content[0].text.includes(original));
        slowStarted.resolve();
        await slowRelease.promise;
        yield {type:'text-delta',text:'这条生成中的答复须待来源复核。'};
      })});
      const slowTurn = slow.chat({text:'有依据才能继续。',allowScreenLook:false});
      await Promise.race([slowStarted.promise,slowTurn.then(result=>assert.fail(JSON.stringify(result)))]);

      const submitted = [];
      globalThis.fetch = async (url, options) => {
        assert.equal(url,'https://api.deepseek.com/chat/completions');
        submitted.push(JSON.parse(options.body));
        return Response.json({choices:[{message:{content:'明白，这次从新话题说起。'}}]});
      };
      const fast = service.chat({text:question,modality:'voice',voiceProvider:'deepseek',allowScreenLook:false,
        voiceComplete:args=>fastVoiceReply(args,async()=>{ started.resolve(); return release.promise; },AbortSignal.timeout(5000))});
      await Promise.race([started.promise,fast.then(result=>assert.fail(JSON.stringify(result)))]);
      const card = JSON.parse(fs.readFileSync(paths.json,'utf8'));
      card.meta.restrictedSourceRefs = ['pet:pet:'+first.userMessage.id];
      fs.writeFileSync(paths.json,JSON.stringify(card));
      release.resolve('fixture-token');
      slowRelease.resolve();
      assert.equal((await slowTurn).code,'purpose-source-changed');
      assert.ok(!slow.history(40).messages.some(message=>message.text==='这条生成中的答复须待来源复核。'));
      const fresh = await fast;
      assert.equal(fresh.ok,true,JSON.stringify(fresh));
      assert.equal(submitted.length,1);
      const request = submitted[0].messages.map(item=>item.content).join('\n');
      for (const text of [original,reply,derived]) assert.ok(!request.includes(text),'a restricted line or known reply entered the voice request');
      for (const text of [retained,question]) assert.ok(request.includes(text),'an independent line was lost');
      assert.equal(service.cloudVoiceMessage(first.reply.id),undefined);
      assert.equal(service.cloudVoiceMessage(linked.reply.id),undefined);
      assert.equal(firstSpeech.canSynthesize(),false);
      assert.equal(linkedSpeech.canSynthesize(),false);

      assert.equal((await service.chat({text:'换一个话题。',allowScreenLook:false})).ok,true);
      const last = calls.at(-1).system+'\n'+calls.at(-1).messages[0].content[0].text;
      for (const text of [original,reply,derived]) assert.ok(!last.includes(text),'ordinary model request restored an excluded source');
      assert.ok(last.includes(retained));
      assert.ok(service.history(40).messages.some(message=>message.text===original));
    } finally {
      release.resolve('fixture-token');
      slowRelease.resolve();
      globalThis.fetch = fetchBefore;
      fs.writeFileSync(configFile,configBefore);
    }
  }
  {
    const { activeMemoryPaths, createCharacter, switchCharacter } = await import('../../../src/character-persona.js');
    const { addMemoryRecord, createEmptyCard, saveMemoryCardOutputs, saveMemoryNarrative } = await import('../lib/memory-engine.js');
    const configFile = path.join(stateDir, 'config.json');
    const configBefore = fs.readFileSync(configFile, 'utf8');
    const now = Date.now();
    const original = '记忆卡里的分支标签是风信子十七。';
    const echo = '之后用那枚花名数字标签找回来。';
    const independent = '今天下午先去开窗。';
    const sourceId = 'qq:group:20001:971';
    const calls = [];
    createCharacter({ id: 'fixture-pet-card-sources', name: '卡片来源夹具', personaText: '# 卡片来源夹具' });
    switchCharacter('fixture-pet-card-sources');
    const paths = activeMemoryPaths();
    const card = createEmptyCard(now);
    const record = addMemoryRecord(card, { source: 'qq-group', scope: 'shared', platform: 'qq',
      conversationKey: 'group:20001', sourceId, text: original, createdAt: now, pinned: true }, {}, now).record;
    saveMemoryCardOutputs(paths, card, {}, now);
    try {
      fs.writeFileSync(configFile, JSON.stringify({ memoryCard: { enabled: true }, pet: { chat: { enabled: true, remember: false } } }));
      const service = createPetChatService({ stateDir, ctx: mockCtx(async function* (options) {
        calls.push(options);
        yield { type: 'text-delta', text: calls.length === 1 ? echo : '我们聊点新的。' };
      }) });
      const first = await service.chat({ text: '后来要怎么找？', modality: 'voice', voiceProvider: 'deepseek', allowScreenLook: false });
      assert.equal(first.ok, true, JSON.stringify(first));
      assert.ok(calls[0].system.includes(original));
      assert.ok(!calls[0].messages[0].content[0].text.includes(original), 'the card alone supplied the material');
      const originalSpeech = service.cloudVoiceMessage(first.reply.id);
      assert.equal(originalSpeech?.text, echo);
      assert.equal((await service.proactive({ text: independent })).ok, true);

      card.meta.restrictedSourceRefs = [record.id];
      fs.writeFileSync(paths.json, JSON.stringify(card));
      const next = await service.chat({ text: '说件新事。', allowScreenLook: false });
      assert.equal(next.ok, true, JSON.stringify(next));
      const context = calls.at(-1).messages[0].content[0].text;
      assert.ok(!calls.at(-1).system.includes(original));
      assert.ok(!context.includes(echo), 'a reply that used the card resurfaced after its source was restricted');
      assert.ok(context.includes(independent));
      assert.equal(service.cloudVoiceMessage(first.reply.id), undefined);
      assert.equal(originalSpeech.canSynthesize(), false);
      assert.ok(service.history(40).messages.some(message => message.text === echo));

      const other = '今天还记得图书馆的新开放时间。';
      addMemoryRecord(card, { source: 'qq-group', scope: 'shared', platform: 'qq',
        sourceId: 'qq:group:20001:972', text: other, createdAt: now, pinned: true }, {}, now);
      saveMemoryCardOutputs(paths, card, {}, now);
      const longCovers = Array.from({ length: 257 }, (_, i) => 'mem_archived_' + i);
      assert.ok(saveMemoryNarrative(paths.dir, { episodes: [{
        id: 'ep-heavy', date: '2026-11-29', text: '这段概要依赖过多旧来源。',
        covers: longCovers, inputRefs: longCovers,
      }] }));
      let fastPrompt;
      const fast = await service.chat({ text: '换个话题好吗？', modality: 'voice', voiceProvider: 'deepseek',
        allowScreenLook: false, voiceComplete: async ({ promptForSubmit }) => {
          fastPrompt = promptForSubmit();
          return { text: '那就换一个。' };
        } });
      assert.equal(fast.ok, true, JSON.stringify(fast));
      assert.ok(fastPrompt.system.includes(other), 'a large narrative should not suppress the independent card records');
      assert.ok(!fastPrompt.system.includes('这段概要依赖过多旧来源'));
      assert.ok(!fastPrompt.user.includes(echo) && fastPrompt.user.includes(independent));
    } finally {
      fs.writeFileSync(configFile, configBefore);
    }
  }
  {
    const { activeMemoryPaths, createCharacter, switchCharacter } = await import('../../../src/character-persona.js');
    const { createEmptyCard, saveMemoryCardOutputs, saveMemoryNarrative } = await import('../lib/memory-engine.js');
    const { projectPurposeState } = await import('../../../src/purpose-engine.js');
    const localConfig = path.join(stateDir, 'config.json');
    const localBefore = fs.readFileSync(localConfig, 'utf8');
    const bridgeConfig = path.join(fakeRoot, 'config.json');
    const bridgeBefore = fs.readFileSync(bridgeConfig, 'utf8');
    const source = 'mem_archived_blue_envelope';
    const material = '关于天蓝色邮封的旧回忆。';
    const answer = '要不要把那只蓝信封也带上？';
    const safeIntent = '一起看看今天的云。';
    const originalFetch = globalThis.fetch;
    const originalKey = process.env.QWEN_API_KEY;
    const originalRandom = Math.random;
    try {
      Math.random = () => 0.25;
      fs.writeFileSync(localConfig, JSON.stringify({ memoryCard: { enabled: true }, pet: { chat: { enabled: true, remember: false } } }));
      const config = JSON.parse(bridgeBefore);
      config.socialV2 = { ...config.socialV2, voice: { tts: { enabled: true } } };
      process.env.QWEN_API_KEY = 'fixture-key';

      for (const phase of ['generation', 'retry', 'tts', 'delivered']) {
        config.purpose = { ...config.purpose, carrier: 'pet', petModality: phase === 'tts' ? 'voice' : 'text' };
        fs.writeFileSync(bridgeConfig, JSON.stringify(config));
        const id = 'fixture-purpose-card-' + phase;
        createCharacter({ id, name: '主动卡片夹具', personaText: '# 主动卡片夹具' });
        switchCharacter(id);
        const paths = activeMemoryPaths();
        const now = Date.now();
        const card = createEmptyCard(now);
        saveMemoryCardOutputs(paths, card, {}, now);
        assert.ok(saveMemoryNarrative(paths.dir, { episodes: [{
          id: 'ep-blue-envelope', date: '2026-11-28', text: material, covers: [source], inputRefs: [source],
        }] }));

        const calls = [];
        const started = Promise.withResolvers();
        const resume = Promise.withResolvers();
        const ttsStarted = Promise.withResolvers();
        const ttsResume = Promise.withResolvers();
        globalThis.fetch = async (_url, options) => {
          assert.equal(phase, 'tts');
          assert.ok(JSON.parse(options.body).input.text.includes(answer));
          ttsStarted.resolve();
          await ttsResume.promise;
          return new Response('{}', { status: 503 });
        };
        const pet = createPetChatService({ stateDir, ctx: mockCtx(async function* (options) {
          calls.push(options);
          if (calls.length === 1) {
            started.resolve();
            if (phase === 'generation' || phase === 'retry') await resume.promise;
            if (phase === 'retry') {
              yield { type: 'finish', reason: { kind: 'error', failure: { message: '换一个思考档' } } };
              return;
            }
          }
          yield { type: 'text-delta', text: calls.length === 1 ? answer : '就看看云吧。' };
        }) });
        pet.notePresence('pet');
        const purposeFile = pet.purposeStateFile();
        fs.mkdirSync(path.dirname(purposeFile), { recursive: true });
        fs.writeFileSync(purposeFile, JSON.stringify({ pending: [
          { id: 'p-card-control', kind: 'curiosity', need: 'share', text: safeIntent, createdAt: now },
        ] }));
        const revoke = () => {
          card.meta.restrictedSourceRefs = [source];
          fs.writeFileSync(paths.json, JSON.stringify(card));
        };

        const purpose = createPetPurposeService({ chat: pet });
        const before = await pet.poll({ waitMs: 0 });
        const run = purpose.run({ force: true });
        await Promise.race([started.promise, run.then(result => assert.fail(JSON.stringify(result)))]);
        try {
          assert.ok(calls[0].system.includes(material), 'the narrative was present in the actual system prompt');
          assert.ok(!calls[0].messages[0].content[0].text.includes(material), 'the planned purpose did not supply the narrative');
          if (phase === 'tts') {
            await Promise.race([ttsStarted.promise, run.then(result => assert.fail(JSON.stringify(result)))]);
          }
          if (phase !== 'delivered') revoke();
        } finally {
          resume.resolve();
          ttsResume.resolve();
        }

        const result = await run;
        const events = (await pet.poll({ since: before.cursor, waitMs: 0 })).events;
        const latestPurpose = JSON.parse(fs.readFileSync(purposeFile, 'utf8')).history.at(-1);
        assert.equal(latestPurpose.carrier, 'pet');
        assert.equal(latestPurpose.origin, 'manual');
        if (phase === 'generation' || phase === 'tts') {
          assert.equal(result.reason, 'purpose-source-changed', 'an in-flight reply based on the restricted card reached delivery');
          assert.deepEqual(pet.history().messages, []);
          assert.ok(events.every(event => event.type !== 'proactive'));
          assert.equal(JSON.parse(fs.readFileSync(purposeFile, 'utf8')).lastOutcome, 'interrupted');
        } else if (phase === 'retry') {
          assert.equal(result.delivered, true, JSON.stringify(result));
          assert.equal(calls.length, 2);
          assert.ok(!calls[1].system.includes(material));
          assert.equal(result.message.text, '就看看云吧。');
        } else {
          assert.equal(result.delivered, true);
          revoke();
          const stored = JSON.parse(fs.readFileSync(purposeFile, 'utf8'));
          const projected = projectPurposeState(stored, pet.purposeSourceAccess());
          assert.equal(projected.lastText, '', 'the next purpose projection must not get the derived answer');
          assert.ok(projected.lastPurpose.includes(safeIntent), 'the selected intent has independent evidence');
          assert.ok(pet.history().messages.some(message => message.text === answer));
          assert.equal((await pet.chat({ text: '还是先说说别的事。', allowScreenLook: false })).ok, true);
          assert.ok(!calls.at(-1).messages[0].content[0].text.includes(answer));
        }
      }
    } finally {
      if (originalKey === undefined) delete process.env.QWEN_API_KEY;
      else process.env.QWEN_API_KEY = originalKey;
      globalThis.fetch = originalFetch;
      Math.random = originalRandom;
      fs.writeFileSync(localConfig, localBefore);
      fs.writeFileSync(bridgeConfig, bridgeBefore);
    }
  }
  {
    const { activeMemoryPaths, createCharacter, switchCharacter } = await import('../../../src/character-persona.js');
    const { addMemoryRecord, createEmptyCard, readMemoryNarrative, saveMemoryCardOutputs, saveMemoryNarrative } =
      await import('../lib/memory-engine.js');
    const { forgetNarrativeEpisode } = await import('../lib/memory-card.js');
    const localConfig = path.join(stateDir, 'config.json');
    const localBefore = fs.readFileSync(localConfig, 'utf8');
    const now = Date.now();
    const sourceText = '今年换成了木头柄的长伞。';
    const summary = '后来把木柄长伞当成了那天回家的暗号。';
    const reply = '那就把它当成我们回家的暗号吧。';
    const otherSummary = '在旧纸地图背面另外画过车站的小路。';
    const calls = [];
    let nextReply = '好啊。';
    createCharacter({ id: 'fixture-pet-narrative-removal', name: '叙事删除夹具', personaText: '# 叙事删除夹具' });
    switchCharacter('fixture-pet-narrative-removal');
    const paths = activeMemoryPaths();
    const card = createEmptyCard(now);
    const record = addMemoryRecord(card, { source: 'qq-group', scope: 'shared', platform: 'qq',
      sourceId: 'qq:group:20001:901', createdAt: now, pinned: true, text: sourceText }, {}, now).record;
    saveMemoryCardOutputs(paths, card, {}, now);
    const episode = { id: 'ep-same-cover', date: '2026-11-28', text: summary,
      covers: [record.id], inputRefs: [record.id, record.sourceId], at: now };
    assert.ok(saveMemoryNarrative(paths.dir, { episodes: [episode] }));
    try {
      fs.writeFileSync(localConfig, JSON.stringify({ memoryCard: { enabled: true }, pet: { chat: { enabled: true, remember: false } } }));
      const pet = createPetChatService({ stateDir, ctx: mockCtx(async function* (options) {
        calls.push(options);
        yield { type: 'text-delta', text: calls.length === 1 ? reply : nextReply };
      }) });
      const first = await pet.chat({ text: '你想说什么？', modality: 'voice', voiceProvider: 'deepseek', allowScreenLook: false });
      assert.equal(first.ok, true);
      assert.ok(calls[0].system.includes(summary));
      assert.ok(!calls[0].system.includes(sourceText));
      const speech = pet.cloudVoiceMessage(first.reply.id);
      assert.equal(speech?.text, reply);

      const narrative = readMemoryNarrative(paths.dir);
      assert.ok(saveMemoryNarrative(paths.dir, { ...narrative, episodes: [...narrative.episodes,
        { id: 'ep-unrelated', date: '2026-11-28', text: otherSummary, covers: ['mem_unrelated'], inputRefs: ['mem_unrelated'] }] }));
      assert.equal(speech.canSynthesize(), true, 'appending an unrelated episode must preserve the revision');
      assert.equal((await forgetNarrativeEpisode(episode.id)).ok, true);
      assert.equal(speech.canSynthesize(), false, 'a held speech ticket still allows a deleted narrative');
      assert.equal(pet.cloudVoiceMessage(first.reply.id), undefined);
      assert.equal((await pet.chat({ text: '我们先谈另一件事。', allowScreenLook: false })).ok, true);
      assert.ok(calls.at(-1).system.includes(sourceText));
      assert.ok(calls.at(-1).system.includes(otherSummary));
      assert.ok(!calls.at(-1).system.includes(summary));
      assert.ok(!calls.at(-1).messages[0].content[0].text.includes(reply));
      assert.ok(pet.history().messages.some(message => message.text === reply));

      const replacement = '用新伞记下那阵雨。';
      assert.ok(saveMemoryNarrative(paths.dir, { episodes: [{ ...episode, text: replacement, at: now + 1 }] }));
      assert.equal((await pet.chat({ text: '今天是不是下雨？', allowScreenLook: false })).ok, true);
      assert.ok(calls.at(-1).system.includes(replacement), 'recompaction may use the still-authorized source');
      assert.ok(!calls.at(-1).messages[0].content[0].text.includes(reply));
      assert.equal(speech.canSynthesize(), false, 'reusing a coverage ID must not revive a deleted revision');

      const borrowed = 'qq:group:20001:902';
      const shorthand = '那把伞上据说还系着一根蓝绳。';
      nextReply = '认一下伞上的蓝绳就知道了。';
      assert.ok(saveMemoryNarrative(paths.dir, { episodes: [{
        ...episode, text: shorthand, at: now + 2, inputRefs: [record.id, record.sourceId, 'mem_archived_ribbon', borrowed],
      }] }));
      const basedOnBatch = await pet.chat({ text: '你记得哪一把伞吗？', modality: 'voice',
        voiceProvider: 'deepseek', allowScreenLook: false });
      assert.equal(basedOnBatch.ok, true);
      assert.ok(calls.at(-1).system.includes(shorthand));
      const publicSpeech = pet.cloudVoiceMessage(basedOnBatch.reply.id);
      assert.equal(publicSpeech?.text, nextReply);
      card.meta.restrictedSourceRefs = [borrowed];
      fs.writeFileSync(paths.json, JSON.stringify(card));
      assert.equal(publicSpeech.canSynthesize(), false, 'the other input was outside covers and still governs generated speech');
      assert.equal((await pet.chat({ text: '还是先说别的事吧。', allowScreenLook: false })).ok, true);
      assert.ok(calls.at(-1).system.includes(sourceText));
      assert.ok(!calls.at(-1).system.includes(shorthand));
      assert.ok(!calls.at(-1).messages[0].content[0].text.includes(nextReply));
    } finally {
      fs.writeFileSync(localConfig, localBefore);
    }
  }
  {
    const { projectPetRecentContext } = await import('../lib/pet-recent-context.js');
    const refs = Array.from({length:256}, (_item, index)=>'pet|pet:u-00000000-0000-4000-8000-'+String(index).padStart(12,'0'));
    const older = {role:'assistant',text:'很早的长链复述',sourceRefs:refs};
    const id = 'u-00000000-0000-4000-8000-000000001000';
    const fresh = {id,role:'user',text:'真正的最新来信',memorySourceId:'pet:'+id};
    const view = projectPetRecentContext([older,fresh],{limit:20,access:{available:true,refs:new Set()},baseRefs:[]});
    assert.deepEqual(view.messages,[fresh]);
    assert.deepEqual(view.sourceRefs,['pet|pet:'+id]);
  }
  console.log('pet-chat tests OK');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
