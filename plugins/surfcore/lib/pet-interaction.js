import fs from 'node:fs';
import path from 'node:path';
import { createInteractionOutcome } from '../../../src/interaction-outcome.js';
import { PET_LOCAL_ACTOR } from '../../../src/pet-memory-provenance.js';
import { readQqConfig, readUnified } from './store.js';

function ledgerIdentity(file) {
  try {
    const stat = fs.statSync(file);
    return stat.isFile() ? `${stat.dev}:${stat.ino}:${stat.birthtimeMs}` : '';
  } catch { return ''; }
}

export function createPetInteractionRecorder({ stateDir, isRoleCurrent, log }) {
  let active;

  function canRecord(role) {
    if (!role.id || !isRoleCurrent(role)) return false;
    try {
      const unified = readUnified();
      const qq = readQqConfig();
      return !unified.corrupt && !qq.corrupt && unified.config.pet?.chat?.remember !== false &&
        unified.config.memoryCard?.enabled !== false && qq.config.socialV2?.interactionLearning?.enabled !== false;
    } catch { return false; }
  }

  function mark(role, message, turnId) {
    if (canRecord(role)) message.petReceipt = { epoch:role.epoch, turnId };
  }

  function restore(role, key, history) {
    if (!canRecord(role)) return;
    if (active?.id !== role.id || active.epoch !== role.epoch) {
      const dir = path.join(stateDir, 'characters', role.id, 'pet');
      active = { id:role.id, epoch:role.epoch, file:path.join(dir, 'interaction-outcome.sqlite'), identity:'',
        outcome:createInteractionOutcome({dir,channel:'pet',log}), checked:new Map() };
    }
    const identity = ledgerIdentity(active.file);
    if (active.identity !== identity) active.checked.clear();
    active.identity = identity;
    const checked = active.checked.get(key);
    const present = new Set();
    const pending = [];
    for (const message of history) {
      if (message.role !== 'assistant' || message.petReceipt?.epoch !== role.epoch ||
          typeof message.id !== 'string' || !message.id || !Number.isSafeInteger(message.at) || message.at <= 0) continue;
      present.add(message.id);
      if (!checked?.has(message.id)) pending.push({ key, messageId:message.id, turnId:message.petReceipt.turnId,
        text:message.text, at:message.at, medium:message.modality, receipt:'pet-history' });
    }
    if (pending.length) {
      if (!active.outcome.restorePetSent(pending)) return active.outcome;
      if (!identity) active.identity = ledgerIdentity(active.file);
    }
    active.checked.set(key, present);
    return active.outcome;
  }

  function incoming(role, key, message, history, recent = history.slice(-2)) {
    const outcome = restore(role, key, history);
    outcome?.incoming({key, messageId:message.id, text:message.text, at:message.at, userId:PET_LOCAL_ACTOR, direct:true,
      recent:recent.map(m=>({messageId:m.id, isSelf:m.role==='assistant', plain:m.text, time:m.at}))});
  }

  return { mark, restore, incoming };
}
