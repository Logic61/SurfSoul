// This runner is used only for the checked-in synthetic RAG evaluation.
// The caller supplies public prompt text, never an adapter configuration or an owner transcript.
const endpoint = 'https://open.bigmodel.cn/api/paas/v4/chat/completions';
export const glmModel = 'glm-4.7-flash';

const tokens = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;

function responseError(response, value) {
  const raw = String(value ?? '');
  const providerCode = /^\d{1,8}$/.test(raw) ? Number(raw) : null;
  let category = 'request';
  if (providerCode === 1113) category = 'balance';
  else if ([1308, 1310, 1316, 1317, 1318, 1319, 1320, 1321].includes(providerCode)) category = 'quota';
  else if (providerCode === 1302) category = 'rate-limit';
  else if (providerCode === 1305 || response.status >= 500) category = 'service';
  else if (response.status === 401 || response.status === 403) category = 'auth';
  else if (response.status === 429) category = 'access-limit';
  const rawWait = response.headers.get('retry-after');
  const seconds = rawWait && /^\d{1,8}$/.test(rawWait) ? Number(rawWait) : null;
  const date = rawWait && seconds === null ? Date.parse(rawWait) : NaN;
  const wait = Number.isFinite(date) ? Math.max(0, Math.ceil((date - Date.now()) / 1000)) : seconds;
  const error = Error('GLM HTTP ' + response.status + (providerCode === null ? '' : ' code ' + providerCode));
  return Object.assign(error, {
    category, status: response.status, httpStatus: response.status, providerCode,
    retryable: category === 'rate-limit' || category === 'service' || (category === 'access-limit' && providerCode === null && wait !== null),
    retryAfterSeconds: wait,
  });
}

export async function answerGLM({ system, user, publicSynthetic, model = glmModel }) {
  if (![glmModel, 'glm-4-flash-250414'].includes(model)) throw Error('Unknown free benchmark model');
  if (publicSynthetic !== true || typeof system !== 'string' || typeof user !== 'string' ||
      !system.trim() || !user.trim()) {
    throw Error('GLM requires an explicitly public synthetic prompt');
  }
  if (!process.env.GLM_API_KEY) throw Error('GLM_API_KEY is unavailable');
  const start = performance.now();
  const response = await fetch(endpoint, {
    method: 'POST',
    redirect: 'error',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + process.env.GLM_API_KEY,
    },
    body: JSON.stringify({
      model, stream: false, temperature: 0, max_tokens: 256,
      ...(model === glmModel ? { thinking: { type: 'disabled' } } : {}),
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    }),
    signal: AbortSignal.timeout(60_000),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.choices?.length) {
    // Provider messages may echo the request. Preserve numeric codes and timing only.
    throw responseError(response, result?.error?.code);
  }
  const choice = result.choices[0];
  const usage = result.usage || {};
  const measurement = {
    model, actualModel: result.model ?? null,
    input: tokens(usage.prompt_tokens), output: tokens(usage.completion_tokens),
    total: tokens(usage.total_tokens), cachedInput: tokens(usage.prompt_tokens_details?.cached_tokens),
    ms: Math.round(performance.now() - start), calls: 1, finishReason: choice.finish_reason,
  };
  if (choice.finish_reason !== 'stop' || !choice.message?.content?.trim()) {
    const error = Error('GLM response was incomplete');
    error.measurement = measurement;
    throw error;
  }
  return { ...measurement, text: choice.message.content.trim() };
}
