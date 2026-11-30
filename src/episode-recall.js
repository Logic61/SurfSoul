import fs from 'node:fs';
import { gramsOf } from './memory-search.js';
import { formatEpisodeLine, redactForOutbound } from './memcard-narrative.js';
import { readEpisodeEvidence, consolidateActivities } from './memory-evidence.js';
import { cloudMemoryText } from './memory-card.js';
import { findEffectiveMemorySources } from './memory-source-index.js';
import { createMemorySourceAccess, evidenceScene, memoryReplyForPrompt, qqQuotedMemorySource } from './memory-source-policy.js';


export function stripEpisodeSections(text) {
  let skip = false;
  return text.split(/\r?\n/).filter(line => {
    if (/^##\s/.test(line)) skip = /^## (我们一起经历过的|更早还记得的)\s*$/.test(line);
    return !skip;
  }).join('\n').trim();
}

const topics = [
  /活人感|主体性|主动一点|说完就跑|说完就走|只会听命令|(?:我|你).{0,5}(?:起话头|开个头|开启话题|先开口)/,
  /答辩|论文陈述|毕业汇报/,
];
function terms(text) {
  const content = text.replace(/今天|现在|之前|以前|当时|最近|什么|怎么样|怎么|还记得|记不记得|你说|我说|那次|那个|一下/g, ' ');
  const result = gramsOf(content);
  for (const term of result) if (term.length < 2) result.delete(term);
  topics.forEach((topic, i) => { if (topic.test(text)) result.add('topic-' + i); });
  return result;
}

// The summary locates an episode. Only the covered records supply details for explicit recall.
function evidenceExcerpts(sources, { includeReply = true } = {}) {
  return sources.flatMap(record => {
    const who = record.isSelf ? '角色本人' : record.speaker || '记录';
    const clean = value => redactForOutbound(String(value || '')).replace(/\s+/g, ' ').trim();
    const lines = [[who, record.text, qqQuotedMemorySource(record)]];
    if (includeReply) lines.push(['角色本人', memoryReplyForPrompt(record)]);
    return lines.filter(([,value]) => clean(value)).map(([speaker,value,quotedSource]) => {
      const full = clean(value);
      const text = full.length > 180 ? full.slice(0,179) + '…' : full;
      return { speaker:clean(speaker).slice(0,20), text, source:record.sourceId || '', tokens:terms(text), quotedSource };
    });
  });
}

function rankedEvidence(sources, query, includeReply) {
  return evidenceExcerpts(sources, { includeReply }).map((item, index) => ({
    item, index, score: [...query].filter(term => item.tokens.has(term)).length,
  })).sort((a,b) => b.score - a.score || a.index - b.index).map(entry => entry.item);
}

function excerptLine(item, quotesPrevious = false) {
  return JSON.stringify({ 记录者或说话人:item.speaker, 内容:item.text, ...(item.source ? {来源:item.source} : {}),
    ...(quotesPrevious ? {关联:'引用上一条原话'} : {}) });
}

// Expand one direct quote only after the ordinary episode search has selected
// the actual reply. Both records must still be usable in this scene.
function verifiedQuotedParent(paths, key, items, readAccess) {
  const choices = items.filter(item=>item.quotedSource);
  if (!choices.length) return null;
  try {
    const access = readAccess();
    if (!access.available || access.physicalRevision === 'absent') return null;
    const refs = [...new Set(choices.flatMap(item=>[item.source,item.quotedSource]))];
    const current = findEffectiveMemorySources(paths,refs,{boundedArchive:true});
    for (const item of choices) {
      const reply = current.get(item.source), parent = current.get(item.quotedSource);
      if (qqQuotedMemorySource(reply) !== item.quotedSource || parent?.sourceId !== item.quotedSource ||
          evidenceScene(reply) !== key || evidenceScene(parent) !== key || parent.evidence?.platform !== 'qq' ||
          parent.evidence.conversationKey !== key) continue;
      const parentAt = Date.parse(parent.createdAt), replyAt = Date.parse(reply.createdAt);
      const parentId = parent.evidence?.messageId;
      if (!parentId || parent.sourceId !== `qq:${key}:${parentId}` || !Number.isFinite(parentAt) || parentAt > replyAt || !Number.isFinite(replyAt)) continue;
      const parentText = cloudMemoryText(parent,180), replyText = cloudMemoryText(reply,180);
      if (!parentText || !replyText) continue;
      const previous = evidenceExcerpts([reply],{includeReply:false})[0];
      if (previous && excerptLine(previous) === excerptLine(item) && readAccess().physicalRevision === access.physicalRevision) {
        const parentExcerpt = {speaker:parent.isSelf ? '角色本人' : redactForOutbound(parent.speaker || '记录').slice(0,20),
          text:parentText,source:parent.sourceId};
        return {item,parentExcerpt,replyExcerpt:{...item,text:replyText}};
      }
    }
  } catch { /* A missing or changing archive cannot establish a quote. */ }
  return null;
}

export function createEpisodeRecall(paths) {
  const readAccess = createMemorySourceAccess(paths.json);
  let stamp = '';
  let index = [];
  let observations = [];
  let sourcesByEpisode = new Map();
  function refresh() {
    const access = readAccess();
    if (!access.available) throw Error('记忆来源暂时不可用');
    const revisions = [paths.narrative, paths.fullJsonl].map(file => {
      const stat = fs.statSync(file, { throwIfNoEntry: false, bigint:true });
      return stat ? `${stat.ino}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}` : '-';
    });
    const next = [access.physicalRevision,...revisions].join('|');
    if (next === stamp) return;
    const rows = readEpisodeEvidence(paths);
    if (readAccess().physicalRevision !== access.physicalRevision) throw Error('回忆组包期间来源发生变化');
    index = rows.map(({ key, ep, sources, evidence }) => {
      const legacy = ep.inputRefs === undefined;
      const sourceTokens = terms(sources.map(record => record.text || '').join(' '));
      const summaryTokens = legacy ? new Set() : terms(ep.title + ' ' + ep.text);
      return { key, ep, evidence, legacy, sourceTokens, summaryTokens, tokens: legacy ? sourceTokens : summaryTokens };
    });
    sourcesByEpisode = new Map(rows.map(row => [row.ep, row.sources]));
    observations = consolidateActivities(rows);
    stamp = next;
  }
  function inspect(key, message, recent = []) {
    if (!key || !message) return {reason:'empty', hits:[], text:''};
    const relationship = /我们|咱俩|相处|跟我|陪我|每次|每回|总是|总要|又.{0,6}(?:跑|走)/.test(message);
    const explicit = /还记得|记不记得|那(?:天|回|晚|时候)|上(?:次|回)|以前|当时|头回|第一次|原话|谁.{0,8}(?:说过|提起)|之前.{1,20}(?:怎么|什么|哪)/.test(message);
    const empty = reason => ({reason, explicit, hits:[], text:''});
    const recurring = relationship && /一般|往往|平常|以前|总|每|习惯|又|为什么/.test(message);
    if (!explicit && !recurring) return empty('present-turn');
    try { refresh(); } catch { return empty('no-readable-evidence'); }
    const query = terms(message);
    if (!query.size) return empty('no-topic');
    const nearby = terms(recent.slice(-3).filter(item => item.text !== message).map(item => item.text).join(' '));
    const candidates = index.filter(row => row.key === key);
    const hits = [];
    const weights = new Map();
    for (const term of query) {
      const count = candidates.filter(row => row.tokens.has(term) || row.sourceTokens.has(term)).length;
      weights.set(term, Math.max(1, Math.log(1 + candidates.length / Math.max(1,count))));
    }
    for (const row of candidates) {
      const matched = [...query].filter(t => row.tokens.has(t) || row.sourceTokens.has(t));
      const strength = matched.reduce((sum,t) => sum + (t.startsWith('topic-') ? 2 : 1), 0);
      const score = matched.reduce((sum,t) => sum + weights.get(t) * (t.startsWith('topic-') ? 4 : 1), 0);
      if (strength < 2 && !(query.size === 1 && score >= 3)) continue;
      const context = [...nearby].filter(t => row.tokens.has(t));
      hits.push({ ep:row.ep, legacy:row.legacy, evidence:row.evidence, matched, sourceTerms:matched.filter(t => row.sourceTokens.has(t)), summaryTerms:matched.filter(t => row.summaryTokens.has(t)), context, score:score + Math.min(context.length,5)*0.2 });
    }
    hits.sort((a,b) => b.score-a.score || b.ep.at-a.ep.at);
    const selected = hits.slice(0,2);
    if (!selected.length) return empty('no-match');
    const observation = recurring && observations.find(o => o.key === key && selected.length === 2 && selected.every(h => o.evidence.includes(h.ep.id)));
    if (explicit) {
      const items = [];
      const seen = new Set();
      for (const hit of selected) {
        const best = rankedEvidence(sourcesByEpisode.get(hit.ep) || [], query, !hit.legacy);
        let taken = 0;
        for (const item of best) {
          const line = excerptLine(item);
          if (seen.has(line)) continue;
          seen.add(line);
          items.push(item);
          if (++taken === 2 || items.length === 3) break;
        }
        if (items.length === 3) break;
      }
      const quote = verifiedQuotedParent(paths,key,items,readAccess);
      const lines = quote ? [excerptLine(quote.parentExcerpt),excerptLine(quote.replyExcerpt,true),
        ...items.filter(item=>item!==quote.item && item.source!==quote.parentExcerpt.source).slice(0,1).map(item=>excerptLine(item))]
        : items.map(item=>excerptLine(item));
      const text = lines.length
        ? '【回忆依据】下面是同场的记忆卡资料。对方问哪几件事，就从片段里答哪几件。答完就停；像“我在那儿等过”“你后来还……”这样的回忆尾句也得有记录。某一项没记下来，直说那一项忘了。要逐字原话用 qq_recall。\n' + lines.join('\n')
        : '';
      return { reason:text ? 'explicit-recall' : 'no-readable-evidence', explicit, hits:selected, text };
    }
    const usage = '用来理解眼前的话，通常无需向对方复述旧事。';
    const lines = selected.flatMap(hit => {
      if (!hit.legacy) return [formatEpisodeLine(hit.ep)];
      const excerpt = rankedEvidence(sourcesByEpisode.get(hit.ep) || [], query, false)[0];
      return excerpt ? [excerptLine(excerpt)] : [];
    });
    if (observation) lines.push('【相处线索】不同日子都' + observation.label + '。这是重复观察，不能据此断定喜好。依据：' + selected.map(h => h.ep.id).join('、'));
    return { reason:'implicit-pattern', hits:selected, text:'【相关经历·摘要】' + usage + '\n' + lines.join('\n') };
  }
  const recall = (key, message, recent) => inspect(key, message, recent).text;
  recall.inspect = inspect;
  recall.maintain = () => { refresh(); return observations.length; };
  return recall;
}
