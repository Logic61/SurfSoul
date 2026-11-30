export const qwenModel = 'qwen3.8-flash';
export const ragAnswerSystem = '你正在和对方说话。请只根据当前可见的带日期记录，直接用一句简短自然的中文回答问题。请分清当时和后来。证据不够就说明不知道，不要猜，也不用提编号。';
export function ragAnswerUser(question, records) {
  const at = row => new Date(row.at);
  const lines = records.toSorted((a,b)=>at(a)-at(b)).map(r=>at(r).toISOString().slice(0,10)+' '+r.text);
  return '可见记录\n'+(lines.join('\n') || '（无）')+'\n问题\n'+question.query;
}
const endpoint = 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions';
const validCount = n => Number.isSafeInteger(n) && n >= 0 ? n : null;

export async function answerQwen({ system, user, publicSynthetic }) {
  if (publicSynthetic !== true || typeof system !== 'string' || !system.trim() || typeof user !== 'string' || !user.trim())
    throw Error('Qwen requires a public synthetic prompt');
  const key = process.env.QWEN_API_KEY || process.env.QWEN_API_KEI;
  if (!key) throw Error('Qwen key unavailable');
  const start = performance.now();
  const response = await fetch(endpoint, {
    method:'POST', redirect:'error', signal:AbortSignal.timeout(60_000),
    headers:{ 'Content-Type':'application/json', Authorization:'Bearer ' + key },
    body:JSON.stringify({ model:qwenModel, messages:[{role:'system',content:system},{role:'user',content:user}],
      stream:false, enable_thinking:false, temperature:0, max_tokens:256 }),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.choices?.length) {
    const code = result?.error?.code ?? result?.code;
    const providerCode = typeof code === 'string' && /^[a-zA-Z0-9_.-]{1,64}$/.test(code) ? code : null;
    const error = Error('Qwen HTTP ' + response.status + (providerCode ? ' ' + providerCode : ''));
    error.status = response.status;
    error.providerCode = providerCode;
    error.retryable = response.status >= 500 || (response.status === 429 && !/quota|balance|allocat|free/i.test(providerCode || ''));
    const retryAfter = response.headers.get('retry-after');
    if (retryAfter && /^\d+$/.test(retryAfter)) error.retryAfterSeconds = Number(retryAfter);
    throw error;
  }
  const usage = result.usage || {};
  const choice = result.choices[0];
  const measurement = { input:validCount(usage.prompt_tokens), output:validCount(usage.completion_tokens),
    total:validCount(usage.total_tokens), cachedInput:validCount(usage.prompt_tokens_details?.cached_tokens),
    calls:1, ms:Math.round(performance.now()-start), finishReason:choice.finish_reason,
    model:qwenModel, actualModel:result.model ?? null };
  if (choice.finish_reason !== 'stop' || !choice.message?.content?.trim()) {
    const error = Error('Incomplete Qwen response');
    error.measurement = measurement;
    throw error;
  }
  return { ...measurement, text:choice.message.content.trim() };
}
