import { createHash } from 'node:crypto';

// Hash the archived evidence, before source selection, shortening or redaction.
// The two recall paths and the later receipt checker use the same inputs.
export function recallEventRevision(row) {
  return createHash('sha256').update(JSON.stringify([
    row.id, row.key, row.messageId ?? '', row.messageSeq ?? '', row.at,
    row.sender, row.senderId, row.role, row.isSelf === true, row.text,
  ])).digest('hex');
}
