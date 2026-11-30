import fs from 'node:fs';
import path from 'node:path';
import { petMemorySourceId, petMemorySourceRestricted } from './pet-memory-provenance.js';
import { createNarrativeSourceReader } from './memory-narrative-source.js';
import { pairedBiliSourceId } from './bili-frame-receipts.js';
import { qqMemoryWithdrawalSnapshot } from './qq-memory-withdrawals.js';

export function memoryRecordSourceIds(record) {
  return [record?.sourceId, record?.id].filter(value => typeof value === 'string' && value);
}

export function memoryReplyForPrompt(record) {
  // Older QQ cards attached a nearby utterance by time alone. Other sources
  // keep their own reply pairing rules.
  return record.source === 'qq-owner' ? '' : record.botReply;
}

function exactQqMessageId(value) {
  if (typeof value !== 'string' && !Number.isSafeInteger(value)) return '';
  const id = String(value).trim();
  return /^-?[1-9]\d{0,19}$/u.test(id) ? id : '';
}

export function confirmedQqReplyTarget(messageId, replyToMessageId) {
  const own = exactQqMessageId(messageId), target = exactQqMessageId(replyToMessageId);
  return own && target && own !== target ? target : '';
}

export function qqQuotedMemorySource(record) {
  const evidence = record?.evidence, key = record?.conversationKey;
  if (record?.source !== 'qq-self' || record.platform !== 'qq' || record.isSelf !== true ||
      evidence?.platform !== 'qq' || evidence.reason !== 'sent-reply' || evidence.conversationKey !== key ||
      !/^(group|private):[1-9]\d{0,19}$/u.test(key) || record.sourceId !== `qq:${key}:${evidence.messageId}`) return '';
  const target = confirmedQqReplyTarget(evidence.messageId,evidence.replyToMessageId);
  return target ? `qq:${key}:${target}` : '';
}

export function memorySourceOwnerAllowed(ref, ownerKey) {
  if (!ownerKey) return true;
  const scene = /^qq:(private:\d+):/u.exec(ref)?.[1];
  return !scene || scene === ownerKey;
}

export function localOnlyMemory(row) {
  return row.localOnly === true || row.cloudAllowed === false || row.privacy === 'local-only' || row.audience === 'local-only' ||
    /仅(?:限)?(?:本机|本地)|不要上云|不得上云|禁止上云|local[-_ ]only/iu.test(row.text ?? '');
}

export function sceneOfRecord(record) {
  if (!record || record.sensitive) return '';
  const key = record.conversationKey || (record.groupId ? 'group:' + record.groupId : '');
  if (!/^(private|group):\d+$/u.test(key)) return '';
  if (record.private && key.startsWith('group:')) return '';
  if (record.audience === 'private-only' && !key.startsWith('private:')) return '';
  if (record.audience === 'group-only' && !key.startsWith('group:')) return '';
  return key;
}

// Raw monthly events use key. Card and archive rows use conversationKey.
export function evidenceScene(row) {
  if (!row) return '';
  if (row.platform === 'bili') {
    return row.isSelf && !row.sensitive && !row.private && (!row.audience || row.audience === 'any') &&
      !localOnlyMemory(row) ? 'bili' : '';
  }
  const key = row.conversationKey ?? row.key;
  if (key === 'pet') return !row.sensitive && row.audience !== 'group-only' ? key : '';
  return sceneOfRecord(row.conversationKey ? row : {...row,conversationKey:key});
}

function automaticMemorySourceRestrictions(card, { ownerAudience = false } = {}) {
  const saved = card?.meta?.restrictedSourceRefs;
  const refs = new Set(Array.isArray(saved) ? saved.filter(ref => typeof ref === 'string' && ref) : []);
  for (const record of Array.isArray(card?.records) ? card.records : []) {
    const key = record?.conversationKey ?? record?.key ?? (record?.groupId ? 'group:' + record.groupId : '');
    const scoped = key === 'pet' || (key === 'bili' && record.isSelf) || /^(private|group):\d+$/u.test(key);
    if (record && (record.sensitive || localOnlyMemory(record) || (scoped && !evidenceScene(record)))) {
      for (const ref of memoryRecordSourceIds(record)) refs.add(ref);
    }
  }
  if (ownerAudience) for (const ref of restrictedOwnerSourceRefs(card)) refs.add(ref);
  return refs;
}

function modelExclusionGroups(card) {
  const saved = card?.meta?.modelExcludedSources;
  return Array.isArray(saved) ? saved.filter(Array.isArray).map(group =>
    group.filter(ref => typeof ref === 'string' && ref)).filter(group => group.length) : [];
}

export function modelExcludedMemorySourceRefs(card) {
  return new Set(modelExclusionGroups(card).flat());
}

export function restrictedMemorySourceRefs(card, options) {
  const refs = automaticMemorySourceRestrictions(card, options);
  for (const ref of options?.qqWithdrawals ?? []) refs.add(ref);
  for (const ref of modelExcludedMemorySourceRefs(card)) refs.add(ref);
  if (!refs.size) return refs;
  // An active merged record can carry a restricted original into another channel.
  const descendants = new Map();
  for (const record of card?.records ?? []) {
    for (const id of Array.isArray(record?.mergedFrom) ? record.mergedFrom : []) {
      if (!descendants.has(id)) descendants.set(id, []);
      descendants.get(id).push(record);
    }
  }
  for (const ref of refs) {
    const paired = pairedBiliSourceId(ref);
    if (paired) refs.add(paired);
    for (const record of descendants.get(ref) ?? []) {
      for (const descendant of memoryRecordSourceIds(record)) refs.add(descendant);
    }
  }
  return refs;
}

function memoryRecordEventRef(row) {
  const key = row.conversationKey ?? row.key;
  const messageId = String(row.messageId ?? '').trim() || String(row.messageSeq ?? '').trim();
  if (row.platform === 'pet' && key === 'pet') return row.sourceId || petMemorySourceId(messageId || row.evidence?.messageId);
  return (!row.platform || row.platform === 'qq') && /^(private|group):\d+$/u.test(key) && messageId
    ? `qq:${key}:${messageId}` : '';
}

export function hasRestrictedMemorySource(refs, row) {
  if (!refs.size) return false;
  return refs.has(row.sourceId) || refs.has(row.id) || petMemorySourceRestricted(refs, memoryRecordEventRef(row)) ||
    (Array.isArray(row.mergedFrom) && row.mergedFrom.some(ref => refs.has(ref)));
}

function modelSourceAliases(record) {
  const aliases = new Set([...memoryRecordSourceIds(record), memoryRecordEventRef(record)].filter(Boolean));
  for (const ref of aliases) {
    const paired = pairedBiliSourceId(ref);
    if (paired) aliases.add(paired);
    const canonical = ref.startsWith('pet:pet:') ? ref.slice(4) : ref;
    if (canonical === petMemorySourceId(canonical.slice(4))) {
      aliases.add(canonical);
      aliases.add('pet:' + canonical);
    }
  }
  return aliases;
}

export function isMemorySourceModelExcluded(refs, record) {
  return refs.size > 0 && [...modelSourceAliases(record)].some(ref => refs.has(ref));
}

export function setMemorySourceModelExcluded(card, record, excluded) {
  const aliases = modelSourceAliases(record);
  const groups = modelExclusionGroups(card);
  const matching = [], retained = [];
  for (const group of groups) (group.some(ref => aliases.has(ref)) ? matching : retained).push(group);
  if (excluded) {
    const merged = new Set([...aliases, ...matching.flat()]);
    if (matching.length === 1 && merged.size === matching[0].length) return false;
    retained.push([...merged].sort());
  } else if (!matching.length) return false;
  card.meta ??= {};
  card.meta.modelExcludedSources = retained;
  return true;
}

export function narrativeBatchInputRefs(records) {
  return [...new Set(records.flatMap(row => [...memoryRecordSourceIds(row), memoryRecordEventRef(row)].filter(Boolean)))].sort();
}

export function narrativeInputsAllowed(inputRefs, restricted, { ownerKey, excludedIds } = {}) {
  // Earlier versions persisted covers only. Their caller still checks those references.
  if (inputRefs === undefined) return true;
  return Array.isArray(inputRefs) && inputRefs.length > 0 && inputRefs.every(ref =>
    !excludedIds?.has(ref) && memorySourceOwnerAllowed(ref, ownerKey) && !petMemorySourceRestricted(restricted, ref));
}

const biliVideoId = /\bBV[0-9A-Za-z]{10}\b/gu;
export const legacyBiliThoughtSource = 'whale-thought:*';

export function biliMemorySourceRefs(entry) {
  const refs = new Set(memoryRecordSourceIds(entry));
  if (typeof entry?.bvid === 'string' && /^BV[0-9A-Za-z]{10}$/u.test(entry.bvid)) refs.add('bv:' + entry.bvid);
  const text = [entry?.url, entry?.title, entry?.text, entry?.reason, entry?.quote, entry?.anecdote].join(' ');
  for (const match of text.matchAll(biliVideoId)) refs.add('bv:' + match[0]);
  // Legacy diary rows have no exact identifier tying them to the original thought.
  if (entry?.type === 'thought' || entry?.type === 'diary' || entry?.anecdote ||
      (Array.isArray(entry?.sources) && entry.sources.includes('diary'))) refs.add(legacyBiliThoughtSource);
  return [...refs];
}

export function memorySourceFileRevision(file) {
  const stat = fs.statSync(file, {bigint:true});
  return `${stat.dev}:${stat.ino}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}`;
}

function restrictedOwnerSourceRefs(card) {
  const saved = card?.meta?.restrictedOwnerSourceRefs;
  const refs = new Set(Array.isArray(saved) ? saved.filter(ref => typeof ref === 'string' && ref) : []);
  for (const record of Array.isArray(card?.records) ? card.records : []) {
    if (record?.audience === 'group-only') for (const ref of memoryRecordSourceIds(record)) refs.add(ref);
  }
  return refs;
}

export function createMemorySourceAccess(cardFile, { ownerAudience = false } = {}) {
  const empty = {available:true, refs:new Set(), revision:'[]', physicalRevision:'absent'};
  const unavailable = {available:false, refs:new Set(), revision:'unavailable', physicalRevision:'unavailable'};
  const readNarrativeSources = cardFile ? createNarrativeSourceReader(path.dirname(cardFile), memorySourceFileRevision) : null;
  let sawCard = false;
  let cache;
  return function readAccess() {
    if (!cardFile) return empty;
    let cardRevision, withdrawals;
    const memoryDir = path.dirname(cardFile);
    try {
      withdrawals = qqMemoryWithdrawalSnapshot(memoryDir);
    } catch {
      return unavailable;
    }
    try {
      cardRevision = memorySourceFileRevision(cardFile);
    } catch (error) {
      if (error.code !== 'ENOENT' || sawCard) return unavailable;
      return withdrawals.refs.size ? {...empty,refs:withdrawals.refs,revision:JSON.stringify([...withdrawals.refs].sort())} : empty;
    }
    sawCard = true;
    const fingerprint = `${cardRevision}|${withdrawals.revision}`;
    if (cache?.fingerprint === fingerprint) return cache.access;
    let access;
    try {
      const card = JSON.parse(fs.readFileSync(cardFile, 'utf8'));
      if (memorySourceFileRevision(cardFile) !== cardRevision || qqMemoryWithdrawalSnapshot(memoryDir).revision !== withdrawals.revision) return unavailable;
      if (!Array.isArray(card?.records)) return unavailable;
      const refs = restrictedMemorySourceRefs(card, { ownerAudience, qqWithdrawals:withdrawals.refs });
      access = {available:true, refs, revision:JSON.stringify([...refs].sort()), physicalRevision:fingerprint, readNarrativeSources};
    } catch {
      return unavailable;
    }
    cache = {fingerprint, access};
    return access;
  };
}

export function retainMemorySourceRestrictions(card, previous, {restoreVisibleSources = false} = {}) {
  const selected = automaticMemorySourceRestrictions(card);
  const retained = previous ? automaticMemorySourceRestrictions(previous) : new Set();
  const selectedOwner = restrictedOwnerSourceRefs(card);
  const retainedOwner = restrictedOwnerSourceRefs(previous);
  if (restoreVisibleSources) {
    if (previous) {
      card.meta ??= {};
      if (Object.hasOwn(previous.meta ?? {}, 'modelExcludedSources')) {
        card.meta.modelExcludedSources = modelExclusionGroups(previous);
      } else delete card.meta.modelExcludedSources;
    }
    for (const record of Array.isArray(card.records) ? card.records : []) {
      if (evidenceScene(record)) {
        for (const ref of memoryRecordSourceIds(record)) {
          if (!selected.has(ref)) retained.delete(ref);
        }
      }
      if (record && record.audience !== 'group-only' && !record.sensitive && !localOnlyMemory(record)) {
        for (const ref of memoryRecordSourceIds(record)) if (!selectedOwner.has(ref)) retainedOwner.delete(ref);
      }
    }
  }
  for (const ref of selected) retained.add(ref);
  if (retained.size || Object.hasOwn(card.meta ?? {},'restrictedSourceRefs')) {
    card.meta ??= {};
    card.meta.restrictedSourceRefs = [...retained];
  }
  for (const ref of selectedOwner) retainedOwner.add(ref);
  if (retainedOwner.size || Object.hasOwn(card.meta ?? {},'restrictedOwnerSourceRefs')) {
    card.meta ??= {};
    card.meta.restrictedOwnerSourceRefs = [...retainedOwner];
  }
  return card;
}
