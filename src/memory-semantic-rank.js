import { gramsOf } from './memory-search.js';

export function unit(vector) {
  if (!Array.isArray(vector) || !vector.length || !vector.every(Number.isFinite)) throw Error('无效的本机向量');
  const norm = Math.sqrt(vector.reduce((s, x) => s + x * x, 0));
  if (!(norm > 0)) throw Error('空向量');
  return vector.map(x => x / norm);
}

function similarity(a, b) {
  if (a.length !== b.length) throw Error('向量维度不一致');
  return a.reduce((s, x, i) => s + x * b[i], 0);
}

const correction = /改(?:在|为|成|到|去|期|主意)|更正|取消|调到|推迟|提前|换(?:成|到|在)|变更|作废|不再|最后定|重新定|纠正/u;
const semanticFloor = 0.55;


function related(a, b, vectors) {
  const left = gramsOf(a.text), right = gramsOf(b.text);
  const overlap = [...left].filter(g => right.has(g)).length;
  return (overlap >= 2 && overlap / Math.min(left.size, right.size) >= 0.2) ||
    similarity(vectors.get(a.id), vectors.get(b.id)) >= 0.72;
}

// The time expansion takes one anchor and at most one later correction.
// A synthetic topic label, question category and answer key never enter ranking.
function withCorrection(ranked, rows, vectors, limit) {
  const first = ranked[0];
  if (!first || limit < 2) return ranked.slice(0, limit);
  const latest = rows.filter(r => r.at > first.at && correction.test(r.text) && related(first, r, vectors))
    .sort((a, b) => b.at - a.at)[0];
  if (latest) return [latest, first, ...ranked.filter(r => r !== latest && r !== first)].slice(0, limit);
  if (correction.test(first.text)) {
    const prior = rows.filter(r => r.at < first.at && related(first, r, vectors)).sort((a,b) => b.at - a.at)[0];
    if (prior) return [first, prior, ...ranked.filter(r => r !== first && r !== prior)].slice(0, limit);
  }
  return ranked.slice(0, limit);
}

export function rankRecall(rows, encoded, lexical, limit) {
  if (encoded.length !== rows.length + 1) throw Error('缺失向量');
  const [queryVector, ...documentVectors] = encoded.map(unit);
  const vectors = new Map(rows.map((r, i) => [r.id, documentVectors[i]]));
  const ranked = rows.map(r => {
    const cos = similarity(queryVector, vectors.get(r.id));
    const coverage = lexical.get(r.id) ?? 0;
    return { r, cos, coverage, score: cos + 0.15 * coverage };
  }).filter(x => x.coverage > 0 || x.cos >= semanticFloor)
    .sort((a,b) => b.score - a.score || b.r.at - a.r.at).map(x => x.r);
  return {semantic:ranked.slice(0, limit), hybrid:withCorrection(ranked, rows, vectors, limit)};
}
