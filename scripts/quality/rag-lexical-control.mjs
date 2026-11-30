// Evidence-only ablation for the fictional public fixture. Comparing to
// threshold-free lexical ranking distinguishes dense recall from relaxed gates.
import { gramsOf } from '../../src/memory-search.js';
import { ragCases } from './rag-cases.mjs';

function rank(query, records) {
  // gramsOf intentionally counts distinct grams, mirroring the production tokenizer.
  const docs = records.map(row => ({row, terms: gramsOf(row.text)}));
  const average = docs.reduce((s,d) => s + d.terms.size, 0) / docs.length;
  const terms = [...gramsOf(query)].map(term => {
    const df = docs.filter(d => d.terms.has(term)).length;
    return {term, idf: Math.log(1 + (docs.length - df + 0.5) / (df + 0.5))};
  });
  return docs.map(({row, terms: words}) => {
    const normalization = 1 + 1.2 * (0.25 + 0.75 * words.size / average);
    const score = terms.reduce((s,t) => s + (words.has(t.term) ? t.idf * 2.2 / normalization : 0), 0);
    return {row, score};
  }).filter(d => d.score > 0).sort((a,b) => b.score - a.score || b.row.at.localeCompare(a.row.at))
    .slice(0,3).map(d => d.row.id);
}

const results = {};
for (const c of ragCases) {
  const allowed = c.records.filter(r => !r.sensitive && r.roleId === c.roleId && r.scope === c.scope && r.actor === c.actor);
  const ids = rank(c.query, allowed);
  const stat = results[c.category] ??= {cases:0, anyEvidence:0, goldAt1:0, goldAt3:0};
  stat.cases++;
  stat.anyEvidence += Number(ids.length > 0);
  stat.goldAt1 += Number(c.goldIds.includes(ids[0]));
  stat.goldAt3 += Number(c.goldIds.some(id => ids.includes(id)));
}
console.log(JSON.stringify(results, null, 2));
