import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { dshAsarPath, readAsarHeader } from './dsh-modules.mjs';
import { isQqNativePrequeue, markQqNativePrequeue } from '../src/qq-native-prequeue-receipts.js';
import { createQqNativePrequeueOutbox, qqNativePrequeueUrl, submitQqNativePrequeue } from '../src/qq-native-prequeue-dispatch.js';
import { isAuthenticatedQqWake, qqWakeId, stripWakeSeal } from '../src/qq-wake-checkpoint.js';
import { qqGrowthPersonaFingerprint } from '../src/qq-growth-wake.js';
import { isQqWithdrawnModelRequest } from '../src/qq-wake-packets.js';
import { selectExpressionTrial } from '../src/role-growth.js';

const archive = dshAsarPath();
const hostUrl = 'http://127.0.0.1:48100';
const scene = 'group:456';
const inputLine = '隔离测试：麻烦把刚才说的那句找回来。';
const replyLine = '隔离测试的唯一发送。';
const selection = { provider: 'deepseek-official', model: 'deepseek-flash' };
const authCookie = 'fixture-authenticated-local-owner';

async function installed(t) {
  // Load the installed modules directly. The network, model and app are absent.
  const baseUrl = pathToFileURL(archive).href + '/';
  const { json, dataStart } = readAsarHeader(archive);
  const fd = fs.openSync(archive, 'r');
  function member(relative) {
    const entry = relative.split('/').reduce((node, part) => node?.files?.[decodeURIComponent(part)], json);
    assert.ok(entry?.offset !== undefined, `Missing packed member ${relative}`);
    const bytes = Buffer.alloc(entry.size);
    assert.equal(fs.readSync(fd, bytes, 0, bytes.length, dataStart + Number(entry.offset)), bytes.length);
    return bytes.toString('utf8');
  }
  function packageEntry(specifier) {
    const parts = specifier.split('/');
    const count = specifier.startsWith('@') ? 2 : 1;
    const dir = 'dsh/node_modules/' + parts.slice(0, count).join('/');
    const subpath = parts.slice(count).join('/');
    const { exports, module, main } = JSON.parse(member(dir + '/package.json'));
    const exported = typeof exports === 'string' && !subpath ? exports : exports?.[subpath ? './' + subpath : '.'];
    const pick = value => typeof value === 'string' ? value : value && (pick(value.node) ?? pick(value.import) ?? pick(value.default));
    const entry = pick(exported) ?? (!subpath ? module ?? main ?? './index.js' : undefined);
    assert.equal(typeof entry, 'string', `Missing installed ESM export for ${specifier}`);
    return baseUrl + dir + '/' + entry.replace(/^\.\//u, '');
  }
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier.startsWith(baseUrl)) return { shortCircuit: true, url: specifier };
      if (context.parentURL?.startsWith(baseUrl)) {
        if (specifier.startsWith('.')) return { shortCircuit: true, url: new URL(specifier, context.parentURL).href };
        if (!specifier.includes(':') && !specifier.startsWith('/')) return { shortCircuit: true, url: packageEntry(specifier) };
      }
      return next(specifier, context);
    },
    load(url, context, next) {
      if (!url.startsWith(baseUrl)) return next(url, context);
      const source = member(url.slice(baseUrl.length));
      return { shortCircuit: true, format: url.endsWith('.json') ? 'json' : 'module',
        source: url.endsWith('.ts') ? stripTypeScriptTypes(source, { mode: 'transform' }) : source };
    },
  });
  t.after(() => { hooks.deregister(); fs.closeSync(fd); });
  const modules = await Promise.all([
    ...['cordis', 'dsh-agent', 'dsh-llm', 'dsh-scope', 'dsh-session', 'dsh-system-prompt', 'dsh-tools', 'dsh-tool-executor-native']
      .map(name => import(packageEntry('@deepseek-ai/' + name))),
    ...['dsh-mcp-client/src/tools.ts', 'dsh-agent-loop/src/agent.ts', 'dsh-agent-loop/src/inbox.ts', 'dsh-api-session-controller/lib/types/commands.js']
      .map(file => import(baseUrl + 'dsh/node_modules/@deepseek-ai/' + file)),
  ]);
  return Object.assign({ hostVersion: JSON.parse(member('package.json')).version }, ...modules);
}

async function fixture(t, { cold = false, hostAvailable = true, realDriver = false, expressionResult } = {}) {
  const runtime = await installed(t);
  const { handleQqNativePrequeue, QQ_NATIVE_PREQUEUE_PATH } = await import('../plugins/surfcore/lib/qq-native-prequeue.js');
  const { apply: configureRoute } = await import('../plugins/surfcore/lib/qq-model-route.js');
  const h = await bridgeHarness({ character: { id: 'prequeue-fixture', epoch: 1, persona: '# 模拟角色' },
    config: { dsh: { qqEngine: 'deepseek' }, ...(expressionResult && {
      socialV2: { interactionLearning: { enabled:true, expressionTrials:true } },
    }) }, globals: { markQqNativePrequeue, createQqNativePrequeueOutbox,
      qqNativePrequeueUrl, submitQqNativePrequeue, isAuthenticatedQqWake, stripWakeSeal } });
  t.after(() => h.close());
  h.setMode('reserved2');
  const sessionId = await h.ensureSession(scene);
  const token = h.getSocialV2State(scene).agentToken;
  const stateDir = path.join(h.temp, 'state');
  const expressionReceiptFile = path.join(stateDir,'qq-growth-projections',createHash('sha256').update(scene).digest('hex') + '.json');
  const ctx = new runtime.Context();
  new runtime.SystemPrompt(ctx, {});
  new runtime.ToolsService(ctx);
  ctx.tools.setExecutor(new runtime.NativeToolExecutor(ctx));
  const sessions = new runtime.SessionStore(ctx);
  const session = sessions.create(runtime.SessionId(sessionId));
  const snapshots = () => session.snapshotEvents(runtime.SessionLogOffset(0));
  const inbound = () => snapshots().filter(event => event.type === 'agent/inbox/spliced').flatMap(event => event.data.inserted);
  const abort = new AbortController();
  const attempts = [], attribution = [], legacyCalls = [], toolCalls = [], modelRequests = [], claims = [];
  let agent, commands, coldResumes = 0;
  let registered = new Map();
  let transportPlan = [];
  let preset = 'qq-chat-v2';
  let wakeSeq;
  let wakeMessageId;
  let beforeQueue;
  async function* stream(request) {
    modelRequests.push(request);
    if (modelRequests.length === 1) {
      const block = {type:'tool-call',id:'fixture-send',name:'mcp__snowluma__qq_send_message',
        arguments:JSON.stringify({key:scene,messages:replyLine,...(expressionResult && {replyToMessageId:wakeMessageId})})};
      yield {type:'block-start',index:0,blockType:block.type};
      yield {type:'tool-call-delta',index:0,id:block.id,name:block.name,argumentsDelta:block.arguments};
      yield {type:'block-end',index:0,block};
      yield {type:'finish',reason:{kind:'tool-calls'}};
    } else {
      yield {type:'finish',reason:{kind:'stop'}};
    }
  }
  let wakeDriver;
  if (realDriver) {
    const { createQqParkedWakeDriver } = await import('../plugins/surfcore/lib/qq-native-prequeue-wake-driver.js');
    wakeDriver = createQqParkedWakeDriver({readHostVersion:()=>runtime.hostVersion});
    ctx.provide('agents',{get:id=>id===sessionId ? agent : undefined,withInitiator:(_agent,work)=>Promise.resolve().then(work)});
    ctx.provide('agentLoop',{config:{maxParallelToolCalls:{get:()=>1}}});
    if (expressionResult) {
      // Let the installed LLM service assemble and traverse its real stream
      // waterfall. Only the external adapter is a synthetic implementation.
      const llm = new runtime.LlmRuntime(ctx);
      const release = llm.registerAdapter([selection.provider], new class extends runtime.LlmAdapter {
        async resolveModel(provider, model) {
          return {...await super.resolveModel(provider, model),reasoning:{efforts:[{id:'low',name:'Low'}],defaultEffort:'low'}};
        }
        stream(request) { return stream(request); }
      }());
      t.after(release);
    } else {
      ctx.provide('llm',{ async prepareCall(config) { return {config,stream}; } });
    }
    ctx.on('agent/inbox/claimed',({message})=>claims.push(message));
  }
  configureRoute(ctx, { configFile: path.join(h.temp, 'config.json'), stateDir, readRole: () => h.character, wakeDriver });

  const nativeNames = ['qq_send_message', 'qq_get_recent_messages', 'qq_get_unread_messages', 'qq_close_conversation',
    'qq_reply', 'qq_get_message_images', 'qq_mark_read', 'qq_set_wake_config'];
  async function installTools() {
    registered = await runtime.syncTools({
      getServerCapabilities: () => ({ tools: {} }),
      listTools: async () => ({ tools: nativeNames.map(name => ({ name, description: name,
        inputSchema: { type: 'object', properties: { key: { type: 'string' }, token: { type: 'string' },
          ...(name==='qq_send_message' ? {messages:{type:'string'},...(expressionResult && {replyToMessageId:{type:'string'}})} : {}) },
        required: ['key', 'token'] } })) }),
      async callTool(call) {
        toolCalls.push(call);
        if (expressionResult && call.name === 'qq_send_message') {
          assert.equal(fs.existsSync(expressionReceiptFile),false,'evidence cannot exist before the gateway result');
        }
        const text = expressionResult && call.name === 'qq_send_message' ? JSON.stringify(expressionResult) : '隔离查记录结果';
        return { content: [{ type:'text',text }] };
      },
    }, ctx, { serverName: 'snowluma', toolCallTimeoutMs: 1000, signal: abort.signal }, registered);
  }
  if (hostAvailable) await installTools();

  function fold(definition) {
    let cursor, state;
    return () => {
      if (cursor !== session.seq) {
        cursor = session.seq;
        state = snapshots().reduce((value,event)=>definition.apply(value,event),definition.init());
      }
      return state;
    };
  }

  function createAgent() {
    if (realDriver) {
      const candidate = new runtime.ReactLoopAgent(ctx, sessionId, selection, session, {
        inbox:fold(runtime.inboxProjectionDefinition),modelSelection:fold(runtime.modelSelectionProjectionDefinition),
      },0,abort.signal);
      t.after(()=>candidate.scope.dispose());
      ctx.emit('agent/created',{agent:candidate});
      return candidate;
    }
    let model = selection;
    const candidate = { id: sessionId, session, model: { current: () => model, select: value => { model = value; } } };
    const scoped = runtime.createScope(ctx, candidate);
    candidate.ctx = scoped.ctx;
    t.after(() => scoped.dispose());
    const dispatch = { emit: (event, payload) => ctx.emit(event, { agent: candidate, ...payload }) };
    candidate.inbox = new runtime.ReactLoopInbox(fold(runtime.inboxProjectionDefinition), session, dispatch);
    candidate.followup = message => candidate.inbox.append('next-turn', message);
    candidate.send = (message, target, wake) => {
      assert.equal(wake, false, 'A parked message must not wake the fake driver');
      candidate.inbox.append(target, message);
    };
    ctx.emit('agent/created', { agent: candidate });
    return candidate;
  }
  if (!cold) agent = createAgent();

  const agentController = {
    async resolveAgent(id) {
      assert.equal(id, sessionId);
      if (!agent) { coldResumes++; agent = createAgent(); }
      return { agent };
    },
  };
  function newCommands() {
    // The installed controller uses its own persisted request-ID lookup and
    // message construction. Only attachments and driver wakeup are substituted.
    return new runtime.SessionCommandController({ agents: { get: () => agent },
      fileUploads: { resolve: () => undefined, bindPrompt: () => ({ commit() {}, [Symbol.dispose]() {} }) },
      attachments: { admitPromptContent: async content => { beforeQueue?.(); return content; } } }, agentController, h.temp);
  }
  commands = newCommands();
  const service = {
    resolveAgent: agentController.resolveAgent,
    async prompt(input, signal) {
      signal?.throwIfAborted();
      return commands.prompt(input, { kind: 'user', rpcId: input.requestId });
    },
  };
  const endpointCtx = { tools: ctx.tools, get(name) {
    return { sessionController: service, agents: { get: () => agent },
      agentPresets: { composedPreset: () => preset },
      connection: { requestRejection: request => request.headers.cookie === authCookie ? undefined : 401 } }[name];
  } };

  async function exchange(body, { authenticated = true, from = '127.0.0.1', method = 'POST' } = {}) {
    const payload = typeof body === 'string' ? body : JSON.stringify(body);
    const request = Readable.from([Buffer.from(payload)]);
    Object.assign(request, { method, url: QQ_NATIVE_PREQUEUE_PATH, socket: { remoteAddress: from }, headers: {
      host: new URL(hostUrl).host, origin: hostUrl, 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)),
      ...(authenticated ? {cookie: authCookie} : {}),
    } });
    const responseHeaders = new Headers();
    let response;
    const res = {
      statusCode: 200,
      setHeader: (name, value) => responseHeaders.set(name, value),
      writeHead(status, headers) { this.statusCode = status; for (const [name,value] of Object.entries(headers ?? {})) responseHeaders.set(name,value); },
      end(payload) { response = new Response(payload, { status: this.statusCode, headers: responseHeaders }); },
    };
    await handleQqNativePrequeue(endpointCtx, request, res, { stateDir, signal: abort.signal });
    return response;
  }
  h.api.sessions.prompt = async request => { legacyCalls.push(structuredClone(request)); return { result: { ok: true, value: { accepted: true } } }; };
  h.api.resolveBase = () => hostUrl;
  h.api.doFetch = async (url, init) => {
    assert.equal(new URL(url, hostUrl).pathname, QQ_NATIVE_PREQUEUE_PATH);
    assert.equal(init.redirect, 'error');
    const raw = typeof init.body === 'string' ? init.body : JSON.stringify(init.body);
    attempts.push(raw);
    const rows = JSON.parse(fs.readFileSync(path.join(stateDir, 'turn-triggers.json'), 'utf8')).sessions;
    attribution.push(rows[sessionId]);
    const transport = transportPlan.shift() ?? 'present';
    if (transport === 'missing') return new Response('unknown local route', { status: 404 });
    const response = await exchange(raw);
    if (transport === 'lose-reply') {
      await response.text();
      throw Error('fixture lost response after endpoint completed');
    }
    return response;
  };
  async function wake(nextLine) {
    if (!wakeSeq || nextLine) {
      const line = nextLine ?? inputLine;
      wakeMessageId = String(171 + (wakeSeq ?? 0));
      if (expressionResult) {
        h.appendSocialV2Message(scene,'夹具群友',line,line,false,false,wakeMessageId,[], '8',[],true,[],[],null,false,'correction');
      } else {
        h.appendSocialV2Message(scene,'夹具群友',line,line,false,false,wakeMessageId,[],'8',[]);
      }
      wakeSeq = h.getSocialV2State(scene).lastUnreadSeq;
    }
    return h.deliverPrompt(scene, '', { wakeReason: 'question', wakeSeq, silent: true });
  }
  return { h, ctx, session, sessionId, token, stateDir, expressionReceiptFile, inbound, requests: attempts, attribution, legacyCalls, toolCalls,
    snapshots, modelRequests, claims, beforeQueue: callback => { beforeQueue = callback; },
    agent: () => agent, coldResumes: () => coldResumes, exchange, wake,
    installTools, disconnectTools: () => { for (const remove of registered.values()) remove(); registered.clear(); },
    reinstantiateCommands: () => { commands = newCommands(); },
    setTransport: (...values) => { transportPlan = values; }, setPreset: value => { preset = value; } };
}

function hasNoToken(value, token) {
  assert.equal(JSON.stringify(value).includes(token), false, 'A call exposed the synthetic QQ bearer');
}

const hostRequired = { skip: !archive && 'The installed DSH host is needed for this isolation test' };

for (const cold of [false, true]) {
  test(`first native wake keeps the bearer out of the installed ${cold ? 'cold' : 'warm'} inbox`, hostRequired, async t => {
    const f = await fixture(t, { cold });
    assert.equal((await f.wake()).ok, true);
    assert.equal(f.coldResumes(), Number(cold));
    assert.equal(f.requests.length, 1);
    assert.equal(f.legacyCalls.length, 0);
    const body = JSON.parse(f.requests[0]);
    assert.equal(body.sessionId, f.sessionId);
    assert.match(body.content[0].text, /隔离测试：麻烦把刚才说的那句找回来/u);
    hasNoToken(body, f.token);
    assert.equal(f.inbound().length, 1);
    assert.equal(f.inbound()[0].source.rpcId, body.requestId);
    assert.equal(f.inbound()[0].content[0].text, body.content[0].text);
    hasNoToken(f.inbound(), f.token);
    const receipts = path.join(f.stateDir, 'qq-native-prequeue');
    const [receipt] = fs.readdirSync(receipts).filter(name => name.endsWith('.json'));
    assert.ok(receipt);
    const recorded = fs.readFileSync(path.join(receipts, receipt), 'utf8');
    hasNoToken(recorded, f.token);
    assert.equal(recorded.includes(inputLine), false);

    const unauthorized = await f.exchange(f.requests[0], { authenticated: false });
    assert.ok([401, 403].includes(unauthorized.status));
    assert.equal((await unauthorized.json()).ok, false);
    const remote = await f.exchange(f.requests[0], { from: '192.0.2.7' });
    assert.ok([401, 403].includes(remote.status));
    const changedBody = { ...body, content: [{ type:'text', text: body.content[0].text.replace(inputLine, '另一个正文。') }] };
    assert.deepEqual(await (await f.exchange(changedBody)).json(), {ok:false,code:'not_admitted'});
    assert.equal(f.inbound().length, 1);

    // Restart-shaped loss of volatile turn attribution, while leaving the
    // durable bridge receipt, exact host message and current scene intact.
    const transient = path.join(f.stateDir, 'turn-triggers.json');
    const prior = JSON.parse(fs.readFileSync(transient, 'utf8'));
    fs.writeFileSync(transient, JSON.stringify({ ...prior, sessions: {} }));
    f.reinstantiateCommands();
    const replay = await f.exchange(f.requests[0]);
    assert.equal((await replay.json()).ok, true);
    assert.equal(f.inbound().length, 1);

    const [message] = f.agent().inbox.claim('next-turn', 1);
    assert.ok(message);
    const signal = new AbortController().signal;
    const loop = {agent: f.agent(), signal, turn: 1, step: 1, modelSelection: selection, messages: [message]};
    const toolSet = await f.ctx.tools.resolve(loop);
    try {
      const prepared = await f.ctx.waterfall('agent/pre-step', loop, async () => ({kind:'enter',messages:[message]}));
      assert.equal(prepared.kind, 'enter');
      assert.equal(prepared.messages[0].content[0].text.includes('【QQ原生入箱 v1】'), false);
      for (const visible of prepared.messages) f.session.append('user/message', visible, {surfaceOp:'append'});
      hasNoToken(f.session.snapshotEvents(0), f.token);
      const tools = f.ctx.tools.definitions(f.agent());
      const name = 'mcp__snowluma__qq_get_recent_messages';
      assert.equal(Object.hasOwn(tools.find(tool => tool.name === name).parameters.properties, 'token'), false);
      const batch = await f.ctx.tools.execute({agent:f.agent(), signal, toolSet, log:{turn:1,step:1},
        calls:[{type:'tool-call',id:'fixture-read',name,arguments:JSON.stringify({key:scene})}]});
      assert.equal(batch.results[0].result.isError, false);
      assert.equal(f.toolCalls.length, 1);
      assert.equal(f.toolCalls[0].arguments.token === f.token, true);
      hasNoToken(f.session.snapshotEvents(0), f.token);
    } finally { toolSet.dispose(); }
  });
}

test('a quoted prequeue marker cannot opt a legacy wake into the clean intake contract', () => {
  const note = '原话摘录\n【QQ原生入箱 v1】\n【QQ成长范围 v1】一句旧文本\n【QQ成长范围 v1】本轮控制';
  assert.equal(isQqNativePrequeue(note), false);
  assert.equal(isQqNativePrequeue(markQqNativePrequeue(note)), true);
});

test('an immediate retry after lost acknowledgement uses the same body and the installed request receipt', hostRequired, async t => {
  const f = await fixture(t);
  f.setTransport('lose-reply');
  assert.equal((await f.wake()).ok, true);
  assert.equal(f.inbound().length, 1);
  assert.equal(f.requests.length, 2);
  assert.equal(new Set(f.requests).size, 1);
  assert.equal(f.legacyCalls.length, 0);
});

test('an ambiguous clean intake cannot fall back and replay does not leave turn attribution', hostRequired, async t => {
  const f = await fixture(t);
  f.setTransport('lose-reply','missing');
  assert.equal((await f.wake()).prequeuePending, true);
  assert.equal(f.inbound().length, 1);
  assert.equal(f.requests.length, 2);
  assert.equal(f.legacyCalls.length, 0);
  assert.equal(new Set(f.requests).size, 1);
  hasNoToken(f.requests[0], f.token);
  const { requestId } = JSON.parse(f.requests[0]);
  const outbox = path.join(f.stateDir, 'qq-native-prequeue-outbox');
  const files = fs.readdirSync(outbox).filter(name => name.endsWith('.json'));
  assert.equal(files.length, 1);
  const pending = fs.readFileSync(path.join(outbox, files[0]), 'utf8');
  hasNoToken(pending, f.token);
  assert.ok(pending.includes(requestId));

  // Reset the actual bridge attribution maps, then use a fresh installed
  // command controller to exercise its durable session-event lookup.
  const turnPath = path.join(f.stateDir, 'turn-triggers.json');
  const row = () => JSON.parse(fs.readFileSync(turnPath, 'utf8')).sessions[f.sessionId];
  f.h.forgetTurnTriggers(f.sessionId);
  assert.equal(row(), undefined);
  f.reinstantiateCommands();
  assert.equal((await f.wake()).prequeueRecovered, true);
  assert.equal(f.legacyCalls.length, 0);
  assert.equal(f.inbound().length, 1);
  assert.equal(new Set(f.requests).size, 1);
  assert.equal(f.requests.length, 3);
  assert.equal(f.attribution.at(-1).nativeToolAdmissions[0].requestId, requestId);
  assert.equal(f.attribution.at(-1).turnActive, false);
  assert.equal(row(), undefined);
  f.h.alignTurnTriggerStart(f.sessionId, scene);
  assert.equal(row(), undefined, 'A recovered receipt must not occupy the next turn attribution');
});

test('credential rotation preserves the retired exact offer and releases a newer wake', hostRequired, async t => {
  const f = await fixture(t);
  f.setTransport('lose-reply','missing');
  assert.equal((await f.wake()).prequeuePending, true);
  assert.equal(f.requests.length, 2);
  const oldBody = JSON.parse(f.requests[0]);
  const outbox = path.join(f.stateDir, 'qq-native-prequeue-outbox');
  const files = fs.readdirSync(outbox).filter(name => name.endsWith('.json'));
  assert.equal(files.length, 1);
  const oldRecord = JSON.parse(fs.readFileSync(path.join(outbox, files[0]), 'utf8'));
  const newBearer = randomBytes(24).toString('hex');
  f.h.getSocialV2State(scene).agentToken = newBearer;
  const newLine = '现在改成只读这一条最新来信。';
  const result = await f.wake(newLine);
  assert.equal(result.ok, true);
  assert.notEqual(result.prequeuePending, true);
  assert.equal(f.requests.length, 3);
  assert.equal(f.requests.filter(body => JSON.parse(body).requestId === oldBody.requestId).length, 2);
  const newBody = JSON.parse(f.requests.at(-1));
  assert.notEqual(newBody.requestId, oldBody.requestId);
  assert.match(newBody.content[0].text, /现在改成只读这一条最新来信/u);
  assert.equal(f.inbound().length, 2);
  assert.equal(f.inbound().at(-1).source.rpcId, newBody.requestId);
  assert.equal(f.legacyCalls.length, 0);
  const retired = path.join(outbox, 'retired');
  const [archiveName, ...extras] = fs.readdirSync(retired);
  assert.match(archiveName, new RegExp(`${oldBody.requestId}\\.json$`, 'u'));
  assert.equal(extras.length, 0);
  const archived = JSON.parse(fs.readFileSync(path.join(retired, archiveName), 'utf8'));
  assert.deepEqual(archived, oldRecord);
  for (const bearer of [f.token, newBearer]) {
    hasNoToken(f.inbound(), bearer);
    hasNoToken(archived, bearer);
  }
});

test('a withdrawal retires an ambiguous native offer without replaying its old signed body', hostRequired, async t => {
  const f = await fixture(t);
  f.setTransport('lose-reply','missing');
  assert.equal((await f.wake()).prequeuePending,true);
  assert.equal(f.requests.length,2);
  const old = JSON.parse(f.requests[0]);
  const triggering = f.h.getSocialV2State(scene).unread[0];
  f.h.setSelfIdentity('角色','999');
  f.h.handleQqFeedbackRecall({post_type:'notice',notice_type:'group_recall',group_id:456,self_id:999,
    user_id:8,operator_id:8,message_id:Number(triggering.messageId)});
  assert.equal((await f.wake()).skipped,true);
  assert.equal(f.requests.length,2,'a lost reply must not justify sending withdrawn context again');
  const next = await f.wake('这句独立来信仍应投递。');
  assert.equal(next.ok,true);
  assert.equal(f.requests.length,3);
  const fresh = JSON.parse(f.requests.at(-1));
  assert.notEqual(fresh.requestId,old.requestId);
  assert.match(fresh.content[0].text,/这句独立来信仍应投递/u);
  assert.equal(fresh.content[0].text.includes(inputLine),false);
  assert.equal(f.legacyCalls.length,0);
});

test('an explicitly unsupported host falls back before a prompt can be admitted', hostRequired, async t => {
  const f = await fixture(t, { hostAvailable: false });
  assert.equal((await f.wake()).ok, true);
  assert.equal(f.requests.length, 1);
  assert.equal(f.inbound().length, 0);
  assert.equal(f.legacyCalls.length, 1);
  hasNoToken(f.requests[0], f.token);
  assert.equal(f.legacyCalls[0].content[0].text.includes(f.token), true);
});

test('installed native submission rechecks a withdrawal after the host prepared the message', hostRequired, async t=>{
  const f=await fixture(t,{realDriver:true,expressionResult:{ok:true,key:scene,sent:1,failed:0,messageIds:['999001']}});
  const original='落版的蚀刻图现在在鱼蓝色木盒。';
  let checked=false;
  f.h.setSelfIdentity('角色','999');
  f.ctx.on('llm/stream',(request,next)=>{
    if (!checked && request.provider===selection.provider) {
      assert.match(JSON.stringify(request.messages),/鱼蓝色木盒/u);
      checked=true;
      f.h.handleQqFeedbackRecall({post_type:'notice',notice_type:'group_recall',group_id:456,self_id:999,
        user_id:8,operator_id:8,message_id:171});
    }
    return next();
  },{prepend:true});
  assert.equal((await f.wake(original)).ok,true);
  await f.agent().whenIdle();
  assert.equal(checked,true);
  assert.equal(f.modelRequests.length,0,'the immutable old request must stop before reaching the provider');
  assert.equal(f.toolCalls.length,0);
  const reason=f.snapshots().find(event=>event.type==='turn/end')?.data.reason;
  assert.ok(isQqWithdrawnModelRequest(reason),JSON.stringify(reason));
  assert.match(JSON.stringify(f.snapshots()),/鱼蓝色木盒/u,'the admitted original remains in the host journal');
  assert.equal((await f.wake('另一位观众问新展什么时候开。')).ok,true);
  await f.agent().whenIdle();
  assert.ok(f.modelRequests.length,'an independent later arrival must still reach the provider');
  const firstRequest=JSON.stringify(f.modelRequests[0]);
  assert.ok(!firstRequest.includes('鱼蓝色木盒'),'the next input uses the current projection');
  assert.ok(firstRequest.includes('新展什么时候开'));
});

test('a previously admitted clean wake stays queued through a tool disconnect', hostRequired, async t => {
  const f = await fixture(t);
  assert.equal((await f.wake()).ok, true);
  const signal = new AbortController().signal;
  function runBoundary(turn) {
    const messages = f.agent().inbox.claim('next-turn', turn);
    assert.equal(messages.length, 1);
    return f.ctx.waterfall('agent/pre-step', {agent:f.agent(), signal, modelSelection:selection, messages, turn, step:1},
      async () => ({kind:'enter',messages}));
  }
  const first = f.inbound()[0];
  f.disconnectTools();
  assert.equal((await runBoundary(1)).kind, 'reject');
  assert.equal(f.toolCalls.length, 0);
  assert.equal(f.legacyCalls.length, 0);
  assert.equal(f.agent().inbox.nextTurn.length, 1);
  assert.equal(f.agent().inbox.nextTurn[0].id, first.id);
  assert.equal(f.agent().inbox.nextTurn[0].content[0].text, first.content[0].text);
  hasNoToken(f.inbound(), f.token);

  await f.installTools();
  assert.equal((await runBoundary(2)).kind, 'enter');
  assert.equal(f.agent().inbox.nextTurn.length, 0);
  assert.equal(f.requests.length, 1);
});

test('installed native driver resumes the single parked message on MCP reconnect without reinserting it', hostRequired, async t => {
  const f = await fixture(t,{realDriver:true});
  f.beforeQueue(f.disconnectTools);
  assert.equal((await f.wake()).ok, true);
  const agent = f.agent();
  await agent.whenIdle();
  assert.equal(f.modelRequests.length, 0);
  assert.equal(f.toolCalls.length, 0);
  assert.equal(f.claims.length, 1);
  const parked = agent.inbox.nextTurn[0];
  assert.equal(agent.inbox.nextTurn.length, 1);
  assert.equal(parked.id, f.claims[0].id);
  assert.equal(parked.source.rpcId, JSON.parse(f.requests[0]).requestId);
  assert.deepEqual(parked.content, f.claims[0].content);
  const beforeResume = f.snapshots().length;

  await f.installTools();
  f.ctx.emit('tools/change');
  f.ctx.emit('tools/change');
  await new Promise(setImmediate);
  await agent.whenIdle();
  const resumed = f.snapshots().slice(beforeResume);
  assert.equal(resumed.filter(event=>event.type === 'turn/start').length, 1);
  const ends = resumed.filter(event=>event.type === 'turn/end');
  assert.equal(ends.length, 1);
  assert.equal(ends[0].data.reason.kind, 'completed', JSON.stringify(ends[0].data.reason).replaceAll(f.token,'[fixture bearer]'));
  assert.equal(resumed.filter(event=>event.type === 'agent/inbox/spliced').flatMap(event=>event.data.inserted).length, 0);
  const user = resumed.filter(event=>event.type === 'user/message' && event.data.source.kind === 'user');
  assert.equal(user.length, 1);
  assert.equal(user[0].data.id, parked.id);
  assert.equal(user[0].data.source.rpcId, parked.source.rpcId);
  assert.equal(f.claims.length, 2);
  assert.equal(f.claims[1].id, parked.id);
  assert.deepEqual(f.claims[1].content, parked.content);
  assert.equal(agent.inbox.nextTurn.length, 0);
  assert.equal(f.requests.length, 1);
  assert.equal(f.legacyCalls.length, 0);
  assert.equal(f.modelRequests.length, 2);
  assert.equal(f.toolCalls.length, 1);
  assert.equal(f.toolCalls[0].name, 'qq_send_message');
  assert.equal(f.toolCalls[0].arguments.messages, replyLine);
  assert.equal(f.toolCalls[0].arguments.token === f.token, true);
  hasNoToken(f.modelRequests, f.token);
  hasNoToken(f.snapshots(), f.token);
});

for (const [name, messageIds, learningEnabled] of [
  ['one confirmed reply', ['999001'], true],
  ['an ambiguous send result', ['999001','999002'], true],
  ['a trial disabled before model preparation', ['999001'], false],
]) {
  test(`installed native expression trial handles ${name}`, hostRequired, async t => {
    const result = {ok:true,key:scene,sent:1,failed:0,messageIds};
    const f = await fixture(t,{realDriver:true,expressionResult:result});
    const subject = {scene,peer:'8',cue:'correction',triggerId:'171'};
    const trial = selectExpressionTrial(path.join(f.h.character.dir,'memory'),f.h.character,subject);
    assert.equal(trial?.phase,'trial');
    if (!learningEnabled) f.beforeQueue(() => {
      const configFile = path.join(f.h.temp,'config.json');
      const config = JSON.parse(fs.readFileSync(configFile,'utf8'));
      config.socialV2.interactionLearning.expressionTrials = false;
      fs.writeFileSync(configFile,JSON.stringify(config));
    });
    assert.equal((await f.wake('不是方框，是圆框。')).ok,true);
    await f.agent().whenIdle();
    const {content} = JSON.parse(f.requests[0]);
    assert.match(content[0].text,/"expression":\{"peer":"8","cue":"correction","triggerId":"171","trial":true/);

    const ends = f.snapshots().filter(event=>event.type === 'turn/end');
    assert.equal(ends.length,1);
    const reason = ends[0].data.reason;
    assert.equal(reason.kind,'completed',JSON.stringify(reason).replaceAll(f.token,'[fixture bearer]'));
    assert.equal(f.modelRequests.length,2);
    const firstRequest = f.modelRequests[0];
    const trialText = firstRequest.messages.flatMap(message=>message.content).find(block=>
      block.type==='text' && block.text.includes('【本轮角色成长】') && block.text.includes(trial.text));
    assert.equal(Boolean(trialText),learningEnabled,'only the enabled trial exposes its exact wording to the adapter');
    assert.equal(firstRequest.provider,selection.provider);
    assert.deepEqual(f.toolCalls.map(call=>[call.name,call.arguments.replyToMessageId]),[['qq_send_message','171']]);
    hasNoToken(f.modelRequests,f.token);

    const events = f.snapshots();
    const toolResult = events.find(event=>event.type==='tool/result' && event.data.message.toolCallId==='fixture-send');
    assert.ok(toolResult);
    assert.equal(toolResult.data.message.isError,false);
    assert.deepEqual(JSON.parse(toolResult.data.message.content[0].text),result);
    const toolCall = events.find(event=>event.seq===toolResult.sourceEventSeqs?.[0]);
    assert.equal(toolCall?.type,'tool/call');
    assert.equal(toolCall.data.name,'mcp__snowluma__qq_send_message');

    if (messageIds.length === 1 && learningEnabled) {
      assert.deepEqual(JSON.parse(fs.readFileSync(f.expressionReceiptFile,'utf8')),{
        sid:f.sessionId,wakeId:qqWakeId(content[0].text),base:qqGrowthPersonaFingerprint(f.h.character),
        version:trial.version,replyId:messageIds[0],
      });
    } else {
      assert.equal(fs.existsSync(f.expressionReceiptFile),false);
    }
  });
}

test('parking preserves FIFO and reconnect waits for a genuine wake when another turn is queued', hostRequired, async t => {
  const f = await fixture(t,{realDriver:true});
  f.beforeQueue(f.disconnectTools);
  let original;
  const later = {role:'user',id:'fixture-genuine-later',source:{kind:'user',rpcId:'fixture-later-rpc'},
    content:[{type:'text',text:'已经排在后面的一条测试来信。'}]};
  f.ctx.on('agent/inbox/inserted',({agent,message})=>{
    if (original) return;
    original = message;
    // This insertion follows A's commit and happens before its driver claims A.
    agent.send(later,'next-turn',false);
  });
  assert.equal((await f.wake()).ok, true);
  const agent = f.agent();
  await agent.whenIdle();
  assert.ok(original);
  assert.deepEqual(f.claims.map(message=>message.id), [original.id]);
  assert.deepEqual(agent.inbox.nextTurn.map(message=>message.id), [original.id,later.id]);
  assert.deepEqual(agent.inbox.nextTurn[0].content, original.content);
  const afterParking = f.snapshots().length;

  await f.installTools();
  await new Promise(setImmediate);
  await agent.whenIdle();
  assert.equal(f.snapshots().length, afterParking);
  assert.deepEqual(f.claims.map(message=>message.id), [original.id]);
  assert.deepEqual(agent.inbox.nextTurn.map(message=>message.id), [original.id,later.id]);
  assert.equal(f.modelRequests.length, 0);
  assert.equal(f.toolCalls.length, 0);
  assert.equal(f.legacyCalls.length, 0);
});
