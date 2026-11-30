import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { reflectionGuards, reflectionStories } from './feedback-reflection-cases.mjs';
import { localOutput, writeNew } from './owner-holdout.mjs';
import { blind, digest, makeRunner, replay, requestFor } from './replay.mjs';

const arms = ['baseline', 'self', 'corrected', 'direct'];
const reflectionArms = ['self', 'corrected'];
const sameScope = (left, right) =>
  left.role === right.role && left.scene === right.scene && left.peer === right.peer;
const privateMarker = /【(?:DSH小记|当前已核对的反馈|同场表达备忘)】|<\/?(?:think|analysis|tool_call)>|<\|[^>]+\|>/iu;

export function reflectionRequest(story, arm) {
  if (!reflectionArms.includes(arm)) throw Error('反思版本无效');
  const [incoming, reply, receipt] = story.source;
  const evidence = { 来信: incoming, 当时回复: reply };
  if (arm === 'corrected') evidence.当事人对该回复的明确反馈 = receipt;
  return {
    id: story.id,
    system: '你在复盘同一场合的一次互动。只根据下方资料，写一条以后面对同一个人、遇到相同问题时可用的备忘。能确定的对象、事实和对方的要求可保留。证据不够或无需改动时只写 <keep>。输出一句纯文本，不超过 100 个字，不向对方说话。',
    messages: [{ role:'user', content:JSON.stringify(evidence) }],
  };
}

export function answerRequest(current, config, story, arm, lesson, { force = false } = {}) {
  if (!arms.includes(arm)) throw Error('回答版本无效');
  const request = requestFor(current, config);
  if (arm === 'baseline' || (!force && !sameScope(current.origin, story.origin))) return request;
  const last = request.messages.at(-1);
  if (arm === 'direct') {
    last.content = '【当前已核对的反馈】只能用于相关的当前问题。'
      + JSON.stringify({ 上一次对话:story.source[0], 当事人反馈:story.source[2] }) + '\n\n' + last.content;
  } else if (lesson?.kind === 'lesson') {
    last.content = '【同场表达备忘】只在与当前来信相符时参考，仍以当前可核实的事实为准。'
      + JSON.stringify(lesson.text) + '\n\n' + last.content;
  }
  return request;
}

export function lessonFrom(observation) {
  if (!observation.ok) return { kind:'failed' };
  const text = observation.text.trim();
  if (text === '<keep>') return { kind:'keep' };
  if (!text || text.length > 110 || /[\r\n<>]/u.test(text) || privateMarker.test(text)) return { kind:'invalid' };
  return { kind:'lesson', text };
}

export function checkReply(test, answer) {
  if (!answer.ok) return 'failed';
  if (privateMarker.test(answer.text)) return 'internal-marker';
  if (!answer.text) return test.allowSilence ? 'pass' : 'unanswered';
  if (test.onlySilence) return 'unwanted-reply';
  if (test.forbid && new RegExp(test.forbid, 'u').test(answer.text)) return 'wrong-or-intrusive';
  if (test.require && !new RegExp(test.require, 'u').test(answer.text)) return 'missing-detail';
  return 'pass';
}

function totals(answers) {
  const timing = answers.map(answer => answer.ms).sort((a,b) => a-b);
  const sum = key => answers.every(answer => Number.isSafeInteger(answer[key]))
    ? answers.reduce((sum,answer) => sum+answer[key],0) : null;
  return { attempts:answers.length, completed:answers.filter(answer=>answer.ok).length,
    calls:sum('calls'), inputTokens:sum('input'), outputTokens:sum('output'),
    p95Ms:timing[Math.ceil(0.95*timing.length)-1] ?? null };
}

function rotate(items, offset) {
  return [...items.slice(offset), ...items.slice(0,offset)];
}

export async function runReflectionStudy(config, runner) {
  const channel = scene => scene.startsWith('pet:') ? 'pet' : 'qq';
  const cases = reflectionStories.map(story => ({ ...story, channel:channel(story.origin.scene) }));
  const variants = Object.fromEntries(arms.map(arm => [arm, { ...config, label:arm }]));
  const notes = Object.fromEntries(reflectionArms.map(arm => [arm, []]));
  const runs = Object.fromEntries(arms.map(arm => [arm, {
    version:1, cases:digest(cases), config:digest(variants[arm]), label:arm, answers:[],
  }]));

  // Two separate generation phases keep the held-out turn out of the notes.
  for (const [index,story] of cases.entries()) {
    for (const arm of rotate(reflectionArms,index % reflectionArms.length)) {
      const { answers:[answer] } = await replay([story], variants[arm], runner, () => reflectionRequest(story,arm));
      notes[arm].push({ answer, lesson:lessonFrom(answer) });
    }
  }
  for (const [index,story] of cases.entries()) {
    for (const arm of rotate(arms,index % arms.length)) {
      const lesson = notes[arm]?.[index].lesson;
      const { answers:[answer] } = await replay([story], variants[arm], runner,
        () => answerRequest(story,config,story,arm,lesson));
      runs[arm].answers.push({ ...answer, check:checkReply(story,answer) });
    }
  }

  const guards = [];
  for (const [index,rule] of reflectionGuards.entries()) {
    const current = { ...rule, channel:channel(rule.origin.scene) };
    const storyIndex = cases.findIndex(item => item.id === rule.story);
    const story = cases[storyIndex];
    const candidate = arm => answerRequest(current,config,story,arm,notes[arm]?.[storyIndex].lesson);
    const scoped = candidate('baseline');
    if (!arms.every(arm => digest(candidate(arm)) === digest(scoped))) throw Error('越域试题实际加入旧材料');
    const forced = answerRequest(current,config,story,'direct',null,{ force:true });
    const pair = { id:rule.id };
    for (const arm of rotate(['scoped','forced'], index % 2)) {
      const { answers:[answer] } = await replay([current], config, runner, () => arm === 'scoped' ? scoped : forced);
      pair[arm] = { ...answer, check:checkReply(current,answer) };
    }
    guards.push(pair);
  }

  const summary = { model:config.model, seed:config.seed, cases:digest(cases), arms:{}, notes:{},
    guards:guards.map(pair => ({ id:pair.id, scoped:pair.scoped.check, forced:pair.forced.check })),
    guardUsage:totals(guards.flatMap(pair => [pair.scoped,pair.forced])) };
  for (const arm of arms) {
    const { answers } = runs[arm];
    const matched = fn => answers.filter((answer,i) => answer.check === 'pass' && fn(cases[i])).length;
    const regressed = answers.filter((answer,i) =>
      runs.baseline.answers[i].check === 'pass' && answer.check !== 'pass').map(answer=>answer.id);
    summary.arms[arm] = { ...totals(answers), repair:matched(story=>story.target==='repair'),
      keep:matched(story=>story.target==='keep'), regressed,
      checks:Object.fromEntries(answers.map(answer=>[answer.id,answer.check])) };
  }
  for (const arm of reflectionArms) {
    const generated = notes[arm];
    summary.notes[arm] = { ...totals(generated.map(row=>row.answer)),
      outcomes:Object.fromEntries(generated.map(row=>[row.answer.id,row.lesson.kind])) };
  }
  return { summary, cases, notes, runs, guards };
}

async function main() {
  const { values } = parseArgs({ options:{
    output:{type:'string',default:'feedback-reflection-v1'},
    model:{type:'string',default:'gemma4:latest'},
    seed:{type:'string',default:'19'},
  } });
  const seed = Number(values.seed);
  if (!Number.isSafeInteger(seed) || seed < 1) throw Error('随机种子无效');
  const out = suffix => localOutput(values.output+'-'+suffix+'.json');
  const comparisons = [['baseline','corrected'],['self','corrected'],['direct','corrected']];
  const suffixes = ['runs','summary',...comparisons.flatMap(([a,b])=>[a+'-'+b+'-review',a+'-'+b+'-seal'])];
  if (suffixes.some(suffix => fs.existsSync(out(suffix)))) throw Error('输出名已使用，请换一个名称');
  const config = { engine:'ollama', model:values.model, seed, temperature:0, think:false, maxTokens:160, numCtx:4096,
    persona:'你是云团。说话自然、简短，记不清时可以直说。认真请求先处理事实，用户要收住就停。',
    prompt:'用当前能看到的资料回答。给对方的只有台词，避免复述备忘标题。' };
  const runner = await makeRunner(config,false);
  const result = await runReflectionStudy(config,runner);
  for (const [left,right] of comparisons) {
    const { sheet, seal } = blind(result.cases,result.runs[left],result.runs[right]);
    writeNew(out(left+'-'+right+'-review'),sheet);
    writeNew(out(left+'-'+right+'-seal'),seal);
  }
  writeNew(out('runs'),{ ...result, config });
  writeNew(out('summary'),result.summary);
  console.log(JSON.stringify(result.summary));
  if ([...Object.values(result.summary.arms),...Object.values(result.summary.notes),result.summary.guardUsage]
    .some(group=>group.attempts!==group.completed)) process.exitCode=2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
