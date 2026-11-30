export const PET_LOCAL_ACTOR = 'local-client';

const userId = /^u-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const assistantId = /^[ap]-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

export function petMemorySourceId(messageId) {
  return typeof messageId === 'string' && (userId.test(messageId) || assistantId.test(messageId)) ? 'pet:' + messageId : '';
}

export function petMemorySourceRestricted(refs, ref) {
  return typeof ref === 'string' && ref !== '' && (refs.has(ref) ||
    (ref === petMemorySourceId(ref.slice(4)) && refs.has('pet:' + ref)));
}

export function boundPetStatement(evidence) {
  return evidence?.senderId === PET_LOCAL_ACTOR && userId.test(evidence.messageId);
}

export function petUserMemoryOrigin(message) {
  if (message?.role !== 'user' || !userId.test(message.id) || !Number.isSafeInteger(message.at) || message.at <= 0) return null;
  return { senderId:PET_LOCAL_ACTOR, messageId:message.id, at:message.at };
}

export function petReplyMemoryOrigin(message, replyToMessageId = '') {
  if (message?.role !== 'assistant' || !assistantId.test(message.id)) return null;
  return { messageId:message.id, replyToMessageId };
}

export function findPetMemoryReplyOwner(records, replyToMessageId, at) {
  if (typeof replyToMessageId === 'string') {
    if (!userId.test(replyToMessageId)) return;
    return records.find(record => record.source === 'pet-owner' && boundPetStatement(record.evidence) &&
      record.evidence.messageId === replyToMessageId);
  }
  // Legacy events have neither a reply target nor evidence that they can be
  // associated with a new, individually identified statement.
  const recordTime = row => typeof row.createdAt === 'number' ? row.createdAt : (Date.parse(row.createdAt) || 0);
  return records.filter(record => record.source === 'pet-owner' && !boundPetStatement(record.evidence) && !record.botReply &&
    Math.abs(at - recordTime(record)) <= 30 * 60 * 1000).sort((a,b) => recordTime(b)-recordTime(a))[0];
}
