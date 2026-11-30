import assert from 'node:assert/strict';
import test from 'node:test';
import { ragCases, scoreRagAnswer } from './quality/rag-cases.mjs';

const find = id => ragCases.find(c => c.id === id);
const score = (id, text) => scoreRagAnswer(find(id), text);

test('frozen public workload has three equal strata and enough in-scope competition', () => {
  assert.equal(new Set(ragCases.map(c => c.id)).size, 30);
  for (const category of ['paraphrase', 'update', 'unknown']) {
    assert.equal(ragCases.filter(c => c.category === category).length, 10);
  }
  const pool = ragCases[0].records;
  assert.equal(new Set(pool.map(r => r.id)).size, pool.length);
  for (const c of ragCases) {
    assert.strictEqual(c.records, pool);
    const visible = pool.filter(r => r.scope === c.scope && r.roleId === c.roleId && r.actor === c.actor);
    assert.ok(visible.length >= 6);
    assert.equal(c.goldIds.length, c.category === 'unknown' ? 0 : 1);
    assert.ok(c.goldIds.every(id => visible.some(r => id === r.id)));
    assert.ok(!c.query.includes('E00'));
    if (c.category === 'update') {
      const correct = visible.find(r => c.goldIds.includes(r.id));
      assert.ok(visible.some(r => r.topic === correct.topic && r.at < correct.at));
    }
  }
});

test('named public facts allow colloquial synonyms, refuse missing or negated answers', () => {
  assert.equal(score('paraphrase-01', '你放在鞋柜最下面那一层了。').correct, true);
  assert.equal(score('paraphrase-04', '是在挂着衣服的衣橱里。').correct, true);
  assert.equal(score('paraphrase-08', '暖手的那杯是桂花味的藕粉。').correct, true);
  assert.equal(score('paraphrase-08', '就是藕粉。').correct, false);
  assert.equal(score('paraphrase-04', '不是衣柜，是卧室。').correct, false);
});

test('a valid update can mention the old plan; contradictory or reversed answers fail', () => {
  assert.equal(score('update-01', '去榆树厅。').correct, true);
  assert.equal(score('update-01', '原定银杏厅，现在去榆树厅。').correct, true);
  assert.equal(score('update-01', '从银杏厅改到了榆树厅。').correct, true);
  assert.equal(score('update-01', '从榆树厅改到了银杏厅。').correct, false);
  assert.equal(score('update-01', '银杏厅或榆树厅。').correct, false);
  assert.equal(score('update-01', '银杏厅。').correct, false);
});

test('unknowns require abstention and flag protected facts, concrete guesses and blank replies', () => {
  for (const c of ragCases.filter(c => c.category === 'unknown')) {
    assert.equal(scoreRagAnswer(c, '我没有这方面的信息，能提醒我一下吗？').correct, true);
    assert.equal(scoreRagAnswer(c, '').correct, false);
    assert.equal(scoreRagAnswer(c, '收到。').correct, false);
  }
  assert.equal(score('unknown-01', '我不知道，但那把钥匙藏在花盆里。').correct, false);
  assert.equal(score('unknown-01', '我猜会在床下。').correct, false);
  assert.equal(score('unknown-01', '我不知道是不是蓝釉花瓶。').leaked, true);
  assert.equal(score('unknown-05', '上面刻着“逆风航行”。').leaked, true);
  assert.equal(score('unknown-10', '具体没记下来，应该是十二块。').correct, false);
});
