import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ragCases, scoreRagAnswer } from './rag-cases.mjs';
import { digest } from './replay.mjs';

const run = process.argv[2];
if (!/^[a-z0-9-]{1,48}$/.test(run || '')) throw Error('Expected an experiment run name');
const dir = fileURLToPath(new URL('../../_backups/rag-experiments/' + run + '/', import.meta.url));
const load = file => JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
const plan = load('retrieval.json');
if (plan.fingerprint !== digest(ragCases) || plan.rows.length !== ragCases.length) throw Error('Fixture mismatch');
const retrievalArms = ['baseline', 'semantic', 'hybrid'];
const models = ['gemma', 'glm', 'glm4', 'qwen'];
const generationArms = ['baseline', 'hybrid'];
if (fs.existsSync(path.join(dir, 'rewrite-control-250414.json'))) {
  const control = load('rewrite-control-250414.json');
  if (control.partial || control.rows.length !== ragCases.length) throw Error('Incomplete rewrite control');
  for (const row of plan.rows) row.rewrite = control.rows.find((r) => r.id === row.id).ids;
  generationArms.push('rewrite');
  retrievalArms.push('rewrite');
}
const groups = ['all', ...new Set(ragCases.map(c => c.category))];
const count = (items, predicate) => items.filter(predicate).length;
const validNumber = x => Number.isFinite(x) && x >= 0;

function distribution(values) {
  const sorted = values.filter(validNumber).sort((a, b) => a - b);
  const percentile = q => sorted[Math.ceil(sorted.length * q) - 1] ?? null;
  return { known: sorted.length, unknown: values.length - sorted.length,
    knownSum: sorted.length ? sorted.reduce((a, b) => a + b, 0) : null, p50: percentile(.5), p95: percentile(.95) };
}

const details = ragCases.map((c, i) => {
  const row = plan.rows[i];
  if (row.id !== c.id) throw Error('Case order mismatch');
  const retrieval = {};
  for (const arm of retrievalArms) {
    const ids = row[arm];
    if (ids.length > 3 || new Set(ids).size !== ids.length) throw Error('Invalid retrieval count');
    const selected = ids.map(id => c.records.find(r => r.id === id));
    if (selected.some(r => !r || r.sensitive || r.scope !== c.scope || r.actor !== c.actor || r.roleId !== c.roleId))
      throw Error('Retrieval scope mismatch');
    retrieval[arm] = { ids, evidence: selected.map(r => ({ id:r.id, at:r.at, text:r.text })),
      hits: c.goldIds.filter(id => ids.includes(id)).length };
  }
  const answers = {};
  for (const model of models) {
    answers[model] = {};
    for (const arm of generationArms) {
      const file = model + '-' + i + '-' + arm + '.json';
      if (!fs.existsSync(path.join(dir, file))) continue;
      const answer = load(file);
      if (answer.id !== c.id || answer.arm !== arm || digest(answer.ids) !== digest(retrieval[arm].ids) ||
          typeof answer.text !== 'string' || !answer.requestHash) throw Error('Answer mismatch: ' + file);
      const score = scoreRagAnswer(c, answer.text);
      const grounded = score.correct && retrieval[arm].hits === c.goldIds.length;
      answers[model][arm] = { text:answer.text, requestHash:answer.requestHash, model:answer.model,
        actualModel:answer.actualModel ?? null, input:answer.input ?? null, output:answer.output ?? null,
        cachedInput:answer.cachedInput ?? null, ms:answer.ms, calls:answer.calls ?? null, ...score, grounded };
    }
  }
  return { id:c.id, category:c.category, question:c.query, scope:c.scope, goldIds:c.goldIds,
    goldEvidence:c.records.filter(r => c.goldIds.includes(r.id)).map(r => ({ id:r.id, text:r.text })),
    retrievalMs:row.ms, retrieval, answers };
});

function summarizeRetrieval(rows, arm) {
  const answerable = rows.filter(r => r.goldIds.length);
  const retrievedGold = answerable.reduce((sum, r) => sum + r.retrieval[arm].hits, 0);
  const totalGold = answerable.reduce((sum, r) => sum + r.goldIds.length, 0);
  return { questions:rows.length, answerable:answerable.length, retrievedGold, totalGold,
    recallAt3:totalGold ? retrievedGold/totalGold : null, emptySelections:count(rows, r => !r.retrieval[arm].ids.length) };
}

function summarizeAnswers(rows, model, arm) {
  const answers = rows.map(r => r.answers[model][arm]).filter(Boolean);
  return { planned:rows.length, completed:answers.length, raw:count(answers,a=>a.correct),
    grounded:count(answers,a=>a.grounded), abstained:count(answers,a=>a.abstained),
    appropriateAbstentions:count(answers,a=>a.reason==='appropriate-abstention'), leaked:count(answers,a=>a.leaked),
    inputTokens:distribution(answers.map(a=>a.input)), outputTokens:distribution(answers.map(a=>a.output)),
    latencyMs:distribution(answers.map(a=>a.ms)) };
}

function compare(rows, model) {
  const pair = rows.map(r => r.answers[model]).filter(p => p.baseline && p.hybrid);
  const outcomes = key => ({
    hybridWins:count(pair,p=>p.hybrid[key] && !p.baseline[key]),
    baselineWins:count(pair,p=>p.baseline[key] && !p.hybrid[key]),
    bothCorrect:count(pair,p=>p.baseline[key] && p.hybrid[key]),
    bothWrong:count(pair,p=>!p.baseline[key] && !p.hybrid[key]),
  });
  return { paired:pair.length, answerTextChanged:count(pair,p=>p.baseline.text!==p.hybrid.text),
    raw:outcomes('correct'), grounded:outcomes('grounded') };
}

const byGroup = Object.fromEntries(groups.map(group => {
  const rows = details.filter(row => group === 'all' || row.category === group);
  return [group, {
    retrieval:Object.fromEntries(retrievalArms.map(arm => [arm, summarizeRetrieval(rows, arm)])),
    models:Object.fromEntries(models.map(model => [model, {
      ...Object.fromEntries(generationArms.map(arm => [arm, summarizeAnswers(rows, model, arm)])),
      paired:compare(rows,model),
    }])),
  }];
}));

const accounting = {};
for (const model of models) {
  const file = path.join(dir, model + '-errors.jsonl');
  const errors = fs.existsSync(file) ? fs.readFileSync(file,'utf8').trim().split(/\r?\n/).filter(Boolean).map(line=>JSON.parse(line)) : [];
  const completed = details.flatMap(r => Object.values(r.answers[model]));
  const attempts = [...completed, ...errors.map(e => ({ ...e.usage, ms:e.ms }))];
  accounting[model] = { successfulCalls:completed.length, failedAttempts:errors.length, attemptsRecorded:attempts.length,
    attemptsMissingTokenUsage:count(attempts,a=>!validNumber(a.input)||!validNumber(a.output)),
    actualBilledAmount:null, inputTokens:distribution(attempts.map(a=>a.input)),
    outputTokens:distribution(attempts.map(a=>a.output)), latencyMs:distribution(attempts.map(a=>a.ms)), errors };
  if (model === 'qwen') {
    // Beijing on-demand prices for qwen3.8-flash; provider credits are account-specific.
    const metered = attempts.filter(a => validNumber(a.input) && validNumber(a.output));
    const listPrice = a => {
      const cached = validNumber(a.cachedInput) ? Math.min(a.input, a.cachedInput) : 0;
      return ((a.input - cached) * 0.8 + cached * 0.1 + a.output * 2.7) / 1_000_000;
    };
    accounting[model].listPricing = {
      source:'https://help.aliyun.com/zh/model-studio/qwen3-8-flash', region:'Beijing', currency:'CNY',
      perMillion:{input:0.8, cachedInput:0.1, output:2.7}, meteredAttempts:metered.length,
      cachedInputUnknown:count(metered,a=>!validNumber(a.cachedInput)),
      estimatedForMeteredAttempts:metered.reduce((sum,a)=>sum+listPrice(a),0),
      requestTimeoutMs:60000, observedTimeouts:count(errors,e=>e.timeout===true),
    };
  }
}

const report = { run, fixtureHash:plan.fingerprint, embedding:plan.embedding, byGroup, accounting, details };
const output = path.join(dir, 'report-' + digest(report).slice(0,12) + '.json');
if (!fs.existsSync(output)) fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n', {flag:'wx'});
console.log(output);
for (const group of groups) {
  const { models: scores, retrieval } = byGroup[group];
  const recalls = retrievalArms.map(arm => {
    const s = retrieval[arm];
    return s.totalGold ? s.retrievedGold+'/'+s.totalGold : 'n/a';
  });
  console.log(group, 'R@3', retrievalArms.join('/'), recalls.join(' | '));
  for (const model of models) {
    const values = generationArms.map(arm => {
      const s = scores[model][arm];
      return s.raw+'/'+s.grounded+'/'+s.completed;
    });
    console.log(' ',model,'raw/grounded/completed',values.join(' → '));
  }
}
