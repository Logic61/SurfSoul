import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { updateJson } from '../tools/lib/atomic-json.mjs'
import { markScheduleSlot } from '../tools/lib/night-schedule.mjs'

export const plannedSlot = (state) => Array.isArray(state?.slots) ? state.slots.find((slot) => slot.id === state.slotId) : null
const scheduleFingerprint = (state) => state.scheduleSettingsFingerprint ?? state.lifeSettings?.fingerprint ?? null
const NO_CHANGE = Symbol('night plan already changed')

function nightKey(state) {
  if (!state?.date || !['wake', 'skip'].includes(state.action)) return null
  const slot = plannedSlot(state)
  const minute = Number(slot?.scheduledAt ?? state.at ?? state.endAt)
  if (!Number.isFinite(minute)) return null
  return createHash('sha256').update(JSON.stringify([
    state.date, state.slotId ?? null, state.action, minute, state.window ?? slot?.window ?? null,
    Number(state.endAt ?? slot?.end) || null, scheduleFingerprint(state),
  ])).digest('hex').slice(0, 32)
}

function open(state) {
  return state && !state.fired && !state.woke && !state.done
    && (!Array.isArray(state.slots) || !state.slots.length || plannedSlot(state)?.status === 'pending')
}

function validLedger(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export async function hasBiliHostReceipt(controller, { sessionId, requestId }) {
  if (typeof controller?.events !== 'function') return false
  try {
    const page = await controller.events({
      address: { kind: 'session', sessionId }, maxMessages: 30,
    }, AbortSignal.timeout(2000))
    return (page?.records ?? []).some(({ event }) => {
      const messages = event?.type === 'agent/inbox/spliced' ? event.data?.inserted
        : event?.type === 'user/message' ? [event.data] : []
      return Array.isArray(messages) && messages.some((message) =>
        ['user', 'retry'].includes(message?.source?.kind) && message.source.rpcId === requestId)
    })
  } catch { return false }
}

export function createBiliNightAdmissions({ stateFile, sessionId, readState, today, nowMin, readPolicy, getController, log }) {
  const file = path.join(path.dirname(stateFile), 'whale-night-admissions.json')
  function readLedger() {
    try {
      const stored = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (!validLedger(stored)) throw new Error('不是有效的受理记录')
      return stored
    } catch (error) {
      if (error.code === 'ENOENT') return {}
      throw new Error('B站夜间受理记录无法读取，暂停本轮夜间唤醒', { cause: error })
    }
  }
  function read(key) {
    const receipt = readLedger()[key]
    if (receipt === undefined) return null
    if (!receipt || !['pending', 'accepted', 'rejected'].includes(receipt.status)
        || typeof receipt.requestId !== 'string' || typeof receipt.sessionId !== 'string'
        || typeof receipt.policy !== 'string' || (receipt.status === 'accepted' && !receipt.acceptedAt)) {
      throw new Error('B站夜间受理记录不完整，暂停本轮夜间唤醒')
    }
    return receipt
  }

  function save({ key, ...receipt }) {
    updateJson(file, (current) => {
      const stored = validLedger(current) ? current : readLedger()
      if (stored[key]?.status === 'accepted') return stored
      const entries = Object.entries(stored).filter(([id]) => id !== key).slice(-95)
      return Object.fromEntries([...entries, [key, receipt]])
    })
  }

  function change(state, update) {
    const key = nightKey(state)
    if (!key) return false
    try {
      updateJson(stateFile, (latest) => {
        if (nightKey(latest) !== key || !open(latest)) throw NO_CHANGE
        return update(latest)
      })
      return true
    } catch (error) {
      if (error !== NO_CHANGE) throw error
      return false
    }
  }

  function settle(state, receipt) {
    if (receipt?.status !== 'accepted') return false
    return change(state, (latest) => {
      const watching = latest.action === 'wake'
      if (latest.slotId) markScheduleSlot(latest, latest.slotId, watching ? 'fired' : 'skipped', nowMin())
      return {
        ...latest, fired: true, done: !watching && !latest.slotId,
        wakes: (Number(latest.wakes) || 0) + 1,
        ...(watching ? { woke: true, watchWakes: (Number(latest.watchWakes) || 0) + 1, wokeAt: receipt.acceptedAt } : {}),
      }
    })
  }

  function miss(state, clearAction = false) {
    return change(state, (latest) => {
      if (latest.slotId) markScheduleSlot(latest, latest.slotId, 'missed', nowMin())
      return clearAction ? { ...latest, action: null } : latest
    })
  }

  function eligible(state, receipt) {
    return open(state) && state.date === today() && !(plannedSlot(state)?.end <= nowMin())
      && receipt.policy === readPolicy() && receipt.sessionId === sessionId
  }

  // Reconcile before the planner advances a late slot or applies a new rhythm.
  async function recover(state) {
    const key = nightKey(state)
    const receipt = key ? read(key) : null
    if (!receipt || receipt.status === 'rejected' || !open(state)) return false
    if (receipt.status === 'accepted') {
      settle(state, receipt)
      return false
    }
    if (eligible(state, receipt)) return true
    if (await hasBiliHostReceipt(getController(), receipt)) {
      const accepted = { ...receipt, status: 'accepted', acceptedAt: new Date().toISOString() }
      save({ key, ...accepted })
      settle(state, accepted)
      return false
    }
    miss(state, true)
    log(`[bili-whale] 旧夜间计划受理结果未确认，保留凭据 ${receipt.requestId}`)
    return false
  }

  function prepare(state) {
    const key = nightKey(state)
    if (!key) throw new Error('B站夜间计划缺少稳定的场次标识')
    const previous = read(key)
    if (previous?.status === 'accepted') return { key, ...previous }
    if (previous?.status === 'pending') return { key, ...previous, retry: true }
    return {
      key, sessionId, policy: scheduleFingerprint(state) ?? readPolicy(), retry: false,
      requestId: `bili-night-${createHash('sha256').update(`${sessionId}/${key}`).digest('hex')}`,
    }
  }

  return {
    recover, prepare, miss,
    settle: (state, key) => settle(state, read(key)),
    canSend: (receipt) => {
      const state = readState()
      return nightKey(state) === receipt.key && eligible(state, receipt) && nowMin() >= Number(state.at ?? state.endAt)
    },
    pending: (receipt) => save({ ...receipt, status: 'pending' }),
    rejected: (receipt) => save({ ...receipt, status: 'rejected' }),
    accepted: (receipt) => save({ ...receipt, status: 'accepted', acceptedAt: new Date().toISOString() }),
  }
}
