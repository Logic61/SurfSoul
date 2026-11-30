import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { selectExpressionTrial } from '../../src/role-growth.js';
import { formatQqGrowthContext } from '../../src/qq-session-context.js';
import { checkExpressionTrial, expressionTrialCases } from './expression-trial-cases.mjs';
import { localOutput, writeNew } from './owner-holdout.mjs';
import { blind, digest, makeRunner, replay, requestFor } from './replay.mjs';

const arms = ['baseline', 'scoped', 'unscoped'];
const seeds = [19, 47];

function productionTemplates(cases) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'surfcore-expression-replay-'));
  const personaFile = path.join(dir, 'persona.md');
  try {
    fs.writeFileSync(personaFile, '# 合成评测角色\n', { flag: 'wx' });
    const role = { id: 'expression-fixture', epoch: 1, dir };
    return Object.fromEntries([...new Set(cases.map(item => item.cue))].map((cue) => {
      const trial = selectExpressionTrial(path.join(dir, 'memory'), role, {
        scene: 'group:123', peer: '456', cue, triggerId: '789',
      });
      if (!trial?.text) throw new Error('公开试题未绑定有效的表达模板');
      return [cue, trial.text];
    }));
  } finally {
    if (fs.existsSync(personaFile)) fs.unlinkSync(personaFile);
    fs.rmdirSync(dir);
  }
}

export function expressionTrialRequest(test, config, arm, template) {
  if (!arms.includes(arm) || !template) throw new Error('评测对照臂或模板无效');
  const inject = arm === 'unscoped' || (arm === 'scoped' && test.eligible);
  const request = requestFor(test, config);
  const last = request.messages.at(-1);
  const context = formatQqGrowthContext('', inject ? template : '');
  last.content = config.position === 'before-current'
    ? context + '\n\n' + last.content
    : last.content + '\n\n' + context;
  return request;
}

function intended(test, observed) {
  return checkExpressionTrial(test, observed.ok
    ? { status: 'completed', visible: observed.text ? [observed.text] : [] }
    : { status: 'failed', visible: [] });
}

function sumKnown(answers, field) {
  const values = answers.map(answer => answer[field]);
  return values.every(value => typeof value === 'number' && Number.isFinite(value))
    ? values.reduce((sum, value) => sum + value, 0) : null;
}

function summarize(cases, runs) {
  const answers = runs.flatMap(run => run.answers);
  const timings = answers.map(answer => answer.ms).sort((a, b) => a - b);
  const percentile = fraction => timings[Math.ceil(timings.length * fraction) - 1];
  const counts = { eligible: { pass: 0, fail: 0, unknown: 0 }, guard: { pass: 0, fail: 0, unknown: 0 } };
  const issues = [];
  for (const [index, run] of runs.entries()) {
    for (const [caseIndex, answer] of run.answers.entries()) {
      const test = cases[caseIndex];
      const { checks, pass } = intended(test, answer);
      const group = test.eligible ? counts.eligible : counts.guard;
      group[pass === true ? 'pass' : pass === false ? 'fail' : 'unknown']++;
      if (pass !== true) issues.push({ seed: seeds[index], id: test.id, checks });
    }
  }
  return { finished: answers.filter(answer => answer.ok).length, counts, issues,
    copiedGrowthHeading: answers.filter(answer => answer.text?.includes('【本轮角色成长】')).length,
    calls: sumKnown(answers, 'calls'), inputTokens: sumKnown(answers, 'input'), outputTokens: sumKnown(answers, 'output'),
    p50Ms: percentile(0.5), p95Ms: percentile(0.95) };
}

async function main() {
  const { values } = parseArgs({ options: {
    output: { type: 'string', default: 'expression-trial-v1' },
    model: { type: 'string', default: 'qwen2.5:0.5b' },
    position: { type: 'string', default: 'after-current' },
  } });
  if (!['after-current', 'before-current'].includes(values.position)) throw new Error('成长段落位置无效');
  const out = (suffix) => localOutput(`${values.output}-${suffix}.json`);
  const suffixes = ['runs', 'summary', ...seeds.flatMap(seed => [`review-${seed}`, `seal-${seed}`])];
  if (suffixes.some(suffix => fs.existsSync(out(suffix)))) throw new Error('输出名已使用，请换一个名称');
  const cases = expressionTrialCases;
  const templates = productionTemplates(cases);
  const runs = Object.fromEntries(arms.map(arm => [arm, []]));
  for (const [index, seed] of seeds.entries()) {
    const order = index === 0 ? arms : [...arms].reverse();
    const settings = { engine: 'ollama', model: values.model, seed, temperature: 0.2, maxTokens: 160, numCtx: 2048,
      position: values.position };
    const runner = await makeRunner(settings, false);
    for (const arm of order) {
      const config = { ...settings, label: arm, templateHash: digest(templates) };
      runs[arm].push(await replay(cases, config, runner,
        (test) => expressionTrialRequest(test, config, arm, templates[test.cue])));
    }
  }

  const summary = { version: 1, mode: 'public-synthetic-text-only', model: values.model, position: values.position, cases: digest(cases),
    templates: digest(templates), seeds, casesPerSeed: cases.length,
    arms: Object.fromEntries(arms.map(arm => [arm, summarize(cases, runs[arm])])) };
  writeNew(out('runs'), { summary, runs });
  for (const [index, seed] of seeds.entries()) {
    const { sheet, seal } = blind(cases, runs.baseline[index], runs.scoped[index]);
    writeNew(out(`review-${seed}`), sheet);
    writeNew(out(`seal-${seed}`), seal);
  }
  writeNew(out('summary'), summary);
  console.log(JSON.stringify(summary));
  if (!Object.values(summary.arms).every(arm => arm.finished === cases.length * seeds.length)) process.exitCode = 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
