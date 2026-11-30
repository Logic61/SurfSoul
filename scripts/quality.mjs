import { parseArgs } from 'node:util';
import { existsSync, readFileSync } from 'node:fs';
import { characterPaths, readCurrentCharacter } from '../src/character-persona.js';
import { collectOwnerHoldout, localOutput } from './quality/owner-holdout.mjs';
import {
  assess,
  blind,
  dataset,
  digest,
  makeRunner,
  neuralDrift,
  read,
  replay,
  saveLocal,
} from './quality/replay.mjs';
import { rateLocally } from './quality/rate.mjs';

const {
  positionals: [command],
  values: v,
} = parseArgs({
  allowPositionals: true,
  options: {
    corpus: { type: 'string' },
    output: { type: 'string' },
    config: { type: 'string' },
    before: { type: 'string' },
    after: { type: 'string' },
    form: { type: 'string' },
    seal: { type: 'string' },
    suite: { type: 'string' },
    limit: { type: 'string' },
    layout: { type: 'string' },
    'model-context': { type: 'string' },
    'owner-consent': { type: 'boolean' },
    'embedding-model': { type: 'string' },
  },
});
const need = (key) => {
  if (!v[key]) throw Error('缺少 --' + key);
  return v[key];
};
const load = (key) => read(localOutput(need(key)));
try {
  if (command === 'sample') {
    if (!v['owner-consent']) throw Error('请先确认这一角色与主人的本机取样许可，并指定 --owner-consent');
    console.log(JSON.stringify(await collectOwnerHoldout(need('output'))));
  } else {
    let cases = dataset(v.corpus);
    if (v.suite) {
      if (!['persona', 'cross', 'owner'].includes(v.suite)) throw Error('未知题组');
      cases = cases.filter((c) => c.suite === v.suite);
    }
    if (v.limit) {
      const n = Number(v.limit);
      if (!Number.isInteger(n) || n < 1) throw Error('--limit 需为正整数');
      cases = cases.slice(0, n);
    }
    if (!cases.length) throw Error('题集为空');
    if (command === 'manifest') {
      console.log(
        JSON.stringify({
          fingerprint: digest(cases),
          items: cases.length,
          bySuite: Object.fromEntries(
            ['persona', 'cross', 'owner'].map((s) => [s, cases.filter((c) => c.suite === s).length])
          ),
        })
      );
    } else if (command === 'run') {
      const output = need('output');
      if (existsSync(localOutput(output))) throw Error('回放结果需要新的输出文件名');
      const config = read(need('config'));
      if (v.layout !== undefined) config.layout = v.layout;
      if (v['model-context'] !== undefined) config.numCtx = Number(v['model-context']);
      if (config.numCtx !== undefined && (!Number.isSafeInteger(config.numCtx) || config.numCtx < 1))
        throw Error('模型上下文窗口需为正整数');
      if (config.currentPersona) {
        if (config.engine !== 'ollama') throw Error('当前角色卡只交给本机模型');
        const role = readCurrentCharacter();
        if (!role) throw Error('没有绑定角色');
        config.persona = readFileSync(characterPaths(role.id).persona, 'utf8');
      }
      if (config.layout && !['controlled', 'production'].includes(config.layout)) throw Error('未知载体视图');
      if (config.layout === 'production' && config.engine !== 'ollama')
        throw Error('实际载体视图仅允许本机回放');
      const runner = await makeRunner(
        config,
        !!v.corpus || !!config.currentPersona || config.publicOnly !== true
      );
      const capture =
        config.layout === 'production'
          ? await (await import('./quality/carrier-layouts.mjs')).captureCarrierLayouts(config)
          : undefined;
      let result;
      try {
        result = await replay(cases, config, runner, capture);
      } finally {
        await capture?.close?.();
      }
      saveLocal(output, result);
      const failed = result.answers.filter((a) => !a.ok).length;
      console.log(JSON.stringify({ attempted: cases.length, failed }));
      if (failed) process.exitCode = 2;
    } else if (command === 'blind') {
      const { sheet, seal } = blind(cases, load('before'), load('after'));
      // A pair is small; preflight both paths before creating either of them.
      const form = localOutput(need('form')),
        key = localOutput(need('seal'));
      if (form === key || existsSync(form) || existsSync(key)) throw Error('盲评表和签须使用两个新的文件名');
      saveLocal(v.seal, seal);
      saveLocal(v.form, sheet);
      console.log(JSON.stringify({ questions: sheet.rows.length, triads: sheet.groups.length }));
    } else if (command === 'rate') {
      const input = need('form'),
        out = need('output');
      if (input === out) throw Error('请把投票保存到单独的新文件');
      await rateLocally(read(localOutput(input)), localOutput(out));
      // The Windows terminal can keep a read pending after readline.close().
      // The local ballot write and review guard are already closed.
      process.exit(0);
    } else if (command === 'score') {
      const runs = [load('before'), load('after')];
      const report = assess(cases, ...runs, load('form'), load('seal'));
      if (v['embedding-model']) report.neuralEmbedding = await neuralDrift(cases, runs, v['embedding-model']);
      saveLocal(need('output'), report);
      console.log(JSON.stringify(report));
      if (report.verdict !== 'eligible-for-owner-review') process.exitCode = 2;
    } else {
      throw Error(
        '可用命令为 manifest、sample、run、blind、rate、score，参数见 docs/guides/INTERACTION-GROWTH.md'
      );
    }
  }
} catch (error) {
  console.error(
    error instanceof SyntaxError ? '评测输入不是有效的 JSON' : String(error?.message ?? error).slice(0, 160)
  );
  process.exitCode = 1;
}
