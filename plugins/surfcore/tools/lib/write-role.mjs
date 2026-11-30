import fs from 'node:fs'
import path from 'node:path'
import { BILI_SESSION_PREFIX, biliSessionWorkspace, biliSessionWorkspaceRoot } from '../../lib/bili-session-workspace.js'
import { ACCOUNT_BILI_DIR, CHARACTERS_DIR, CURRENT_FILE, DSH_HOME, currentCharacter } from './state-paths.mjs'

const ORIGIN = 'SURFCORE_BILI_WRITE_ORIGIN'
const LEGACY = 'legacy'
const INVALID = 'invalid'

function currentOrigin(role) {
  if (role) return `${role.id}:${role.epoch}`
  try { fs.statSync(CURRENT_FILE) } catch (error) { if (error.code === 'ENOENT') return LEGACY }
  return INVALID
}

function inside(root, cwd) {
  const relative = path.relative(root, cwd)
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`)
}

/** Freeze the role of this command, including when a parent command launches a fallback. */
export function bindBiliWrite() {
  const role = currentCharacter({ fresh: true })
  const liveOrigin = currentOrigin(role)
  const cwd = process.cwd()
  const root = biliSessionWorkspaceRoot(DSH_HOME)
  const expected = biliSessionWorkspace(DSH_HOME, role?.id, role?.epoch)
  const sessionId = process.env.DSH_SESSION_ID
  const staleSession = sessionId?.startsWith(BILI_SESSION_PREFIX) && sessionId !== expected.sessionId
  const origin = staleSession || (inside(root, cwd) && !inside(expected.cwd, cwd))
    ? INVALID
    : (process.env[ORIGIN] ?? liveOrigin)

  function isCurrent() {
    return origin !== INVALID && origin === currentOrigin(currentCharacter({ fresh: true }))
  }

  return {
    role,
    isCurrent,
    assertCurrent() {
      if (!isCurrent()) {
        throw Object.assign(new Error('B站任务的角色或代次已过期，请在当前角色的会话重新发起'), {
          code: 'BILI_ROLE_STALE',
        })
      }
    },
    childEnv: { ...process.env, [ORIGIN]: origin },
    state: (...parts) => path.join(role?.biliDir ?? ACCOUNT_BILI_DIR, ...parts),
  }
}

export const biliWrite = bindBiliWrite()

/** Record or settle an accepted action in the original directory even after a role switch. */
export function biliReceiptDir() {
  const origin = process.env[ORIGIN]
  if (origin === undefined) return biliWrite.state()
  if (origin === LEGACY) return ACCOUNT_BILI_DIR
  const id = /^([a-z0-9][a-z0-9_-]{0,39}):[1-9]\d*$/.exec(origin)?.[1]
  if (!id || !fs.existsSync(path.join(CHARACTERS_DIR, id, 'character.json'))) {
    throw new Error('B站回执的角色已不可用')
  }
  return path.join(CHARACTERS_DIR, id, 'bili')
}
