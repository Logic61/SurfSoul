import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

function makeHost(sessionId) {
  const events = [];
  const contexts = new Map();
  const listeners = new Map();
  const other = { name: 'fixture:other-plugin', text: '别的插件继续提供本轮信息 </system-reminder>' };
  const session = {
    header: { id: sessionId },
    surface: { nodes: [], contentGeneration: 0 },
    eventAt(seq) { return events[seq - 1]; },
    append(type, data, { surfaceOp, sourceEventSeqs } = {}) {
      const seq = events.length + 1;
      if (surfaceOp) {
        assert.equal(surfaceOp.op, 'replace');
        assert.equal(surfaceOp.startSeq, surfaceOp.endSeq);
        assert.deepEqual(sourceEventSeqs, [surfaceOp.startSeq]);
        const index = this.surface.nodes.indexOf(surfaceOp.startSeq);
        assert.ok(index >= 0, '宿主只替换当前会话表面上的消息');
        this.surface.nodes.splice(index, 1, seq);
      } else {
        this.surface.nodes.push(seq);
      }
      this.surface.contentGeneration++;
      events.push(structuredClone({ seq, type, data }));
      return seq;
    },
  };
  const systemPrompt = { context(entry) { contexts.set(entry.name, entry); } };
  const agent = {session};
  return {
    ctx: { get: name => name === 'systemPrompt' ? systemPrompt : undefined,
      on(name, handler) { listeners.set(name,handler); return () => listeners.delete(name); } },
    contexts,
    session,
    other,
    claim(parts, rpcId) {
      const message = {role:'user',source:{kind:'user',rpcId},content:parts.map(text=>({type:'text',text}))};
      session.append('user/message',message);
      listeners.get('agent/inbox/claimed')?.({agent,message,turn:1});
    },
    finish() { listeners.get('session/event')?.(session,{type:'turn/end'}); },
    stream(signal,next) { return listeners.get('llm/stream')({sessionId,signal},next); },
    accept(text) {
      return session.append('user/message', {
        role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }],
      });
    },
    async prepare({ otherPlugin = false, signal = new AbortController().signal } = {}) {
      const sections = otherPlugin ? [other] : [];
      for (const entry of contexts.values()) {
        const text = await entry.text({ agent, signal });
        if (text) sections.push({ name: entry.name, text });
      }
      if (sections.length) {
        const body = sections.map(section => section.text).join('\n\n')
          .replace(/<\/system-reminder\s*>/giu, tag => `<\\${tag.slice(1)}`);
        session.append('user/message', {
          role: 'user', source: { kind: 'runtime-context', form: 'snapshot', sections },
          content: [{ type: 'text', text: `<system-reminder>\n宿主追加的运行时上下文。\n\n${body}\n</system-reminder>` }],
        });
      }
      return session.surface.nodes.map(seq => session.eventAt(seq).data);
    },
  };
}

test('独立 B 站在请求组包时刷新角色事实与有来源的已批准习惯', async t => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'surf-whale-request-'));
  const previousEnv = { DSH_HOME: process.env.DSH_HOME, SURFCORE_ROOT: process.env.SURFCORE_ROOT };
  const previousFetch = globalThis.fetch;
  t.after(() => {
    for (const [name, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    globalThis.fetch = previousFetch;
    const target = fs.realpathSync(scratch);
    assert.equal(path.dirname(target), fs.realpathSync(os.tmpdir()));
    assert.match(path.basename(target), /^surf-whale-request-[\w-]+$/u);
    fs.rmSync(target, { recursive: true });
  });
  process.env.DSH_HOME = path.join(scratch, 'dsh');
  process.env.SURFCORE_ROOT = path.join(scratch, 'qqbot');
  globalThis.fetch = () => { throw Error('Fixture network is disabled'); };
  fs.mkdirSync(path.join(process.env.SURFCORE_ROOT, 'src'), { recursive: true });
  fs.writeFileSync(path.join(process.env.SURFCORE_ROOT, 'src', 'bridge.js'), '// fixture');
  fs.writeFileSync(path.join(process.env.SURFCORE_ROOT, 'config.json'), '{}');
  const state = path.join(process.env.DSH_HOME, 'surfcore');
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, 'config.json'), JSON.stringify({
    version: 1, memoryCard: { enabled: true }, persona: { injectInBili: true },
  }));

  const [{ registerWhaleSharedContext, boundCharacter, recordExperience, sharedView, makeBiliActionQuestionPacket }, roles,
    { runMemoryCardMaintenance }, { ownerGrowthCommand }, { growthEvidence }] = await Promise.all([
    import('../plugins/surfcore/lib/whale-memory.js'), import('../src/character-persona.js'),
    import('../plugins/surfcore/lib/memory-card.js'), import('../src/role-growth.js'), import('../src/memory-use.js'),
  ]);

  assert.equal(typeof registerWhaleSharedContext, 'function');
  const roleId = 'whale-request-fixture';
  roles.createCharacter({ id: roleId, name: '观潮', personaText: '# 角色卡：观潮\n## 表达方式\n用确切的词记下看见的事。' });
  roles.switchCharacter(roleId);
  const role = roles.readCurrentCharacter();
  const binding = { character: roleId };
  const start = boundCharacter(binding);
  const paths = roles.activeMemoryPaths();
  const revokedVideo = 'BV11Whale001';
  const revokedFact = '青石拱桥旁边有一排桂花树';
  const controlFact = '白塔的展柜中摆着一只木钟';
  const habit = '选片时可以自然提起自己喜欢看纪录片。';
  const now = Date.now();
  for (const [index, [bvid, text]] of [[revokedVideo, revokedFact], ['BV11Whale002', controlFact]].entries()) {
    const clock = t.mock.method(Date, 'now', () => now - (2 - index) * 86_400_000);
    try {
      assert.equal(recordExperience(binding, start, { kind: 'frames', bvid, text }), true);
      assert.equal(recordExperience(binding, start, { kind: 'shared-thought', bvid, text: '我喜欢看纪录片。' }), true);
    } finally {
      clock.mock.restore();
    }
  }
  assert.equal((await runMemoryCardMaintenance()).ok, true);
  let message = 0;
  const command = text => ownerGrowthCommand({
    dir: paths.dir, role, owner: '7', sender: '7', key: 'private:7', message: String(++message),
    command: '/growth ' + text, currentRole: roles.readCurrentCharacter,
    resolveEvidence: (refs, scene) => growthEvidence(paths, refs, scene),
  });
  const proposal = /^([a-f0-9]+) pending \[shared\] /u.exec(command('list'))?.[1];
  assert.ok(proposal, '两次独立观看及自述生成待批准的共享偏好');
  const ticket = command('preview ' + proposal).split(' ').at(-1);
  command(`approve ${proposal} ${ticket}`);
  assert.match(command('apply ' + proposal), /已应用/u);

  const sessionId = 'bili-whale-request-fixture';
  let active = sessionId;
  const checks = [];
  const expectedIdentity = `${role.id}/${role.epoch}`;
  const opts = {
    readBinding: () => binding,
    recognizesSession: id => id === sessionId,
    isCurrentSession(id, identity) {
      checks.push({ id, identity });
      return id === active && (identity === undefined || identity === expectedIdentity);
    },
    log: () => {},
  };
  assert.equal(registerWhaleSharedContext({ get: () => undefined }, opts), false);
  const host = makeHost(sessionId);
  assert.ok(registerWhaleSharedContext(host.ctx, opts));
  assert.ok(host.contexts.has('surfcore:whale-shared'));

  host.accept('先聊聊这周在 B 站看的片子。');
  const first = await host.prepare({ otherPlugin: true });
  assert.deepEqual(checks, [{ id: sessionId, identity: undefined }, { id: sessionId, identity: expectedIdentity }]);
  for (const text of [revokedFact, controlFact, habit, '观潮']) {
    assert.ok(JSON.stringify(first).includes(text), `首个模型请求遗漏：${text}`);
  }
  const initialRuntime = structuredClone(host.session.eventAt(2));
  const nextTask = '这是已接纳的下一条 B 站来信。';
  const accepted = host.accept(nextTask);

  const before = fs.readFileSync(paths.json, 'utf8');
  const restricted = JSON.parse(before);
  const source = restricted.records.find(record => record.sourceId === `bili-frame:${revokedVideo}`);
  assert.ok(source);
  source.sensitive = true;
  fs.writeFileSync(paths.json, JSON.stringify(restricted));
  assert.match(command('verify ' + proposal), /^inactive-evidence/u);
  assert.ok(!sharedView(binding).memory.includes(revokedFact));

  const revised = await host.prepare();
  const text = JSON.stringify(revised);
  for (const stale of [revokedFact, habit]) assert.ok(!text.includes(stale), `实际模型消息仍出现撤回内容：${stale}`);
  for (const visible of [controlFact, '观潮', nextTask]) assert.ok(text.includes(visible), `实际模型消息遗漏：${visible}`);
  assert.deepEqual(revised[1].source.sections, [host.other], '仅清理本插件的具名段落');
  assert.ok(revised[1].content[0].text.includes('别的插件继续提供本轮信息 <\\/system-reminder>'));
  assert.deepEqual(host.session.eventAt(2), initialRuntime, '原运行时日志仍可回查');
  assert.equal(host.session.eventAt(accepted).data.content[0].text, nextTask);

  fs.writeFileSync(paths.json, before);
  assert.match(command('verify ' + proposal), /^applied/u);
  const restored = JSON.stringify(await host.prepare());
  for (const visible of [revokedFact, controlFact, habit, nextTask]) assert.ok(restored.includes(visible));

  active = 'another-session';
  const staleSession = JSON.stringify(await host.prepare());
  for (const stale of [revokedFact, controlFact, habit]) assert.ok(!staleSession.includes(stale), '旧会话不应继续收到当前角色的记忆');
  assert.ok(staleSession.includes(nextTask));
  assert.ok(staleSession.includes('别的插件继续提供本轮信息'));

  active = sessionId;
  const question = '那句原话贴一下，你真的亲自取过这条视频的分镜吗？';
  const coordinates = {type:1,bvid:revokedVideo,parent:'512'};
  const packet = makeBiliActionQuestionPacket([{text:question,coordinates}]);
  assert.ok(packet.includes(question));
  assert.doesNotMatch(packet,/我能确认取过|暂时确认不了/u,'待发收件内容只保存公开问题');
  for (const text of ['这条视频真有趣','作者亲自取过这条视频的分镜吗？',
    '你真的亲自取过BV11Whale002的分镜吗？','你是真的玩过原神吗？',
    '这条视频里说的是绝区零，你自己真的玩过原神吗？',
    '还有借鉴尼尔歌姬你认真的？你当这里没人玩过尼尔是吧？']) {
    assert.equal(makeBiliActionQuestionPacket([{text,coordinates}]),'');
  }
  const signal = new AbortController().signal;
  host.claim([packet],'unrelated-request');
  assert.doesNotMatch(JSON.stringify(await host.prepare({signal})),/【B站回忆核对】/u);
  host.claim([packet],'bili-whale-listen-'+'a'.repeat(64));
  const action = JSON.stringify(await host.prepare({signal}));
  assert.match(action,/【B站回忆核对】[\s\S]*来信 512[\s\S]*我能确认取过这条视频的分镜/u);
  assert.match(action,/暂时没找到可引用的原话摘录/u,'当前公开问题只允许回复公开评论原话');
  assert.equal(host.stream(signal,()=>true),true);
  fs.writeFileSync(paths.json,JSON.stringify(restricted));
  const denial = await host.stream(signal,()=>assert.fail('撤回的旧组包已抵达模型')).next();
  assert.equal(denial.value.reason.failure.code,'INVALID_REQUEST');
  const afterWithdrawal = JSON.stringify(await host.prepare({signal}));
  assert.match(afterWithdrawal,/【B站回忆核对】[\s\S]*暂时确认不了/u);
  assert.doesNotMatch(afterWithdrawal,/我能确认取过这条视频的分镜/u);
  host.finish();
  const ordinary = JSON.stringify(await host.prepare());
  assert.doesNotMatch(ordinary,/【B站回忆核对】/u);
  assert.match(ordinary,/那句原话贴一下/u,'当前公开评论原件仍可回查');
});
