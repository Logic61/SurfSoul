import { characterPaths } from '../../../src/character-persona.js';
import { growthBlock } from '../../../src/role-growth.js';
import { currentCharacter } from '../tools/lib/state-paths.mjs';
import { BILI_SESSION_PREFIX, biliSessionWorkspace } from './bili-session-workspace.js';
import { canReplaceGrowthContext, createGrowthContextReplacer, currentGrowthContext } from './growth-context.js';
import { createBiliCheckpointReplacer } from './bili-compaction.js';
import { registerBiliActionContext } from './bili-action-context.js';
import { sanitizeText } from './privacy.js';
import { readUnified } from './store.js';

const contextName = 'surfcore:bili-growth';

export function biliGrowthSnapshot(role) {
  if (!role) return '';
  const { config, corrupt } = readUnified();
  const approved = !corrupt && config.persona?.injectInBili !== false && config.memoryCard?.enabled !== false
    ? sanitizeText(growthBlock(characterPaths(role.id).memoryDir, 'bili'), { dropUnsafeLines: true, maxChars: 820 }).text
    : '';
  return currentGrowthContext(approved);
}

export function registerBiliGrowthContext(ctx, { dshHome, activeSessionId, log }) {
  try {
    const systemPrompt = ctx.get?.('systemPrompt');
    if (typeof systemPrompt?.context !== 'function') return false;
    registerBiliActionContext(ctx,{
      systemPrompt,
      recognizesSession:id=>typeof id==='string' && id.startsWith(BILI_SESSION_PREFIX),
      readRole(id) {
        if (id!==activeSessionId()) return null;
        const role = currentCharacter({fresh:true});
        return role && biliSessionWorkspace(dshHome,role.id,role.epoch).sessionId===id ? role : null;
      },
    });
    const replaceExpiredContext = createGrowthContextReplacer(contextName);
    const replaceExpiredCheckpoints = createBiliCheckpointReplacer();
    systemPrompt.context({
      name: contextName,
      order: 220,
      interpolate: false,
      text({ agent, signal }) {
        const session = agent?.session;
        const id = session?.header?.id;
        if (typeof id !== 'string' || !id.startsWith(BILI_SESSION_PREFIX) || signal?.aborted) return '';
        let text = '';
        if (id === activeSessionId()) {
          const role = currentCharacter({ fresh: true });
          if (role && biliSessionWorkspace(dshHome, role.id, role.epoch).sessionId === id) {
            const snapshot = biliGrowthSnapshot(role);
            const current = currentCharacter({ fresh: true });
            if (current?.id === role.id && current.epoch === role.epoch && id === activeSessionId()) text = snapshot;
          }
        }
        if (signal?.aborted) return '';
        if (canReplaceGrowthContext(session)) {
          replaceExpiredContext(session, text);
          replaceExpiredCheckpoints(session);
        }
        return text;
      },
    });
    return true;
  } catch (error) {
    log?.('B站成长运行时上下文注册失败，保留入队读取：', String(error?.message ?? error).slice(0, 160));
    return false;
  }
}
