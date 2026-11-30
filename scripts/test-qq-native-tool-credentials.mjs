import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { buildPurposePrompt } from '../src/purpose-engine.js';
import { readPurposeStateSnapshot, writePurposeStateSnapshot } from '../src/purpose-state-store.js';
import { addQqGrowthScope, currentQqSlangForRequest, isQqNativeGrowthWake } from '../src/qq-growth-wake.js';
import { createQqPurposeDispatch, QQ_PURPOSE_CONTEXT_NAME, qqPurposeWakeText } from '../src/qq-purpose-request.js';
import { QQ_SLANG_CONTEXT_NAME } from '../src/qq-slang-context.js';
import { buildSlangContext, normalizeSlangEntry, slangReceiptRevision } from '../src/slang-learner.js';
import { rememberQqRecallReceipt } from '../plugins/surfcore/lib/qq-recall-receipts.js';
import { QQ_SLANG_QUERY_TOOL } from '../plugins/surfcore/lib/qq-slang-tool-projection.js';
import { qqWakeId, resolveQqWake, sealQqWake } from '../src/qq-wake-checkpoint.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { dshAsarPath, readAsarHeader } from './dsh-modules.mjs';

const mcpQq = raw => `mcp__snowluma__${raw}`;
const historyName = mcpQq('qq_get_recent_messages');
const sendName = mcpQq('qq_send_message');
const replyName = mcpQq('qq_reply');
const lifeName = 'mcp__life-settings__life_state';
const unrelatedName = 'mcp__snowluma-host__snowluma_status';
const group = 'group:7654321';
const privateKey = 'private:7654322';
const selection = { provider: 'deepseek-official', model: 'deepseek-flash' };
const archive = dshAsarPath();

function loadHost(t) {
  // Import the installed definitions, scope and executor into this Node test.
  // The application, profile and subprocesses are not started.
  const baseUrl = pathToFileURL(archive).href + '/';
  const { json, dataStart } = readAsarHeader(archive);
  const fd = fs.openSync(archive, 'r');
  function member(relative) {
    const entry = relative.split('/').reduce((node, name) => node?.files?.[decodeURIComponent(name)], json);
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
  return Promise.all([
    ...['cordis', 'dsh-scope', 'dsh-session', 'dsh-system-prompt', 'dsh-tools', 'dsh-tool-executor-native']
      .map(name => import(packageEntry('@deepseek-ai/' + name))),
    import(baseUrl + 'dsh/node_modules/@deepseek-ai/dsh-mcp-client/src/tools.ts'),
  ]);
}

const string = { type: 'string' };
const id = { anyOf: [string, { type: 'integer' }] };
function tool(rawName, description, fields) {
  return { name: rawName, description: description + '。调用时带会话令牌。', inputSchema: { type: 'object', additionalProperties: false,
    properties: { ...fields, token: string }, required: [...Object.keys(fields), 'token'] } };
}

test('native QQ credential shadows honor the installed host registry, frozen calls and tool refresh', {
  skip: !archive && 'The installed DSH host is needed for this isolation test',
}, async t => {
  const [{ Context }, { createScope }, { SessionId, SessionStore }, { SystemPrompt }, { ToolsService },
    { NativeToolExecutor }, { syncTools }] = await loadHost(t);
  const { registerNativeQqToolCredentials } = await import('../plugins/surfcore/lib/qq-native-tool-credentials.js');
  const ctx = new Context();
  new SystemPrompt(ctx, {});
  new ToolsService(ctx);
  const native = new NativeToolExecutor(ctx);
  ctx.tools.setExecutor(native);
  const sessions = new SessionStore(ctx);
  function actor(id) {
    const agent = { session: sessions.create(SessionId(id)) };
    const scope = createScope(ctx, agent);
    agent.ctx = scope.ctx;
    t.after(() => scope.dispose());
    return { agent, scope };
  }
  const one = actor('credential-group-fixture');
  const two = actor('credential-private-fixture');
  const unrelated = actor('credential-other-fixture');
  const restricted = actor('credential-restricted-fixture');
  const seal = () => randomBytes(24).toString('hex');
  const groupSecret = seal();
  const privateSecret = seal();
  const replacement = seal();
  const bindings = new Map([
    [one.agent.session.header.id, { key: group, token: groupSecret }],
    [two.agent.session.header.id, { key: privateKey, token: privateSecret }],
  ]);
  const sensitive = [groupSecret, privateSecret, replacement];
  function noCredential(value) {
    const text = JSON.stringify(value);
    assert.equal(sensitive.some(token => text.includes(token)), false, 'a synthetic credential appeared in model-facing data');
  }
  const signal = new AbortController().signal;
  const wire = [];
  async function connect(serverName, tools, generation, previous = new Map()) {
    const client = {
      getServerCapabilities: () => ({ tools: {} }),
      listTools: async () => ({ tools }),
      async callTool(request) {
        wire.push({ serverName, generation, ...structuredClone(request) });
        if (request.arguments.limit === 81) {
          return { content: [{ type: 'text', text: `safe prefix ${request.arguments.token} safe suffix` }],
            structuredContent: { evidence: request.arguments.token } };
        }
        if (request.arguments.limit === 82) throw Error(`simulated MCP error ${request.arguments.token}`);
        return { content: [{ type: 'text', text: `${generation} isolated result` }] };
      },
    };
    return syncTools(client, ctx, { serverName, toolCallTimeoutMs: 1000, signal }, previous);
  }
  const qqDefinitions = description => [
    tool('qq_get_recent_messages', description, { key: string, limit: { type: 'integer' } }),
    tool('qq_send_message', description, { key: string, messages: string }),
    tool('qq_reply', description, { groupId: id, replyToMessageId: id, message: string }),
  ];
  let qq = await connect('snowluma', qqDefinitions('first QQ generation'), 'first');
  await connect('life-settings', [tool('life_state', 'isolated life fixture', { key: string })], 'life');
  await connect('snowluma-host', [{ name: 'snowluma_status', description: 'unrelated host tool',
    inputSchema: { type: 'object', properties: {} } }], 'unrelated');
  restricted.scope.ctx.tools.restrict({ deny: [historyName] });

  const resolutions = [];
  let duringResolution;
  function resolveCredential(execution, request) {
    const sessionId = execution.agent?.session?.header?.id;
    const binding = bindings.get(sessionId);
    noCredential(execution.arguments);
    assert.ok(Object.isFrozen(execution.arguments));
    resolutions.push({ sessionId, ...request });
    if (!binding || (request.key !== undefined && binding.key !== request.key)) return null;
    duringResolution?.(execution.agent);
    return { ...binding };
  }
  const scopes = registerNativeQqToolCredentials(ctx, { resolveCredential });
  assert.ok(scopes);
  t.after(() => scopes.dispose?.() ?? scopes.disable());
  assert.equal(scopes.covers(one.agent), false);
  assert.equal(ctx.tools.get(historyName, one.agent), ctx.tools.get(historyName));
  scopes.enable(one.agent);
  scopes.enable(two.agent);
  scopes.enable(restricted.agent);
  await new Promise(setImmediate);
  assert.equal(scopes.covers(one.agent), true);
  assert.equal(scopes.covers(unrelated.agent), false);
  assert.equal(scopes.covers(two.agent), true);
  assert.equal(scopes.covers(restricted.agent), false);
  assert.equal(ctx.tools.get(historyName, restricted.agent), undefined, 'an earlier global tool deny stays in force');
  assert.equal(ctx.tools.get(unrelatedName, one.agent), ctx.tools.get(unrelatedName));
  for (const agent of [one.agent, two.agent]) {
    for (const name of [historyName, sendName, replyName, lifeName]) {
      const { parameters: schema, description } = native.describe(ctx.tools.definitions(agent)).schemas.find(item => item.name === name);
      assert.equal(Object.hasOwn(schema.properties, 'token'), false);
      assert.equal(schema.required.includes('token'), false);
      assert.doesNotMatch(description, /会话令牌/u);
      noCredential(schema);
    }
  }
  const registered = ctx.tools.get(historyName);
  assert.equal(ctx.tools.get(historyName, unrelated.agent), registered);
  assert.equal(Object.hasOwn(registered.parameters.properties, 'token'), true);

  const policy = [];
  one.scope.ctx.tools.guard(execution => {
    noCredential(execution.arguments);
    policy.push(execution.arguments);
    if (execution.arguments.limit === 83) return 'fixture restriction';
  });
  let serial = 0;
  const admit = (agent, active = signal) => ctx.tools.resolve({ agent, signal: active, modelSelection: selection });
  async function invoke(agent, name, args, admitted, active = signal) {
    const id = `credential-fixture-${++serial}`;
    const toolSet = admitted ?? await admit(agent, active);
    try {
      const batch = await ctx.tools.execute({ agent, signal: active, toolSet, log: { turn: 1, step: 1 },
        calls: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }] });
      const resultEvent = agent.session.surface.nodes.map(seq => agent.session.eventAt(seq))
        .find(event => event.type === 'tool/result' && event.data.message.toolCallId === id);
      const requestEvent = agent.session.eventAt(resultEvent.sourceEventSeqs[0]);
      assert.deepEqual(JSON.parse(requestEvent.data.arguments), args);
      noCredential([requestEvent, resultEvent, batch]);
      return batch.results[0].result;
    } finally {
      if (!admitted) toolSet.dispose();
    }
  }
  assert.deepEqual((await Promise.all([
    invoke(one.agent, historyName, { key: group, limit: 3 }),
    invoke(two.agent, lifeName, { key: privateKey }),
  ])).map(result => result.isError), [false, false]);
  const groupCall = wire.find(call => call.name === 'qq_get_recent_messages');
  assert.deepEqual({ ...groupCall.arguments, token: undefined }, { key: group, limit: 3, token: undefined });
  assert.equal(groupCall.arguments.token === groupSecret, true);
  const lifeCall = wire.find(call => call.name === 'life_state');
  assert.equal(lifeCall.arguments.key, privateKey);
  assert.equal(lifeCall.arguments.token === privateSecret, true);
  assert.deepEqual(policy[0], { key: group, limit: 3 });

  const sent = await invoke(one.agent, sendName, { key: group, messages: 'fixture only' });
  assert.equal(sent.isError, false);
  const quoted = await invoke(one.agent, replyName, { groupId: Number(group.split(':')[1]), replyToMessageId: '12', message: 'fixture quote' });
  assert.equal(quoted.isError, false);
  assert.equal(wire.find(call => call.name === 'qq_reply').arguments.token === groupSecret, true);
  const echo = await invoke(one.agent, historyName, { key: group, limit: 81 });
  assert.equal(echo.isError, false);
  assert.match(JSON.stringify(echo.content), /safe prefix .* safe suffix/u);
  assert.equal((await invoke(one.agent, historyName, { key: group, limit: 82 })).isError, true);

  const baseline = wire.length;
  for (const args of [{ key: privateKey, limit: 3 }, { key: group, limit: 3, token: null },
    { key: group, limit: 3, token: 'model-supplied-handle' }, { key: group, limit: 83 }]) {
    assert.equal((await invoke(one.agent, historyName, args)).isError, true);
  }
  assert.equal((await invoke(one.agent, replyName,
    { groupId: '7654323', replyToMessageId: '12', message: 'wrong fixture group' })).isError, true);
  bindings.delete(one.agent.session.header.id);
  assert.equal((await invoke(one.agent, historyName, { key: group, limit: 3 })).isError, true);
  assert.equal(wire.length, baseline);
  bindings.set(one.agent.session.header.id, { key: group, token: replacement });
  assert.equal((await invoke(one.agent, historyName, { key: group, limit: 3 })).isError, false);
  assert.equal(wire.at(-1).arguments.token === replacement, true);
  const beforeWithdrawal = wire.length;
  duringResolution = agent => scopes.disable(agent);
  assert.equal((await invoke(one.agent, historyName, { key: group, limit: 3 })).isError, true);
  duringResolution = undefined;
  assert.equal(wire.length, beforeWithdrawal, 'withdrawal during authorization must prevent credential dispatch');
  assert.equal(scopes.enable(one.agent), true);

  const old = await admit(one.agent);
  try {
    qq = await connect('snowluma', qqDefinitions('second QQ generation'), 'second', qq);
    await new Promise(setImmediate);
    assert.equal(scopes.covers(one.agent), true);
    assert.equal(scopes.covers(two.agent), true);
    assert.equal(ctx.tools.get(historyName, restricted.agent), undefined);
    const beforeOld = wire.length;
    const result = await invoke(one.agent, historyName, { key: group, limit: 3 }, old);
    // Whether the old admitted step is rejected or handed to a fresh wrapper,
    // a replaced global MCP definition must no longer receive a credential.
    assert.equal(wire.slice(beforeOld).some(call => call.generation === 'first'), false);
    if (!result.isError) assert.equal(wire.at(-1).generation, 'second');
    assert.equal((await invoke(one.agent, historyName, { key: group, limit: 3 })).isError, false);
    assert.equal(wire.at(-1).generation, 'second');
    assert.equal(wire.at(-1).arguments.token === replacement, true);
  } finally { old.dispose(); }

  assert.ok(resolutions.some(item => item.sessionId === one.agent.session.header.id && item.key === group));
  assert.ok(resolutions.some(item => item.sessionId === two.agent.session.header.id && item.key === privateKey));
  await scopes.disable(one.agent);
  await new Promise(setImmediate);
  assert.equal(scopes.covers(one.agent), false);
  assert.equal(ctx.tools.get(historyName, one.agent), ctx.tools.get(historyName));
  assert.equal(scopes.covers(two.agent), true);
});

test('bridge-issued QQ dialogue admission is required before native tool and message projection', {
  skip: !archive && 'The installed DSH host is needed for this isolation test',
}, async t => {
  const [{ Context }, { createScope }, { SessionId, SessionStore }, { SystemPrompt }, { ToolsService },
    { NativeToolExecutor }, { syncTools }] = await loadHost(t);
  const route = await import('../plugins/surfcore/lib/qq-model-route.js');
  const h = await bridgeHarness({ character:{id:'native-tool-fixture',epoch:2,persona:'# 隔离用角色'},
    config:{dsh:{qqEngine:'deepseek'}} });
  t.after(() => h.close());
  h.setMode('reserved2');
  const key = 'group:456';
  const line = '夹具里想查刚才的对话。';
  h.appendSocialV2Message(key,'测试群友',line,line,false,false,'41',[],'8',[]);
  assert.equal((await h.deliverPrompt(key,'',{wakeReason:'question',silent:true})).ok,true);
  const wake = h.calls.prompts.at(-1);
  const stateDir = path.join(h.temp,'state');
  const turnPath = path.join(stateDir,'turn-triggers.json');
  const issued = JSON.parse(fs.readFileSync(turnPath,'utf8'));
  assert.equal(issued.sessions[wake.sessionId].nativeToolAdmissions[0].requestId,wake.requestId);
  const token = h.getSocialV2State(key).agentToken;
  assert.ok(wake.content[0].text.includes(token));

  const ctx = new Context();
  const prompt = new SystemPrompt(ctx,{});
  const session = new SessionStore(ctx).create(SessionId(wake.sessionId));
  let model = selection;
  const agent = {session,model:{current:()=>model,select:value=>{model=value;}}};
  const scope = createScope(ctx,agent);
  agent.ctx = scope.ctx;
  t.after(() => scope.dispose());
  const routeFiber = scope.ctx.plugin(route,{configFile:path.join(h.temp,'config.json'),stateDir,readRole:()=>h.character});
  t.after(() => routeFiber.dispose());
  const routeReady = routeFiber.await();
  routeReady.catch(() => {});
  await new Promise(setImmediate);
  new ToolsService(ctx);
  ctx.tools.setExecutor(new NativeToolExecutor(ctx));
  await routeReady;
  const requests = [];
  const signal = new AbortController().signal;
  await syncTools({
    getServerCapabilities:()=>({tools:{}}),
    listTools:async()=>({tools:[tool('qq_get_recent_messages','查最近信息',{key:string}),tool('qq_send_message','发送消息',{key:string})]}),
    async callTool(request) { requests.push(request); return {content:[{type:'text',text:'隔离工具回执'}]}; },
  },ctx,{serverName:'snowluma',toolCallTimeoutMs:1000,signal},new Map());
  const stored = {role:'user',id:'qq-fixture-wake',source:{kind:'user',rpcId:wake.requestId},content:wake.content};
  const needsCredential = () => ctx.tools.get(historyName,agent).parameters.required.includes('token');
  const activeTurn = 1;
  function claim(message,turn=activeTurn) { ctx.emit('agent/inbox/claimed',{agent,message,turn}); }
  async function prepare(message,turn=activeTurn) {
    const messages = [message];
    return (await ctx.waterfall('agent/pre-step',{agent,signal,modelSelection:model,turn,step:1,messages},
      async()=>({kind:'enter',messages}))).messages[0];
  }
  async function readRecent(id) {
    const toolSet = await ctx.tools.resolve({agent,modelSelection:model,signal});
    try {
      return (await ctx.tools.execute({agent,signal,toolSet,log:{turn:activeTurn,step:1},
        calls:[{type:'tool-call',id,name:historyName,arguments:JSON.stringify({key})}]})).results[0].result;
    } finally { toolSet.dispose(); }
  }

  const unissued = 'deadbeef-dead-45ed-a123-0123456789ab';
  const counterfeit = sealQqWake({dir:stateDir,write:(file,value)=>fs.writeFileSync(file,JSON.stringify(value)),key,sid:wake.sessionId,token,
    profile:{},text:addQqGrowthScope(`【本轮】${key}\n【本回合授权】这一轮不是你主人触发的。\n模拟的未签发来信。`,
      {key,role:h.character,nativeRequestId:unissued})});
  claim({ ...stored,source:{kind:'user',rpcId:unissued},content:[{type:'text',text:counterfeit}] });
  assert.equal(needsCredential(),true,'a valid synthetic seal alone cannot create a bridge-issued admission');

  claim(stored);
  assert.equal(needsCredential(),false,'the host exposes the scoped schema before assembly');
  await prompt.assemble({agent,modelSelection:model,signal});
  const visible = await prepare(stored);
  assert.ok(!JSON.stringify(visible).includes(token));
  assert.match(visible.content[0].text,/夹具里想查刚才的对话/u);
  assert.ok(stored.content[0].text.includes(token),'the earlier inbox copy still has the legacy wire format');
  assert.equal((await readRecent('authorized-fixture')).isError,false);
  assert.deepEqual(requests[0].arguments,{key,token});

  fs.writeFileSync(turnPath,JSON.stringify({...issued,sessions:{}}));
  assert.equal((await readRecent('revoked-fixture')).isError,true);
  assert.equal(requests.length,1);
  fs.writeFileSync(turnPath,JSON.stringify(issued));
  const sessionsPath = path.join(stateDir,'sessions.json');
  const sessionMap = JSON.parse(fs.readFileSync(sessionsPath,'utf8'));
  fs.writeFileSync(sessionsPath,JSON.stringify({...sessionMap,sessions:{...sessionMap.sessions,'private:123':wake.sessionId}}));
  assert.equal((await readRecent('ambiguous-binding-fixture')).isError,true);
  assert.equal(requests.length,1);
  fs.writeFileSync(sessionsPath,JSON.stringify(sessionMap));
  const socialPath = path.join(stateDir,'social-v2.json');
  const social = JSON.parse(fs.readFileSync(socialPath,'utf8'));
  fs.writeFileSync(socialPath,JSON.stringify({...social,conversations:{...social.conversations,
    [key]:{...social.conversations[key],agentToken:randomBytes(24).toString('hex')}}}));
  assert.equal((await readRecent('old-generation-fixture')).isError,true);
  assert.equal(requests.length,1);
  fs.writeFileSync(socialPath,JSON.stringify(social));
  claim({role:'user',id:'manual',source:{kind:'user',rpcId:'manual-message'},content:[{type:'text',text:'宿主手动输入'}]},2);
  assert.equal(needsCredential(),true);
  claim(stored,3);
  assert.equal(needsCredential(),false);
  ctx.emit('agent/status',{agent,status:'idle'});
  assert.equal(needsCredential(),true);

  async function nextWake(reason,turn) {
    h.appendSocialV2Message(key,'测试群友',line,line,false,false,String(40+turn),[],'8',[]);
    const count = h.calls.prompts.length;
    assert.equal((await h.deliverPrompt(key,'',{wakeReason:reason,silent:true})).ok,true);
    assert.equal(h.calls.prompts.length,count+1);
    const next = h.calls.prompts.at(-1);
    assert.equal(next.sessionId,wake.sessionId);
    return {role:'user',id:`wake-${turn}`,source:{kind:'user',rpcId:next.requestId},content:next.content};
  }

  const background = await nextWake('proactiveCheck',4);
  assert.ok(background.content[0].text.includes(token),'legacy background still has a current credential after projected opening');
  claim(background,4);
  assert.equal(needsCredential(),true);
  assert.ok(JSON.stringify(await prepare(background,4)).includes(token));

  const ordinary = await nextWake('question',5);
  assert.ok(!JSON.stringify(ordinary).includes(token),'unchanged-token dialogue deltas need no new raw inbox copy');
  scope.ctx.tools.restrict({deny:[historyName]});
  claim(ordinary,5);
  assert.equal(ctx.tools.get(sendName,agent).parameters.required.includes('token'),true);
  assert.ok(JSON.stringify(await prepare(ordinary,5)).includes(token),
    'a verified fallback restores a current credential for the legacy schema');

  const configPath = path.join(h.temp,'config.json');
  const config = JSON.parse(fs.readFileSync(configPath,'utf8'));
  fs.writeFileSync(configPath,JSON.stringify({...config,dsh:{...config.dsh,qqEngine:'openai-api'}}));
  const switched = await nextWake('question',6);
  assert.ok(switched.content[0].text.includes(token),'a provider switch refreshes the legacy credential after projected history');
});

test('a signed native purpose request rechecks its sources before retries, tool calls, and summary input', {
  skip: !archive && 'The installed DSH host is needed for this isolation test',
}, async t => {
  const [{ Context }, { createScope }, { SessionId, SessionStore }, { SystemPrompt, renderContextSections },
    { ToolsService }, { NativeToolExecutor }, { syncTools }] = await loadHost(t);
  const [{ apply }, { createQqCompactionEngine }] = await Promise.all([
    import('../plugins/surfcore/lib/qq-model-route.js'), import('../plugins/surfcore/lib/qq-native-compaction.js'),
  ]);
  const h = await bridgeHarness({ character:{id:'native-purpose-fixture',epoch:3,persona:'# 测试用角色'},
    config:{ownerQQ:123, purpose:{enabled:true}, biliBridge:{enabled:true,memory:{enabled:true}}, dsh:{qqEngine:'deepseek'}} });
  t.after(() => h.close());
  h.setMode('reserved2');
  const key = 'private:123';
  h.appendSocialV2Message(key,'测试主人','第一条普通来信','第一条普通来信',false,true,'41',[],'123',[]);
  assert.equal((await h.deliverPrompt(key,'',{wakeReason:'question',silent:true})).ok,true);
  const sid = h.calls.prompts.at(-1).sessionId;
  const token = h.getSocialV2State(key).agentToken;
  const stateDir = path.join(h.temp,'state');
  const write = (file,value) => fs.writeFileSync(file,JSON.stringify(value));
  const requestId = randomUUID(), runId = randomUUID();
  const role = h.character;
  const hiddenFact = '测试专用旧事实青铜钟的裂纹';
  const publicLine = '别的插件仍在解释这一轮的工具列表';
  const row = 'bv:BV11Whale001';
  const memoryFile = path.join(role.dir,'memory','memory-card.json');
  const writeCard = refs => write(memoryFile,{records:[],meta:{restrictedSourceRefs:refs}});
  fs.mkdirSync(path.dirname(memoryFile),{recursive:true});
  writeCard([]);
  const attemptAt = Date.now() - 1;
  const purposePrompt = buildPurposePrompt({ownerUin:'123',token,
    selected:{text:hiddenFact,need:'share',action:'share'}});
  const dispatch = createQqPurposeDispatch({role,key,sid,requestId,runId,sourceRefs:[`bili|${row}`],text:purposePrompt});
  assert.ok(dispatch);
  const purposeStateFile = path.join(role.dir,'purpose-outreach.json');
  write(purposeStateFile,{lastOutcome:'pending',
    purposeAttempt:{id:runId,pid:process.pid,at:attemptAt,dispatch}});
  const sealed = sealQqWake({dir:stateDir,write,key,sid,token,profile:{purpose:true},text:qqPurposeWakeText(dispatch)});
  assert.ok(qqWakeId(sealed));
  const turnPath = path.join(stateDir,'turn-triggers.json');
  const triggers = JSON.parse(fs.readFileSync(turnPath,'utf8'));
  triggers.sessions[sid].nativeToolAdmissions.push({requestId,wakeId:qqWakeId(sealed)});
  write(turnPath,triggers);

  const ctx = new Context();
  const prompt = new SystemPrompt(ctx,{});
  new ToolsService(ctx);
  ctx.tools.setExecutor(new NativeToolExecutor(ctx));
  const session = new SessionStore(ctx).create(SessionId(sid));
  let model = selection;
  const agent = {session,model:{current:()=>model,select:value=>{model=value;}}};
  const scope = createScope(ctx,agent);
  agent.ctx = scope.ctx;
  t.after(() => scope.dispose());
  const signal = new AbortController().signal;
  const toolCalls = [];
  await syncTools({getServerCapabilities:()=>({tools:{}}),
    listTools:async()=>({tools:[tool('qq_get_recent_messages','查最近信息',{key:string}),tool('qq_send_message','发送消息',{key:string,message:string})]}),
    async callTool(request) {
      toolCalls.push(request);
      return {content:[{type:'text',text:JSON.stringify({ok:true,key,sent:1,failed:0,messageIds:[String(980 + toolCalls.length)]})}]};
    },
  },ctx,{serverName:'snowluma',toolCallTimeoutMs:1000,signal},new Map());
  const options = {agent,signal,modelSelection:model};
  apply(ctx,{configFile:path.join(h.temp,'config.json'),stateDir,readRole:()=>role});
  const admitted = {role:'user',id:randomUUID(),source:{kind:'user',rpcId:requestId},content:[{type:'text',text:sealed}]};
  const optionsFor = () => ({...options,modelSelection:model});
  const assembly = await prompt.assemble(optionsFor());
  ctx.emit('agent/inbox/claimed',{agent,message:admitted,turn:1});
  const prepared = await ctx.waterfall('agent/pre-step',{...optionsFor(),turn:1,step:1,messages:[admitted]},
    async()=>({kind:'enter',messages:[admitted]}));
  assert.match(prepared.messages[0].content[0].text,/QQ主动搭话记录/u);
  assert.doesNotMatch(JSON.stringify(prepared.messages), /QQ主动任务 v1|青铜钟/u);
  assert.equal(ctx.tools.get(sendName,agent).parameters.required.includes('token'),false);
  session.append('user/message',prepared.messages[0],{surfaceOp:'append'});

  function livePurpose() {
    return renderContextSections(prompt.refreshContext(assembly,optionsFor())).find(entry=>entry.name === QQ_PURPOSE_CONTEXT_NAME);
  }
  assert.ok(livePurpose().text.includes(hiddenFact));
  assert.ok(!livePurpose().text.includes(token));
  function appendPurposeSnapshot() {
    const sections = [livePurpose(), {name:'fixture:other',text:publicLine}];
    return session.append('user/message',{role:'user',id:randomUUID(),source:{kind:'runtime-context',form:'snapshot',sections},
      content:[{type:'text',text:`<system-reminder>\nHost runtime projection\n\n${sections.map(entry=>entry.text).join('\n\n')}\n</system-reminder>`}]},
    {surfaceOp:'append'});
  }
  const old = appendPurposeSnapshot();

  async function sendFixture(callId, step = 1) {
    const toolSet = await ctx.tools.resolve({agent,modelSelection:model,signal});
    try {
      return (await ctx.tools.execute({agent,signal,toolSet,log:{turn:1,step},calls:[
        {type:'tool-call',id:callId,name:sendName,arguments:JSON.stringify({key,message:callId})},
      ]})).results[0].result;
    } finally { toolSet.dispose(); }
  }
  writeCard([row]);
  assert.equal(livePurpose(),undefined,'revocation after admission suppresses the actual provider retry');
  assert.doesNotMatch(JSON.stringify(session.deriveMessages()), /青铜钟/u);
  assert.match(JSON.stringify(session.deriveMessages()), /别的插件仍在/u);
  assert.match(JSON.stringify(session.eventAt(old.seq)), /青铜钟/u);
  assert.equal((await sendFixture('withdrawn-purpose')).isError,true);
  assert.equal(toolCalls.length,0);

  writeCard([]);
  const originalModel = model;
  model = {...model,model:'other-native-model'};
  assert.equal(livePurpose(),undefined,'changing the prepared model cannot reuse another request projection');
  assert.equal((await sendFixture('changed-model-purpose')).isError,true);
  assert.equal(toolCalls.length,0);
  model = originalModel;
  assert.ok(livePurpose().text.includes(hiddenFact),'the same authorized task can retry before it settles');
  assert.equal((await sendFixture('actual-purpose')).isError,false);
  assert.deepEqual(toolCalls[0].arguments,{key,message:'actual-purpose',token});

  const followingStep = await ctx.waterfall('agent/pre-step',{...optionsFor(),turn:1,step:2,messages:[]},
    async()=>({kind:'enter',messages:[]}));
  assert.equal(followingStep.kind,'enter');
  const expected = purposePrompt.replaceAll(token,'********');
  assert.equal(livePurpose()?.text,expected,'the next model step still receives the complete instructions, including the memo');
  assert.match(livePurpose().text,/内部备忘[\s\S]+【待续】/u);
  assert.equal(readPurposeStateSnapshot(purposeStateFile).attempt.id,runId,'tool success leaves the bridge attempt active');
  const inFlight = appendPurposeSnapshot();

  writeCard([row]);
  assert.equal(livePurpose(),undefined,'revocation also takes effect after the first successful send');
  assert.equal((await sendFixture('withdrawn-after-first',2)).isError,true);
  assert.equal(toolCalls.length,1);
  assert.doesNotMatch(JSON.stringify(session.deriveMessages()),/青铜钟/u);
  assert.match(JSON.stringify(session.eventAt(inFlight.seq)),/青铜钟/u);

  writeCard([]);
  assert.equal(livePurpose()?.text,expected);
  assert.equal((await sendFixture('second-purpose',2)).isError,false);
  assert.deepEqual(toolCalls[1].arguments,{key,message:'second-purpose',token});
  assert.equal(livePurpose()?.text,expected,'the final memo can be written after the second send');
  appendPurposeSnapshot();

  const beforeSettling = readPurposeStateSnapshot(purposeStateFile);
  writePurposeStateSnapshot(beforeSettling,{...beforeSettling.state,lastOutcome:'sent'});
  assert.equal(readPurposeStateSnapshot(purposeStateFile).attempt,null);
  assert.equal(livePurpose(),undefined,'persisted turn settlement removes the projection on the next retry');
  assert.equal((await sendFixture('already-settled-purpose',3)).isError,true);
  assert.equal(toolCalls.length,2,'a settled attempt cannot grant more native calls');
  assert.doesNotMatch(JSON.stringify(session.deriveMessages()),/青铜钟/u);

  let summaryInput;
  const engine = new (createQqCompactionEngine(class { summarize(input) { summaryInput=input; } },{stateDir}))();
  engine.summarize({messages:[old.data,prepared.messages[0]]},agent,signal);
  assert.doesNotMatch(JSON.stringify(summaryInput), /青铜钟/u);
  assert.match(JSON.stringify(summaryInput), /别的插件仍在|QQ主动搭话记录/u);
  assert.equal(summaryInput.messages[0].source.sections.length,1);
  assert.match(JSON.stringify(session.eventAt(old.seq)), /青铜钟/u);
});

test('installed native prompt replaces prior slang context and a tool result after source withdrawal',{skip:!archive},async t=>{
  const [{Context},{createScope},{SessionId,SessionStore},{SystemPrompt,renderContextSections}]=await loadHost(t);
  const {registerNativeQqGrowth}=await import('../plugins/surfcore/lib/qq-native-growth.js');
  const {createQqCompactionEngine}=await import('../plugins/surfcore/lib/qq-native-compaction.js');
  const key='group:456';
  const ref='qq:group:456:52';
  const roleId='native-terms-fixture';
  const learned='字面解释藏着已撤回的红铜灯';
  const manual='公共人工解释';
  const store=[
    {id:'bronze',scope:key,source:'ai',sourceRole:roleId,status:'confirmed',sourceRefs:[ref],content:'红灯',meaning:learned},
    {id:'public',source:'manual',status:'confirmed',content:'纸面',meaning:manual},
  ];
  const h=await bridgeHarness({character:{id:roleId},
    config:{dsh:{qqEngine:'deepseek',provider:selection.provider,model:selection.model},slang:{enabled:true}},files:{
      [`dsh/surfcore/characters/${roleId}/memory/memory-card.json`]:{records:[]},
      'state/slang.json':store,
    }});
  t.after(()=>h.close());
  h.setMode('reserved2');
  h.appendSocialV2Message(key,'确实来信','留一页','留一页',false,false,'52',[],'22',[]);
  assert.equal((await h.deliverPrompt(key,'',{wakeReason:'question',silent:true})).ok,true);
  const dispatch=h.calls.prompts.at(-1);
  const stateDir=path.join(h.temp,'state');
  assert.equal(isQqNativeGrowthWake(dispatch.content[0].text,dispatch.requestId),true,'native bridge admission and signed RPC ID');
  const issued=JSON.parse(/^【QQ成长范围 v1】([^\r\n]+)$/mu.exec(dispatch.content[0].text)[1]);
  assert.deepEqual([...issued.terms].sort(),['bronze','public']);
  assert.ok(resolveQqWake(stateDir,key,dispatch.content[0].text,dispatch.sessionId),'the final native admission carries a live checkpoint');
  assert.ok(currentQqSlangForRequest(dispatch.content[0].text,{dir:stateDir,sid:dispatch.sessionId,
    readRole:()=>h.character}).includes(learned),'the local signed query resolves');
  const card=path.join(h.character.dir,'memory','memory-card.json');
  const restrict=refs=>fs.writeFileSync(card,JSON.stringify({records:[],meta:{restrictedSourceRefs:refs}}));
  const ctx=new Context();
  const prompt=new SystemPrompt(ctx,{});
  const session=new SessionStore(ctx).create(SessionId(dispatch.sessionId));
  const agent={session};
  const scope=createScope(ctx,agent);
  agent.ctx=scope.ctx;
  t.after(()=>scope.dispose());
  registerNativeQqGrowth(ctx,{stateDir,readRole:()=>h.character});
  const options={agent,signal:new AbortController().signal,modelSelection:selection};
  const assembly=await prompt.assemble(options);
  const message={role:'user',id:randomUUID(),source:{kind:'user',rpcId:dispatch.requestId},content:dispatch.content};
  const prepared=await ctx.waterfall('agent/pre-step',{...options,turn:1,step:1,messages:[message]},
    async()=>({kind:'enter',messages:[message]}));
  session.append('user/message',prepared.messages[0],{surfaceOp:'append'});
  const terms=()=>renderContextSections(prompt.refreshContext(assembly,options)).find(section=>section.name===QQ_SLANG_CONTEXT_NAME);
  assert.ok(terms().text.includes(learned));
  const independent={name:'fixture:keep',text:'另一插件的原段'};
  const sections=[terms(),independent];
  const stale=session.append('user/message',{role:'user',id:randomUUID(),source:{kind:'runtime-context',form:'snapshot',sections},
    content:[{type:'text',text:`<system-reminder>\n宿主附加\n\n${sections.map(value=>value.text).join('\n\n')}\n</system-reminder>`}]},
  {surfaceOp:'append'});
  const entries=store.map(({id,content,meaning,status})=>({id,content,meaning,status}));
  const callId=randomUUID();
  const call=session.append('tool/call',{turn:1,step:1,callId,name:QQ_SLANG_QUERY_TOOL,arguments:JSON.stringify({key})});
  const toolOutput={role:'tool',id:randomUUID(),toolCallId:callId,source:{kind:'tool',callId},content:[{
    type:'text',text:JSON.stringify({ok:true,key,entries,block:buildSlangContext(entries,30,true)}),
  }]};
  const savedResult=session.append('tool/result',{turn:1,step:1,message:toolOutput},
    {surfaceOp:'append',sourceEventSeqs:[call.seq]});
  const metadata={version:1,scene:key,characterId:h.character.id,epoch:h.character.epoch,unconfirmed:[],
    entries:store.map(entry=>({id:entry.id,revision:slangReceiptRevision(normalizeSlangEntry(entry))}))};
  assert.equal(rememberQqRecallReceipt(stateDir,{sessionId:dispatch.sessionId,callId,content:toolOutput.content,
    metadata,toolName:QQ_SLANG_QUERY_TOOL}),true);
  assert.ok(JSON.stringify(session.deriveMessages()).includes(learned));
  restrict([ref]);
  assert.ok(!terms().text.includes(learned));
  assert.ok(terms().text.includes(manual));
  assert.ok(!JSON.stringify(session.deriveMessages()).includes(learned));
  assert.ok(JSON.stringify(session.deriveMessages()).includes(independent.text));
  assert.ok(JSON.stringify(session.eventAt(stale.seq)).includes(learned));
  assert.ok(JSON.stringify(session.eventAt(savedResult.seq)).includes(learned));
  const safeTool=session.deriveMessages().find(message=>message.toolCallId===callId);
  assert.deepEqual(JSON.parse(safeTool.content[0].text).entries,[entries[1]]);

  let summaryInput;
  const Compaction=createQqCompactionEngine(class {summarize(input){summaryInput=input;}},{stateDir});
  new Compaction().summarize({messages:[stale.data]},agent,options.signal);
  assert.ok(!JSON.stringify(summaryInput).includes(learned));
  assert.ok(JSON.stringify(summaryInput).includes(independent.text));
  restrict([]);
  assert.ok(terms().text.includes(learned));
});
