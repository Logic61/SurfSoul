import { createHash } from 'node:crypto';
import { buildSlangContext, slangReceiptRevision } from '../../../src/slang-learner.js';

export const QQ_SLANG_QUERY_TOOL='mcp__snowluma__qq_slang_query';
export const QQ_PROMPT_TOOL='mcp__snowluma__qq_get_prompt';
export const QQ_SLANG_SUBMIT_TOOL='mcp__snowluma__qq_slang_submit';
const names=new Set([QQ_SLANG_QUERY_TOOL,QQ_PROMPT_TOOL,QQ_SLANG_SUBMIT_TOOL]);
export const isQqSlangTool=name=>names.has(name);

const sha256=/^[a-f0-9]{64}$/u;
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const isRecord=value=>value!==null && typeof value==='object' && !Array.isArray(value);
const asArray=value=>Array.isArray(value) ? value : [];
const requery='早先的黑话资料需要在当前会话重新查证。';

function payloadFor(tool,text) {
  if (typeof text!=='string' || text.length>128000) return null;
  try {
    const payload=JSON.parse(text);
    if (!isRecord(payload) || payload.ok!==true) return null;
    if (tool===QQ_PROMPT_TOOL && !isRecord(payload.slang)) return null;
    if (tool===QQ_SLANG_QUERY_TOOL && (!Array.isArray(payload.entries) || typeof payload.block!=='string')) return null;
    return payload;
  } catch { return null; }
}

function wordProofs(proofs,values,hasId,limit) {
  if (!Array.isArray(proofs) || proofs.length!==values.length || proofs.length>limit) return null;
  const out=[];
  for (const [i,proof] of proofs.entries()) {
    const value=values[i];
    if (typeof proof?.id!=='string' || !proof.id || proof.id.length>120 || !sha256.test(proof.revision) ||
        (hasId ? !isRecord(value) || value.id!==proof.id : typeof value!=='string')) return null;
    out.push({id:proof.id,revision:proof.revision,display:digest(value)});
  }
  return out;
}

function memoryProofs(proofs,values,limit,scene) {
  if (!Array.isArray(proofs) || proofs.length!==values.length || proofs.length>limit) return [];
  return proofs.flatMap((proof,i)=>{
    if (!isRecord(proof) || typeof proof.id!=='string' || !proof.id || proof.id.length>240) return [];
    const {kind,id,key,messageId,at,shard,scope,revision}=proof;
    if (kind==='event' && key===scene && typeof shard==='string' && /^[\w.-]{1,80}\.jsonl$/u.test(shard) &&
        (messageId===undefined || (typeof messageId==='string' && messageId.length<=80)) && Number.isFinite(at) && sha256.test(revision)) {
      return [{kind,id,key,messageId,at,shard,revision,display:digest(values[i])}];
    }
    return kind==='doc' && ['shared','qq'].includes(scope) && /^[a-f0-9]{16}$/u.test(revision)
      ? [{kind,id,scope,revision,display:digest(values[i])}] : [];
  });
}

export function bindQqSlangToolReply(tool,metadata,text) {
  if (tool!==QQ_SLANG_QUERY_TOOL && tool!==QQ_PROMPT_TOOL) return null;
  const payload=payloadFor(tool,text);
  if (!payload || payload.key!==metadata?.scene || metadata?.version!==1) return null;
  const slang=tool===QQ_PROMPT_TOOL ? payload.slang : payload;
  const entries=wordProofs(metadata.entries,asArray(slang.entries),true,30);
  const unconfirmed=wordProofs(metadata.unconfirmed??[],asArray(slang.unconfirmed),false,5);
  if (!entries || !unconfirmed) return null;
  const hintLength=metadata.hintLength??0;
  if (!Number.isSafeInteger(hintLength) || hintLength<0 || hintLength>1500 || hintLength>(slang.block?.length??0)) return null;
  return {tool,entries,unconfirmed,hintLength,hintHash:hintLength ? digest(slang.block.slice(-hintLength)) : null,
    usageHash: Array.isArray(slang.groupUsage) ? digest(slang.groupUsage) : null,
    examples:memoryProofs(metadata.memory?.examples,asArray(slang.memory?.examples),3,metadata.scene),
    docs:memoryProofs(metadata.memory?.docs,asArray(slang.memory?.docs),2,metadata.scene)};
}

export function qqSlangReceiptTermIds(receipt) {
  return [...asArray(receipt?.entries),...asArray(receipt?.unconfirmed)].map(item=>item?.id).filter(id=>typeof id==='string');
}

function reshapeSlang(payload,tool,{receipt,permitted=[],sourceAllowed,scene,authorized=false}={}) {
  if (tool===QQ_SLANG_SUBMIT_TOOL) {
    delete payload.entry;
    return payload;
  }
  if (authorized && payload.key!==scene) {
    receipt=null;
    permitted=[];
    sourceAllowed=undefined;
    authorized=false;
  }
  const slang=tool===QQ_PROMPT_TOOL ? payload.slang : payload;
  const current=new Map(permitted.map(entry=>[entry.id,slangReceiptRevision(entry)]));
  function allowedWords(values,proofs) {
    return asArray(values).filter(value=>{
      const fingerprint=digest(value);
      return asArray(proofs).some(proof=>proof?.display===fingerprint && current.get(proof.id)===proof.revision);
    });
  }
  const entries=allowedWords(slang.entries,receipt?.entries);
  const unconfirmed=allowedWords(slang.unconfirmed,receipt?.unconfirmed);
  let hint='';
  if (receipt?.hintLength>0 && typeof slang.block==='string') {
    const tail=slang.block.slice(-receipt.hintLength);
    if (digest(tail)===receipt.hintHash) hint=tail;
  }
  if (Object.hasOwn(slang,'entries')) slang.entries=entries;
  if (Object.hasOwn(slang,'block')) slang.block=[buildSlangContext(entries,30,true),hint].filter(Boolean).join('\n');
  if (unconfirmed.length) slang.unconfirmed=unconfirmed;
  else delete slang.unconfirmed;
  if (!authorized || !receipt?.usageHash || digest(slang.groupUsage ?? null)!==receipt.usageHash) delete slang.groupUsage;
  if (Object.hasOwn(slang,'total')) slang.total=entries.length+asArray(slang.groupUsage).length;

  if (isRecord(slang.memory)) {
    if (slang.memory.status==='matches') {
      const allowed=(values,proofs)=>asArray(values).filter(value=>{
        const fingerprint=digest(value);
        return asArray(proofs).some(proof=>proof?.display===fingerprint && sourceAllowed?.(proof));
      });
      const examples=allowed(slang.memory.examples,receipt?.examples);
      const docs=allowed(slang.memory.docs,receipt?.docs);
      slang.memory={status:examples.length || docs.length ? 'matches' : 'empty',examples,docs};
    } else if (['disabled','empty','unavailable'].includes(slang.memory.status)) {
      if (Object.hasOwn(slang.memory,'examples')) slang.memory.examples=[];
      if (Object.hasOwn(slang.memory,'docs')) slang.memory.docs=[];
    } else {
      delete slang.memory;
    }
  }
  return payload;
}

export function projectQqSlangToolReply(message,tool,options) {
  const block=message.content?.length===1 && message.content[0];
  const text=block?.type==='text' ? block.text : '';
  const payload=payloadFor(tool,text);
  // The trusted host's tool name determines the protected schema. Neither prose
  // nor a similarly named user-provided JSON property can claim this role.
  const rendered=payload ? JSON.stringify(reshapeSlang(payload,tool,options)) : requery;
  return rendered===text ? message.content : [{type:'text',text:rendered}];
}
