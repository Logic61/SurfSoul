import { canReplaceGrowthContext, createGrowthContextReplacer } from './growth-context.js';

export const whaleRecallContextName = 'surfcore:whale-recall';
export const whaleRecallToolName = 'bili_memory_find';
const accepted = '已接收检索。下一步将显示当前允许使用的结果。';

export function registerWhaleRecallTool(ctx, { systemPrompt, recognizesSession, readAccess, readView, log }) {
  const turns = new WeakMap();
  const pending = new WeakMap();
  const replaceExpired = createGrowthContextReplacer(whaleRecallContextName);

  function access(agent) {
    const session = agent?.session;
    const id = session?.header?.id;
    if (!id || !recognizesSession(id) || !canReplaceGrowthContext(session)) return null;
    try { return readAccess(id); }
    catch { return null; }
  }

  const disposeContext = systemPrompt.context({
    name: whaleRecallContextName, order: 221, interpolate: false, required: true,
    text({ agent, signal }) {
      const session = agent?.session;
      if (!recognizesSession(session?.header?.id) || signal?.aborted) return '';
      const turn = turns.get(agent);
      let text = '';
      if (turn?.session === session && turn.signal === signal && turn.query) {
        const current = access(agent);
        if (current?.identity === turn.identity) {
          try {
            const view = readView(current.binding, turn.query);
            const fresh = access(agent);
            if (view.identity === turn.identity && fresh?.identity === turn.identity &&
                fresh.binding.topics === current.binding.topics) {
              text = '［本轮检索的可共享记忆］' + (view.memory || '没有匹配的可共享记录。');
            }
          } catch { /* An unreadable source cannot be replayed. */ }
        }
      }
      if (canReplaceGrowthContext(session)) replaceExpired(session, text);
      return text;
    },
  });

  function installTools(toolCtx) {
    const tools = toolCtx.get?.('tools');
    if (typeof tools?.register !== 'function' || typeof toolCtx.on !== 'function') return undefined;
    let disposeObserver;
    try {
      disposeObserver = toolCtx.on('tools/result', (execution, result) => {
        const request = pending.get(execution);
        if (!request) return;
        pending.delete(execution);
        const { agent } = execution;
        if (result.isError || result.value !== accepted || execution.signal.aborted || request.turn.signal.aborted ||
            turns.get(agent) !== request.turn || access(agent)?.identity !== request.turn.identity) return;
        request.turn.query = request.query;
      });
      const disposeTool = tools.register({
        name: whaleRecallToolName,
        description: '在当前角色可共享记忆里检索。只保留本轮最近一次检索，结果在下一步上下文中提供。',
        parameters: { type: 'object', additionalProperties: false, required: ['query'], properties: {
          query: { type: 'string', minLength: 1, maxLength: 100, description: '短关键词' },
        } },
        output: { schema: { type: 'string' }, render: () => [{ type: 'text', text: accepted }] },
        async execute(args, execution) {
          const { agent, signal } = execution;
          const turn = turns.get(agent);
          const query = typeof args?.query === 'string' && Object.keys(args).length === 1 ? args.query.trim() : '';
          if (!turn || signal.aborted || turn.signal.aborted || turn.session !== agent.session ||
              access(agent)?.identity !== turn.identity || !query || query.length > 100) {
            throw Error('当前会话的共享记忆检索不可用。');
          }
          pending.set(execution, { turn, query });
          return accepted;
        },
      }, { when({ agent, signal }) {
        const current = access(agent);
        if (!current || signal.aborted) return false;
        const previous = turns.get(agent);
        if (previous?.signal !== signal || previous.session !== agent.session || previous.identity !== current.identity) {
          turns.set(agent, { signal, session: agent.session, identity: current.identity });
        }
        return true;
      } });
      return () => {
        disposeTool();
        disposeObserver();
      };
    } catch {
      disposeObserver?.();
      log?.('B 站共享记忆工具注册失败');
      return undefined;
    }
  }

  let disposeTools;
  if (typeof ctx.get?.('tools')?.register !== 'function' && typeof ctx.inject === 'function') {
    const toolsFiber = ctx.inject(['tools'], toolCtx => {
      const dispose = installTools(toolCtx);
      if (dispose) toolCtx.effect(() => dispose);
    });
    disposeTools = () => toolsFiber.dispose();
  } else {
    disposeTools = installTools(ctx);
  }
  return () => {
    if (typeof disposeContext === 'function') disposeContext();
    return disposeTools?.();
  };
}
