import { characterPaths } from '../../../src/character-persona.js';
import { createMemorySourceAccess } from '../../../src/memory-source-policy.js';
import { biliActionRecallInstruction } from '../../../src/bili-memory-evidence.js';
import { createBiliActionReader } from './bili-action-reader.js';
import { biliActionContextName, biliActionQuestions } from './bili-action-packet.js';
import { canReplaceGrowthContext, createGrowthContextReplacer } from './growth-context.js';
import { readUnified } from './store.js';

const sourceChanged = 'B站亲历凭据已变化，请重新按当前可用凭据理解来信。';
export const biliActionPublicScope = '若只能确认某项或暂时没有凭据，就停在这个范围。存档里的观后感只能说明资料怎么写，别再用自己的口吻补一段仿佛亲眼所见的感受。';
async function* cancelledBiliSubmission() {
  yield {type:'finish',reason:{kind:'error',failure:{code:'INVALID_REQUEST',message:sourceChanged}}};
}

export function registerBiliActionContext(ctx, {systemPrompt, recognizesSession, readRole}) {
  if (typeof ctx.on !== 'function') return () => {};
  const readAction = createBiliActionReader();
  const replaceExpired = createGrowthContextReplacer(biliActionContextName);
  const claims = new WeakMap();
  const checkedRequests = new WeakMap();
  const priorTexts = new WeakMap();
  let roleAccess;

  function project(session, claim) {
    if (!claim?.length) return '';
    const id = session.header.id;
    try {
      const role = readRole(id);
      if (!role) return '';
      const settings = readUnified();
      if (settings.corrupt || settings.corruptError || settings.config.memoryCard?.enabled === false) return '';
      const file = characterPaths(role.id).memoryJson;
      if (roleAccess?.file !== file) roleAccess = {file,read:createMemorySourceAccess(file)};
      const access = roleAccess.read();
      const rows = claim.flatMap(({rpid,bvid,query}) => {
        const action = readAction(role,query+' '+bvid,access,{excerptFields:['quote'],rowOnly:true});
        return action ? ['来信 '+rpid+' '+action.text] : [];
      });
      const latest = readRole(id);
      return rows.length && latest?.id===role.id && latest.epoch===role.epoch
        ? [biliActionRecallInstruction,'仅用于以下编号对应的来信。以本轮凭据为准。',...rows,biliActionPublicScope].join('\n') : '';
    } catch { return ''; }
  }

  const disposers = [
    ctx.on('agent/inbox/claimed', ({agent,message}) => {
      const session = agent?.session;
      if (!recognizesSession(session?.header?.id) || message?.source?.kind==='runtime-context') return;
      const questions = biliActionQuestions(message);
      if (questions.length) claims.set(session,questions);
      else claims.delete(session);
    }),
    ctx.on('session/event', (session,event) => {
      if (session && (event?.type==='turn/start' || event?.type==='turn/end')) claims.delete(session);
    }),
    systemPrompt.context({
      name:biliActionContextName,order:222,interpolate:false,required:true,
      text({agent,signal}) {
        const session = agent?.session;
        if (!signal || signal.aborted || !recognizesSession(session?.header?.id) || !canReplaceGrowthContext(session)) return '';
        const claim = claims.get(session);
        const text = project(session,claim);
        if (!priorTexts.has(session) || priorTexts.get(session) || text) replaceExpired(session,text);
        priorTexts.set(session,text);
        if (claim) checkedRequests.set(signal,{session,claim,text});
        else checkedRequests.delete(signal);
        return text;
      },
    }),
    ctx.on('llm/stream', (request,next) => {
      const checked = request.signal ? checkedRequests.get(request.signal) : null;
      if (!checked || request.sessionId!==checked.session.header.id) return next();
      return project(checked.session,checked.claim)===checked.text ? next() : cancelledBiliSubmission();
    },{prepend:true}),
  ];
  return () => {for (const dispose of disposers) if (typeof dispose==='function') dispose();};
}
