import fs from 'node:fs';
import path from 'node:path';
import { expressionEvaluationV1 } from '../fixtures/expression-evaluation-v1.mjs';
import { exportExpressionInputs, prepareExpressionComparison, scoreExpressionComparison,
  verifyExpressionComparisonReveal } from './expression-comparison.mjs';

const read = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/u, ''));
const writeNew = (file, data) => fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, { flag: 'wx', mode: 0o600 });

function ballotTemplate(blind) {
  return { judge: '', votes: blind.pairs.map(({ id, judging }) => {
    const count = judging.checks.length + (judging.projection?.show.length ?? 0) + (judging.projection?.hide.length ?? 0);
    return { id, L: Array(count).fill(null), R: Array(count).fill(null),
      preferences: Object.fromEntries(judging.blind.map(dimension => [dimension, null])), note: '' };
  }) };
}

function help() {
  console.log('node scripts/quality/expression-comparison-cli.mjs inputs');
  console.log('node scripts/quality/expression-comparison-cli.mjs prepare <baseline.json> <candidate.json> <新输出目录>');
  console.log('node scripts/quality/expression-comparison-cli.mjs verify <review.json> <reveal.private.json>');
  console.log('node scripts/quality/expression-comparison-cli.mjs score <review.json> <reveal.private.json> <ballot.json> [ballot2.json ...]');
}

try {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === '--help') help();
  else if (command === 'inputs' && args.length === 0) console.log(JSON.stringify(exportExpressionInputs(expressionEvaluationV1), null, 2));
  else if (command === 'prepare' && args.length === 3) {
    const { blind, reveal } = prepareExpressionComparison(expressionEvaluationV1, read(args[0]), read(args[1]));
    const dir = path.resolve(args[2]);
    fs.mkdirSync(dir, { mode: 0o700 });
    writeNew(path.join(dir, 'review.json'), blind);
    writeNew(path.join(dir, 'ballot-template.json'), ballotTemplate(blind));
    writeNew(path.join(dir, 'reveal.private.json'), reveal);
    console.log(`已生成 ${blind.pairs.length} 组盲评对照。`);
  } else if (command === 'verify' && args.length === 2) {
    const blind = read(args[0]);
    const revealIntegrity = verifyExpressionComparisonReveal(blind, read(args[1]));
    console.log(JSON.stringify({ fixtureId: blind.fixtureId, pairs: blind.pairs.length, revealIntegrity }, null, 2));
  } else if (command === 'score' && args.length >= 3) {
    const report = scoreExpressionComparison(read(args[0]), read(args[1]), args.slice(2).map(read));
    console.log(JSON.stringify(report, null, 2));
  } else {
    help();
    process.exitCode = 1;
  }
} catch (error) {
  console.error(`评测未完成 · ${error.message}`);
  process.exitCode = 1;
}
