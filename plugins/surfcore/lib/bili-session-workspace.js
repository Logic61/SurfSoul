import path from 'node:path';
import { createHash } from 'node:crypto';

export const BILI_SESSION_PREFIX = 'bili-whale-workspace-';

// A distinct session ID keeps upgraded schedulers from mounting old sessions rooted in the user's home.
export function biliSessionWorkspaceRoot(dshHome) {
  return path.resolve(dshHome, 'surfcore', 'workspaces', 'bili');
}

export function biliSessionWorkspace(dshHome, characterId, epoch = 1) {
  const key = characterId ? createHash('sha256').update(`${characterId}:${epoch}`).digest('hex') : 'default';
  return { sessionId: BILI_SESSION_PREFIX + key, cwd: path.join(biliSessionWorkspaceRoot(dshHome), key) };
}
