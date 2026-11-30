// Immutable local learning facts. Text is used transiently for matching, never stored.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { matchExpressionFeedback, matchTermFeedback } from './expression-feedback.js';

const builtin = createRequire(import.meta.url);
const WINDOW = 10 * 60000;
const DAY = 86400000;
const BILI_REPLY_WINDOW = 3 * DAY;
const hard = new Set(['duplicate','stale','privacy','wrong-target','contradiction','unsafe']);
const canonical = text => String(text ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'').slice(0,400);
const chars = s => [...s].length;
const biliReplyHeader = /^\s*回复\s*@[^：:\r\n]{1,80}[：:]\s*/u;
const biliReplyBody = text => String(text ?? '').replace(biliReplyHeader,'')
  .replace(/^\s*@[^：:\r\n]{1,80}[：:]\s*/u,'');
const biliSpeech = text => biliReplyBody(text).replace(/\[[\p{L}\p{M}\p{N} _·.-]{1,40}\]/gu,' ');

export function echoesSpeech(utterance, reply) {
  const a = canonical(utterance), b = canonical(reply);
  if (a.length < 6 || b.length < 6 || new Set(b).size < 4) return false;
  if (a.includes(b) || b.includes(a)) return true;
  const grams = new Set();
  for (let i = 0; i <= a.length - 5; i++) grams.add(a.slice(i, i+5));
  const overlap = new Set();
  for (let i = 0; i <= b.length - 5; i++) if (grams.has(b.slice(i,i+5))) overlap.add(b.slice(i,i+5));
  return overlap.size >= 4 && overlap.size / Math.max(1,Math.min(a.length,b.length)-4) >= 0.65;
}

function speechShape(text) {
  const s = String(text ?? '').slice(0,500);
  return { length: chars(s), emoji: (s.match(/\p{Extended_Pictographic}/gu)||[]).length,
    acronym: /(?:^|[^a-z])(?:xswl|yyds|awsl|u1s1|zqsg|dbq|srds|nsdd)(?:$|[^a-z])/iu.test(s),
    question: /[？?]/u.test(s), coarse: /(?:卧槽|我操|艹|草泥马|他妈的)/u.test(s) };
}

function rankTermFeedback(reactions, now, excluded) {
  const totals = new Map(), seen = new Set();
  for (const row of reactions) {
    if (excluded.has(row.message) || excluded.has(row.target)) continue;
    const decay = 2**(-Math.max(0,now-row.at)/(21*DAY));
    const rejected = new Set(row.termMisses ?? []);
    for (const id of new Set([...(row.termEndorsements ?? []),...rejected])) {
      const ballot = row.actor+'/'+row.target+'/'+id;
      if (seen.has(ballot)) continue;
      seen.add(ballot);
      let stats = totals.get(id);
      if (!stats) totals.set(id,stats={positive:new Map(),negative:new Map()});
      const targets = rejected.has(id) ? stats.negative : stats.positive;
      if (!targets.has(row.target)) targets.set(row.target,{turn:row.turn || row.target,decay});
    }
  }
  return totals;
}

function termWeight(stats) {
  if (!stats) return {hits:0,misses:0,weight:0};
  const positive = new Map(), negative = new Map();
  for (const {turn,decay} of stats.negative.values()) {
    negative.set(turn,Math.max(negative.get(turn) ?? 0,decay));
  }
  for (const [target,{turn,decay}] of stats.positive) {
    if (!stats.negative.has(target) && !negative.has(turn)) {
      positive.set(turn,Math.max(positive.get(turn) ?? 0,decay));
    }
  }
  const boost = positive.size>=2 ? [...positive.values()].reduce((sum,decay)=>sum+decay,0) : 0;
  const penalty = [...negative.values()].reduce((sum,decay)=>sum+2*decay,0);
  return {hits:positive.size,misses:negative.size,weight:boost-penalty};
}

export function createInteractionOutcome({dir, channel='qq', now=Date.now, log=()=>{}}) {
  if (!dir || !['qq','pet','bili'].includes(channel)) throw new Error('invalid outcome store');
  const file = path.join(dir,'interaction-outcome.sqlite');
  let failureAt = -Infinity;
  function use(write, fallback, fn) {
    if ((!write && !fs.existsSync(file)) || now()-failureAt < 30000) return fallback;
    let db;
    try {
      const { DatabaseSync } = builtin('node:sqlite');
      if (write) fs.mkdirSync(dir,{recursive:true,mode:0o700});
      db = new DatabaseSync(file,{readOnly:!write});
      db.exec('PRAGMA busy_timeout=400');
      if (write) {
        db.exec('BEGIN IMMEDIATE');
      }
      const version=db.prepare('PRAGMA user_version').get().user_version;
      if (version===0 && write) {
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' LIMIT 1").get()) throw new Error('unknown schema');
        db.exec(`CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS facts (id TEXT PRIMARY KEY, kind TEXT NOT NULL, scope TEXT NOT NULL,
            turn TEXT NOT NULL, at INTEGER NOT NULL, data TEXT NOT NULL);
          CREATE INDEX IF NOT EXISTS scoped ON facts(scope,kind,at DESC);
          CREATE TRIGGER IF NOT EXISTS immutable_fact BEFORE UPDATE ON facts BEGIN SELECT RAISE(ABORT,'immutable'); END;
          CREATE TRIGGER IF NOT EXISTS retain_fact BEFORE DELETE ON facts BEGIN SELECT RAISE(ABORT,'immutable'); END;
          PRAGMA user_version=1;`);
        db.prepare("INSERT INTO metadata VALUES('salt',?)").run(crypto.randomBytes(32).toString('hex'));
        db.prepare("INSERT INTO metadata VALUES('channel',?)").run(channel);
      } else if (version!==1) throw new Error('unsupported schema');
      if (db.prepare("SELECT value FROM metadata WHERE key='channel'").get()?.value!==channel) throw new Error('different platform');
      const salt=db.prepare("SELECT value FROM metadata WHERE key='salt'").get()?.value;
      if (!/^[a-f0-9]{64}$/.test(salt || '')) throw new Error('invalid key');
      const hash=(...parts)=>crypto.createHmac('sha256',Buffer.from(salt,'hex'))
        .update(JSON.stringify([channel,...parts.map(String)])).digest('hex').slice(0,32);
      const put=(kind,scope,turn,at,key,data)=>db.prepare('INSERT OR IGNORE INTO facts VALUES(?,?,?,?,?,?)')
        .run(hash(kind,scope,key),kind,scope,turn,at,JSON.stringify(data)).changes > 0;
      const result=fn(db,hash,put);
      if (write) db.exec('COMMIT');
      return result;
    } catch (error) {
      failureAt=now();
      log('[互动观察] 本地事实库暂不可用',String(error?.code || 'unavailable').slice(0,40));
      return fallback;
    } finally {
      try { db?.close(); } catch { /* A failed learning transaction must never block delivery. */ }
    }
  }
  const epoch = at => Number.isSafeInteger(at) && at > 0 ? at : now();
  const kindOf = key => channel === 'qq' ? (String(key).startsWith('group:') ? 'group' : 'private') : channel;
  const safeTurn = (id,otherwise) => typeof id === 'string' && /^[\w./:-]{1,150}$/.test(id) ? id : otherwise;
  const sentReceipt={qq:'qq-gateway',pet:'pet-history',bili:'bili-api'}[channel];
  const validSend = ({key,messageId,receipt}={}) => Boolean(key && messageId &&
    (channel!=='qq' || String(messageId)!=='0') && (!receipt || receipt===sentReceipt));
  function putSent(h,put,{key,turnId,messageId,text='',at,terms=[],medium='text'}) {
    const scope=h('scope',key), msg=h(scope,'message',messageId);
    return put('sent',scope,safeTurn(turnId,msg),epoch(at),msg,{message:msg,scene:kindOf(key),receipt:sentReceipt,textHash:h(scope,'text',text),
      medium:['text','image','voice','sticker','post'].includes(medium)?medium:'text',
      terms:terms.slice(0,24).filter(t=>typeof t==='string' && t.length>=2 && String(text).includes(t)).map(t=>h(scope,'term',t))});
  }
  function sent(record) {
    if (!validSend(record)) return false;
    return use(true,false,(_db,h,put)=>putSent(h,put,record));
  }
  function restorePetSent(receipts) {
    if (channel!=='pet' || !Array.isArray(receipts) || !receipts.length || receipts.some(receipt=>
      receipt?.receipt!=='pet-history' || !Number.isSafeInteger(receipt.at) || receipt.at<=0 || !validSend(receipt))) return false;
    return use(true,false,(_db,h,put)=>{
      for (const receipt of receipts) putSent(h,put,receipt);
      return true;
    });
  }
  function review({key,turnId,text,decision,category,score,arm,step}={}) {
    if (!key || !turnId) return false;
    return use(true,false,(_db,h,put)=>{
      const scope=h('scope',key), digest=h(scope,'text',text);
      return put('review',scope,safeTurn(turnId,digest),now(),[turnId,step??'',digest,decision,category],{textHash:digest,
        decision:['allow','revise','discard','skipped'].includes(decision)?decision:'skipped',
        category:hard.has(category) || category==='style' || category==='none'?category:'unspecified',
        score:Number.isFinite(score)?Math.min(100,Math.max(0,Math.round(score))):null,arm:arm==='hard'?'hard':'scored'});
    });
  }
  function silence({key,turnId,anchorId,actorId,direct=false,at,cause='turn-end'}={}) {
    if (!key || (!turnId && !anchorId)) return false;
    return use(true,false,(db,h,put)=>{
      const scope=h('scope',key), turn=safeTurn(turnId,h(scope,'opportunity',anchorId));
      if (db.prepare("SELECT 1 FROM facts WHERE scope=? AND kind='sent' AND turn=? LIMIT 1").get(scope,turn)) return false;
      return put('silence',scope,turn,epoch(at),turn,{direct:direct===true,assessment:'unknown',
        cause:['turn-end','no-trigger','closure'].includes(cause)?cause:'turn-end',
        anchor:anchorId?h(scope,'message',anchorId):null, actor:actorId?h(scope,'actor',actorId):null});
    });
  }
  function sentInWindow(db,h,scope,id,when,window) {
    return id && db.prepare("SELECT * FROM facts WHERE id=? AND kind='sent' AND at BETWEEN ? AND ?")
      .get(h('sent',scope,h(scope,'message',id)),when-window,when);
  }
  function findBiliPost(db,h,scope,pageId,at) {
    const row=sentInWindow(db,h,scope,pageId,at,BILI_REPLY_WINDOW);
    return row && JSON.parse(row.data).medium==='post' ? row : null;
  }
  function needsBiliPostComment({pageId,messageId,at}={}) {
    if (channel!=='bili' || !pageId || !messageId || !Number.isSafeInteger(at) || at<=0) return false;
    return use(false,false,(db,h)=>{
      const scope=h('scope','dynamic/'+pageId);
      const existing=db.prepare("SELECT 1 FROM facts WHERE id=? AND kind='sample'")
        .get(h('sample',scope,h(scope,'message',messageId)));
      return !existing && Boolean(findBiliPost(db,h,scope,pageId,at));
    });
  }
  function incoming({key,userId,messageId,text='',replyToMessageId,quotedTargetText,owner=false,direct=false,recent=[],at,
    terms=[],otherTarget=false,knownTargetOnly=false,biliPostComment=false}={}) {
    if (!key || !userId || !messageId) return false;
    if (biliPostComment && (channel!=='bili' || !replyToMessageId || key!=='dynamic/'+replyToMessageId ||
        !Number.isSafeInteger(at) || at<=0)) return false;
    const when=epoch(at);
    return use(true,false,(db,h,put)=>{
      const scope=h('scope',key), msg=h(scope,'message',messageId), actor=h(scope,'actor',userId);
      const targetWindow=channel==='bili' && replyToMessageId ? BILI_REPLY_WINDOW : WINDOW;
      const targetRow=id=>sentInWindow(db,h,scope,id,when,targetWindow);
      const explicit=biliPostComment ? findBiliPost(db,h,scope,replyToMessageId,when) : targetRow(replyToMessageId);
      if ((knownTargetOnly || biliPostComment) && !explicit) return false;
      const shape=speechShape(text);
      if (!put('sample',scope,'',when,msg,{actor,...shape})) return false;
      const inWindow=recent.slice(-32).filter(x=>x && !x.history && !x.recalled && x.messageId && x.time<=when && x.time>=when-WINDOW);
      const last=inWindow.at(-1);
      let target=replyToMessageId, basis=biliPostComment?'post-comment':target?'quote':'';
      if (!target && !otherTarget && kindOf(key)!=='group' && last?.isSelf) { target=last.messageId; basis='adjacent'; }
      if (!target && !otherTarget && direct && last?.isSelf) { target=last.messageId; basis='direct-adjacent'; }
      if (!target && !otherTarget && kindOf(key)==='group') {
        const candidates=inWindow.filter(x=>echoesSpeech(x.plain ?? x.text,text));
        if (candidates.length===1 && candidates[0].isSelf) {target=candidates[0].messageId;basis='echo';}
      }
      const sentRow=replyToMessageId ? explicit : targetRow(target);
      if (sentRow) {
        const outgoing=JSON.parse(sentRow.data);
        const anchor=inWindow.find(x=>x.isSelf && String(x.messageId)===String(target));
        // Notification excerpts may be truncated or describe another version. Match the
        // existing published-text digest before treating an excerpt as the original.
        const quoteBody=typeof quotedTargetText==='string' ? quotedTargetText.replace(biliReplyHeader,'') : '';
        const verifiedQuoteText=channel==='bili' && basis==='quote' && knownTargetOnly &&
          quoteBody.trim()!=='' && [quotedTargetText,quoteBody].some(body=>h(scope,'text',body)===outgoing.textHash);
        const anchorText=channel==='bili' ? (verifiedQuoteText ? biliSpeech(quotedTargetText) : '') : anchor?.plain ?? anchor?.text;
        const replyText=channel==='bili' ? biliSpeech(text) : text;
        const echo=echoesSpeech(anchorText,replyText);
        const replyWords=canonical(replyText), previous=canonical(anchorText);
        const continuity=echo || (previous.length>=4 && replyWords.length>=4 &&
          Array.from({length:previous.length-3},(_,i)=>previous.slice(i,i+4)).some(word=>replyWords.includes(word)));
        const outgoingTerms=new Set(outgoing.terms);
        const namedTerms=new Map(terms.filter(t=>t && String(text).includes(t))
          .map(t=>[t,h(scope,'term',t)]).filter(([,id])=>outgoingTerms.has(id)));
        const termHits=[...new Set(namedTerms.values())];
        const anchored=basis==='quote' && !otherTarget && (channel!=='bili' || verifiedQuoteText);
        const feedbackText=channel==='bili' ? biliReplyBody(text) : text;
        const explicit=anchored ? matchExpressionFeedback(feedbackText) : '';
        const wordFeedback=anchored ? matchTermFeedback(feedbackText) : null;
        const named=wordFeedback && namedTerms.get(wordFeedback.term);
        const termEndorsements=named && wordFeedback.verdict==='positive' ? [named] : [];
        let termMisses=[];
        if (owner===true && anchored) {
          if (named && wordFeedback.verdict==='negative') termMisses=[named];
          else if (/^这个梗别(?:再)?接了[。！!.]*$/u.test(String(feedbackText).trim()) && outgoingTerms.size===1) {
            termMisses=[...outgoingTerms];
          }
        }
        const expressionFeedback=explicit || (named ? wordFeedback.verdict : '');
        const correction=owner===true && /(?:别这么说|别这样说|不要这么说|你说错了|不要再这么叫|别再这么叫)/u.test(text);
        put('reaction',scope,sentRow.turn,when,msg,{message:msg,actor,target:outgoing.message,basis,echo,
          ...(verifiedQuoteText ? {verifiedQuoteText:true} : {}),
          ...(expressionFeedback ? {expressionFeedback} : {}),
          termHits,termEndorsements,termMisses,ownerCorrection:correction || termMisses.length>0,
          topicContinuity:continuity?'lexical-overlap':'unknown',
          latencyMs:when-sentRow.at});
      } else if (!otherTarget && (direct || kindOf(key)==='private') && /(?:还在吗|怎么不回|怎么没回|刚才问的|还没回答|怎么不理)/u.test(text)) {
        const latest=db.prepare("SELECT * FROM facts WHERE scope=? AND kind='silence' AND at BETWEEN ? AND ? AND json_extract(data,'$.actor')=? AND json_extract(data,'$.direct')=1 ORDER BY at DESC LIMIT 1")
          .get(scope,when-WINDOW,when,actor);
        if (latest && !db.prepare("SELECT 1 FROM facts WHERE scope=? AND kind='sent' AND at BETWEEN ? AND ?").get(scope,latest.at,when)) {
          const skipped=JSON.parse(latest.data);
          if (skipped.direct && skipped.actor===actor && (!target || skipped.anchor===h(scope,'message',target))) {
            put('missed-reply-candidate',scope,latest.turn,when,msg,{actor,basis:'same-person-reasked'});
          }
        }
      }
      return true;
    });
  }
  function moderation({key,messageId,notice,noticeId,at}={}) {
    if (!key || !['recalled','self-recalled','muted','removed'].includes(notice) || !(noticeId || messageId)) return false;
    return use(true,false,(db,h,put)=>{
      const scope=h('scope',key), target=messageId?h(scope,'message',messageId):null;
      const row=target && db.prepare('SELECT turn FROM facts WHERE id=?').get(h('sent',scope,target));
      if (target && !row) return false;
      return put('moderation',scope,row?.turn || '',epoch(at),[notice,target || noticeId],{notice,target});
    });
  }
  function profile(key,terms=[],restrictedRefs) {
    const empty={hint:'',weights:new Map(),paceMs:0,samples:0};
    if (!key) return empty;
    return use(false,empty,(db,h)=>{
      const scope=h('scope',key);
      const rows=(kind,days,limit)=>db.prepare('SELECT at,turn,data FROM facts WHERE scope=? AND kind=? AND at>=? ORDER BY at DESC,rowid DESC LIMIT ?')
        .all(scope,kind,now()-days*DAY,limit).map(r=>({...JSON.parse(r.data),at:r.at,turn:r.turn}));
      const reactions=rows('reaction',90,256), samples=rows('sample',14,96);
      const excluded=new Set();
      if (channel==='qq' && terms.length && restrictedRefs) {
        const prefix='qq:'+key+':';
        for (const ref of restrictedRefs) {
          if (ref.startsWith(prefix)) excluded.add(h(scope,'message',ref.slice(prefix.length)));
        }
      }
      const totals=terms.length ? rankTermFeedback(reactions,now(),excluded) : new Map();
      const weights=new Map(terms.map(term=>[term,termWeight(totals.get(h(scope,'term',term)))]));
      const delays=reactions.filter(r=>r.basis!=='echo' && r.latencyMs>0).map(r=>r.latencyMs).sort((a,b)=>a-b);
      const paceMs=delays.length>=6 ? delays[Math.floor((delays.length-1)*0.25)] : 0;
      if (samples.length<8) return {...empty,weights,paceMs,samples:samples.length};
      const avg=field=>samples.reduce((sum,s)=>sum+Number(s[field]),0)/samples.length;
      const burst=samples.slice(1).filter((s,i)=>s.actor===samples[i].actor && samples[i].at-s.at<=12000).length/(samples.length-1);
      const hint=['先判断这一句想做什么，再照眼前场合表达。',avg('length')<18?'近来多短句。':'近来常把事说完整。',
        avg('emoji')>0.3?'常见表情。':'',avg('acronym')>0.2?'常见拼音缩写。':'',avg('question')>0.4?'问句多。':'',
        avg('coarse')>0.3?'偶听粗话；对具体人的分寸看当下关系。':'',
        burst>0.4?'常分两句接话。':'一句能接住就收。'].join('');
      return {weights,hint,paceMs,samples:samples.length};
    });
  }
  function events({key,since=0,limit=500}={}) {
    return use(false,[],(db,h)=>{
      const args=key?[h('scope',key),since]:[since];
      return db.prepare('SELECT * FROM facts WHERE '+(key?'scope=? AND ':'')+'at>=? ORDER BY at DESC,rowid DESC LIMIT ?')
        .all(...args,Math.max(1,Math.min(10000,Math.floor(limit)||500)))
        .map(r=>({version:1,channel,id:r.id,kind:r.kind,scope:r.scope,turnId:r.turn,at:r.at,...JSON.parse(r.data)}));
    });
  }
  function originReference({key,userId,messageId}={}) {
    if (!key || !userId || !messageId) return null;
    return use(false,null,(db,h)=>{
      const scope=h('scope',key), message=h(scope,'message',messageId), actor=h(scope,'actor',userId);
      const row=db.prepare("SELECT at,data FROM facts WHERE id=? AND kind='sample'").get(h('sample',scope,message));
      return row && JSON.parse(row.data).actor===actor ? {actor,message,at:new Date(row.at).toISOString()} : null;
    });
  }
  return {sent,restorePetSent,review,incoming,needsBiliPostComment,silence,moderation,profile,events,originReference,close(){}};
}
