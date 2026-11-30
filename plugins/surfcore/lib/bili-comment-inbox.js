import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { updateJson } from '../tools/lib/atomic-json.mjs'
import { pullFeedPage } from '../tools/lib/msgfeed.mjs'

const feeds = ['reply', 'at']
const batchSize = 8
const retainedPerFeed = 96
const pagesPerPoll = 3
const stateChanged = Symbol('comment inbox changed')
const isTime = (time) => Number.isSafeInteger(time) && time > 0
const isId = (id) => typeof id === 'string' && /^\d{1,22}$/.test(id) && id !== '0'
const isNotice = (item) => feeds.includes(item?.kind) && isId(item.id) && isTime(item.t)
const compare = (a, b) => a.t - b.t || a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id)

function read(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) }
  catch (error) {
    if (error.code === 'ENOENT') return undefined
    throw new Error('B站评论监听状态无法读取，保留原文件', { cause: error })
  }
}

function load(saved, account) {
  if (saved === undefined || (saved && saved.version === undefined
    && (isTime(saved.lastSeen) || Object.keys(saved).length === 0))) {
    const time = saved?.lastSeen ?? Math.floor(Date.now() / 1000)
    // 旧水位只有秒数，无法区分迁移前已受理的同秒通知。
    return { version: 2, account, feeds: { reply: { time, ids: null }, at: { time, ids: null } } }
  }
  const validRows = (rows, kind) => Array.isArray(rows) && rows.every((row) => isNotice(row) && row.kind === kind)
  const validFeeds = feeds.every((kind) => {
    const state = saved?.feeds?.[kind]
    return isTime(state?.time) && (state.ids === null || (Array.isArray(state.ids) && state.ids.every(isId)))
      && (state.ready === undefined || validRows(state.ready, kind))
      && (state.scan === undefined || (state.scan?.cursor && Array.isArray(state.scan.keys) && validRows(state.scan.rows, kind)))
  })
  const validBatch = (p) => p && typeof p.requestId === 'string' && typeof p.sessionId === 'string'
    && typeof p.policy === 'string' && typeof p.submitted === 'boolean'
    && Array.isArray(p.rows) && p.rows.length && p.rows.every(isNotice)
    && Array.isArray(p.content) && p.content.every((part) => part?.type === 'text' && typeof part.text === 'string')
  if (saved?.version !== 2 || saved.account !== account || !validFeeds
    || (saved.pending !== undefined && !validBatch(saved.pending))
    || (saved.held !== undefined && (!Array.isArray(saved.held) || !saved.held.every(validBatch)))) {
    throw new Error('B站评论监听状态不完整，保留原文件')
  }
  return structuredClone(saved)
}

function advance(state, rows) {
  for (const kind of feeds) {
    const lane = state.feeds[kind]
    const done = new Set()
    for (const row of rows.filter((item) => item.kind === kind)) {
      if (row.t > lane.time) {
        lane.time = row.t
        lane.ids = []
      }
      if (row.t === lane.time && lane.ids && !lane.ids.includes(row.id)) lane.ids.push(row.id)
      done.add(row.id)
    }
    if (done.size) {
      lane.ready = lane.ready.filter((row) => !done.has(row.id))
      if (!lane.ready.length) delete lane.ready
    }
  }
}

function retainNotice(item) {
  return {
    ...item,
    who: item.who.slice(0, 80), title: item.title.slice(0, 160),
    source: item.source.slice(0, 360), target: item.target.slice(0, 200),
    uri: item.uri.slice(0, 320),
  }
}

async function scanLane(lane, kind, headers, signal, log) {
  let scan = lane.scan
  for (let i = 0; i < pagesPerPoll; i += 1) {
    try {
      const page = await pullFeedPage(kind, { headers, cursor: scan?.cursor, signal })
      if (page.items.some((item) => !isNotice(item))) throw new Error('收件箱通知缺少可核对的编号或时间')
      const newRows = page.items.filter((item) => item.t > lane.time
        || (item.t === lane.time && lane.ids !== null && !lane.ids.includes(item.id)))
      const rows = [...new Map([...scan?.rows ?? [], ...newRows.map(retainNotice)].map((item) => [item.id, item])).values()]
        .sort(compare).slice(0, retainedPerFeed)
      const cursor = page.next
      if (!cursor || (typeof cursor === 'object' && cursor.time < lane.time)) {
        delete lane.scan
        if (rows.length) lane.ready = rows
        return
      }
      const key = JSON.stringify(cursor)
      if (scan?.keys.includes(key) || (cursor.time && scan?.cursor?.time < cursor.time)) {
        const error = new Error('收件箱分页游标重复或回退')
        error.code = 'invalid-feed-cursor'
        throw error
      }
      scan = { cursor, keys: [...scan?.keys ?? [], key].slice(-32), rows }
      lane.scan = scan
    } catch (error) {
      if (error.code === 'invalid-feed-cursor') delete lane.scan
      log(`[bili-whale] ${kind} 收件箱暂未读完：${String(error?.message ?? error).slice(0, 100)}`)
      return
    }
  }
}

// Persist the batch before invoking any host side effect. Receipt retries use the same session, ID and data.
export function createCommentInbox({ file: firstAccountFile, sessionId, isCurrent, getPolicy, buildContent, deliver, confirm, log }) {
  return async function poll({ account, headers, kinds, policy, allow }) {
    if (account !== '' && !isId(account)) throw new Error('B站评论监听账号编号无效')
    const first = read(firstAccountFile)
    const file = first?.version === 2 && first.account !== account
      ? path.join(path.dirname(firstAccountFile), 'listen-accounts', account || 'unverified', path.basename(firstAccountFile))
      : firstAccountFile
    let base = file === firstAccountFile ? first : read(file)
    const state = load(base, account)
    function save() {
      if (!isCurrent()) throw stateChanged
      if (JSON.stringify(base) === JSON.stringify(state)) return
      base = updateJson(file, () => {
        if (JSON.stringify(read(file)) !== JSON.stringify(base)) throw stateChanged
        return structuredClone(state)
      }, { retries: 2 })
    }
    const currentPolicy = () => isCurrent() && getPolicy() === policy

    try {
      const samePolicy = (batch) => batch.policy === policy && batch.sessionId === sessionId
      if (state.pending && !samePolicy(state.pending)) {
        if (state.pending.submitted) (state.held ??= []).push(state.pending)
        delete state.pending
        save()
      }
      for (const held of state.held ?? []) {
        if (samePolicy(held) && !state.pending) {
          state.pending = held
        } else if (!samePolicy(held)) {
          try {
            if (!await confirm(held)) continue
          } catch (error) {
            log(`[bili-whale] 旧评论批次仍待确认：${String(error?.message ?? error).slice(0, 100)}`)
            continue
          }
          advance(state, held.rows)
        } else continue
        state.held = state.held.filter((batch) => batch !== held)
        if (!state.held.length) delete state.held
        save()
      }

      if (!state.pending) {
        if (base === undefined) { save(); return }
        const heldKinds = new Set(state.held?.flatMap((batch) => batch.rows.map((row) => row.kind)))
        const openKinds = kinds.filter((kind) => !heldKinds.has(kind))
        const signal = AbortSignal.timeout(12_000)
        await Promise.all(openKinds.map((kind) => {
          const lane = state.feeds[kind]
          return lane.ready ? null : scanLane(lane, kind, headers, signal, log)
        }))
        save()
        if (!currentPolicy()) return
        const rows = openKinds.flatMap((kind) => state.feeds[kind].ready ?? []).sort(compare).slice(0, batchSize)
        if (!rows.length) return
        const eligible = rows.filter(allow)
        if (!eligible.length) {
          advance(state, rows)
          save()
          return
        }
        const content = await buildContent(eligible, headers)
        if (!currentPolicy()) return
        const ids = eligible.map(({ kind, id }) => [kind, id])
        const key = createHash('sha256').update(JSON.stringify([sessionId, account, ids])).digest('hex')
        state.pending = { sessionId, requestId: `bili-whale-listen-${key}`, policy, rows, content, submitted: false }
        save()
      }

      const pending = state.pending
      const retry = pending.submitted
      function begin() {
        if (!currentPolicy() || read(file)?.pending?.requestId !== pending.requestId) throw stateChanged
        pending.submitted = true
        save()
      }
      try {
        await deliver(pending, { retry, begin })
      } catch (error) {
        if (!retry && error.code === 'bili-comment-rejected') {
          delete state.pending
          save()
        }
        throw error
      }
      advance(state, pending.rows)
      delete state.pending
      save()
      log(`[bili-whale] 评论监听已确认一批，处理水位覆盖 ${pending.rows.length} 条通知`)
    } catch (error) {
      if (error !== stateChanged) throw error
    }
  }
}
