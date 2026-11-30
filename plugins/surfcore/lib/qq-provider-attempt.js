// Missing counters carry no evidence of zero use. These fields come only from
// the usage object in a provider response, never from the prompt or error body.
export const reportedTokenCount = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined;

function reportedUsage(fields) {
  const known = Object.entries(fields ?? {}).filter(([, value]) => reportedTokenCount(value) !== undefined);
  return known.length ? Object.fromEntries(known) : undefined;
}

const reportedModelId = /^(?:(?:anthropic|google|openai|models)\/)?(?:(?:claude|gemini|gpt|chat)(?:-[a-z\d.]+)+|o\d(?:-[a-z\d.]+)*)$/iu;

export function beginQqProviderAttempt(onAttempt, provider, model) {
  if (typeof onAttempt !== 'function') return () => {};
  const at = Date.now();
  return ({ status, httpStatus, usage: fields, reportedModel }) => {
    const usage = reportedUsage(fields);
    const row = { provider, model, status, at, elapsedMs: Math.max(0, Date.now() - at),
      ...(Number.isSafeInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599 ? { httpStatus } : {}),
      ...(typeof reportedModel === 'string' && reportedModel.length <= 120 && reportedModelId.test(reportedModel) ? { reportedModel } : {}),
      ...(usage ? { usage } : {}) };
    try { onAttempt(row)?.catch?.(() => {}); } catch { /* Observation cannot change the route. */ }
  };
}
