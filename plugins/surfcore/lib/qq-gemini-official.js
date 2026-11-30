import { modelsNexusTurn, parseQqAction, requireModelsNexusModel, resolveModelEnvironmentKey } from './qq-modelsnexus.js';
import { beginQqProviderAttempt, reportedTokenCount } from './qq-provider-attempt.js';

const endpoint = 'https://generativelanguage.googleapis.com/v1beta/models';
export const GEMINI_OFFICIAL_PROVIDER = 'google-gemini-api';
// Standard generateContent input and text output listed under Free Tier:
// https://ai.google.dev/gemini-api/docs/pricing . Omit moving aliases and models
// scheduled to resolve to the same stable IDs. API visibility alone says nothing about price.
const freeModels = [
  'gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.6-flash',
  'gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3-flash-preview', 'gemini-2.5-flash-lite',
];
const outputLimit = 4096;
const blockedFinishReasons = new Set(['SAFETY','RECITATION','BLOCKLIST','PROHIBITED_CONTENT','SPII','IMAGE_SAFETY','MODEL_ARMOR']);
const safeTokens = n => Number.isSafeInteger(n) && n >= 0 ? n : 0;
const readOfficialKey = () => resolveModelEnvironmentKey('GEMINI_KEY');

async function loadCatalog(key, fetchImpl) {
  const visible = new Map();
  const signal = AbortSignal.timeout(7000);
  let page;
  try {
    for (let count = 0; count < 5; count++) {
      const url = new URL(endpoint);
      url.searchParams.set('pageSize','100');
      if (page) url.searchParams.set('pageToken',page);
      const res = await fetchImpl(url.href,{redirect:'error',signal,headers:{'x-goog-api-key':key}});
      if (!res.ok) return null;
      const data = await res.json();
      if (!Array.isArray(data.models)) return null;
      for (const item of data.models) {
        if (typeof item?.name !== 'string' || !item.name.startsWith('models/')) continue;
        const id = item.name.slice(7);
        if (freeModels.includes(id) && item.supportedGenerationMethods?.includes('generateContent') &&
            Number.isSafeInteger(item.inputTokenLimit)) visible.set(id,item.inputTokenLimit);
      }
      page = data.nextPageToken;
      if (!page) break;
    }
    return freeModels.filter(id=>visible.has(id)).map(id=>({id,inputTokenLimit:visible.get(id)}));
  } catch { return null; }
}

function retryDelay(response, data, now) {
  const header = response.headers.get('retry-after');
  const responseDelay = !header ? 0 : /^\d+$/.test(header) ? Number(header)*1000 : Date.parse(header)-now;
  const details = Array.isArray(data?.error?.details) ? data.error.details : [];
  const retry = details.find(item=>item?.['@type']==='type.googleapis.com/google.rpc.RetryInfo')?.retryDelay;
  const rpcDelay = /^\d+(?:\.\d+)?s$/.test(retry) ? Number(retry.slice(0,-1))*1000 : 0;
  // Per-day quota errors can carry a retry hint intended for a simultaneous per-minute limit.
  const daily = details.some(item=>Array.isArray(item?.violations) &&
    item.violations.some(v=>/perday|per_day/i.test(v?.quotaId || '')));
  const minimum = daily ? 15*60_000 : response.status===429 ? 60_000 : 20_000;
  return Math.max(minimum,Number.isFinite(responseDelay)?responseDelay:0,rpcDelay);
}

function prepareRequest({system,input,schema,purpose,maxTokens}) {
  const compaction = purpose==='compaction';
  const generationConfig = {maxOutputTokens:compaction && Number.isSafeInteger(maxTokens) && maxTokens>0 ?
    Math.min(outputLimit,maxTokens) : outputLimit};
  if (!compaction) Object.assign(generationConfig,{responseMimeType:'application/json',responseJsonSchema:schema});
  let weight = 4096+Buffer.byteLength(system,'utf8')+generationConfig.maxOutputTokens;
  const parts = [];
  for (const block of input) {
    if (block.type==='text') {
      weight += Buffer.byteLength(JSON.stringify(block.text),'utf8');
      parts.push({text:block.text});
    } else if (block.type==='image') {
      const image = /^data:(image\/(?:jpeg|png|webp|heic|heif));base64,([A-Za-z0-9+/=]+)$/.exec(block.url);
      if (!image) return null;
      weight += 8192;
      parts.push({inlineData:{mimeType:image[1],data:image[2]}});
    } else return null;
  }
  if (!compaction) weight += Buffer.byteLength(JSON.stringify(schema),'utf8');
  const body = JSON.stringify({systemInstruction:{parts:[{text:system}]},contents:[{role:'user',parts}],generationConfig});
  // Inline Gemini requests are limited to 20 MB including image, text and framing.
  return Buffer.byteLength(body,'utf8') < 20_000_000 ? {body,weight,compaction} : null;
}

function readOfficialResult(data,model,schema,compaction) {
  const candidate = data?.candidates?.[0];
  if (data?.promptFeedback?.blockReason || candidate?.finishReason!=='STOP' || !Array.isArray(candidate.content?.parts)) {
    throw new Error('Gemini 官方 API 未正常完成生成');
  }
  const text = candidate.content.parts.filter(part=>!part?.thought && typeof part?.text==='string').map(part=>part.text).join('').trim();
  const output = compaction ? text : parseQqAction(text,schema,'Gemini 官方 API');
  if (!output) throw new Error('Gemini 官方 API 未返回非空摘要');
  const u = data.usageMetadata;
  const reasoningOutputTokens = safeTokens(u?.thoughtsTokenCount);
  const usage = u ? {inputTokens:safeTokens(u.promptTokenCount),cachedInputTokens:safeTokens(u.cachedContentTokenCount),
    outputTokens:safeTokens(u.candidatesTokenCount)+reasoningOutputTokens,reasoningOutputTokens} : undefined;
  return {output,usage,actualProvider:GEMINI_OFFICIAL_PROVIDER,actualModel:model};
}

function reportedOfficialUsage(u) {
  const input = reportedTokenCount(u?.promptTokenCount);
  const visible = reportedTokenCount(u?.candidatesTokenCount);
  const reasoning = reportedTokenCount(u?.thoughtsTokenCount);
  const total = reportedTokenCount(u?.totalTokenCount);
  // A missing thoughts count cannot in general be turned into zero.
  const output = visible === undefined ? undefined : reasoning !== undefined ? visible + reasoning
    : input !== undefined && total === input + visible ? visible : undefined;
  return {inputTokens:input,outputTokens:output,totalTokens:total,visibleOutputTokens:visible,
    reasoningOutputTokens:reasoning,cachedInputTokens:u?.cachedContentTokenCount};
}

export function createGeminiFirstTurn({fetchImpl=fetch,readKey=readOfficialKey,fallback=modelsNexusTurn,
  clock=Date.now,enabled=()=>process.env.SURFCORE_QQ_GEMINI_OFFICIAL!=='off'}={}) {
  let pool;
  return async function turn(request) {
    const selected = requireModelsNexusModel(request.model);
    request.signal?.throwIfAborted();
    if (selected.family!=='gemini' || !enabled()) return fallback(request);
    const key = (await readKey())?.trim();
    request.signal?.throwIfAborted();
    if (!key) return fallback(request);

    if (pool?.key!==key) pool = {key,cooldowns:new Map()};
    const current = pool;
    if (!current.catalog || current.catalog.expires<=clock()) {
      const discovery = {expires:clock()+300_000};
      discovery.models = loadCatalog(key,fetchImpl).then(models=>{
        if (!models) discovery.expires = clock()+30_000;
        return models;
      });
      current.catalog = discovery;
    }
    const candidates = (await current.catalog.models) ?? [];
    request.signal?.throwIfAborted();
    if (!candidates.length) return fallback(request);
    const initialPayload = request.inputForSubmit ? undefined : prepareRequest(request);
    if (!initialPayload && !request.inputForSubmit) return fallback(request);
    const preferred = selected.id.toLowerCase().replace(/^google\//,'');
    const priority = id => id===preferred ? 2 : id===current.lastWorking ? 1 : 0;
    const ordered = [...candidates].sort((a,b)=>priority(b.id)-priority(a.id));
    for (const {id,inputTokenLimit} of ordered) {
      request.signal?.throwIfAborted();
      if ((current.cooldowns.get(id) || 0)>clock()) continue;
      const payload = initialPayload ?? prepareRequest({...request,input:request.inputForSubmit()});
      if (!payload) return fallback(request);
      if (payload.weight>inputTokenLimit) continue;
      const timeout = AbortSignal.timeout(15000);
      const signal = request.signal ? AbortSignal.any([request.signal,timeout]) : timeout;
      const finish = beginQqProviderAttempt(request.onAttempt,GEMINI_OFFICIAL_PROVIDER,id);
      let response, data;
      let status = 'transport_error';
      try {
        try {
          response = await fetchImpl(`${endpoint}/${id}:generateContent`,{method:'POST',redirect:'error',signal,
            headers:{'x-goog-api-key':key,'Content-Type':'application/json'},body:payload.body});
        } catch {
          if (request.signal?.aborted) status = 'aborted';
          request.signal?.throwIfAborted();
          if (!timeout.aborted) break; // The same endpoint is unreachable for every model.
          status = 'timeout';
          current.cooldowns.set(id,clock()+20000);
          continue;
        }
        if (response.ok) {
          status = 'invalid_response';
          try { data = await response.json(); } catch {
            if (request.signal?.aborted) status = 'aborted';
            else if (timeout.aborted) status = 'timeout';
            request.signal?.throwIfAborted();
            throw new Error('Gemini 官方 API 返回无效响应');
          }
          if (request.signal?.aborted) status = 'aborted';
          request.signal?.throwIfAborted();
          if (data?.promptFeedback?.blockReason || blockedFinishReasons.has(data?.candidates?.[0]?.finishReason)) status = 'blocked';
          const result = readOfficialResult(data,id,request.schema,payload.compaction);
          current.lastWorking = id;
          status = 'success';
          return result;
        }
        status = 'http_error';
        if (response.status===429 || response.status===404 || response.status>=500) {
          if (response.status===429) data = await response.json().catch(()=>null);
          if (!data && !response.bodyUsed) await response.body?.cancel().catch(()=>{});
          current.cooldowns.set(id,clock()+retryDelay(response,data,clock()));
          continue;
        }
        // Authentication, billing or endpoint-wide errors are shared by the key.
        await response.body?.cancel().catch(()=>{});
        break;
      } finally {
        finish({status,httpStatus:response?.status,reportedModel:data?.modelVersion,usage:reportedOfficialUsage(data?.usageMetadata)});
      }
    }
    request.signal?.throwIfAborted();
    return fallback(request);
  };
}

export const geminiFirstTurn = createGeminiFirstTurn();
