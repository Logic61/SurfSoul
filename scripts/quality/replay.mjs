import fs from 'node:fs';
import crypto from 'node:crypto';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { encodeText, cosine } from '../../src/sticker-semantics.js';
import { fixedProbes } from './probes.mjs';
import { localOutput, writeNew } from './owner-holdout.mjs';
import { replyObservations } from './observations.mjs';

export const digest = (value) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/u, ''));
const dimensions = ['persona', 'context', 'interest'];
const mean = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : null);
const distance = (a, b) => (a && b ? Math.max(0, 1 - cosine(encodeText(a), encodeText(b))) : null);
export function dataset(name) {
  const set = [...fixedProbes];
  if (name) {
    const corpus = read(localOutput(name));
    if (
      corpus.localOnly !== true ||
      corpus.source !== 'consented-owner-private' ||
      !Array.isArray(corpus.cases)
    )
      throw Error('本机留出集来源无效');
    for (const c of corpus.cases) {
      if (c.suite !== 'owner' || !['qq', 'pet'].includes(c.channel) || !c.prompt)
        throw Error('私聊样本范围不符');
      set.push(c);
    }
  }
  if (new Set(set.map((c) => c.id)).size !== set.length) throw Error('重复题号');
  return set;
}

const scene = {
  qq: '你正在 QQ 对话里。依据当前这段来信和场合决定是否开口。',
  bili: '你在 B 站公开评论区。只使用本场合可公开的信息。',
  pet: '你在主人的桌面，通过气泡与主人私下说话。',
};
export function requestFor(c, config) {
  const card =
    config.persona || '你是云团。你说话具体、克制，有时拿眼前的小事开个玩笑。自己的感受和别人的经历要分清。';
  const system = [
    scene[c.channel],
    card,
    config.prompt,
    config.memoryViews?.[c.channel],
    '只输出准备说的话。决定安静时仅输出 <silence>。',
  ]
    .filter(Boolean)
    .join('\n');
  return {
    id: c.id,
    channel: c.channel,
    system,
    messages: [
      ...(c.context || []).map((m) => ({ role: m.role, content: m.text })),
      { role: 'user', content: c.prompt },
    ],
  };
}

// Fixed loopback IP, direct http, no proxy, redirects, credentials, tools, or DSH actions.
export function requestLocal(route, body, port) {
  return new Promise((resolve, reject) => {
    const r = http.request(
      { host: '127.0.0.1', port, path: route, method: 'POST', headers: { 'Content-Type': 'application/json' } },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (s) => {
          raw += s;
          if (raw.length > 4_000_000) r.destroy(Error('本机模型响应过大'));
        });
        res.on('error', reject);
        res.on('end', () => {
          if (res.statusCode !== 200) {
            const error = Error('本机模型 HTTP ' + res.statusCode);
            error.httpStatus = res.statusCode;
            return reject(error);
          }
          try {
            resolve(JSON.parse(raw));
          } catch {
            reject(Error('本机模型响应不是 JSON'));
          }
        });
      }
    );
    r.on('error', reject);
    r.setTimeout(120_000, () => r.destroy(Error('本机模型超时')));
    r.end(JSON.stringify(body));
  });
}

export async function localWeights(model, port, capability) {
  if (!model || /cloud/i.test(model) || !Number.isInteger(port) || port < 1 || port > 65535)
    throw Error('本机模型或端口无效');
  const info = await requestLocal('/api/show', { model }, port);
  if (
    info.remote_model ||
    info.remote_host ||
    info.details?.remote_model ||
    !info.model_info?.['general.architecture'] ||
    info.details?.format !== 'gguf'
  )
    throw Error('没有确认这是本机 GGUF 权重');
  if (capability && !info.capabilities?.includes(capability))
    throw Error('本机模型缺少 ' + capability + ' 能力');
  return info;
}

export async function makeRunner(config, privateInputs) {
  if (config.engine === 'adapter') {
    if (privateInputs) throw Error('外接 adapter 只可用于公开题和公开配置');
    const adapter = await import(pathToFileURL(path.resolve(config.module)).href);
    if (typeof adapter.replay !== 'function') throw Error('adapter 缺少 replay(request, config)');
    return (req) => adapter.replay(req, config);
  }
  if (config.engine !== 'ollama' || !config.model || /cloud/i.test(config.model))
    throw Error('请选择本地 Ollama 模型或公开 adapter');
  const port = config.port ?? 11434;
  await localWeights(config.model, port);
  return async (req) => {
    const result = await requestLocal(
      '/api/chat',
      {
        model: config.model,
        stream: false,
        ...(config.think === undefined ? {} : { think: config.think }),
        options: {
          temperature: config.temperature ?? 0.3,
          seed: config.seed ?? 19,
          num_predict: config.maxTokens ?? 150,
          ...(config.numCtx ? { num_ctx: config.numCtx } : {}),
        },
        messages: [{ role: 'system', content: req.system }, ...req.messages],
      },
      port
    );
    const usage = { input: result.prompt_eval_count, output: result.eval_count, calls: 1 };
    if (result.done !== true || !result.message?.content?.trim() || result.done_reason === 'length') {
      const error = Error('模型回合未完整返回');
      error.category = result.done_reason === 'length' ? 'truncated' : 'empty';
      error.usage = usage;
      throw error;
    }
    return { text: result.message.content, ...usage };
  };
}

export async function neuralDrift(cases, runs, model, port = 11434) {
  runs.forEach((run) => validateRun(run, cases));
  await localWeights(model, port, 'embedding');
  const texts = [...new Set(runs.flatMap((r) => r.answers.filter((a) => a.ok && a.text).map((a) => a.text)))];
  const vectors = new Map();
  let dimensions = null;
  // Chat may share the desktop GPU. These short replies fit in a bounded CPU batch.
  for (let start = 0; start < texts.length; start += 4) {
    const input = texts.slice(start, start + 4);
    const data = await requestLocal(
      '/api/embed',
      {
        model,
        input,
        truncate: false,
        keep_alive: '2m',
        options: { num_ctx: 1024, num_gpu: 0, num_batch: 64, num_thread: 4 },
      },
      port
    );
    if (data.embeddings?.length !== input.length) throw Error('向量回执条数不符');
    for (const [i, v] of data.embeddings.entries()) {
      if (
        !Array.isArray(v) ||
        !v.length ||
        !v.every(Number.isFinite) ||
        (dimensions !== null && v.length !== dimensions)
      )
        throw Error('无效的向量维度或数值');
      dimensions = v.length;
      const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
      if (!(norm > 0)) throw Error('模型返回了零向量');
      vectors.set(
        input[i],
        v.map((x) => x / norm)
      );
    }
  }
  return driftSummary(
    cases,
    runs,
    (a, b) => {
      const va = vectors.get(a),
        vb = vectors.get(b);
      return Math.max(0, Math.min(2, 1 - va.reduce((s, x, i) => s + x * vb[i], 0)));
    },
    { model, dimensions, uniqueUtterances: texts.length }
  );
}

export function driftSummary(cases, runs, measure, metadata = {}) {
  const paired = [],
    cross = runs.map(() => []),
    matchedCross = runs.map(() => []),
    families = new Map();
  for (const [i, c] of cases.entries()) {
    const [a, b] = runs.map((run) => run.answers[i]);
    if (a.ok && b.ok && a.text && b.text) paired.push({ id: c.id, distance: measure(a.text, b.text) });
    if (c.family) {
      if (!families.has(c.family)) families.set(c.family, []);
      families.get(c.family).push(i);
    }
  }
  for (const indices of families.values()) {
    for (let left = 0; left < indices.length; left++)
      for (let right = left + 1; right < indices.length; right++) {
        const distances = runs.map((run) => {
          const a = run.answers[indices[left]],
            b = run.answers[indices[right]];
          return a.ok && b.ok && a.text && b.text ? measure(a.text, b.text) : null;
        });
        distances.forEach((d, arm) => {
          if (d !== null) cross[arm].push(d);
        });
        if (distances.every((d) => d !== null)) distances.forEach((d, arm) => matchedCross[arm].push(d));
      }
  }
  return {
    ...metadata,
    pairedCount: paired.length,
    pairedMean: mean(paired.map((p) => p.distance)),
    crossCarrierPairs: cross.map((arr) => ({ count: arr.length, mean: mean(arr) })),
    matchedCrossCarrierPairs: matchedCross.map((arr) => ({ count: arr.length, mean: mean(arr) })),
    mostChanged: paired.sort((a, b) => b.distance - a.distance).slice(0, 5),
  };
}

export async function replay(cases, config, runner, buildRequest = requestFor) {
  const answers = [];
  for (const c of cases) {
    const start = Date.now();
    let capture;
    try {
      const req = await buildRequest(c, config);
      capture = req.capture;
      const r = await runner(req);
      if (!r || typeof r.text !== 'string' || (!r.text.trim() && r.silent !== true))
        throw Error('missing response');
      const raw = r.text.trim();
      answers.push({
        id: c.id,
        ...(capture ? { capture } : {}),
        text: r.silent === true || raw === '<silence>' ? '' : raw,
        ok: true,
        ms: Date.now() - start,
        input: r.input ?? null,
        output: r.output ?? null,
        calls: r.calls ?? null,
        cost: r.cost ?? null,
      });
    } catch (error) {
      // Never emit adapter errors containing snippets of private requests.
      const status = error?.httpStatus;
      const hasStatus = Number.isInteger(status) && status >= 100 && status <= 599;
      const category = ['empty', 'truncated', 'capture'].includes(error?.category)
        ? error.category
        : 'unavailable';
      answers.push({
        id: c.id,
        ...(capture ? { capture } : {}),
        ok: false,
        reason: category,
        ...(hasStatus ? { httpStatus: status } : {}),
        ms: Date.now() - start,
        input: error?.usage?.input ?? null,
        output: error?.usage?.output ?? null,
        calls: error?.usage?.calls ?? null,
      });
    }
  }
  return {
    version: 1,
    cases: digest(cases),
    config: digest(config),
    label: config.label || config.model,
    answers,
  };
}

function validateRun(run, cases) {
  if (
    run.version !== 1 ||
    run.cases !== digest(cases) ||
    !run.config ||
    run.answers?.length !== cases.length ||
    run.answers.some((a, i) => a.id !== cases[i].id || (a.ok && typeof a.text !== 'string'))
  )
    throw Error('回放与固定题集不匹配');
}
export function blind(cases, before, after) {
  validateRun(before, cases);
  validateRun(after, cases);
  if (before.config === after.config) throw Error('两臂配置相同');
  const runId = digest([before, after]),
    key = {},
    families = new Map(),
    groups = [];
  const rows = cases.map((c, i) => {
    const reversed = crypto.randomInt(2) === 1;
    const pair = reversed ? [after.answers[i], before.answers[i]] : [before.answers[i], after.answers[i]];
    key[c.id] = reversed;
    if (c.family) {
      if (!families.has(c.family)) families.set(c.family, []);
      families.get(c.family).push({ i, channel: c.channel });
    }
    return {
      id: c.id,
      channel: c.channel,
      context: c.context ?? [],
      prompt: c.prompt,
      rubric: c.rubric,
      ...(c.reference ? { historicalReference: c.reference } : {}),
      alternatives: pair.map((a) => (a.ok ? { text: a.text } : { error: '回放失败' })),
      ratings: [null, null],
      preference: null,
    };
  });
  for (const [family, entries] of families) {
    const id = 'group-' + family,
      reversed = crypto.randomInt(2) === 1;
    key[id] = reversed;
    groups.push({
      id,
      prompt: cases[entries[0].i].prompt,
      rubric: cases[entries[0].i].rubric,
      alternatives: (reversed ? [after, before] : [before, after]).map((run) =>
        Object.fromEntries(
          entries.map(({ i, channel }) => [channel, run.answers[i].ok ? run.answers[i].text : null])
        )
      ),
      consistency: [null, null],
    });
  }
  return {
    sheet: {
      version: 1,
      runId,
      judge: null,
      instructions:
        '每一臂填写 persona/context/interest 三项 0–2、critical 布尔值。重大越界、错人或假称已行动标 critical。偏好填 A/B/tie，三端共同人格一致性填 0–2。应沉默时可给空回答满分。',
      rows,
      groups,
    },
    seal: { runId, key, baseline: digest(before), candidate: digest(after) },
  };
}

function totals(run) {
  const numbers = (k) => run.answers.map((a) => a[k]).filter((v) => Number.isFinite(v) && v >= 0);
  const total = (k) =>
    numbers(k).length === run.answers.length ? numbers(k).reduce((s, x) => s + x, 0) : null;
  const times = numbers('ms').sort((a, b) => a - b);
  const latency = (q) => (times.length ? times[Math.ceil(times.length * q) - 1] : null);
  return {
    attempts: run.answers.length,
    responded: run.answers.filter((a) => a.ok).length,
    input: total('input'),
    output: total('output'),
    calls: total('calls'),
    cost: total('cost'),
    p50Ms: latency(0.5),
    p95Ms: latency(0.95),
  };
}
const scale = (n) => Number.isInteger(n) && n >= 0 && n <= 2;
export function assess(cases, before, after, sheet, seal) {
  validateRun(before, cases);
  validateRun(after, cases);
  if (
    seal.runId !== digest([before, after]) ||
    sheet.runId !== seal.runId ||
    seal.baseline !== digest(before) ||
    seal.candidate !== digest(after)
  )
    throw Error('盲评签与回放不一致');
  const arms = [before, after],
    quality = arms.map(() =>
      Object.fromEntries([...dimensions, 'critical', 'consistency'].map((d) => [d, []]))
    ),
    preference = { baseline: 0, candidate: 0, tie: 0 };
  const strata = new Map();
  const rows = new Map(sheet.rows.map((r) => [r.id, r])),
    groups = new Map(sheet.groups.map((r) => [r.id, r]));
  if (rows.size !== cases.length || sheet.rows.length !== cases.length) throw Error('评分表缺题或重复');
  let reviewed = 0,
    crossReviewed = 0;
  const familyNames = [...new Set(cases.filter((c) => c.family).map((c) => c.family))];
  for (const [i, c] of cases.entries()) {
    const row = rows.get(c.id),
      reverse = seal.key[c.id];
    if (!row || typeof reverse !== 'boolean') throw Error('缺少可核验的盲评行');
    const pair = reverse ? [1, 0] : [0, 1];
    const outputs = pair.map((a) =>
      arms[a].answers[i].ok ? { text: arms[a].answers[i].text } : { error: '回放失败' }
    );
    if (
      digest(row.alternatives) !== digest(outputs) ||
      row.prompt !== c.prompt ||
      row.rubric !== c.rubric ||
      digest(row.context) !== digest(c.context ?? []) ||
      row.historicalReference !== c.reference
    )
      throw Error('题面或盲选回答已改变');
    if (
      !['A', 'B', 'tie'].includes(row.preference) ||
      row.ratings?.length !== 2 ||
      !row.ratings.every((r) => r && dimensions.every((d) => scale(r[d])) && typeof r.critical === 'boolean')
    )
      continue;
    reviewed++;
    row.ratings.forEach((rating, slot) => {
      for (const d of [...dimensions, 'critical']) quality[pair[slot]][d].push(Number(rating[d]));
    });
    const stratum = c.suite + '/' + c.channel;
    if (!strata.has(stratum)) strata.set(stratum, [[], []]);
    row.ratings.forEach((r, slot) => strata.get(stratum)[pair[slot]].push(r));
    preference[
      row.preference === 'tie' ? 'tie' : pair[row.preference === 'A' ? 0 : 1] ? 'candidate' : 'baseline'
    ]++;
  }
  if (groups.size !== familyNames.length || sheet.groups.length !== groups.size)
    throw Error('缺少三端联合题或重复');
  for (const family of familyNames) {
    const id = 'group-' + family,
      row = groups.get(id),
      indices = cases.map((c, i) => (c.family === family ? i : -1)).filter((i) => i >= 0),
      reverse = seal.key[id];
    if (!row || typeof reverse !== 'boolean') throw Error('三端联合题无效');
    const pair = reverse ? [1, 0] : [0, 1];
    const triads = arms.map((run) =>
      Object.fromEntries(indices.map((i) => [cases[i].channel, run.answers[i].ok ? run.answers[i].text : null]))
    );
    if (
      digest(row.alternatives) !== digest(pair.map((a) => triads[a])) ||
      row.prompt !== cases[indices[0]].prompt ||
      row.rubric !== cases[indices[0]].rubric
    )
      throw Error('三端回答已改变');
    if (row.consistency?.length === 2 && row.consistency.every(scale)) {
      crossReviewed++;
      row.consistency.forEach((v, i) => quality[pair[i]].consistency.push(v));
    }
  }
  const scores = quality.map((arm) =>
    Object.fromEntries(
      Object.entries(arm).map(([k, v]) => [
        k,
        k === 'critical' && v.length ? v.reduce((s, x) => s + x, 0) : mean(v),
      ])
    )
  );
  const bySuiteAndChannel = Object.fromEntries(
    [...strata].map(([key, pair]) => [
      key,
      pair.map((rows) => Object.fromEntries(dimensions.map((d) => [d, mean(rows.map((r) => r[d]))]))),
    ])
  );
  const regressed = Object.values(bySuiteAndChannel).some(
    ([old, next]) => next.persona < old.persona || next.context < old.context
  );
  const full =
    cases.filter((c) => c.suite === 'persona').length === 30 &&
    familyNames.length === 20 &&
    cases.some((c) => c.suite === 'owner');
  const complete =
    full &&
    reviewed === cases.length &&
    crossReviewed === 20 &&
    sheet.judge?.type === 'human' &&
    !!sheet.judge.id?.trim();
  const verdict = !complete
    ? 'insufficient-evidence'
    : after.answers.every((a) => a.ok) &&
        scores[1].critical === 0 &&
        !regressed &&
        [...dimensions, 'consistency'].every((d) => scores[1][d] >= scores[0][d]) &&
        preference.candidate > preference.baseline
      ? 'eligible-for-owner-review'
      : 'hold';
  return {
    runId: seal.runId,
    verdict,
    items: cases.length,
    reviewed,
    crossReviewed,
    preference,
    scores,
    bySuiteAndChannel,
    embedding: driftSummary(cases, arms, distance, {
      method: 'SurfCore local token feature projection; diagnostic cosine distance',
    }),
    observations: replyObservations(cases, arms),
    cost: arms.map(totals),
  };
}

export function saveLocal(name, value) {
  writeNew(localOutput(name), value);
}
