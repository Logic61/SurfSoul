import { localOnlyMemory } from '../../../src/memory-source-policy.js';
import { petMemorySourceId, petMemorySourceRestricted } from '../../../src/pet-memory-provenance.js';
import { purposeSourceRefs, purposeSourcesAllowed, purposeSourcesComplete } from '../../../src/purpose-engine.js';

export function bindPetHistorySource(message, replyTo = '', localOnlyCopy = false) {
  // A local-only archive copy is already excluded from the memory card. Its
  // live answer remains governed by the original sources it actually used.
  if (!localOnlyCopy) message.memorySourceId = petMemorySourceId(message.id);
  if (replyTo) message.replyToMessageId = replyTo;
}

export function petHistorySourceRefs(message, access) {
  const direct = petMemorySourceId(message.id);
  const bound = direct && message.memorySourceId === direct;
  const parent = message.role === 'assistant' ? petMemorySourceId(message.replyToMessageId) : '';
  const refs = message.role === 'assistant' ? purposeSourceRefs(message.sourceRefs ?? []) : [];
  if (bound || (message.role === 'user' && access?.refs && petMemorySourceRestricted(access.refs, direct))) refs.push('pet|' + direct);
  if (parent) refs.push('pet|' + parent);
  return refs;
}

export function projectPetRecentContext(history, { limit, access, baseRefs }) {
  const messages = [];
  let sourceRefs = baseRefs;
  for (let index = history.length-1; index >= 0 && messages.length < limit; index--) {
    const message = history[index];
    const refs = petHistorySourceRefs(message, access);
    if (localOnlyMemory(message) || !purposeSourcesAllowed(refs, access)) continue;
    const joined = purposeSourceRefs(sourceRefs, refs);
    if (!purposeSourcesComplete(joined)) continue;
    sourceRefs = joined;
    messages.push(message);
  }
  return { messages:messages.reverse(), sourceRefs };
}
