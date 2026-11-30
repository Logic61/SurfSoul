// Only the model-facing view is compacted. Stored messages and console/API data
// retain the original fields for display, media retrieval and troubleshooting.
const DEFAULT_FALSE_FIELDS = new Set([
  'quoteTargetIsSelf', 'isOwner', 'isSelf', 'hasMedia', 'hasForward'
]);
const OPTIONAL_FIELDS = new Set([
  'seq', 'messageId', 'sender', 'userId', 'text', 'plain', 'tail', 'kind',
  'ownerLabel', 'media', 'forwardIds', 'nestedForwardIds'
]);

function isRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isEmpty(value) {
  return value == null || value === '' || (Array.isArray(value) && value.length === 0);
}

function compactMedia(media, canResolveByMessage) {
  return media.map((item, index) => {
    if (!isRecord(item)) return item;
    const result = { ...item };
    // A local seq is a bridge message handle accepted by qq_get_message_images.
    // Forwarded nodes only have messageSeq, and may not be locally resolvable:
    // keep their transport references, even when they happen to have messageId.
    if (canResolveByMessage) {
      delete result.file;
      delete result.url;
      // Match the image tool's one-based ordering; never filter/reorder items.
      if (result.index == null) result.index = index + 1;
    } else if (result.file === result.url) {
      delete result.file;
    }
    for (const key of ['file', 'url', 'faceId']) {
      if (isEmpty(result[key])) delete result[key];
    }
    return result;
  });
}

export function projectQqLiveMessage(message, isWithdrawn, sceneHasWithdrawals) {
  if (!message || typeof message !== 'object') return message;
  if (message.recalled || isWithdrawn(message.messageId)) {
    // Keep the cursor and platform identity without offering the content or an action target.
    const {seq, messageId, time, isSelf, history} = message;
    const view = {seq,messageId,time,isSelf,history,recalled:true,text:'[消息已撤回]'};
    return Object.keys(message).every(field => Object.hasOwn(view,field) && view[field]===message[field]) &&
      message.recalled && message.text === view.text ? message : view;
  }
  const refs = Array.isArray(message.quoteSourceIds) ? message.quoteSourceIds
    : message.replyToMessageId ? [message.replyToMessageId] : [];
  const ownText = message.plain ?? message.tail ?? '';
  const lostQuote = refs.some(isWithdrawn) ||
    (sceneHasWithdrawals && !refs.length && (typeof message.plain === 'string' || typeof message.tail === 'string') &&
      message.text !== ownText && /\[引用(?: |消息\])/u.test(message.text || ''));
  if (!lostQuote) return message;
  const view = {...message,text:ownText,quoteTargetIsSelf:false};
  delete view.replyToMessageId;
  delete view.quoteSourceIds;
  delete view.correctionQuote;
  delete view.expressionCue;
  return view;
}

export function compactModelMessage(message) {
  if (!isRecord(message)) return message;
  const result = { ...message };
  // Bridge-only cue used to bind an expression trial to its original QQ event.
  delete result.expressionCue;
  // No trimming or truncation: differing plain text can contain resolved quote
  // context, and tail can carry the end of a long message absent from text.
  // Older stored poke notices used the quote flag for their recipient.
  if (result.kind === 'poke' && result.poke) delete result.quoteTargetIsSelf;
  const seenText = new Set();
  for (const key of ['text', 'plain', 'tail']) {
    if (typeof result[key] !== 'string') continue;
    if (seenText.has(result[key])) delete result[key];
    else seenText.add(result[key]);
  }
  for (const key of OPTIONAL_FIELDS) {
    if (isEmpty(result[key])) delete result[key];
  }
  for (const key of DEFAULT_FALSE_FIELDS) {
    if (result[key] === false) delete result[key];
  }
  if (Array.isArray(result.media)) {
    const canResolveByMessage = Number.isSafeInteger(message.seq) && message.seq > 0;
    result.media = compactMedia(result.media, canResolveByMessage);
  }
  return result;
}

export function compactModelData(data) {
  if (Array.isArray(data)) return data.map(compactModelData);
  if (!isRecord(data)) return data;
  return Object.fromEntries(Object.entries(data).map(([key, value]) => [
    key,
    (key === 'messages' || key === 'newMessages') && Array.isArray(value)
      ? value.map(compactModelMessage)
      : compactModelData(value)
  ]));
}

export function serializeModelData(data) {
  return JSON.stringify(compactModelData(data));
}
