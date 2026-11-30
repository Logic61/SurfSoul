import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reviewPending } from './quality/rate.mjs';
import { assess, blind, replay } from './quality/replay.mjs';

const question = (id, channel = 'qq', family) => ({
  id, channel, ...(family ? { family } : {}), suite: family ? 'cross' : 'persona',
  prompt: family ?? id, rubric: '虚构评分条件',
});

async function frozenSheet(cases, left, right) {
  const before = await replay(cases, { label: 'fixture-before' }, async ({ id }) => ({ text: left[id] }));
  const after = await replay(cases, { label: 'fixture-after' }, async ({ id }) => ({ text: right[id] }));
  const { sheet, seal } = blind(cases, before, after);
  sheet.judge = { type: 'human', id: 'fixture-rater' };
  return { sheet, seal, before, after };
}

async function walkthrough(sheet, answers) {
  const displayed = [];
  const asked = [];
  const saves = [];
  await reviewPending(sheet, {
    print: (...lines) => displayed.push(lines.join(' ')),
    ask: async (prompt) => {
      assert.ok(answers.length, 'no unexpected additional prompt');
      asked.push(prompt);
      return answers.shift();
    },
    save: (snapshot) => saves.push(structuredClone(snapshot)),
  });
  assert.deepEqual(answers, [], 'every expected answer was used');
  return { displayed, asked, saves };
}

test('exact matches still require human scores, while failed and split-silence pairs take priority', async () => {
  const cases = [question('ordinary'), question('identical'), question('identical-other-context'), question('quiet-pair'),
    question('one-quiet'), question('failed')];
  const common = { identical: '同一句回复。', 'identical-other-context': '同一句回复。', 'quiet-pair': '<silence>', failed: '' };
  const { sheet, seal, before, after } = await frozenSheet(cases,
    { ...common, ordinary: '说完了。', 'one-quiet': '<silence>' },
    { ...common, ordinary: '说完了！', 'one-quiet': '答复。' });
  const initial = structuredClone(sheet);
  const { displayed, asked, saves } = await walkthrough(sheet,
    ['2220', '0001 0001 =', '1000 2120 B', '2000 1000 A', '2210', '1111', '0120']);

  assert.deepEqual(displayed.filter(line => /^\n[\w-]+ ·/u.test(line)).map(line => line.split(' · ')[0].trim()),
    ['failed', 'one-quiet', 'ordinary', 'identical', 'identical-other-context', 'quiet-pair']);
  assert.equal(asked.filter(line => line.startsWith('A 四位')).length, 4,
    'an identical error requires two ratings, and one four-digit answer cannot score a failed pair');
  assert.equal(asked.filter(line => line.startsWith('相同回答')).length, 3);
  assert.equal(displayed.filter(line => line === 'A = B  同一句回复。').length, 2,
    'same text in two different cases is still rated per context');
  assert.ok(displayed.includes('A = B  〔沉默〕'));
  assert.equal(displayed.filter(line => line.endsWith('〔回放失败〕')).length, 2);
  assert.equal(saves.length, cases.length);
  assert.deepEqual(sheet.rows.map(({ id, alternatives }) => ({ id, alternatives })),
    initial.rows.map(({ id, alternatives }) => ({ id, alternatives })));
  assert.equal(sheet.runId, seal.runId);
  assert.equal(sheet.rows[1].preference, 'tie');
  assert.equal(sheet.rows[4].preference, 'B');
  assert.equal(sheet.rows[1].ratings[0].persona, 2);
  assert.equal(sheet.rows[2].ratings[0].persona, 1);
  assert.ok(sheet.rows[2].ratings.every(score => score.critical));
  assert.deepEqual(sheet.rows[1].ratings[0], sheet.rows[1].ratings[1]);
  assert.equal(assess(cases, before, after, sheet, seal).reviewed, cases.length);
  assert.equal(assess(cases, before, after, sheet, seal).verdict, 'insufficient-evidence');
});

test('same three-carrier views allow one rating; interrupted reviews keep the original blind ballot', async () => {
  const cases = ['views-equal', 'views-failed'].flatMap(family =>
    ['qq', 'pet', 'bili'].map(channel => question(`${family}-${channel}`, channel, family)));
  const texts = Object.fromEntries(cases.map(({ id }) => [id, id === 'views-failed-pet' ? '' : id]));
  const { sheet, seal, before, after } = await frozenSheet(cases, texts, texts);
  const first = await walkthrough(sheet, ['0001 0001 =', '2110', 'Q']);
  const resumed = structuredClone(first.saves.at(-1));
  assert.equal(resumed.rows[0].preference, 'tie');
  assert.equal(resumed.rows[1].preference, null);
  assert.deepEqual(resumed.groups.map(group => group.consistency), [[null, null], [null, null]]);

  const second = await walkthrough(resumed, ['2110', '2110', '2110', '2110', '2', '2', '1 0']);
  assert.ok(!second.displayed.some(line => /^\nviews-equal-qq ·/u.test(line)));
  assert.ok(second.asked.some(line => line.startsWith('相同三端')));
  assert.equal(second.asked.filter(line => line.startsWith('三端像同一人')).length, 2,
    'a matching failed group cannot use the one-score shortcut');
  assert.deepEqual(resumed.groups.map(group => group.consistency), [[2, 2], [1, 0]]);
  assert.deepEqual(resumed.rows[0], first.saves.at(-1).rows[0]);
  assert.equal(resumed.runId, seal.runId);
  const report = assess(cases, before, after, resumed, seal);
  assert.equal(report.reviewed, cases.length);
  assert.equal(report.crossReviewed, 2);
  const completed = structuredClone(resumed);
  const reopened = await walkthrough(resumed, []);
  assert.deepEqual(reopened.saves, []);
  assert.deepEqual(resumed, completed);
});
