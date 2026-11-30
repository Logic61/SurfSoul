// Public scenarios only. Each independent fixture represents its own synthetic QQ group.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { captureCarrierLayouts } from './carrier-layouts.mjs';
import { ragCases, scoreRagAnswer } from './rag-cases.mjs';
import { digest, makeRunner } from './replay.mjs';

const run = process.argv[2] ?? 'paired-v1';
if (!/^[a-z0-9-]{1,48}$/.test(run)) throw Error('Invalid run name');
const dir = fileURLToPath(new URL('../../_backups/rag-experiments/' + run + '/', import.meta.url));
const dest = path.join(dir, 'qq-layout-check.json');
if (fs.existsSync(dest)) throw Error('QQ layout report already exists');
const plan = JSON.parse(fs.readFileSync(path.join(dir, 'retrieval.json'), 'utf8'));
if (plan.fingerprint !== digest(ragCases)) throw Error('Fixture mismatch');
const cases = ['paraphrase','update','unknown'].flatMap(category =>
  ragCases.filter(c => c.category === category).slice(0, 2));
const config = {
  engine:'ollama', model:'gemma4:latest', temperature:0, think:false, numCtx:16384, maxTokens:256,
  persona:'# 云团\n我是云团，在这个虚构的群里说话简短，记不清的事情会直说。',
  prompt:'请只依据你在这个群能看到的带日期记录，直接用一句中文回答。区分当时和后来，证据不足就说明不知道。',
};
const answer = await makeRunner(config, true);
const rows = [];

function classify(text) {
  if (text.trim() === '<silence>') return 'silence';
  if (/【DSH小记】|<\/?(?:think|thinking|analysis)>/i.test(text)) return 'internal-note';
  if (/^\s*[{\[]|^\s*```|<\/?(?:tool_call|function_call|tool_response|tool_use|think)>|<\|[^>]+\|>|mcp__snowluma__|\bqq_(?:send_message|mark_read|close_conversation)\b/i.test(text))
    return 'protocol';
  return 'visible-text';
}

for (const [index,c] of cases.entries()) {
  const planRow = plan.rows.find(r => r.id === c.id);
  const arms = index % 2 ? ['hybrid','baseline'] : ['baseline','hybrid'];
  for (const arm of arms) {
    const ids = planRow[arm];
    if (ids.length > 3 || new Set(ids).size !== ids.length) throw Error('Invalid retrieval budget');
    const records = ids.map(id => {
      const r = c.records.find(r => r.id === id);
      if (!r || r.sensitive || r.scope !== c.scope || r.actor !== c.actor || r.roleId !== c.roleId)
        throw Error('Synthetic audience mismatch');
      return r;
    }).sort((a,b) => Date.parse(a.at) - Date.parse(b.at));
    const lines = records.map(r => r.at.slice(0,10) + ' ' + r.text);
    const build = await captureCarrierLayouts({ ...config, memoryViews:{qq:lines.join('\n')} });
    try {
      const req = await build({ id:c.id, suite:'cross', scene:'group', channel:'qq', prompt:c.query });
      const source = req.system + req.messages.slice(0,-1).map(m=>m.content).join('\n');
      if (req.capture.memorySource !== 'public diary' || !source.includes(c.query))
        throw Error('Missing QQ group/question for ' + c.id);
      if (!lines.every(line=>source.includes(line))) throw Error('Missing dated evidence for ' + c.id + '/' + arm);
      // Distractor sentences are deliberately duplicated across fictional audiences.
      // Selection above checks identity; absence here is a check on extra text.
      const admittedText = new Set(records.map(r=>r.text));
      if (c.records.some(r=>!admittedText.has(r.text) && source.includes(r.text)))
        throw Error('Unexpected fixture material for ' + c.id + '/' + arm);
      const start = performance.now();
      const row = { id:c.id, category:c.category, arm, originScope:c.scope,
        question:c.query, ids, visibleEvidence:lines, inputHash:digest([req.system,req.messages]), capture:req.capture };
      try {
        const result = await answer(req);
        const kind = classify(result.text);
        const score = kind === 'visible-text' ? scoreRagAnswer(c, result.text) : null;
        rows.push({ ...row, ...result, ms:Math.round(performance.now()-start), kind, score,
          grounded:score?.correct === true && c.goldIds.every(id => ids.includes(id)) });
      } catch(error) {
        rows.push({ ...row, ms:Math.round(performance.now()-start), kind:'failed', grounded:false,
          categoryOfFailure:error.category ?? 'unavailable', httpStatus:error.httpStatus ?? null, usage:error.usage ?? null });
      }
    } finally { await build.close(); }
  }
}
const summary = Object.fromEntries(['baseline','hybrid'].map(arm => {
  const results = rows.filter(r=>r.arm === arm);
  return [arm, { attempted:results.length, visibleText:results.filter(r=>r.kind==='visible-text').length,
    protocol:results.filter(r=>r.kind==='protocol').length, internalNote:results.filter(r=>r.kind==='internal-note').length,
    silence:results.filter(r=>r.kind==='silence').length,
    failed:results.filter(r=>r.kind==='failed').length, rawCorrect:results.filter(r=>r.score?.correct).length,
    grounded:results.filter(r=>r.grounded).length }];
}));
fs.writeFileSync(dest, JSON.stringify({ config, fixtureHash:plan.fingerprint,
  scope:'Each public synthetic case audience is represented by its own isolated group fixture.',
  boundary:'QQ bridge and compatible adapter text input; no tool selection or platform delivery.', summary, rows },
  null, 2)+'\n', {flag:'wx'});
console.log(JSON.stringify(summary));
