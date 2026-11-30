export const SAMPLED_BILI_REVIEW_LABEL = '复盘素材（含抽帧）';
export const BILI_FRAME_SAMPLE_LABEL = '已取分镜';
export const biliActionRecallInstruction = '【B站回忆核对】先用下列核对答句交代原话和亲历。暂不能确认的动作，即使来信要求选是或否，也保持暂不能确认。另问的方法或建议，可以另答。';
const UNVERIFIED_FRAME_INDEX_LABEL = '分镜记录（取样待核）';
const ARCHIVED_FRAME_INDEX_LABEL = '存档分镜记录';
const ARCHIVED_REVIEW_INDEX_LABEL = '存档复盘素材（索引标注抽帧）';

const excerptLabels = Object.freeze({
  quote: '公开评论原话',
  reason: '评价记录',
  anecdote: '日记自述',
  text: '资料摘录',
});
const videoReference = /\bBV[0-9A-Za-z]{10}\b/gu;
const videoId = /^BV[0-9A-Za-z]{10}$/u;
const quoteRequest = /原话|原句|原文|逐字|(?:那句|那段).{0,6}(?:贴|复述)/u;
const skipQuote = /(?:不用|不必|不要|别|无需)(?!\s*(?:只|光|仅)).{0,5}(?:复述|重复|(?:贴|引用|发).{0,8}(?:原话|原句|原文|评论))/u;
const thirdParty = /UP\s*主|up主|作者|楼主|发帖人|评论者|视频里的人|\bUP\b|(?:他|她)(?:自己|本人|真的?|亲自|有没有|实际|到底)/iu;

export function biliPersonalActionQuestion(query) {
  if (typeof query !== 'string' || query.length > 3000) return '';
  const unquoted = query.replace(/「[^」]*」|『[^』]*』|“[^”]*”|‘[^’]*’|"[^"]*"/gu,' ');
  if (!unquoted.includes('你') ||
      !/[吗么否?？]|有没有|有没|有无|(?:过|到|成|了)没(?:[，。！；,.!?]|$)/u.test(unquoted)) return '';
  const exactCheck = unquoted.split(/[，。！；、,;]|(?<=[?？])/u).some(clause => !thirdParty.test(clause) &&
    /真的?|确实|实际|实测|亲自|到底|自己|本人|有没有|有没|有无|是不是|证实|确认|没有[?？]?$/u.test(clause) &&
    /(?:玩|看|读|测|试|吃|尝|听|切|(?:取|拿|抽)(?:过|了|到|得|帧)).{0,12}(?:过|了|到|成功|没|吗|[?？])/u.test(clause));
  if (!exactCheck) return '';
  return !skipQuote.test(unquoted) && quoteRequest.test(unquoted) ? 'mixed' : 'action';
}

export function biliActionRecallTarget(query, entries, {allowExplicitMissing = false} = {}) {
  const mode = biliPersonalActionQuestion(query);
  if (!mode) return null;
  const references = [...new Set(query.match(videoReference) ?? [])];
  if (references.length > 1) return null;
  const [reference] = references;
  const candidates = typeof entries === 'function' ? entries() : entries;
  const matches = candidates.filter(entry => entry.type === 'video' && videoId.test(entry.bvid) &&
    (entry.bvid === reference ||
      (entry.title?.length >= 6 && !entry.title.startsWith('（未取到标题') && query.includes(entry.title))));
  const [entry] = matches;
  if (allowExplicitMissing && reference && !entry) return {mode,entry:{bvid:reference}};
  if (matches.length !== 1 || (reference && entry.bvid !== reference)) return null;
  return { mode, entry };
}

export function biliVerifiedFrameSample(entry) {
  return entry.viewEvidence === 'frame-sample' &&
    (entry.viewKind === 'frames' || entry.viewKind === 'full') &&
    typeof entry.viewedAt === 'string' && Date.parse(entry.viewedAt) > 0;
}

export function hasSampledDebrief(entry) {
  return entry.viewKind === 'full' && biliVerifiedFrameSample(entry);
}

export function videoRecordLabel(entry) {
  const sources = Array.isArray(entry.sources) ? entry.sources : [];
  const score = Number(entry.score) || 0;
  const viewing = entry.viewKind === 'frames'
    ? (biliVerifiedFrameSample(entry) ? BILI_FRAME_SAMPLE_LABEL : UNVERIFIED_FRAME_INDEX_LABEL)
    : hasSampledDebrief(entry) ? SAMPLED_BILI_REVIEW_LABEL : '';
  return [
    viewing,
    score || sources.includes('score') ? `评分 ${score} 分` : '',
    entry.favorite ? '收藏' : '',
    entry.quote || sources.includes('comment') ? '评论记录' : '',
    entry.anecdote || sources.includes('diary') ? '日记提及' : '',
  ].filter(Boolean).join('、') || 'B站资料记录';
}

export function biliEntryExcerpt(entry, fields) {
  for (const field of fields) {
    const text = String(entry?.[field] ?? '').trim();
    if (!text) continue;
    const label = field === 'text' && entry.type === 'dynamic' ? '动态原话' : excerptLabels[field];
    return { label, text };
  }
  return { label: '', text: '' };
}

export function quoteBiliExcerpt(label, text) {
  return text ? `${label}「${text}」` : '';
}

export function generatedBiliVideoLabel(record, {title = '',text = ''} = record) {
  if (record.source !== 'bili-video' || record.manual || record.evidence ||
      !/^bv:BV[0-9A-Za-z]{10}$/u.test(record.sourceId) || typeof title !== 'string' || typeof text !== 'string') return null;
  const label = /^【([^】]+)】《/u.exec(title)?.[1];
  if (label && text.startsWith('【'+label+'】《')) return label;
  return title.startsWith('看过《') && text.startsWith('在 B 站看了《') ? '看过' : null;
}

export function setGeneratedBiliVideoLabel(record, label) {
  record.title = record.title.replace(/^(?:【[^】]+】|看过)(?=《)/u, () => '【'+label+'】');
  record.text = record.text.replace(/^(?:【[^】]+】|在 B 站看了)(?=《)/u, () => '【'+label+'】');
}

export function normalizeLegacyBiliVideoLabel(record, display = record) {
  const label = generatedBiliVideoLabel(record, display);
  if (!label) return '';
  const [view, ...tags] = label.split('、');
  let updated = label;
  if (view === '视频复盘' || view === '看过') {
    updated = tags.join('、') || 'B站资料记录';
  } else if (view === '看过分镜') {
    updated = [ARCHIVED_FRAME_INDEX_LABEL,...tags].join('、');
  }
  if (updated !== label) setGeneratedBiliVideoLabel(display,updated);
  return updated;
}

export function biliMemoryCardPresentation(record, text = record.text) {
  const display = {title:record.title ?? '',text};
  if (!text || record.platform !== 'bili' || record.scope !== 'bili' || record.manual) return display;
  if (record.source === 'bili-thought' ||
      (record.source === 'bili-video' && record.sourceId?.startsWith('thought:'))) {
    display.text = quoteBiliExcerpt('感想原话', text);
    return display;
  }
  if (record.source === 'bili-dynamic') {
    display.text = quoteBiliExcerpt('动态原话', text);
    return display;
  }
  if (record.source !== 'bili-video' || record.evidence || !/^bv:BV[0-9A-Za-z]{10}$/u.test(record.sourceId)) return display;
  const [view, ...tags] = normalizeLegacyBiliVideoLabel(record,display).split('、');
  if (view === BILI_FRAME_SAMPLE_LABEL || view === SAMPLED_BILI_REVIEW_LABEL) {
    const archived = view === BILI_FRAME_SAMPLE_LABEL ? ARCHIVED_FRAME_INDEX_LABEL : ARCHIVED_REVIEW_INDEX_LABEL;
    setGeneratedBiliVideoLabel(display,[archived,...tags].join('、'));
  }
  // An old combined card cannot establish which field supplied a bare first-person paragraph.
  const old = /^((?:【[^】]+】|在 B 站看了)《[\s\S]*?(?:》|…))[:：]([\s\S]+)$/u.exec(display.text);
  if (old && !/^(?:公开评论原话|评价记录|日记自述|资料摘录|旧资料摘录)「/u.test(old[2])) {
    display.text = old[1]+'：'+quoteBiliExcerpt('旧资料摘录',old[2]);
  }
  return display;
}

export const biliMemoryCardText = (record,text) => biliMemoryCardPresentation(record,text).text;
