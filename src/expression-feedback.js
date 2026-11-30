function feedbackLine(text) {
  return String(text || '').replace(/\s+/gu, ' ').trim().replace(/[。！!.]+$/u, '');
}

export function matchExpressionFeedback(text) {
  const line = feedbackLine(text);
  if (/^(?:对[，, ]*(?:就是这个意思|这次说对了)|就是这个意思|这次(?:说对了|接得好)|这样(?:说|回)就好)$/u.test(line)) return 'positive';
  if (/^(?:还是说错了|你又认错人了|别(?:再)?这么(?:说|回)|这个梗别(?:再)?接了|这次没接对)$/u.test(line)) return 'negative';
  return '';
}

/** Use the actual named expression, not sentiment toward the rest of a reply. */
export function matchTermFeedback(text) {
  const line = feedbackLine(text);
  const endorsed = /^(.{2,80}?)(?:这个梗|这个词|这个说法)(?:接得好|用得好|(?:用|说)得(?:很)?(?:贴切|合适))$/u.exec(line);
  const rejected = endorsed ? null : /^(?:别(?:再)?|不要(?:再)?)(?:用|接|说|叫)\s*(.{2,80}?)(?:这个梗|这个词|这个说法)?(?:了)?$/u.exec(line);
  const name = (endorsed ?? rejected)?.[1].trim();
  if (!name) return null;
  const quoted = /^(?:「(.+)」|『(.+)』|“(.+)”|"(.+)")$/u.exec(name);
  return {term:quoted?.slice(1).find(Boolean) ?? name, verdict:endorsed ? 'positive' : 'negative'};
}
