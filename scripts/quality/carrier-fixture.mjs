// Private IPC entry point. No inherited state, model credentials, gateway or browser.
import fs from 'node:fs';
import path from 'node:path';
import { mock } from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = process.env.SURFCORE_ROOT;
const home = process.env.DSH_HOME;
const state = path.join(home || '', 'surfcore');
const repo = fileURLToPath(new URL('../../', import.meta.url));
const unavailable = () => {
  throw new Error('Fixture network is disabled');
};
function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), {
    mode: 0o600,
  });
}
function textParts(parts) {
  return parts
    .filter((p) => p.type === 'text')
    .map((p) => p.text)
    .join('\n\n');
}

// Register the normal SnowLuma tool definitions on a read-only in-memory server.
// The text-only host fixture advertises the three tools required for this turn.
// No callback is retained, and registration cannot read the operator's config.
async function qqTextTools() {
  const { z } = await import('zod');
  const { EMOTION_LABELS } = await import('../../src/sticker-semantics.js');
  const { QWEN_VOICE_LANGUAGES } = await import('../../src/qwen-voice.js');
  const names = new Set(['qq_send_message', 'qq_mark_read', 'qq_close_conversation']);
  const tools = [];
  class McpServer {
    tool(name, description, shape) {
      if (names.has(name))
        tools.push({
          name: 'mcp__snowluma__' + name,
          description,
          parameters: z.toJSONSchema(z.object(shape), {
            target: 'draft-7',
            unrepresentable: 'any',
          }),
        });
    }
    connect() {}
  }
  const source = fs
    .readFileSync(path.join(repo, 'src', 'mcp-snowluma-safe.js'), 'utf8')
    .replace(/^import .*;\r?\n/gm, '')
    .replace(
      'const __dirname = path.dirname(fileURLToPath(import.meta.url));',
      'const __dirname = fixtureDir;'
    )
    .replace(
      'await server.connect(new StdioServerTransport());',
      'server.connect(new StdioServerTransport());'
    );
  vm.runInNewContext(source, {
    McpServer,
    StdioServerTransport: class {},
    z,
    EMOTION_LABELS,
    QWEN_VOICE_LANGUAGES,
    fixtureDir: path.join(root, 'src'),
    path,
    fs: { readFileSync: () => '{}' },
    process: { env: {} },
    URL,
    fetch: unavailable,
  });
  if (tools.length !== names.size) throw new Error('QQ text tool registration incomplete');
  return tools;
}

async function qq(data) {
  const { bridgeHarness } = await import('../audit-bridge-harness.mjs');
  const { createOpenAiAdapter } = await import('../../plugins/surfcore/lib/qq-codex-provider.js');
  const { filterMemoryCardPromptForScene } = await import('../../src/scene-scope.js');
  const { extractPresetPrefix } = await import('../../src/preset-prompt.js');
  const preset = extractPresetPrefix(
    fs.readFileSync(
      path.join(repo, 'dsh', 'agent-presets', 'qq-chat-v2', 'agent.cordis.yml'),
      'utf8'
    )
  );
  if (!preset) throw new Error('QQ preset prefix missing');
  const key = data.owner ? 'private:123' : 'group:456';
  const memory = filterMemoryCardPromptForScene(data.memory, key, {
    honorAudience: true,
    groupExcludePrivate: true,
  });
  const h = await bridgeHarness({
    globals: { Date },
    character: { id: 'fixture', name: data.roleName, persona: data.persona },
    config: { socialV2: { proactive: { enabled: false }, sticker: { enabled: false } } },
    files: {
      ['dsh/surfcore/characters/fixture/bili/whale-diary' + (data.owner ? '-private' : '') + '.md']:
        memory,
    },
  });
  try {
    h.setMode('reserved2');
    h.setReady(true);
    let seq = 0;
    for (const row of [...data.context, { role: 'user', text: data.prompt }]) {
      const id = String(++seq);
      if (row.role === 'assistant')
        h.recordSentMessagesV2(key, [{ text: row.text, messageId: id }]);
      else
        h.appendSocialV2Message(
          key,
          data.owner ? '主人' : '群友',
          row.text,
          row.text,
          false,
          data.owner,
          id,
          [],
          data.owner ? '123' : '789'
        );
    }
    await h.sendWakePromptV2(key, 'question');
    const delivered = h.calls.prompts.at(-1);
    if (!delivered?.content?.length) throw new Error('QQ mock host did not receive wake prompt');
    let value;
    const adapter = createOpenAiAdapter(
      {},
      async (req) => {
        value = {
          system: req.system,
          messages: req.input.map((block) => ({ role: 'user', content: block.text })),
          capture: {
            boundary: 'QQ bridge wake → OpenAI-compatible adapter input',
            route: 'gpt-4o',
            tools: 'three registered text tools in an offline host',
            memorySource: data.owner ? 'private diary' : 'public diary',
          },
        };
        return { output: { action: 'end', arguments: '{}', text: '', note: 'fixture' } };
      },
      undefined,
      { stateDir: path.join(h.temp, 'state') }
    );
    await Array.fromAsync(
      adapter.stream({
        model: 'gpt-4o',
        system: preset,
        sessionId: delivered.sessionId,
        messages: [{ role: 'user', content: delivered.content }],
        tools: await qqTextTools(),
      })
    );
    if (!value) throw new Error('QQ provider failed to capture a request');
    return value;
  } finally {
    await h.close();
  }
}

async function pet(data) {
  const { createPetChatService } = await import('../../plugins/surfcore/lib/pet-chat.js');
  write(path.join(state, 'pet', 'chat', 'history-default.json'), {
    messages: data.context.map((row, i) => ({
      ...row,
      at: Date.now() - 1000 * (data.context.length - i),
      modality: 'text',
    })),
  });
  let value;
  const ctx = {
    get(name) {
      if (name === 'agentDefaultModel')
        return { currentSelection: () => ({ provider: 'fixture', model: 'fixture' }) };
      if (name === 'llm')
        return {
          async *stream(options) {
            value = {
              system: options.system,
              messages: options.messages.map((m) => ({
                role: m.role,
                content: textParts(m.content),
              })),
              capture: { boundary: 'pet chat → llm.stream', modality: 'text' },
            };
            yield { type: 'text-delta', text: '收到。' };
            yield { type: 'finish', reason: { kind: 'stop' } };
          },
        };
    },
  };
  const service = createPetChatService({ ctx, stateDir: state });
  await service.chat({ text: data.prompt, modality: 'text', allowScreenLook: false });
  if (!value) throw new Error('Pet llm.stream did not receive the turn');
  return value;
}

async function bili(data) {
  const since = Math.floor(Date.now() / 1000);
  const rows = [...data.context, { role: 'user', text: data.prompt }];
  const thread = rows.map((row, i) => ({
    rpid_str: String(i + 100),
    root_str: i === 0 ? '0' : '100',
    parent_str: i === 0 ? '0' : String(i + 99),
    mid: row.role === 'assistant' ? '888' : '789',
    ctime: since - (rows.length - 1 - i),
    content: { message: row.text },
  }));
  const incoming = thread.at(-1);
  const feed = [{
    id: '1', reply_time: since, user: { mid: incoming.mid, nickname: '读者' },
    item: {
      subject_id: '1001', business_id: 1, root_id: incoming.root_str,
      source_id: incoming.rpid_str, target_id: incoming.parent_str,
      source_content: data.context.length ? '' : data.prompt,
      uri: `https://www.bilibili.com/video/av1001/#reply${incoming.rpid_str}`,
    },
  }];
  // Model the real wake payload. For a partial notification the scheduler resolves the exact thread.
  const reads = [];
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    if (u.origin !== 'https://api.bilibili.com') unavailable();
    reads.push(u.pathname);
    if (u.pathname === '/x/msgfeed/reply') return Response.json({ code: 0, data: { items: feed } });
    if (u.pathname === '/x/v2/reply/reply' && u.searchParams.get('root') === '100')
      return Response.json({ code: 0, data: { root: thread[0], replies: thread.slice(1) } });
    unavailable();
  };
  write(path.join(state, 'bili', 'credentials.json'), {});
  write(path.join(state, 'bili', 'whale-listen.json'), { lastSeen: since - 1 });
  write(process.env.SURFCORE_BILI_CONFIG, {
    listen: { comment: true, allDay: true, scope: 'reply', dm: false, live: false },
    self: { mid: '888' },
  });
  const { startScheduler } = await import('../../plugins/surfcore/lib/scheduler.js');
  let session;
  const ctx = {
    sessions: { get: (id) => ({ id }) },
    permissionPresets: { current: () => 'workspace-write', set: () => {} },
    sessionController: {
      inspect: async () => ({}),
      create: async () => ({}),
      prompt: async (args) => {
        session = args;
        return { accepted: true };
      },
    },
  };
  const scheduler = startScheduler(ctx, {
    dshHome: home,
    cwd: root,
    biliMjs: path.join(root, 'tools', 'bili.mjs'),
  });
  try {
    await scheduler.listenTick();
  } finally {
    scheduler.stop();
  }
  if (!session) throw new Error('Bili mock session did not receive the comment wake');
  const wake = textParts(session.content)
    .replaceAll(root, '<fixture-workspace>')
    .replaceAll(home, '<fixture-dsh>');
  return {
    system: '',
    messages: [{ role: 'user', content: wake }],
    capture: {
      boundary: 'Bili sessionController.prompt with admitted comment batch',
      hostSystem: 'unobserved',
      reads,
    },
  };
}

if (
  !process.send ||
  !root ||
  !home ||
  path.dirname(root) !== process.cwd() ||
  path.dirname(home) !== process.cwd()
) {
  throw new Error('Carrier fixture must run in its isolated IPC workspace');
}
process.once('message', async (data) => {
  try {
    mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 15, 4, 0) });
    globalThis.fetch = unavailable;
    data.roleName = data.persona.match(/^#\s*([^\n#]{1,40})/m)?.[1]?.trim() || '云团';
    write(path.join(root, 'config.json'), {});
    write(path.join(root, 'src', 'bridge.js'), '// fixture');
    write(path.join(root, 'roles', 'fixture.md'), data.persona);
    write(path.join(state, 'config.json'), {
      persona: { file: 'roles/fixture.md' },
      memoryCard: { enabled: true },
      pet: { chat: { enabled: true, remember: false } },
    });
    write(path.join(state, 'memory', 'memory-card-prompt-' + data.channel + '.md'), data.memory);
    const value = await { qq, pet, bili }[data.channel](data);
    process.send({ ok: true, value }, () => process.disconnect());
  } catch (error) {
    process.send({ ok: false, error: String(error.message) }, () => process.disconnect());
  }
});
