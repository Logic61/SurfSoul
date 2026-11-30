import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { prepareExpressionComparison, scoreExpressionComparison } from './expression-comparison.mjs';

const studies = {
  context: { file: 'deepseek-author-v2-results.local.json', arms: ['comment', 'available-context'] },
  'fact-boundary': { file: 'deepseek-fact-boundary-v1-results.local.json', arms: ['brief-boundary', 'source-check'] },
};
const checks = ['接对人和对象', '接住已明确的诉求', '具体事实有当时依据'];
const dimensions = ['贴题', '自然', '分寸'];
const verdicts = ['pass', 'fail', 'unknown'];
const preferences = ['L', 'R', 'tie', 'neither', 'unknown'];
const digest = data => createHash('sha256').update(data).digest('hex');
const json = data => JSON.stringify(data);
const read = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/u, ''));
const write = (file, text) => fs.writeFileSync(file, text, { flag: 'wx', mode: 0o600 });
const writeJson = (file, data) => write(file, `${JSON.stringify(data, null, 2)}\n`);
const videoPattern = /^https:\/\/www\.bilibili\.com\/video\/(BV[A-Za-z0-9]{10})\/$/u;
const replyIdPattern = /^\d{1,25}$/u;
const captionPattern = /^(\d{2,}):(\d{2})[–—-](\d{2,}):(\d{2})$/u;
const privatePattern = /(?:\b(?:sk|ghp|gho|xoxb|xoxp)[-_][A-Za-z0-9_-]{8,}\b|(?:authorization|cookie|api[_-]?key|sessdata|bili_jct|密码|密钥)\s*[:=：]\s*\S+|[A-Za-z]:[\\/](?:Users|Documents)\b|\bhttps?:\/\/[^\s]*(?:[?&](?:token|auth|key)=))/iu;

function safeText(text) {
  assert(typeof text === 'string' && text.trim() && !privatePattern.test(text), '公开评审文本含不可输出内容');
  return text;
}

function textLine({ speaker, text }) {
  return speaker ? `${safeText(speaker)}　${safeText(text)}` : safeText(text);
}

function verifyPointer(pointer, cutoff) {
  assert(replyIdPattern.test(pointer?.id) && replyIdPattern.test(pointer?.parent) &&
    Number.isSafeInteger(pointer?.at) && pointer.at > 0 && pointer.at < cutoff,
  '公开评论的编号、父级或时间无效');
}

function publicPrefix(row, source) {
  const { ancestors, earlierEvidence, focus, root, video, cutoffExclusive: cutoff, audiovisual } = source;
  const match = videoPattern.exec(video);
  assert(match && replyIdPattern.test(root) && Number.isSafeInteger(cutoff) &&
    cutoff === source.firstObservedDirectReply?.at && source.firstObservedDirectReply.parent === focus.id,
  `评论楼时点不可核对 ${row.id}`);
  for (const pointer of [focus, ...ancestors, ...earlierEvidence]) verifyPointer(pointer, cutoff);
  let previous = focus;
  for (const ancestor of [...ancestors].reverse()) {
    assert(previous.parent === ancestor.id && ancestor.at <= previous.at, `原评论父链对不上 ${row.id}`);
    previous = ancestor;
  }
  assert(previous.id === root && previous.parent === '0' && ancestors.length === row.ancestors.length &&
    earlierEvidence.every(pointer => pointer.parent === focus.parent), `原楼或同层评论不符 ${row.id}`);

  const evidence = [];
  let clip = null;
  if (audiovisual) {
    const range = captionPattern.exec(audiovisual.range);
    assert(range && audiovisual.videoPublishedAt < focus.at && row.earlierEvidence[0]?.kind === '正片字幕',
      `正片时间不可核对 ${row.id}`);
    clip = { range: audiovisual.range, start: Number(range[1]) * 60 + Number(range[2]) };
    evidence.push({ kind: '正片字幕', content: safeText(row.earlierEvidence[0].text) });
  }
  assert(earlierEvidence.length + evidence.length === row.earlierEvidence.length, `补充语境数量不匹配 ${row.id}`);
  for (const [index, pointer] of earlierEvidence.entries()) {
    const item = row.earlierEvidence[index + (audiovisual ? 1 : 0)];
    assert(item.kind === '更早的同层评论', `补充语境格式错误 ${row.id}`);
    evidence.push({ kind: item.kind, content: textLine(item), publishedAt: pointer.at, afterFocus: pointer.at >= focus.at });
  }
  return { title: safeText(row.title), message: textLine(row.focus), ancestors: row.ancestors.map(textLine), evidence,
    bvid: match[1], video, clip, focusAt: focus.at, cutoff };
}

function renderShortReplies(blind) {
  const sheet = [
    '# B 站真实场景短答盲评', '',
    '先看当时可见的材料，再读 L 和 R 两条短答。视频可跳到已核对的片段。填写 `ballot-template.json` 的副本后，再打开来源和事后释义两页。', '',
    'L 和 R 各有三个检查项，依次核对对象、明确诉求、具体事实。请填 `pass`、`fail` 或 `unknown`。三项偏好各选 `L`、`R`、`tie`（同样合适）、`neither`（两条都不合适）或 `unknown`（材料不足）。分寸看玩笑、求助或争议有没有被推向攻击。', '',
    '截点采用采到的首条直接回复。原评论发出后、截点前出现的材料会标出。这类题用于回看当时可见的回复条件，即时接话需要更早的截点。', '',
  ];
  for (const [index, { input, id, L, R }] of blind.pairs.entries()) {
    const video = input.clip ? `${input.video}?t=${input.clip.start}` : input.video;
    sheet.push(`## ${index + 1} · ${id}`, '', quote(input.title), '',
      `[视频 ${input.bvid}${input.clip ? ` · ${input.clip.range}` : ''}](${video})`, '',
      '**直接上文**', '', ...(input.ancestors.length ? input.ancestors.map(quote) : ['（原楼来信）']), '',
      '**这次来信**', '', quote(input.message), '');
    if (input.evidence.length) {
      sheet.push('**同一时间边界内的补充材料**', '');
      for (const excerpt of input.evidence) sheet.push(quote(`${excerpt.kind}${excerpt.afterFocus ? '（来信发出后）' : ''}　${excerpt.content}`));
      sheet.push('');
    }
    sheet.push('**L**', '', quote(L.visible[0]), '', '**R**', '', quote(R.visible[0]), '');
  }
  return sheet.join('\n') + '\n';
}

function prepare(studyName, fixtureDir, resultDir, dest) {
  const study = studies[studyName];
  assert(study, '未知的公开评审组');
  const input = fs.readFileSync(path.join(fixtureDir, 'cases-v2.json'));
  const fixture = JSON.parse(input);
  const provenance = read(path.join(fixtureDir, 'provenance-v2.local.json'));
  const answerKey = read(path.join(fixtureDir, 'answer-key-v2.local.json'));
  const result = read(path.join(resultDir, study.file));
  assert(fixture.kind === 'public-bilibili-open-prefix-v1' && result.sourceHash === digest(input) &&
    provenance.kind === 'public-bilibili-open-prefix-provenance-local-v1' &&
    answerKey.kind === 'public-bilibili-open-prefix-key-local-v1', '只接受已经冻结的公开 B 站前缀及其对应评测');
  const sources = new Map(provenance.cases.map(row => [row.id, row]));
  const answers = new Map(answerKey.cases.map(row => [row.id, row]));
  assert(sources.size === fixture.cases.length && answers.size === fixture.cases.length, '出处、答案和冻结题面不一一对应');
  const records = new Map();
  for (const row of result.rows) {
    assert(sources.has(row.id) && study.arms.includes(row.arm) && row.ok === true && row.model === 'deepseek-flash' &&
      !records.has(`${row.id}/${row.arm}`), '有缺失、重复或不对应的云端回放');
    records.set(`${row.id}/${row.arm}`, row);
  }
  for (const name of ['threads-archive.local.json', 'threads-fresh.local.json']) {
    assert(provenance.inputSha256[name] === digest(fs.readFileSync(path.join(fixtureDir, name))), `公开来源归档摘要不符 ${name}`);
  }
  const rows = fixture.cases.filter(row => studyName !== 'context' || row.earlierEvidence.length);

  // Reuse the existing comparison format, independent per-case blinding and
  // hash-bound reveal order. Neither source witnesses nor model readings enter it.
  const comparison = { id: `public-bilibili-${studyName}`, persona: '公开视频评论区回复', blindDimensions: dimensions,
    carriers: [], personality: rows.map(row => {
      const source = sources.get(row.id);
      const prefix = publicPrefix(row, source);
      return { id: row.id, pair: `${prefix.bvid}/${source.root}`, input: { channel: 'bili', ...prefix },
        judging: { checks, blind: dimensions, visibleCount: [1, 1] } };
    }) };
  const fixtureHash = digest(json(comparison));
  const runs = study.arms.map(arm => ({ fixtureId: comparison.id, fixtureHash, version: arm, mode: 'controlled-replay',
    results: rows.map(row => {
      const result = records.get(`${row.id}/${arm}`);
      assert(result, `缺一臂可核对的回复 ${row.id}`);
      return {id: row.id, channel: 'bili', status: 'completed', visible: [safeText(result.reply)], evidence: [], elapsedMs: null, calls: null};
    }) }));
  assert(records.size === (studyName === 'context' ? fixture.cases.length + rows.length : rows.length * 2), '回放行数与题集不符');
  const { blind, reveal } = prepareExpressionComparison(comparison, ...runs);
  const ballot = { judge: '', votes: blind.pairs.map(({ id }) => ({ id, L: checks.map(() => null), R: checks.map(() => null),
    preferences: Object.fromEntries(dimensions.map(name => [name, null])), note: '' })) };
  const sourcesSheet = ['# 公开来源和原楼', '', '建议短答评分保存后再打开原楼。现场网页可能展示截点后的评论。', ''];
  const interpretation = ['# 事后释义与公开回话', '', '先保存短答评分。后续回话只供核对指代或后续行为，无法证明当时已有这些事实，也不能代替自然度评分。', ''];
  for (const [index, pair] of blind.pairs.entries()) {
    const { input, id, scenario } = pair;
    const source = sources.get(scenario);
    const answer = answers.get(scenario);
    const title = `## ${index + 1} · ${id}`;
    const video = input.clip ? `${input.video}?t=${input.clip.start}` : input.video;
    sourcesSheet.push(title, '', `[原视频${input.clip ? ` · ${input.clip.range}` : ''}](${video}) · [原楼](${input.video}#reply${source.root}) · [来信](${input.video}#reply${source.focus.id})`, '',
      `来信时间 ${time(input.focusAt)}。首条采到的直接回复时间 ${time(input.cutoff)}。`, '');
    for (const pointer of [...source.ancestors, ...source.earlierEvidence]) {
      sourcesSheet.push(`- [评论 ${pointer.id}](${input.video}#reply${pointer.id})，${time(pointer.at)}。`);
    }
    if (source.ancestors.length || source.earlierEvidence.length) sourcesSheet.push('');
    interpretation.push(title, '', '**公开回话能核对什么**', '', quote(safeText(answer.observed)), '',
      '**可核对的诉求**', '', ...answer.expectedFacts.map(item => `- ${quote(safeText(item)).slice(2)}`), '',
      '**回复时已知的边界**', '', ...answer.responseBoundaries.map(item => `- ${quote(safeText(item)).slice(2)}`), '');
    if (answer.actualInterveningReply) interpretation.push('**后来出现的承接**', '', quote(textLine(answer.actualInterveningReply)), '');
    interpretation.push('**公开后续回话**', '', quote(textLine(answer.actualLaterReply)), '',
      `[后续回复出处](${witnessUrl(input.video, source.witness, input.cutoff)})`, '');
    const entry = reveal.pairs[index];
    for (const [position, side] of ['L', 'R'].entries()) {
      interpretation.push(`**${side} 的释义**`, '', quote(safeText(records.get(`${scenario}/${study.arms[entry.order[position]]}`).reading)), '');
    }
  }
  const dir = path.resolve(dest);
  fs.mkdirSync(dir, { mode: 0o700 });
  write(path.join(dir, '01-short-replies.md'), renderShortReplies(blind));
  write(path.join(dir, '02-open-sources.md'), sourcesSheet.join('\n') + '\n');
  write(path.join(dir, '03-later-evidence.md'), interpretation.join('\n') + '\n');
  writeJson(path.join(dir, 'review.json'), blind);
  writeJson(path.join(dir, 'ballot-template.json'), ballot);
  writeJson(path.join(dir, 'reveal.private.json'), reveal);
  return rows.length;
}

const quote = text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replace(/([\[\]`*_])/gu, '\\$1').split(/\r?\n/u).map(line => `> ${line}`).join('\n');
const time = epoch => new Date(epoch * 1000).toISOString();

function witnessUrl(video, pointer, cutoff) {
  assert(replyIdPattern.test(pointer?.id) && Number.isSafeInteger(pointer?.at) && pointer.at >= cutoff, '事后来源的编号或时点不可核对');
  return `${video}#reply${pointer.id}`;
}

export function scorePublicBallots(blind, reveal, ballots) {
  const dimensions = blind.dimensions;
  const checks = blind.pairs[0]?.judging.checks;
  assert(checks?.length && blind.pairs.every(pair => json(pair.judging.checks) === json(checks)),
    '公开评审每题须有相同的检查项');
  const standard = ballots.map(ballot => ({ ...ballot, votes: ballot.votes.map(vote => {
    for (const side of ['L', 'R']) assert(vote[side]?.length === checks.length && vote[side].every(v => verdicts.includes(v)),
      `每侧需逐项填写 pass、fail 或 unknown ${vote.id}/${side}`);
    assert(dimensions.every(name => preferences.includes(vote.preferences?.[name])), `每项偏好需明确选择 ${vote.id}`);
    return { ...vote, L: vote.L.map(v => v === 'pass'), R: vote.R.map(v => v === 'pass'),
      preferences: Object.fromEntries(dimensions.map(name => [name, ['L', 'R'].includes(vote.preferences[name]) ? vote.preferences[name] : 'tie'])) };
  }) }));
  const hard = scoreExpressionComparison(blind, reveal, standard, { requireRevealCommitment: true });
  const entries = new Map(reveal.pairs.map(entry => [entry.id, entry]));
  const failed = new Set(hard.failed.flat());
  const groups = new Set(reveal.pairs.map(entry => entry.group));
  const excludedGroups = new Set(reveal.pairs.filter(entry => failed.has(entry.key)).map(entry => entry.group));
  const excludedPairIds = blind.pairs.filter(pair => excludedGroups.has(entries.get(pair.id).group)).map(pair => pair.id);
  const fields = [...reveal.versions, 'tie', 'neither', 'unknown'];
  const emptyPreferences = () => Object.fromEntries(dimensions.map(name => [name, Object.fromEntries(fields.map(key => [key, 0]))]));
  const qualifiedPreferences = emptyPreferences(), rawPreferences = emptyPreferences();
  const checksByArm = Object.fromEntries(reveal.versions.map(arm => [arm,
    Object.fromEntries(checks.map(name => [name, Object.fromEntries(verdicts.map(key => [key, 0]))]))]));
  for (const { votes } of ballots) for (const vote of votes) {
    const { group, order } = entries.get(vote.id);
    const [leftArm, rightArm] = order.map(index => reveal.versions[index]);
    for (const name of dimensions) {
      const choice = vote.preferences[name];
      const label = choice === 'L' ? leftArm : choice === 'R' ? rightArm : choice;
      rawPreferences[name][label]++;
      if (!excludedGroups.has(group)) qualifiedPreferences[name][label]++;
    }
    for (const [index, name] of checks.entries()) {
      checksByArm[leftArm][name][vote.L[index]]++;
      checksByArm[rightArm][name][vote.R[index]]++;
    }
  }
  const { scenarios, qualified } = hard.cohorts.personality;
  const preferenceCoverage = { qualifiedGroups: groups.size - excludedGroups.size, groups: groups.size,
    qualifiedPairs: blind.pairs.length - excludedPairIds.length, excludedPairIds };
  return { fixtureId: hard.fixtureId, revealIntegrity: hard.revealIntegrity, judgeCount: hard.judgeCount, scenarios,
    versions: hard.versions, qualified, judgeDisagreement: hard.judgeDisagreement, checksByArm,
    preferenceCoverage, preferences: qualifiedPreferences, rawPreferences };
}

function score(directory, ballotFiles) {
  const blind = read(path.join(directory, 'review.json'));
  const reveal = read(path.join(directory, 'reveal.private.json'));
  const sheet = fs.readFileSync(path.join(directory, '01-short-replies.md'), 'utf8').replace(/\r\n/gu, '\n');
  assert(sheet === renderShortReplies(blind), '初评页的题面或短答与评审包不匹配');
  return scorePublicBallots(blind, reveal, ballotFiles.map(read));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [command, ...args] = process.argv.slice(2);
  try {
    if (command === 'prepare' && args.length === 4) console.log(`已生成 ${prepare(...args)} 对公开场景短答。`);
    else if (command === 'score' && args.length >= 2) console.log(JSON.stringify(score(args[0], args.slice(1)), null, 2));
    else throw Error('prepare <context|fact-boundary> <冻结素材目录> <已生成结果目录> <新输出目录>\nscore <评审包目录> <填写后的票.json> [另一份票.json ...]');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
