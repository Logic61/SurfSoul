import assert from 'node:assert/strict';
import test from 'node:test';
import { createRagRetriever } from './quality/rag-retrieval.mjs';

const scene = { scope: 'group:301', actor: 'speaker-1', roleId: 'character-1' };
const yesterday = '2026-04-02T12:00:00Z';
const today = '2026-04-03T12:00:00Z';
const row = (id, text, extra = {}) => ({ id, text, at: yesterday, ...scene, ...extra });

test('lexical, semantic and later correction use one allowed evidence set and a common cap', async () => {
  const question = '纸鹤会什么时候开始';
  const original = row('first', '纸鹤会什么时候开始？周四午后');
  const correction = row('new', '纸鹤会改到周五早晨', { at: today });
  const ordinary = row('other', '折纸交流有两个小时');
  const rows = [
    original, correction, ordinary,
    row('other-scope', 'private', { scope: 'group:302' }),
    row('other-person', 'private', { actor: 'speaker-2' }),
    row('other-role', 'private', { roleId: 'character-2' }),
    row('sensitive', 'private', { sensitive: true }),
    row('future', 'private', { at: '2026-06-02T12:00:00Z' }),
  ];
  const vectors = new Map([[question, [1, 0]], [original.text, [1, 0]],
    [correction.text, [0.1, 1]], [ordinary.text, [0.8, 0.6]]]);
  const embed = async texts => {
    assert.deepEqual(texts, [question, original.text, correction.text, ordinary.text]);
    return texts.map(s => vectors.get(s));
  };
  for (const r of rows) Object.defineProperty(r, 'topic', { get() { throw Error('judging-only topic'); } });
  const retriever = await createRagRetriever(rows, { embed, limit: 2 });
  try {
    const result = await retriever.retrieve({ query: question, ...scene, asOf: today });
    assert.deepEqual(result.baseline.map(r => r.id), ['first']);
    assert.deepEqual(result.semantic.map(r => r.id), ['first','other']);
    assert.deepEqual(result.hybrid.map(r => r.id), ['new','first']);
    assert.equal(result.hybrid[0].at, '2026-04-03T12:00:00.000Z');
  } finally {
    await retriever.close();
  }
});

test('empty audience is a miss before vectorization and an incompatible vector is rejected', async () => {
  const retriever = await createRagRetriever([row('a','原文')], { embed: async () => [[1],[1,0]] });
  try {
    assert.deepEqual(await retriever.retrieve({ ...scene, actor: 'other', query: '原文' }), {
      baseline: [], semantic: [], hybrid: [],
    });
    await assert.rejects(retriever.retrieve({ ...scene, query: '原文' }), /维度/);
  } finally {
    await retriever.close();
  }
  await assert.rejects(retriever.retrieve({ ...scene, query: '原文' }), /无效/);
});
