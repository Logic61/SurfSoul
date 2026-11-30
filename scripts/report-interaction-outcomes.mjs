import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createInteractionOutcome} from '../src/interaction-outcome.js';
import fs from 'node:fs';

/** Cohorts are observational. A turn can involve several review attempts. */
export function summarizeOutcomes(rows) {
  const counts={};
  for (const row of rows) counts[row.kind]=(counts[row.kind]||0)+1;
  const arms={};
  const attempts=new Map();
  for (const row of rows) {
    if (row.kind!=='review' || !row.turnId || row.decision==='skipped') continue;
    const id=row.scope+'/'+row.turnId;
    if (!attempts.has(id)) attempts.set(id,new Set());
    attempts.get(id).add(row.arm);
  }
  for (const row of rows) {
    const matches=attempts.get(row.scope+'/'+row.turnId);
    const arm=matches?.size===1?[...matches][0]:'unassigned';
    const count=arms[arm] ??= {sent:0,quoted:0,verifiedQuoteText:0,echo:0,explicitPositive:0,explicitNegative:0,
      termEndorsements:0,ownerCorrections:0,externalRecall:0,missedReplyCandidates:0,silentTurns:0};
    if (row.kind==='sent') count.sent++;
    if (row.kind==='reaction') {
      if (row.basis==='quote') count.quoted++;
      if (row.verifiedQuoteText===true) count.verifiedQuoteText++;
      if (row.echo) count.echo++;
      if (row.expressionFeedback==='positive') count.explicitPositive++;
      if (row.expressionFeedback==='negative') count.explicitNegative++;
      if (row.termEndorsements?.length) count.termEndorsements++;
      if (row.ownerCorrection) count.ownerCorrections++;
    }
    if (row.kind==='moderation' && row.notice==='recalled') count.externalRecall++;
    if (row.kind==='silence') count.silentTurns++;
    if (row.kind==='missed-reply-candidate') count.missedReplyCandidates++;
  }
  return {sampled:rows.length,counts,arms};
}

if (process.argv[1] && import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href) {
  const [dir,channel='qq']=process.argv.slice(2);
  if (!dir || !['qq','pet','bili'].includes(channel) || !fs.existsSync(path.join(dir,'interaction-outcome.sqlite'))) {
    console.error('用法 node scripts/report-interaction-outcomes.mjs <含 interaction-outcome.sqlite 的角色平台目录> [qq|pet|bili]');
    process.exitCode=2;
  } else {
    let failed=false;
    const store=createInteractionOutcome({dir,channel,log:()=>{failed=true;}});
    const rows=store.events({limit:10000});
    if (failed) {
      console.error('事实库无法读取，统计不可用。');
      process.exitCode=1;
    } else {
      console.log(JSON.stringify({channel,window:'latest 10000 facts',...summarizeOutcomes(rows)},null,2));
    }
  }
}
