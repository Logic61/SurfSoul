import path from 'node:path';
import { createMemorySourceAccess, memorySourceFileRevision } from './memory-source-policy.js';
import { buildSlangContext, loadSlang, slangEntryVisible } from './slang-learner.js';
import { qqCheckpointValues } from './qq-session-context.js';

export const QQ_SLANG_CONTEXT_NAME = 'surfcore:qq-terms';
const termId = /^[\w.:-]{1,48}$/u;

export function qqSlangTermIds(input) {
  return Array.isArray(input) ? [...new Set(input.filter(id=>typeof id==='string' && termId.test(id)))].slice(0,30) : undefined;
}

let recentTerms;
let recentPolicy;

export function readPermittedQqSlang({dir,role,key,terms}) {
  if (!terms.length) return [];
  try {
    const file=path.join(dir,'slang.json');
    const revision=memorySourceFileRevision(file);
    if (recentTerms?.file!==file || recentTerms.revision!==revision) {
      const rows=loadSlang(file,{readOnly:true});
      if (memorySourceFileRevision(file)!==revision) return [];
      recentTerms={file,revision,byId:new Map(rows.map(row=>[row.id,row]))};
    }
    const card=path.join(role.dir,'memory','memory-card.json');
    if (recentPolicy?.file!==card) recentPolicy={file:card,read:createMemorySourceAccess(card)};
    const access=recentPolicy.read();
    return terms.map(id=>recentTerms.byId.get(id)).filter(entry=>entry &&
      slangEntryVisible(entry,key,access,{roleId:role.id}));
  } catch { return []; }
}

export function renderLiveQqSlang(options) {
  const entries=readPermittedQqSlang(options);
  return qqCheckpointValues({'黑话':buildSlangContext(entries,30,true)}).terms;
}
