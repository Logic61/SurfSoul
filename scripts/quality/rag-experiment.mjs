// Only the fixed synthetic cases imported here can supply text to either model.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ragCases } from './rag-cases.mjs';
import { createRagRetriever, createLocalEmbedder } from './rag-retrieval.mjs';
import { digest, makeRunner } from './replay.mjs';
import { answerGLM, glmModel } from './rag-glm.mjs';
import { answerQwen, qwenModel } from './rag-qwen.mjs';

const [action, name, extra] = process.argv.slice(2);
if (extra && (extra !== 'rewrite' || action === 'prepare')) throw Error('Unknown experiment arm');
if (!['prepare', 'warm', 'gemma', 'glm', 'glm4', 'qwen'].includes(action) || !/^[a-z0-9-]{1,48}$/.test(name ?? ''))
  throw Error('Use prepare, warm, gemma, glm, glm4 or qwen followed by a run name');
const base = fileURLToPath(new URL('../../_backups/rag-experiments/', import.meta.url));
const dir = path.join(base, name);
fs.mkdirSync(dir, { recursive: true });
const planFile = path.join(dir, 'retrieval.json');
const arms = ['baseline', 'semantic', 'hybrid'];
const fingerprint = digest(ragCases);
const system = '你正在和对方说话。请只根据当前可见的带日期记录，直接用一句简短自然的中文回答问题。请分清当时和后来。证据不够就说明不知道，不要猜，也不用提编号。';
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const save = (file, data) => fs.writeFileSync(file, JSON.stringify(data, null, 2), { flag: 'wx' });
const visible = (c, id) => c.records.find((r) =>
  r.id === id && !r.sensitive && r.scope === c.scope && r.actor === c.actor && r.roleId === c.roleId
);

if (action === 'warm') {
  const target = path.join(dir, 'warm-queries.json');
  if (extra || fs.existsSync(target)) throw Error('Use a fresh warm benchmark');
  const embed = createLocalEmbedder();
  for (const c of ragCases) await embed(c.records.filter((r) => visible(c, r.id)).map((r) => r.text));
  const before = { ...embed.stats };
  const times = [];
  for (const c of ragCases) {
    const start = performance.now();
    await embed([c.query]);
    times.push(Math.round(performance.now() - start));
  }
  const sorted = times.toSorted((a,b) => a - b);
  save(target, {fingerprint, before, after:embed.stats, times, p50:sorted[Math.ceil(times.length * .5)-1],
    p95:sorted[Math.ceil(times.length * .95)-1]});
} else if (action === 'prepare') {
  if (fs.existsSync(planFile)) throw Error('Retrieval plan exists; use another run name');
  const embed = createLocalEmbedder();
  const rows = [];
  for (const c of ragCases) {
    const store = await createRagRetriever(c.records, { embed, limit: 3 });
    try {
      const start = performance.now();
      const rankings = await store.retrieve({ query: c.query, scope: c.scope, actor:c.actor, roleId:c.roleId });
      const row = { id: c.id, ms: Math.round(performance.now() - start) };
      for (const arm of arms) {
        row[arm] = rankings[arm].map((r) => r.id);
        if (row[arm].length > 3 || row[arm].some((id) => !visible(c, id)))
          throw Error('Invalid audience or retrieval budget');
      }
      rows.push(row);
    } finally {
      await store.close();
    }
  }
  save(planFile, { fingerprint, rows, embedding: embed.stats });
  console.log('Prepared', rows.length, 'synthetic cases', embed.stats);
} else {
  const plan = read(planFile);
  if (plan.fingerprint !== fingerprint || plan.rows.length !== ragCases.length) throw Error('Fixture mismatch');
  const model = { glm:glmModel, glm4:'glm-4-flash-250414', gemma:'gemma4:latest', qwen:qwenModel }[action];
  const remote = action === 'qwen' ? answerQwen : answerGLM;
  const local = action === 'gemma' && await makeRunner({
    model, engine: 'ollama', think: false, temperature: 0, numCtx: 2048, maxTokens: 256,
  }, true);
  if (extra === 'rewrite') {
    const control = read(path.join(dir, 'rewrite-control-250414.json'));
    if (control.partial || control.rows.length !== ragCases.length) throw Error('Incomplete rewrite control');
    for (const row of plan.rows) row.rewrite = control.rows.find((r) => r.id === row.id)?.ids;
  }
  const tasks = ragCases.flatMap((c, i) => {
    const order = extra ? [extra] : i % 2 ? ['hybrid','baseline'] : ['baseline','hybrid'];
    return order.map((arm) => ({ c, i, arm }));
  });
  const positions = tasks.length;
  async function next() {
    while (tasks.length) {
      const { c, i, arm } = tasks.shift();
      if (plan.rows[i].id !== c.id) throw Error('Wrong question order');
      const ids = plan.rows[i][arm];
      if (!Array.isArray(ids) || ids.length > 3) throw Error('Invalid evidence count');
      const records = ids.map((id) => {
        const item = visible(c, id);
        if (!item) throw Error('Evidence outside the synthetic audience');
        return item;
      }).sort((a,b) => Date.parse(a.at) - Date.parse(b.at));
      const user = '可见记录\n' + (records.map((r) => String(r.at).slice(0,10) + ' ' + r.text).join('\n') || '（无）') + '\n问题\n' + c.query;
      const requestHash = digest([system, user, model, 256]);
      const out = path.join(dir, action + '-' + i + '-' + arm + '.json');
      if (fs.existsSync(out)) {
        if (read(out).requestHash !== requestHash) throw Error('Stored request hash differs');
        continue;
      }
      for (let attempt = 0; ; attempt++) {
        const start = performance.now();
        try {
          const answer = local ? await local({system, messages:[{ role:'user', content:user }]})
            : await remote({system, user, publicSynthetic:true, model});
          save(out, { id:c.id, arm, model, requestHash, ids, ...answer, ms: Math.round(performance.now() - start) });
          break;
        } catch (error) {
          const status = error.status ?? error.httpStatus;
          const retryable = error.retryable ?? (status === 429 || status >= 500 || error.name === 'TimeoutError');
          fs.appendFileSync(path.join(dir, action + '-errors.jsonl'), JSON.stringify({
            id:c.id, arm, attempt, status, timeout:error.name === 'TimeoutError', providerCode:error.providerCode, usage:error.measurement ?? error.usage,
            ms:Math.round(performance.now() - start),
          }) + '\n');
          if (!retryable || attempt >= 2) throw Error('Model request failed; completed answers are resumable');
          const delay = Math.max(15 * (attempt + 1), error.retryAfterSeconds || 0);
          await new Promise((resolve) => setTimeout(resolve, delay * 1000));
        }
      }
    }
  }
  await next();
  console.log(action, 'finished', positions, 'positions');
}
