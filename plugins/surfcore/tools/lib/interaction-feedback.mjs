import { createInteractionOutcome } from '../../../../src/interaction-outcome.js';
import { readUnified, readQqConfig } from '../../lib/store.js';
import { currentCharacter } from './state-paths.mjs';

function learningEnabled() {
  try {
    const unified = readUnified(),
      qq = readQqConfig();
    return (
      !unified.corrupt &&
      !qq.corrupt &&
      unified.config.memoryCard?.enabled !== false &&
      qq.config.socialV2?.interactionLearning?.enabled !== false
    );
  } catch {
    return false;
  }
}

function exactId(id) {
  if (typeof id === 'number' && !Number.isSafeInteger(id)) return '';
  return /^\d{1,24}$/.test(String(id ?? '')) && String(id) !== '0' ? String(id) : '';
}

function validReply({ id, sender, self, at }) {
  return Boolean(exactId(id) && exactId(sender) && exactId(self) && String(sender) !== String(self) &&
    Number.isSafeInteger(at) && at > 0);
}

export function biliInteraction({
  role = currentCharacter(),
  current = currentCharacter,
  enabled = learningEnabled,
  acceptedPublication = false,
} = {}) {
  function store(requireCurrent = true) {
    if (!role?.biliDir || !enabled()) return null;
    if (requireCurrent) {
      const active = current({ fresh: true });
      if (active?.id !== role.id || active.epoch !== role.epoch) return null;
    }
    return createInteractionOutcome({ dir: role.biliDir, channel: 'bili' });
  }
  return {
    published({ code, id, subject, type, text, medium = 'text' }) {
      const receipt = exactId(id),
        scope = exactId(subject);
      if (code !== 0 || !receipt || !scope || !['1', '11', '17', 'dynamic'].includes(String(type)))
        return false;
      return (
        store(!acceptedPublication)?.sent({ key: type + '/' + scope, messageId: receipt, text, medium, receipt: 'bili-api' }) ??
        false
      );
    },
    replied({ type, subject, parent, ...reply }) {
      const target = exactId(parent);
      if (!exactId(subject) || !target || target === exactId(reply.id) || !validReply(reply) || !['1', '11', '17'].includes(String(type)))
        return false;
      return (
        store()?.incoming({
          key: type + '/' + subject,
          replyToMessageId: target,
          quotedTargetText: reply.quotedTargetText,
          messageId: String(reply.id),
          knownTargetOnly: true,
          userId: String(reply.sender),
          text: reply.text,
          at: reply.at,
          direct: true,
        }) ?? false
      );
    },
    needsPostComment({ pageId, ...reply }) {
      return Boolean(exactId(pageId) && validReply(reply) &&
        store()?.needsBiliPostComment({ pageId, messageId: reply.id, at: reply.at }));
    },
    recordPostComment({ pageId, ...reply }) {
      if (!exactId(pageId) || !validReply(reply)) return false;
      return store()?.incoming({
        key: 'dynamic/' + pageId,
        replyToMessageId: String(pageId),
        messageId: String(reply.id),
        userId: String(reply.sender),
        at: reply.at,
        text: reply.text,
        biliPostComment: true,
      }) ?? false;
    },
  };
}
