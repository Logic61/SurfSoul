import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { readMemoryDocs } from '../../../src/memory-docs.js';
import { evidenceScene } from '../../../src/memory-timeline.js';
import { createMemorySourceAccess, hasRestrictedMemorySource } from '../../../src/memory-source-policy.js';
import { recallEventRevision } from '../../../src/qq-recall-evidence.js';
import { readCurrentCharacter } from '../../../src/character-persona.js';
import { isOwnerPrivateKey } from '../../../src/friend-requests.js';
import { readPermittedQqSlang } from '../../../src/qq-slang-context.js';
import { bindQqSlangToolReply, isQqSlangTool, projectQqSlangToolReply, qqSlangReceiptTermIds,
  QQ_PROMPT_TOOL, QQ_SLANG_QUERY_TOOL, QQ_SLANG_SUBMIT_TOOL } from './qq-slang-tool-projection.js';
import { resolveMemoryCardPaths, cloudMemoryText, localOnlyMemory } from './memory-engine.js';
import { QQ_STATE_DIR } from './paths.js';

export const QQ_RECALL_TOOL = 'mcp__snowluma__qq_recall';
const sceneKey = /^(group|private):\d{1,20}$/u;
const recallSourceScene = /^(?:(?:group|private):\d{1,20}|pet|bili)$/u;
const shardName = /^[\w.-]{1,80}\.jsonl$/u;
const sha256 = /^[a-f0-9]{64}$/u;
const docsScopes = new Set(['shared','qq','bili']);
const slangFlags = new Map([[QQ_SLANG_QUERY_TOOL,'slangQuery'],[QQ_PROMPT_TOOL,'getPrompt'],[QQ_SLANG_SUBMIT_TOOL,'slangSubmit']]);
const retryNotice = '先前的召回缺少当前可核对的来源。需要原话时请重新调用 qq_recall。';
const retainedIntro = '先前召回中，以下来源当前仍可用于本场合。\n';
const retainedEnd = '\n其余来源需要重新查证。';
const digest = text => createHash('sha256').update(text).digest('hex');
export const qqCompactionContentHash = content => digest(JSON.stringify(content));
const receiptFile = dir => path.join(dir,'qq-recall-receipts.json');
const readJson = file => JSON.parse(fs.readFileSync(file,'utf8'));

function toolText(content) {
  const block = content?.length === 1 && content[0];
  return block?.type === 'text' && typeof block.text === 'string' ? block.text : null;
}

function readReceipts(dir) {
  const state = readJson(receiptFile(dir));
  return state.version === 1 && Array.isArray(state.entries)
    ? state.entries.slice(0,256).filter(row=>row && sha256.test(row.bodyHash) &&
        ((Array.isArray(row.spans) && row.spans.length<=20) || isQqSlangTool(row.slang?.tool))) : [];
}

const scopeMetadata = meta => meta?.version===1 && sceneKey.test(meta.scene) && typeof meta.characterId==='string' &&
  !!meta.characterId && meta.characterId.length<=160 && Number.isSafeInteger(meta.epoch);

function receiptSpans(meta, text) {
  if (!Array.isArray(meta.spans) || meta.spans.length>20 || text.length>32000) return null;
  let previousEnd = 0;
  const spans = [];
  for (const {start,end,kind,id,key,messageId,at,shard,scope,revision} of meta.spans) {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start<previousEnd || end<=start || end>text.length ||
        typeof id!=='string' || !id || id.length>240) return null;
    const proof = {start,end,kind,id,revision,hash:digest(text.slice(start,end))};
    if (kind==='event' && recallSourceScene.test(key) && Number.isFinite(at) && typeof shard==='string' && shardName.test(shard) &&
        sha256.test(revision) && (messageId===undefined || (typeof messageId==='string' && messageId.length<=80))) {
      spans.push({...proof,key,messageId,at,shard});
    } else if (kind==='doc' && docsScopes.has(scope) && /^[a-f0-9]{16}$/u.test(revision)) {
      spans.push({...proof,scope});
    } else return null;
    previousEnd = end;
  }
  return spans;
}

export function rememberQqRecallReceipt(stateDir, {sessionId,callId,content,metadata,toolName=QQ_RECALL_TOOL}) {
  if (typeof sessionId!=='string' || !sessionId || sessionId.length>160 || typeof callId!=='string' || !callId || callId.length>180) return false;
  try {
    const text = toolText(content);
    if (!text || !scopeMetadata(metadata)) return false;
    const slang=isQqSlangTool(toolName) ? bindQqSlangToolReply(toolName,metadata,text) : null;
    const spans=toolName===QQ_RECALL_TOOL ? receiptSpans(metadata,text) : null;
    if (!spans && !slang) return false;
    let entries = [];
    try { entries=readReceipts(stateDir); } catch (error) { if (error.code!=='ENOENT') return false; }
    const bodyHash = digest(text);
    if (entries.some(row=>row.sessionId===sessionId && row.callId===callId && row.bodyHash===bodyHash)) return true;
    const {scene,characterId,epoch} = metadata;
    entries = [{sessionId,callId,scene,characterId,epoch,bodyHash,...(slang?{slang}:{spans})},
      ...entries.filter(row=>row.sessionId!==sessionId || row.callId!==callId)].slice(0,256);
    fs.mkdirSync(stateDir,{recursive:true});
    const file=receiptFile(stateDir), temporary=file+'.'+randomUUID()+'.tmp';
    try {
      fs.writeFileSync(temporary,JSON.stringify({version:1,entries}),{flag:'wx',mode:0o600});
      fs.renameSync(temporary,file);
    } finally {
      try { fs.unlinkSync(temporary); } catch { /* Renaming already removed the temporary name. */ }
    }
    return true;
  } catch { return false; }
}

export function registerQqRecallReceipts(ctx, {stateDir=QQ_STATE_DIR}={}) {
  ctx.on('tools/result',(exec,result)=>{
    const toolName=exec?.name;
    if ((toolName!==QQ_RECALL_TOOL && !isQqSlangTool(toolName)) || !result || result.isError || result.error || result.approval) return;
    const structured=result.value?.structuredContent;
    const metadata=toolName===QQ_RECALL_TOOL ? structured?.surfcoreQqRecall : structured?.surfcoreQqSlang;
    if (!metadata) return;
    rememberQqRecallReceipt(stateDir,{sessionId:exec.agent?.session?.header?.id,callId:exec.callId,
      content:result.content,metadata,toolName});
  });
}

function visibleFragments(receipt,text) {
  if (digest(text)===receipt.bodyHash) return receipt.spans.map(span=>({span,start:span.start,end:span.end,text:text.slice(span.start,span.end)}));
  // An earlier native projection may already have shadowed a subset. Match
  // only verbatim retained fragments, in their original order, and never
  // expand them from old history when a permission is restored.
  if (!text.startsWith(retainedIntro) || !text.endsWith(retainedEnd)) return null;
  const body=text.slice(retainedIntro.length,-retainedEnd.length);
  const fragments=[];
  let offset=0;
  for (const span of receipt.spans) {
    const end=offset+span.end-span.start;
    const fragment=body.slice(offset,end);
    if (end>body.length || digest(fragment)!==span.hash) continue;
    if (end<body.length && body[end]!=='\n') return null;
    fragments.push({span,start:retainedIntro.length+offset,end:retainedIntro.length+end,text:fragment});
    if (end===body.length) return fragments;
    offset=end+1;
  }
  return null;
}

function recallText(fragments) {
  return fragments.length ? retainedIntro+fragments.join('\n')+retainedEnd : retryNotice;
}

export function replayQqRecallProjection(message, {sourceHash, fragmentRanges}) {
  if (!Array.isArray(fragmentRanges) || qqCompactionContentHash(message.content)!==sourceHash) return undefined;
  if (!fragmentRanges.length) return {...message,content:[{type:'text',text:retryNotice}]};
  const text=toolText(message.content);
  if (text===null) return undefined;
  let previous=0;
  const parts=[];
  for (const [start,end] of fragmentRanges) {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start<previous || end<=start || end>text.length) return undefined;
    parts.push(text.slice(start,end));
    previous=end;
  }
  return {...message,content:[{type:'text',text:recallText(parts)}]};
}

const archiveShards = new Map();
function fileRevision(file) {
  const stat=fs.statSync(file,{bigint:true});
  return `${stat.ino}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}`;
}

function archiveRecord(dir, span) {
  if (!shardName.test(span.shard)) return null;
  const file=path.join(dir,'events',span.shard);
  const revision=fileRevision(file);
  let shard=archiveShards.get(file);
  if (shard?.revision!==revision) {
    const lines=fs.readFileSync(file,'utf8').split('\n');
    if (fileRevision(file)!==revision) return null;
    shard={revision,lines,found:new Map()};
  }
  archiveShards.delete(file);
  archiveShards.set(file,shard);
  if (archiveShards.size>4) archiveShards.delete(archiveShards.keys().next().value);
  const key=JSON.stringify([span.key,span.id]);
  if (!shard.found.has(key)) {
    const needle=JSON.stringify(span.id);
    let row=null;
    for (let i=shard.lines.length-1;i>=0;i--) {
      if (!shard.lines[i].includes(needle)) continue;
      try {
        const parsed=JSON.parse(shard.lines[i]);
        if (parsed.id===span.id && evidenceScene(parsed)===span.key) { row=parsed; break; }
      } catch { /* A bad line is not a usable source. */ }
    }
    shard.found.set(key,row);
  }
  return shard.found.get(key);
}

function optionalConfig(file) {
  try { return JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/u,'')); }
  catch (error) { if (error.code==='ENOENT') return {}; throw error; }
}

const memoryPolicies = new Map();
function memoryAccess(file) {
  const policy=memoryPolicies.get(file) ?? createMemorySourceAccess(file);
  memoryPolicies.delete(file);
  memoryPolicies.set(file,policy);
  if (memoryPolicies.size>4) memoryPolicies.delete(memoryPolicies.keys().next().value);
  return policy;
}

function destinationAllowed(config,scene) {
  const [kind,id]=scene.split(':');
  const deny=config.deny?.[kind] ?? config.deny?.[kind+'s'] ?? [];
  const allow=config.allow?.[kind] ?? config.allow?.[kind+'s'] ?? [];
  return !deny.map(String).includes(id) && (allow.length ? allow.map(String).includes(id) : config.allowAllWhenEmpty===true);
}

export function findQqRecallScene(dir, sessionId) {
  try {
    const sessions=readJson(path.join(dir,'sessions.json')).sessions;
    const scenes=Object.keys(sessions).filter(key=>sceneKey.test(key) && sessions[key]===sessionId);
    return scenes.length===1 ? scenes[0] : null;
  } catch { return null; }
}

function currentScope(dir, sessionId, role) {
  const scene=findQqRecallScene(dir,sessionId);
  if (!scene) return null;
  const state=readJson(path.join(dir,'social-v2.json'));
  const turns=readJson(path.join(dir,'turn-triggers.json'));
  const config=optionalConfig(path.resolve(dir,'..','config.json'));
  const roleConfig=optionalConfig(path.resolve(role.dir,'..','..','config.json'));
  if (turns.mode!=='reserved2' || !state.conversations?.[scene] || state.paused || !destinationAllowed(config,scene) ||
      config.socialV2?.enabled===false) return null;
  const tools=config.socialV2?.tools ?? {};
  const allowRecall=tools.memory!==false && config.socialV2?.recall?.enabled!==false &&
    (roleConfig.memoryCard?.enabled===undefined || roleConfig.memoryCard.enabled===true);
  const memory=path.join(role.dir,'memory');
  const ownerPrivate=turns.ownerKey===scene && isOwnerPrivateKey(scene,Number(config.ownerQQ));
  return {scene,memory,ownerPrivate,cross:ownerPrivate && config.socialV2?.recall?.crossConversation!==false,
    docs:config.socialV2?.recall?.docs!==false,allowRecall,termDocs:config.socialV2?.docMemory?.enabled!==false,
    allowSlang:config.slang?.enabled!==false,tools,readAccess:memoryAccess(resolveMemoryCardPaths(memory).json)};
}

function sourceAllowed(span, scope, access) {
  try {
    if (span.kind==='doc') {
      if (!scope.docs) return false;
      const doc=readMemoryDocs({memoryDir:scope.memory}).docs.find(row=>row.id===span.id);
      return Boolean(doc?.exists && doc.rev===span.revision && doc.scope===span.scope &&
        (doc.scope==='shared' || (scope.ownerPrivate && doc.scope==='qq')) && !localOnlyMemory({...doc,text:doc.content}));
    }
    if (!access.available || access.physicalRevision==='absent' || (!scope.cross && span.key!==scope.scene) ||
        hasRestrictedMemorySource(access.refs,span)) return false;
    const row=archiveRecord(scope.memory,span);
    return Boolean(row && Number(row.at)===span.at && (!span.messageId || String(row.messageId)===span.messageId) &&
      evidenceScene(row)===span.key && !hasRestrictedMemorySource(access.refs,row) && cloudMemoryText(row,400) &&
      recallEventRevision(row)===span.revision);
  } catch { return false; }
}

export function createQqRecallProjector({stateDir=QQ_STATE_DIR,sessionId,readRole=()=>readCurrentCharacter({fresh:true}),
  knownReceiptsOnly=false,compaction=false}={}) {
  let catalogue, role, scope, loadedRole=false;
  return function project(message, toolName, onChange) {
    const {content,toolCallId,isError}=message;
    if (!sessionId || !toolCallId || isError || (toolName && toolName!==QQ_RECALL_TOOL && !isQqSlangTool(toolName))) return content;
    if (!catalogue) {
      try { catalogue=readReceipts(stateDir); } catch { catalogue=[]; }
    }
    const receipt=catalogue.find(row=>row.sessionId===sessionId && row.callId===toolCallId);
    if (knownReceiptsOnly && !receipt) return content;
    const slangTool=isQqSlangTool(toolName) ? toolName : !toolName ? receipt?.slang?.tool : undefined;
    if (!slangTool && ((!receipt && toolName!==QQ_RECALL_TOOL) || receipt?.slang)) return content;
    if (!loadedRole) {
      loadedRole=true;
      try {
        role=readRole();
        if (role?.dir) scope=currentScope(stateDir,sessionId,role);
      } catch { /* No current authority to use the receipt. */ }
    }
    if (slangTool) {
      const proof=receipt?.slang?.tool===slangTool ? receipt.slang : null;
      const authorized=Boolean(!compaction && proof && scope && scope.scene===receipt.scene && scope.allowSlang &&
        scope.tools[slangFlags.get(slangTool)]!==false && role.id===receipt.characterId && Number(role.epoch)===receipt.epoch);
      const permitted=authorized ? readPermittedQqSlang({dir:stateDir,role,key:scope.scene,terms:qqSlangReceiptTermIds(proof)}) : [];
      const access=authorized && scope.allowRecall ? scope.readAccess() : null;
      const sourceAllowedNow=access ? source=>sourceAllowed(source,{...scope,cross:false,docs:scope.docs && scope.termDocs},access) : undefined;
      const projected=projectQqSlangToolReply(message,slangTool,{receipt:authorized?proof:null,permitted,authorized,
        scene:scope?.scene,sourceAllowed:sourceAllowedNow});
      if (projected!==content && compaction && onChange && message.id) {
        onChange({messageId:message.id,sourceHash:qqCompactionContentHash(content),omitted:true});
      }
      return projected;
    }
    if (!receipt && role===null) return content;

    const text=toolText(content);
    let retained=[];
    if (text && receipt && scope?.allowRecall && scope.scene===receipt.scene && role.id===receipt.characterId && Number(role.epoch)===receipt.epoch) {
      const previous=visibleFragments(receipt,text);
      if (previous) {
        const access=scope.readAccess();
        let allowed=previous.filter(entry=>sourceAllowed(entry.span,scope,access));
        if (allowed.some(entry=>entry.span.kind==='event') && scope.readAccess().physicalRevision!==access.physicalRevision) {
          allowed=allowed.filter(entry=>entry.span.kind==='doc');
        }
        if (allowed.length===previous.length) return content;
        retained=allowed;
      }
    }
    const projected=recallText(retained.map(entry=>entry.text));
    if (projected===text) return content;
    if (onChange && message.id) onChange({messageId:message.id,sourceHash:qqCompactionContentHash(content),
      fragmentRanges:retained.map(({start,end})=>[start,end])});
    return [{type:'text',text:projected}];
  };
}

export function qqRecallCallName(session, event) {
  const message=event.data?.message;
  const callId=message?.toolCallId;
  if (!callId) return '';
  const pending=[...(event.sourceEventSeqs ?? [])];
  const visited=new Set();
  while (pending.length && visited.size<64) {
    const seq=pending.pop();
    if (visited.has(seq)) continue;
    visited.add(seq);
    const source=session.eventAt(seq);
    if (source?.type==='tool/call' && source.data?.callId===callId) return source.data.name;
    if (source?.type==='tool/result' && source.data?.message?.id===message.id && source.data.message.toolCallId===callId) {
      pending.push(...(source.sourceEventSeqs ?? []));
    }
  }
  return '';
}
