import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'surfcore-carrier-quality-'));
process.env.DSH_HOME = path.join(tmp, 'dsh');
process.env.SURFCORE_ROOT = path.join(tmp, 'repo');
process.env.BILI_ME_MID = '54321';
const stateDir = path.join(process.env.DSH_HOME, 'surfcore');
const write = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
};
write(path.join(process.env.SURFCORE_ROOT, 'src', 'bridge.js'), {});
write(path.join(process.env.SURFCORE_ROOT, 'config.json'), { ownerQQ: '12345' });
write(path.join(stateDir, 'config.json'), {
  version: 1,
  admin: { displayName: '屋主', qq: '12345' },
  memoryCard: { enabled: true },
  pet: { chat: { enabled: true, remember: true } },
});
const { createCharacter, switchCharacter, characterPaths } = await import('../src/character-persona.js');
const { createInteractionOutcome } = await import('../src/interaction-outcome.js');
const { biliInteraction } = await import('../plugins/surfcore/tools/lib/interaction-feedback.mjs');
const { pullFeed } = await import('../plugins/surfcore/tools/lib/msgfeed.mjs');
const { createPetChatService } = await import('../plugins/surfcore/lib/pet-chat.js');

test('two real pet chat submissions and simulated Bilibili reply feed keep receipts and ownership distinct', async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const id of ['role-a', 'role-b']) createCharacter({ id, name: id, personaText: '# 我是' + id });
    switchCharacter('role-a');
    const p = characterPaths('role-a');
    const pet = createPetChatService({ stateDir });
    let prompt;
    const voiceComplete = async (req) => {
      prompt = req.system;
      return { text: '我们再听一遍吧。' };
    };
    const one = await pet.chat({ text: '要听音乐吗', voiceComplete });
    const two = await pet.chat({ text: '我们再听一遍吧。', voiceComplete });
    assert.equal(one.ok, true);
    assert.equal(two.ok, true);
    assert.doesNotMatch(prompt, /\[object Object\]/);
    assert.match(prompt, /屋主/);
    const petFacts = createInteractionOutcome({ dir: path.join(p.dir, 'pet'), channel: 'pet' }).events();
    assert.equal(petFacts.filter((e) => e.receipt === 'pet-history').length, 2);
    assert.equal(petFacts.filter((e) => e.kind === 'reaction' && e.basis === 'adjacent').length, 1);
    const bili = biliInteraction();
    const data = { code: 0, id: '910', subject: '830', type: '1', text: '云来这边坐。' };
    assert.equal(bili.published({ ...data, code: 1 }), false);
    assert.equal(bili.published({ ...data, id: Number.MAX_SAFE_INTEGER + 10 }), false);
    assert.ok(bili.published(data));
    const when = Math.ceil(Date.now() / 1000);
    globalThis.fetch = async () =>
      Response.json({
        code: 0,
        data: {
          items: [
            {
              id: '1',
              reply_time: when,
              user: { mid: '34567' },
              item: {
                business_id: 1,
                subject_id: '830',
                source_id: '971',
                target_id: '910',
                source_content: '真的吗',
              },
            },
            {
              id: '2',
              reply_time: when,
              user: { mid: '76543' },
              item: {
                business_id: 1,
                subject_id: '831',
                source_id: '972',
                target_id: '910',
                source_content: '无关内容',
              },
            },
          ],
        },
      });
    await pullFeed('reply', { headers: {} });
    await pullFeed('reply', { headers: {} });
    const facts = createInteractionOutcome({ dir: p.biliDir, channel: 'bili' }).events();
    assert.equal(facts.filter((e) => e.kind === 'sample').length, 1);
    assert.equal(facts.filter((e) => e.kind === 'reaction' && e.basis === 'quote').length, 1);
    assert.equal(facts.filter((e) => e.receipt === 'bili-api').length, 1);
    assert.doesNotMatch(JSON.stringify([...facts, ...petFacts]), /34567|76543|无关内容|云来这边坐|再听一遍/);
    fs.writeFileSync(path.join(stateDir, 'config.json'), '{broken');
    assert.equal(bili.published({ ...data, id: '912' }), false);
    const fallback = await pet.chat({ text: '还有别的歌吗', voiceComplete });
    assert.equal(fallback.ok, true);
    assert.equal(
      createInteractionOutcome({ dir: path.join(p.dir, 'pet'), channel: 'pet' }).events().length,
      petFacts.length
    );
    switchCharacter('role-b');
    assert.equal(bili.published({ ...data, id: '911' }), false);
    assert.equal(
      fs.existsSync(path.join(characterPaths('role-b').biliDir, 'interaction-outcome.sqlite')),
      false
    );
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
