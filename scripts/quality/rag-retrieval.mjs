import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { unit, rankRecall } from '../../src/memory-semantic-rank.js';
import { createEventRecall } from '../../src/memory-search.js';
import { localWeights, requestLocal } from './replay.mjs';

// Cache only during this process. The caller supplies the already scoped rows.
export function createLocalEmbedder({ model = 'qwen3-embedding:0.6b', port = 11434 } = {}) {
  const cache = new Map();
  let ready;
  const stats = { model, requests: 0, texts: 0, inputTokens: 0, elapsedMs: 0 };
  async function embed(texts) {
    await (ready ??= localWeights(model, port, 'embedding'));
    const missing = [...new Set(texts.filter(s => !cache.has(s)))];
    for (let i = 0; i < missing.length; i += 4) {
      const input = missing.slice(i, i + 4);
      const start = Date.now();
      const response = await requestLocal('/api/embed', {
        model, input, truncate: false, keep_alive: '2m',
        options: { num_ctx: 1024, num_gpu: 0, num_batch: 64, num_thread: 4 },
      }, port);
      stats.elapsedMs += Date.now() - start;
      stats.requests++;
      stats.texts += input.length;
      if (stats.inputTokens !== null) {
        stats.inputTokens = Number.isFinite(response.prompt_eval_count) ? stats.inputTokens + response.prompt_eval_count : null;
      }
      if (response.embeddings?.length !== input.length) throw Error('缺失本机向量');
      input.forEach((s, j) => cache.set(s, unit(response.embeddings[j])));
    }
    return texts.map(s => cache.get(s));
  }
  embed.stats = stats;
  return embed;
}

function stamp(value) {
  const at = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(at)) throw Error('记录日期无效');
  return at;
}

export async function createRagRetriever(records, { embed = createLocalEmbedder(), limit = 3 } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 10) throw Error('limit 应在 1–10');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'surfcore-rag-'));
  let closed = false;
  async function retrieve({ query, scope, actor = 'speaker', roleId = 'fixture', asOf }) {
    if (closed || !scope || !actor || !roleId || typeof query !== 'string' || !query.trim()) throw Error('检索条件无效');
    const until = asOf == null ? Infinity : stamp(asOf);
    const rows = records
      .filter(r => !r.sensitive && r.scope === scope && (r.roleId ?? 'fixture') === roleId && (r.actor ?? 'speaker') === actor)
      .map(r => ({ id: r.id, text: r.text, scope, actor, at: stamp(r.at) }))
      .filter(r => r.at <= until);
    const byId = new Map(rows.map(r => [r.id, r]));
    if (byId.size !== rows.length || rows.some(r => !r.id || typeof r.text !== 'string' || !r.text.trim()))
      throw Error('无效或重复的证据');
    if (!rows.length) return { baseline: [], semantic: [], hybrid: [] };

    // Feed the existing qq_recall reader a per-request event shard. Access was
    // resolved above. The transport key gives non-QQ fixtures a valid envelope.
    const shard = await fs.mkdtemp(path.join(dir, 'events-'));
    const key = /^(private|group):\d+$/.test(scope) ? scope : 'private:1';
    const events = rows.toSorted((a,b) => a.at - b.at).map(r => JSON.stringify({
      id: r.id, messageId: r.id, text: r.text, at: r.at, key, role: 'human', sender: actor, senderId: actor,
    }));
    await fs.writeFile(path.join(shard, 'events.jsonl'), events.join('\n'), { mode: 0o600 });
    const lex = createEventRecall({dir: shard}).search(query, { conversationKey: key, limit: 10 });
    const baseline = lex.slice(0, limit).map(h => byId.get(h.id));
    const lexical = new Map(lex.map(h => [h.id, h.coverage]));
    const encoded = await embed([query, ...rows.map(r => r.text)]);
    if (encoded.length !== rows.length + 1) throw Error('缺失查询或证据向量');
    const { semantic, hybrid } = rankRecall(rows, encoded, lexical, limit);
    const exportRows = result => result.map(r => ({ ...r, at: new Date(r.at).toISOString() }));
    return {
      baseline: exportRows(baseline),
      semantic: exportRows(semantic),
      hybrid: exportRows(hybrid),
    };
  }
  async function close() {
    closed = true;
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
  return { retrieve, close };
}
