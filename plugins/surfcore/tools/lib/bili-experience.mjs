import fs from 'node:fs'
import { recordExperience } from '../../lib/whale-memory.js'
import { biliWrite } from './write-role.mjs'

export function bindBiliExperience(watchRole) {
  const start = biliWrite.role
  const childWithoutRole = watchRole && process.env.SURFCORE_WATCH_PARENT && !process.env.SURFCORE_WATCH_ROLE
  if (!start || childWithoutRole || (watchRole && watchRole !== `${start.id}:${start.epoch}`)) return () => false
  return event => {
    try {
      return biliWrite.isCurrent() && recordExperience({ character: start.id }, start, event)
    } catch { return false }
  }
}

export function hasBiliFrameOutput(file) {
  const stat = fs.statSync(file, { throwIfNoEntry: false })
  return Boolean(stat?.isFile() && stat.size > 0)
}
