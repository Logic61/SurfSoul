import { randomUUID } from 'node:crypto';
import { readQqSessionContext, stripNamedQqContext, stripQqGrowthContext } from '../../../src/qq-session-context.js';
import { collectQqPromptCredentials } from '../../../src/qq-prompt-credentials.js';
import { resolveQqWake, stripWakeSeal } from '../../../src/qq-wake-checkpoint.js';
import { readCurrentCharacter } from '../../../src/character-persona.js';
import { currentQqGrowthForRequest, isQqGrowthWake, isQqWakeText, rememberQqGrowthProjection,
  stripQqGrowthScope, stripVerifiedQqPurposeBody, stripVerifiedQqSlangBody, stripVerifiedQqWakeViews,
  currentQqSlangForRequest, isQqSlangWake } from '../../../src/qq-growth-wake.js';
import { isQqPurposeWake, QQ_PURPOSE_CONTEXT_NAME, readQqPurposeForRequest, stripQqPurposeWake } from '../../../src/qq-purpose-request.js';
import { QQ_SLANG_CONTEXT_NAME } from '../../../src/qq-slang-context.js';
import { stripQqTurnMemoryView } from '../../../src/qq-turn-memory.js';
import { createQqRecallProjector } from './qq-recall-receipts.js';
import { createQqSummaryProjector } from './qq-compact-summary-view.js';
import { createQqRequestWithdrawalView } from './qq-request-withdrawals.js';
import { linkQqProviderRequest, recordQqProviderAttempts } from '../../../src/qq-provider-usage.js';
import { QQ_STATE_DIR, STATE_DIR } from './paths.js';
import { prepareQqContext, prepareQqSystemToolMenu, READ, LOAD } from './qq-context-actions.js';
import { planQqModelInput } from './qq-input-plan.js';
import { createDeliveryFinish } from './qq-delivery-finish.js';
import { recordQqHelperUsage } from './qq-helper-usage.js';
import { resolvePriceTable } from '../../../src/model-prices.js';
import { readQqConfig } from './store.js';
import { createQqPreloader } from './qq-jev.js';
import { createSourceWorker, isDirectPageRequest } from './qq-source-worker.js';
import { codexTurn } from './qq-codex-cli.js';
import { codexEffortFor, readCodexCatalog, requireCodexModel } from './qq-codex-catalog.js';

import { OPENAI_QQ_PROVIDER, OPENAI_QQ_MODELS, openAiQqTurn, requireOpenAiQqModel } from './qq-openai-api.js';
import { MODELSNEXUS_PROVIDER, discoverModelsNexusModels, requireModelsNexusModel } from './qq-modelsnexus.js';
import { geminiFirstTurn } from './qq-gemini-official.js';

export const name = 'surfcore-qq-codex';
export const inject = ['llm','attachments'];
export const provider = 'surfcore-codex-cli';
const growthSlot = '\n【本轮角色成长】';
const slangSlot = '\u0000surfcore:qq-terms\u0000';
const acceptsQqCredential = /^(?:mcp__snowluma__qq_|mcp__life-settings__life_)[a-z0-9_]+$/u;

// Only model-visible DSH blocks are translated. A QQ session bearer is a
// local bridge credential: the model can refer to it by handle, never by value.
async function modelInput(options, supportsImages, compaction, plan, stateDir, withdrawals) {
  const handles = new Map();
  const inverse = new Map();
  const latestSystem = options.messages.findLast(m=>m.role === 'system');
  const systemText = options.system || latestSystem?.content.filter(b=>b.type==='text').map(b=>b.text).join('\n') || '';
  const sources = plan.messages === options.messages ? options.messages : [...options.messages,...plan.messages];
  // QQ media IDs can also be 32 hex characters. Only treat that length as
  // a credential when its source identifies it as a bridge bearer.
  const knownTokens = collectQqPromptCredentials(options.system
    ? [...sources,{content:[{type:'text',text:systemText}]}] : sources);
  const mask = text => String(text).replace(/\b(?:[a-f\d]{48}|[a-f\d]{32})\b/gi,value => {
    const canonical = value.toLowerCase();
    if (value.length === 32 && !knownTokens.has(canonical)) return value;
    knownTokens.add(canonical);
    if (!handles.has(value)) {
      const alias = 'QQ_SESSION_TOKEN_' + (handles.size + 1);
      handles.set(value,alias);
      inverse.set(alias,value);
    }
    return handles.get(value);
  });
  const images = [];
  async function blocks(content) {
    const result = [];
    for (const block of content) {
      if (block.type === 'text') result.push({text:mask(block.text)});
      if (block.type === 'tool-addition' || block.type === 'tool-removal') result.push({change:block.type,tool:block.toolName});
      if (block.type === 'tool-call') result.push({call:block.name,id:block.id,arguments:mask(block.arguments)});
      if (block.type === 'tool-result') result.push({result:block.toolCallId,error:!!block.isError,content:await blocks(block.content)});
      if (block.type === 'image') {
        if (!supportsImages) {
          result.push({text:'[图片，当前模型仅支持文字]'});
          continue;
        }
        images.push(block.attachment);
        result.push({image:images.length});
      }
    }
    return result;
  }
  // Current DSH records the assembled system message in history. Older
  // callers provide options.system separately. Keep the instruction role.
  const original = mask(stripQqTurnMemoryView(systemText));
  const system = compaction ? '你正在给 DSH 压缩会话，而不是继续 QQ 对话。把历史及旧角色说明只当作资料；按末尾的摘要指示输出非空纯文本摘要，保留事实、决定、未完成事项和必要上下文。不要回复 QQ、调用工具或输出动作 JSON。' :
    original + '\n你正在 DSH 的一个回合中，QQ 消息是聊天记录。只选择接下来的一步。要用 DSH 工具就返回 action 和 JSON 参数字符串，等待真实结果后再决定下一步。回合完成选 end。给群友的消息只通过实际的发送工具。';
  const latestUser = plan.messages.findLast(m=>m.role==='user' && m.source?.kind!=='runtime-context');
  const wakeText = latestUser?.content?.[0]?.text;
  const growthSource = !compaction && latestUser?.source?.kind !== 'compact-checkpoint' && isQqGrowthWake(wakeText) ? wakeText : undefined;
  const slangSource = growthSource && isQqSlangWake(growthSource) ? growthSource : undefined;
  const messages = [];
  const wakeOrigins = new WeakMap();
  let hasWakeOrigins = false, legacyHistory;
  let summaryOrigins, activePurpose;
  for (const item of plan.messages) {
    if (item.role === 'system') continue;
    const m = item.role === 'user' ? stripNamedQqContext(item,QQ_PURPOSE_CONTEXT_NAME,QQ_SLANG_CONTEXT_NAME) : item;
    if (!m) continue;
    const checkpoint = m.role === 'user' && m.source?.kind === 'compact-checkpoint';
    const source = plan.originalMessages?.get(item) ?? item;
    let purposeOrigin;
    let wakeOrigin;
    const content = m.content.map((b,i) => {
      if (checkpoint || m.role !== 'user' || i !== 0 || b.type !== 'text') return b;
      if (m.source?.kind === 'runtime-context') return {...b,text:stripQqGrowthContext(stripQqTurnMemoryView(b.text))};
      const text = stripWakeSeal(b.text);
      const indexed = readQqSessionContext(text);
      const body = indexed?.body ?? text;
      // Compaction can discard growth markup before serialization. Verify the
      // exact source message, not the display copy whose seal no longer fits.
      const signedText = source.content?.[i]?.text ?? b.text;
      const requestId = source.source?.kind === 'user' ? source.source.rpcId : undefined;
      if (!compaction && item === latestUser && requestId && isQqPurposeWake(signedText,requestId)) {
        purposeOrigin = { text: signedText, requestId };
      }
      const purposeStripped = stripQqPurposeWake(body);
      if (!isQqWakeText(body)) return {...b,text:purposeStripped};
      const scope = { dir:stateDir, sid:options.sessionId };
      let clean = stripVerifiedQqPurposeBody(signedText,stripVerifiedQqWakeViews(signedText,
        stripQqGrowthContext(stripQqGrowthScope(purposeStripped)),scope),scope);
      wakeOrigin = {text:signedText,hostUser:source.source?.kind==='user'};
      clean = withdrawals.wake(signedText,clean,wakeOrigin.hostUser);
      if (compaction || slangSource || process.env.SURFCORE_QQ_INPUT_MODE!=='legacy') {
        clean=stripVerifiedQqSlangBody(signedText,clean,scope);
      }
      return {...b,text:m === latestUser && growthSource ? clean.trimEnd() + (slangSource ? slangSlot : '') + growthSlot : clean};
    });
    const message = {role:m.role,content:await blocks(content)};
    if (item===plan.legacyHistory) legacyHistory=message;
    if (wakeOrigin) { wakeOrigins.set(message,wakeOrigin); hasWakeOrigins = true; }
    if (purposeOrigin) activePurpose = { ...purposeOrigin, message };
    if (checkpoint) {
      summaryOrigins ??= new WeakMap();
      summaryOrigins.set(message, source);
    }
    if (m.role === 'tool') {
      message.toolCallId = m.toolCallId;
      message.isError = !!m.isError;
    }
    messages.push(message);
  }
  return {system,original,messages,images,inverse,growthSource,slangSource,summaryOrigins,activePurpose,mask,knownTokens,wakeOrigins,hasWakeOrigins,legacyHistory};
}

function recallOrigins(messages) {
  const calls=new Map(), results=new Map();
  for (const message of messages) {
    if (message.role==='assistant') for (const item of message.content) {
      if (item.type==='tool-call') calls.set(item.id,item.name);
    }
    if (message.role==='tool') results.set(message.toolCallId,message);
  }
  return {calls,results};
}

function dshUsage(u) {
  return {type:'usage',usage:{inputTokens:Math.max(0,(u.inputTokens||0)-(u.cachedInputTokens||0)-(u.cacheWriteInputTokens||0)),
    outputTokens:u.outputTokens||0,cacheReadTokens:u.cachedInputTokens||0,cacheWriteTokens:u.cacheWriteInputTokens||0,
    reasoningTokens:u.reasoningOutputTokens||0}};
}

export function createAdapter(attachments, run = codexTurn, route = {}) {
  const delivery=createDeliveryFinish();
  const { id = provider, label = 'QQ · Codex CLI',
    models = () => readCodexCatalog().models, requireModel = requireCodexModel } = route;
  const info = ({contextWindow, ...model}) => ({provider:id, ...model, context:{contextWindow}});
  return {
    providerInfo: () => ({id,name:label}),
    providerRetryPolicy: () => undefined,
    imageRequestPricing: () => undefined,
    imageRequestTarget: (_route,_model,image) => ({width:image.width,height:image.height,maxBytes:image.bytes}),
    async prepareCall(route,id,signal) {
      signal?.throwIfAborted();
      return {model:await this.resolveModel(route,id),stream:options=>this.stream(options)};
    },
    listModels: async () => (await models()).map(info),
    resolveModel: async (_route,modelId) => info(requireModel(modelId)),
    async *stream(options) {
      options.signal?.throwIfAborted();
      const model = requireModel(options.model);
      const compaction=options.purpose === 'compaction';
      const usageId=route.onAttempts && options.sessionId ? randomUUID() : undefined;
      let usageRecorded=false;
      const previous=route.previous ?? (process.env.SURFCORE_QQ_CONTEXT_VERSION==='previous');
      const contextEnabled = !previous && process.env.SURFCORE_QQ_CONTEXT_ACTIONS!=='off';
      const cachePrefix=route.cachePrefix ?? process.env.SURFCORE_QQ_CACHE_PREFIX!=='off';
      const signedWake=options.messages.some(m=>m.role==='user' && m.content?.[0]?.text?.includes('【QQ会话校验 v1】'));
      const stateDir=signedWake ? route.stateDir ?? QQ_STATE_DIR : undefined;
      const withdrawalOptions = {stateDir:route.stateDir ?? QQ_STATE_DIR,sessionId:options.sessionId,readRole:route.readGrowthRole};
      const withdrawals=createQqRequestWithdrawalView(withdrawalOptions);
      const planned = planQqModelInput(options, {legacy:process.env.SURFCORE_QQ_INPUT_MODE==='legacy',
        allowImageAmendments:id===OPENAI_QQ_PROVIDER && model.id==='gpt-6.2-sol' && !previous && cachePrefix && process.env.SURFCORE_QQ_CACHE_FORMAT!=='off',
        systemToolCatalog:contextEnabled && process.env.SURFCORE_QQ_SYSTEM_CATALOG==='on',
        resolveCheckpoint:!previous && stateDir?(key,text,sid)=>resolveQqWake(stateDir,key,text,sid):undefined,
        projectWake:text=>withdrawals.wake(text)});
      const {system,original,messages,images,inverse,growthSource,slangSource,summaryOrigins,activePurpose,mask,knownTokens,wakeOrigins,hasWakeOrigins,legacyHistory} =
        await modelInput(options,model.inputModalities.includes('image'),compaction,planned,stateDir,withdrawals);
      const readActivePurpose = activePurpose && (credentialAlias => readQqPurposeForRequest(activePurpose.text, {
        dir: stateDir, sid: options.sessionId, requestId: activePurpose.requestId,
        readRole: route.readGrowthRole ?? readCurrentCharacter, credentialAlias,
      }));
      const recall=recallOrigins(options.messages);
      const finishEnabled=id===OPENAI_QQ_PROVIDER && model.id==='gpt-6.2-sol' && !previous && (route.finishEnabled ?? process.env.SURFCORE_QQ_FINISH!=='off');
      const context=contextEnabled && (planned.projected || planned.contextActions)
        ? prepareQqContext(messages,planned.tools,planned.archive,{skipVisible:finishEnabled}) : null;
      const systemMenu=planned.systemToolNames ? prepareQqSystemToolMenu(planned.tools,planned.systemToolNames) : null;
      const toolMenu=systemMenu ?? context;
      let suggestedReadTool;
      if (context && planned.routingWake && route.preload) {
        const catalog=context.catalog();
        const name=await route.preload(planned.routingWake,catalog,options.signal);
        options.signal?.throwIfAborted();
        if (name && catalog.includes(name)) {
          context.inspect(LOAD,{names:[name]});
          suggestedReadTool=name;
        }
      }
      const journal = planned.tools.some(t=>t.name.endsWith('qq_close_conversation'));
      const effort = model.reasoning ? codexEffortFor(model, options.reasoningEffort) : undefined;
      const scope=finishEnabled && context && !context.recovering && journal ? planned.finish : null;
      const worker=context && !context.recovering && model.id==='gpt-6.2-sol'?route.worker:undefined;
      const offer=worker?.offer(planned.finish,planned.routingWake,planned.tools);
      let output, usage, tools;
      tools=toolMenu?.menu() ?? planned.tools;
      output=delivery.resume(options.messages,scope,tools);
      const workerRead=!output && worker?await worker.resume(planned.finish,options.messages,planned.tools,options.signal):undefined;
      if (workerRead) {
        options.signal?.throwIfAborted();
        context.inspect(LOAD,{names:[workerRead.action]});
        tools=context.menu();
        output=workerRead;
      }
      const inspections=[];
      const imageInputs=[];
      const view=context?.messages ?? messages;
      const verified=worker?.project(planned.finish,view,options.messages) ?? view;
      // After a complete handoff the main model can reopen the native sources on demand.
      const directPage=isDirectPageRequest(planned.finish?.singleText);
      const deferred=new Set(verified!==view && !planned.tools.some(t=>t.name===LOAD)
        ? planned.tools.filter(t=>['mcp__web-search-safe__web_fetch','mcp__web-search-safe__web_search'].includes(t.name)).map(t=>t.name):[]);
      let showOriginals=false;
      for (let pass=0; !output;pass++) {
        options.signal?.throwIfAborted();
        tools=(toolMenu?.menu() ?? planned.tools).filter(t=>!deferred.has(t.name));
        const catalog=[...new Set([...(toolMenu?.catalog() ?? []),...deferred])];
        const receipts=context?.ids() ?? [];
        const local=[];
        const envelope=compaction ? {priorInstructions:original,messages} : {tools,messages:showOriginals?view:verified};
        if (offer) envelope.sourceCheck='首次选择读取指定起始页或搜索公开关键词后，核对员会沿来源查证并交回逐字引文。已核实的事实可直接答复。';
        if (verified!==view && !showOriginals) envelope.sourceCheck='查证已返回。用回执中的出处和原话回答来信。有具体缺口时，可从工具目录重新加载网页工具查看原文。';
        if (!pass && suggestedReadTool) envelope['根据本轮来信预载的只读工具（可选）']=suggestedReadTool;
        if (pass<3 && catalog.length) {
          local.push(LOAD);
          envelope.toolDirectory={names:catalog,request:LOAD+' 的参数为 {"names":["目录中的完整工具名"]}。补载说明后再调用。'};
        }
        if (pass<3 && receipts.length && !planned.tools.some(t=>t.name===READ)) {
          local.push(READ);
          envelope.receipts={ids:receipts,request:READ+' 的参数为 {"id":"回执编号","find":"原文字串"}，或用 offset、limit 分页。读取的是当时的原文。'};
        }
        if (inspections.length) envelope.inspections=inspections;
        if (context?.pending) envelope.pendingDelivery=context.pending;
        if (!pass) {
          for(const attachment of images){
            const {ref,data}=await attachments.readImage(attachment,options.signal);
            imageInputs.push({type:'image',url:'data:'+ref.mediaType+';base64,'+Buffer.from(data).toString('base64')});
          }
        }
        const schema = {type:'object',additionalProperties:false,properties:{
          action:{type:'string',enum:['end',...tools.map(t=>t.name),...local]},
          arguments:{type:'string',description:'工具参数的 JSON 对象字符串；结束时填 {}'},
          text:{type:'string',description:'普通模型输出。已用 QQ 工具说完就留空。'}
        },required:['action','arguments','text']};
        if (journal) {
          schema.properties.note = {type:'string',description:'action=end 时填写 DSH 私人小剧场，按角色口吻给这一幕配一小段旁白。写出那个让你绷不住的具体细节，让俏皮话有下半句。平淡时可以很短。其他步骤填空串。'};
          if (scope && directPage && !scope.supplemented && planned.reason!=='opening') schema.properties.note.description='end 时写角色口吻的 DSH 私人小记，抓住这次的具体细节。若文字发送或自然收尾成功后本轮已无待办，本步就写好小记，宿主验证回执后自动 end。仍需做事则留空。仅当确实要记录自然结束点，可在发送参数中附 $close:{reason,summary,nextOpening?}，成功后宿主照常调用收尾工具。不要每轮都关对话。';
          else if (scope?.amended) schema.properties.note.description='按取图后最新补充回答。若这次 QQ 文字发送成功即可完成本轮，在发送这一步填写 DSH 私人小记，宿主核验送达后结束。还有待办则留空。选 end 时填写小记。';
          else if (scope && !directPage) schema.properties.note.description='end 时写角色口吻的 DSH 私人小记，抓住这次的具体细节。若文字发送或 qq_close_conversation 成功后本轮已无待办，在发起该动作时就把小记填进 note，宿主验证回执后自动 end。仍需做事则留空。仅当确实要记录自然结束点，可在发送参数中附 $close:{reason,summary,nextOpening?}，成功后宿主照常调用收尾工具。不要每轮都关对话。';
          schema.required.push('note');
        }
        // Attachments and tool routing can suspend a queued turn. Recheck at
        // each actual provider call, and never send the temporary slot itself.
        let growthReceipt;
        if (growthSource) {
          const growth = currentQqGrowthForRequest(growthSource, {
            dir:stateDir, sid:options.sessionId, readRole:route.readGrowthRole ?? readCurrentCharacter,
          });
          envelope.messages = envelope.messages.map(message => {
            const part = message.content[0];
            if (message.role !== 'user' || summaryOrigins?.has(message) || !isQqWakeText(part?.text) || !part.text.endsWith(growthSlot)) return message;
            if (growth?.text) growthReceipt = growth.receipt;
            const grown={...message,content:[{...part,text:part.text.slice(0,-growthSlot.length)
              + (growth?.text ? '\n\n' + mask(growth.text) : '')}, ...message.content.slice(1)]};
            const origin=wakeOrigins.get(message);
            if (origin) wakeOrigins.set(grown,origin);
            return grown;
          });
        }
        const session = summaryOrigins && options.sessionId ? route.sessionLookup?.(options.sessionId) : undefined;
        const serializeInput = (value) => [{type:'text',text:JSON.stringify(value),text_elements:[]},...imageInputs];
        const projectActiveInput = activePurpose || slangSource || recall.results.size || session || hasWakeOrigins || legacyHistory ? () => {
          // The transport can await credentials and retry another supplier. Resolve
          // each historical tool response and checkpoint at the actual submission.
          const projectionDir=route.stateDir ?? stateDir;
          const projectRecall=recall.results.size ? createQqRecallProjector({stateDir:projectionDir,
            sessionId:options.sessionId,readRole:route.readGrowthRole,compaction}) : null;
          const projectSummary=session ? createQqSummaryProjector({session,stateDir:projectionDir,
            readRole:route.readGrowthRole}) : null;
          const currentWithdrawals=createQqRequestWithdrawalView(withdrawalOptions);
          const request = readActivePurpose?.(token => {
            knownTokens.add(token.toLowerCase());
            return mask(token);
          });
          if (request) {
            for (const value of collectQqPromptCredentials([{content:[{type:'text',text:request.text}]}])) knownTokens.add(value);
          }
          const guidance = request?.credentialAlias ? `\n本回合需要 QQ 会话令牌时，填写 ${request.credentialAlias}。` : '';
          const purposeText = request ? mask(request.text) + guidance : '这条主动搭话已失效，本轮选择 end。';
          const slang=slangSource && currentQqSlangForRequest(slangSource,{
            dir:stateDir,sid:options.sessionId,readRole:route.readGrowthRole ?? readCurrentCharacter,
          });
          const messages=envelope.messages.map(message=>{
            const block=message.content[0];
            const result=message.role==='tool' && recall.results.get(message.toolCallId);
            const checkpoint=projectSummary && summaryOrigins.get(message);
            if (result || checkpoint) {
              const original=result || checkpoint;
              const toolName=recall.calls.get(message.toolCallId);
              const live=result && currentWithdrawals.tool(result,toolName);
              const content=result ? (live!==result.content ? live : projectRecall(result,toolName)) : projectSummary(checkpoint);
              return content===original.content ? message : {...message,content:content.map(part=>({text:mask(part.text)}))};
            }
            if (message===activePurpose?.message) {
              return {...message,content:[{...block,text:block.text.trimEnd()+'\n\n'+purposeText},...message.content.slice(1)]};
            }
            const origin=wakeOrigins.get(message);
            let text=origin ? currentWithdrawals.wake(origin.text,block.text,origin.hostUser) : block?.text;
            if (message===legacyHistory) text=currentWithdrawals.history(text);
            if (slangSource && message.role==='user' && isQqWakeText(text) && text.includes(slangSlot)) {
              text=text.replace(slangSlot,slang?'\n\n'+mask(slang):'');
            }
            return text===block?.text ? message : {...message,content:[{...block,text},...message.content.slice(1)]};
          });
          return serializeInput({...envelope,messages});
        } : undefined;
        let input = projectActiveInput?.() ?? serializeInput(envelope);
        const inputForSubmit = projectActiveInput ? () => (input = projectActiveInput()) : undefined;
        const started=Date.now();
        const submitted=[];
        let response;
        try {
          response=await run({model:options.model,system,input,schema:compaction?undefined:schema,signal:options.signal,effort,
            purpose:options.purpose,maxTokens:options.maxTokens,cacheFormat:!directPage,imageAmendment:planned.finish?.amended,
            ...(inputForSubmit ? {inputForSubmit} : {}),
            ...(usageId ? {onAttempt:attempt=>submitted.push(attempt)} : {}),
            stablePrefix:(planned.projected || planned.contextActions===true) && !previous && !context?.recovering && cachePrefix});
          if (response?.output && growthReceipt) rememberQqGrowthProjection(stateDir,growthReceipt);
        } catch (error) {
          // Completed local inspections still consumed tokens if the subsequent request fails.
          if (usage) yield dshUsage(usage);
          throw error;
        } finally {
          if (submitted.length) {
            try {
              if (route.onAttempts({requestId:usageId,sessionId:options.sessionId,route:id,model:model.id,
                purpose:options.purpose,pass,attempts:submitted})) usageRecorded=true;
            } catch { /* Accounting evidence must not change the model result. */ }
          }
          const counts={};
          for (const k of ['inputTokens','cachedInputTokens','cacheWriteInputTokens','outputTokens','reasoningOutputTokens']) {
            if (Number.isFinite(response?.usage?.[k])) {
              counts[k]=response.usage[k];
              usage ??= {};
              usage[k]=(usage[k] || 0)+counts[k];
            }
          }
          route.onMetrics?.({provider:id, model:model.id, projected:planned.projected, reason:planned.reason || 'dialogue',
            ...(response?.actualProvider ? {actualProvider:response.actualProvider,actualModel:response.actualModel} : {}),
            systemChars:system.length,toolsChars:compaction?0:JSON.stringify(tools).length,envelopeChars:input[0].text.length,
            schemaChars:compaction?0:JSON.stringify(schema).length, selectedTools:tools.length,availableTools:options.tools.length,
            images:images.length,messages:planned.messages.length,contextPass:pass,
            contextAction:local.includes(response?.output?.action)?response.output.action:undefined,
            elapsedMs:Date.now()-started,completed:!!response,usage:counts});
        }
        // The source can be withdrawn while the provider is answering. Keep
        // the usage above and discard the result before consuming any action.
        if (readActivePurpose && !readActivePurpose()) {
          output = {action:'end',arguments:'{}',text:''};
          break;
        }
        output=response.output;
        if (!local.includes(output?.action)) break;
        let args;
        try { args=JSON.parse(output.arguments); } catch {}
        if (!args || typeof args!=='object' || Array.isArray(args)) inspections.push({error:'参数必须是 JSON 对象'});
        else if (systemMenu && output.action===LOAD) inspections.push(systemMenu.load(args));
        else {
          context.inspect(output.action,args);
          if(output.action===LOAD) for(const name of context.feedback.loaded) if(deferred.delete(name)) showOriginals=true;
          inspections.push(context.feedback);
        }
        output=undefined;
      }
      const tool = !compaction && output.action !== 'end';
      if (tool && !tools.some(t=>t.name === output.action)) throw new Error('Unadvertised DSH tool');
      let block;
      if (compaction) {
        if (typeof output!=='string' || !output.trim()) throw new Error('QQ 会话压缩未返回非空文本摘要；旧会话保持不变');
        block = {type:'text',text:output.trim()};
      } else if (tool) {
        const args = JSON.parse(output.arguments);
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid DSH tool arguments');
        const localCredential = acceptsQqCredential.test(output.action);
        if (localCredential && inverse.has(args.token)) args.token = inverse.get(args.token);
        const afterClose=args.$close;
        if (output.action.split('__').at(-1)==='qq_send_message') delete args.$close;
        const body = JSON.stringify(args);
        if (!localCredential) {
          const canonical = body.toLowerCase();
          for (const credential of knownTokens) {
            if (canonical.includes(credential)) throw new Error('QQ 会话凭据仅可传给本地 QQ 和生活设置工具');
          }
        }
        block = {type:'tool-call',id:workerRead?.id ?? randomUUID(),name:output.action,arguments:body};
        if (offer && !workerRead) worker.begin(planned.finish,offer,block,args,planned.tools);
        const canFinish=!scope?.amended || (output.action.split('__').at(-1)==='qq_send_message' && afterClose===undefined);
        if (!output.text && canFinish) delivery.remember(block,args,output.note,scope,tools,afterClose);
      } else {
        const note = journal && String(output.note || '').replace(/\s+/g,' ').replace(/^【DSH小记】/,'').trim().slice(0,360);
        const text = [output.text,note && '【DSH小记】'+note].filter(Boolean).join('\n');
        if (text) block = {type:'text',text};
      }
      if (block) {
        yield {type:'block-start',index:0,blockType:block.type};
        yield tool ? {type:'tool-call-delta',index:0,id:block.id,name:block.name,argumentsDelta:block.arguments}
          : {type:'text-delta',index:0,text:block.text};
        yield {type:'block-end',index:0,block};
      }
      if (usage) yield dshUsage(usage);
      yield {type:'finish',reason:{kind:tool?'tool-calls':'stop'},
        ...(!compaction && usageRecorded ? {replayState:{response:{surfcoreQqUsageId:usageId}}} : {})};
    }
  };
}

export function createOpenAiAdapter(attachments, run = openAiQqTurn, onMetrics, {stateDir,previous,finishEnabled,cachePrefix,preload,worker,readGrowthRole,sessionLookup,onAttempts}={}) {
  return createAdapter(attachments, run, {onMetrics,stateDir,previous,finishEnabled,cachePrefix,preload,worker,readGrowthRole,sessionLookup,onAttempts,id:OPENAI_QQ_PROVIDER,label:'QQ · OpenAI API',
    models:()=>OPENAI_QQ_MODELS,requireModel:requireOpenAiQqModel});
}

export function createModelsNexusAdapter(attachments, run = geminiFirstTurn, onMetrics, {preload,stateDir,readGrowthRole,sessionLookup,onAttempts}={}) {
  return createAdapter(attachments,run,{onMetrics,preload,stateDir,readGrowthRole,sessionLookup,onAttempts,id:MODELSNEXUS_PROVIDER,label:'QQ · ModelsNexus',
    models:async ()=>(await discoverModelsNexusModels()).models,requireModel:requireModelsNexusModel});
}

export function apply(ctx) {
  const metrics = import('./input-metrics.js');
  const onMetrics = data => { void metrics.then(m => m.recordInputMetrics('qq', data)).catch(() => {}); };
  const helperMetric = kind => data => {
    void metrics.then(m => m.recordInputMetrics(kind, data)).catch(() => {});
    if (!Number.isSafeInteger(data.input)) return;
    try { recordQqHelperUsage(kind, data, { table: resolvePriceTable(readQqConfig().config.pricing) }); }
    catch (error) { console.warn('[surfcore] 辅助调用用量未登记', kind, error.code ?? error.name); }
  };
  const preload = createQqPreloader({ onMetric: helperMetric('jev') });
  const worker = createSourceWorker({ onMetric: helperMetric('source-worker') });
  const sessionLookup = sessionId => ctx.get?.('sessions')?.get?.(sessionId);
  const onAttempts=batch=>recordQqProviderAttempts(STATE_DIR,batch);
  ctx.on?.('session/event',(session,event)=>{
    if (event.type!=='assistant/message') return;
    const {turn,step,message}=event.data;
    const requestId=message?.source?.replayState?.response?.surfcoreQqUsageId;
    if (typeof requestId!=='string' || ![MODELSNEXUS_PROVIDER,OPENAI_QQ_PROVIDER].includes(message.source.provider)) return;
    try { linkQqProviderRequest(STATE_DIR,{requestId,sessionId:session.id ?? session.header?.id,turn,step,seq:event.seq}); }
    catch { /* The accounting report can still show the unlinked attempts. */ }
  });
  ctx.llm.registerAdapter([provider],createAdapter(ctx.attachments,undefined,{onMetrics,preload,sessionLookup}));
  ctx.llm.registerAdapter([OPENAI_QQ_PROVIDER],createOpenAiAdapter(ctx.attachments,undefined,onMetrics,{preload,worker,sessionLookup,onAttempts}));
  ctx.llm.registerAdapter([MODELSNEXUS_PROVIDER],createModelsNexusAdapter(ctx.attachments,undefined,onMetrics,{preload,sessionLookup,onAttempts}));
}
