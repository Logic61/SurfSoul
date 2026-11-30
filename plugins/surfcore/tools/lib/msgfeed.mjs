// lib/msgfeed.mjs —— B 站两个"收件箱"的共用读法（回复我的 / @我的）
//
// source_id 是来信自己的编号，target_id 是这条来信在回谁。
// source_content 缺失时按 source_id 回查；title 只供未核实的收件箱预览。

// P0-7（Kimi 评审 #7）：这两个值改成从配置读（config.self.mid / config.owner.mid）
import { config } from './config.mjs'
import { biliInteraction } from './interaction-feedback.mjs'
import { biliUserAgent, biliSelfCorrectionContext, commentAuthor, exactId, hasExplicitSelfCorrection, matchesCommentSubject,
  noticeLocation, observeReplyPage, realId, replyNoticeCoordinates, verifiedCommentAtReply,
  verifiedCommentPictureCount } from './bili-notice.mjs'
import { currentCharacter } from './state-paths.mjs'
// 2026-10-30（P1-14）：收件箱/楼层都是普通 JSON 读，统一带 15s 超时。
import { fetchWithTimeout } from './http-timeout.mjs'
import { chooseBiliSubtitleLookup, unresolvedBiliSourceHint } from './bili-subtitle-lookup.mjs'
import { formatCommentPictureNotice } from './bili-comment-picture.mjs'
export const ME = String(process.env.BILI_ME_MID ?? config().self?.mid ?? '')
export const OWNER = String(process.env.BILI_OWNER_MID ?? config().owner?.mid ?? '')

export function makeHeaders(cred) {
  return {
    'user-agent': biliUserAgent,
    referer: 'https://www.bilibili.com/',
    cookie: `SESSDATA=${cred.sessdata}; bili_jct=${cred.bili_jct}; buvid3=${cred.buvid3}`,
  }
}

// 拉收件箱：kind = 'reply' | 'at'
//
// ⚠️ 2026-10-22 P0：新版动态 id 是 19 位（例如 1261813571425140745），
//   超过 JS 安全整数（2^53-1）。`JSON.parse` 会把它变成 1261813571425140700 ——
//   **最后几位直接丢**，拿去当 oid 会 -404 / 挂到错的对象。
//   图文的页面 ID 与评论区 oid 可能不同。读原始响应保留 subject_id 精度，
//   仅 type=17 缺准确 subject 时从已知的动态页格式恢复 oid。
export function idFromUri(uri) {
  return noticeLocation(uri)?.dynamic || ''
}

const idKeys = new Set(['id', 'mid', 'subject_id', 'source_id', 'target_id', 'root_id', 'rpid', 'root', 'parent', 'oid'])

async function readCommentJson(response) {
  if (typeof response.text !== 'function') return response.json()
  return JSON.parse(await response.text(), (key, value, context) => {
    const source = context?.source
    return idKeys.has(key) && typeof value === 'number' && !Number.isSafeInteger(value) && /^\d{1,22}$/.test(source)
      ? source : value
  })
}

function feedCursor(cursor) {
  if (cursor == null || cursor === '' || cursor.is_end === true) return null
  if (typeof cursor === 'string' && cursor.length <= 500) return cursor
  const id = realId(cursor.id_str) || realId(cursor.id)
  const time = Number(cursor.time)
  if (!id || !Number.isSafeInteger(time) || time <= 0) {
    const error = new Error('收件箱返回了无效的分页游标')
    error.code = 'invalid-feed-cursor'
    throw error
  }
  return { id, time }
}

export async function pullFeedPage(kind, { headers, cursor = null, signal } = {}) {
  if (!['reply', 'at'].includes(kind)) throw new Error('无效的收件箱类型')
  const params = new URLSearchParams({ platform:'web', build:'0', mobi_app:'web' })
  const previous = feedCursor(cursor)
  if (typeof previous === 'string') params.set('cursor', previous)
  else if (previous) {
    params.set('id', previous.id)
    params.set('reply_time', String(previous.time))
  }
  const interaction = kind === 'reply' ? biliInteraction({ role:currentCharacter({ fresh:true }) }) : null
  const response = await fetchWithTimeout(`https://api.bilibili.com/x/msgfeed/${kind}?${params}`, { headers, signal, redirect:'error' })
  const j = await readCommentJson(response)
  if (response.ok === false || j?.code !== 0) throw new Error(`${kind} code=${j?.code ?? response.status} ${j?.message ?? ''}`)
  const next = feedCursor(j.data?.cursor)
  const rawItems = j.data?.items
  if (!Array.isArray(rawItems) && (rawItems != null || j.data?.cursor?.is_end !== true)) {
    throw new Error(`${kind} 收件箱缺少通知列表`)
  }
  await observeReplyPage(rawItems, { interaction, self:ME, signal })
  const items = (rawItems ?? []).map(it => {
    const item = it?.item
    const { uri, sourceId, root, targetId, business, location, oid } = replyNoticeCoordinates(item)
    const mid = realId(it?.user?.mid_str) || realId(it?.user?.mid)
    const t = Number(kind === 'reply' ? it?.reply_time ?? 0 : it?.at_time ?? 0)
    const source = String(item?.source_content ?? '')
    return {
      kind, id: realId(it?.id_str) || realId(it?.id), t, who: String(it?.user?.nickname ?? '?'), mid,
      title:String(item?.title ?? ''), source, target:String(item?.target_reply_content ?? ''), business, oid,
      root,
      parent: sourceId, // 出站时引用这条来信
      targetId,        // 来信引用的上文
      isComment: kind === 'reply' || item?.type === 'reply' || (!!sourceId && location?.reply === sourceId),
      uri,
    }
  })
  return { items, next, lastView: Number(j.data.last_view_at ?? 0) }
}

export async function pullFeed(kind, { headers, pages = 1 }) {
  const items = []
  const cursors = new Set()
  const ids = new Set()
  let cursor = null
  let lastView = 0
  for (let p = 0; p < pages; p += 1) {
    const page = await pullFeedPage(kind, { headers, cursor })
    if (p === 0) lastView = page.lastView
    for (const item of page.items) {
      if (item.id && ids.has(item.id)) continue
      if (item.id) ids.add(item.id)
      items.push(item)
    }
    cursor = page.next
    const key = JSON.stringify(cursor)
    if (!cursor || !page.items.length || cursors.has(key)) break
    cursors.add(key)
  }
  return { items, lastView }
}

function replyCoordinates(item) {
  if (![1, 11, 17].includes(item.business) || !realId(item.oid) || !realId(item.parent)) return null
  const root = item.root === '0' ? item.parent : realId(item.root)
  return root ? { type:item.business, oid:item.oid, root, parent:item.parent } : null
}

function replySelector(item, coordinates, location) {
  if (location?.reply && location.reply !== coordinates.parent) return {}
  if (coordinates.type === 1) {
    if (item.uri && !location?.video) return {}
    if (location?.video?.startsWith('BV')) return { bvid:location.video }
    if (location?.video && location.video.slice(2) !== coordinates.oid) return {}
    return /^[1-9]\d{0,21}$/u.test(coordinates.oid)
      ? { referer:`https://www.bilibili.com/video/av${coordinates.oid}/` } : {}
  }
  if (!location?.dynamic || (coordinates.type === 17 && location.dynamic !== coordinates.oid)) return {}
  return { referer:`https://www.bilibili.com/opus/${location.dynamic}` }
}

const apiId = (row, key) => exactId(row?.[`${key}_str`]) || exactId(row?.[key])
const line = (value) => typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : ''
const rootRow = row => ['root', 'parent'].every(field =>
  (row[field] == null && row[`${field}_str`] == null) || apiId(row, field) === '0')

async function readReplyThread(coordinates, sender, target, readPage, maxPages = 6) {
  const { type, oid, root, parent: sourceId } = coordinates
  const byId = new Map()
  for (let pn = 1; pn <= maxPages; pn += 1) {
    const u = `https://api.bilibili.com/x/v2/reply/reply?type=${type}&oid=${oid}&root=${root}&ps=20&pn=${pn}`
    const j = await readPage(u)
    if (j?.code !== 0) break
    const threadRoot = j.data?.root
    if (apiId(threadRoot, 'rpid') === root) byId.set(root, threadRoot)
    const page = Array.isArray(j.data?.replies) ? j.data.replies : []
    for (const row of page) {
      const id = realId(apiId(row, 'rpid'))
      if (id && id !== root) byId.set(id, row)
    }
    const anchor = byId.get(sourceId)
    const replyTo = apiId(anchor, 'parent')
    if (anchor && (sourceId === root || byId.has(replyTo))) break
    if (page.length < 20) break
  }
  const anchor = byId.get(sourceId)
  if (!anchor) return null
  const replyTo = realId(apiId(anchor, 'parent'))
  const nested = sourceId !== root
  if (!matchesCommentSubject(coordinates, anchor) || commentAuthor(anchor) !== sender ||
      (nested ? apiId(anchor, 'root') !== root || !replyTo || replyTo === sourceId || (target && target !== replyTo) : !rootRow(anchor))) {
    return { conflict:true }
  }
  const parent = nested ? byId.get(replyTo) : null
  const previous = verifiedCommentAtReply(coordinates, parent, anchor) &&
    (replyTo === root ? rootRow(parent) : apiId(parent, 'root') === root) ? parent : null
  const text = line(anchor.content?.message)
  const correction = biliSelfCorrectionContext(coordinates, anchor, previous)
  const targetText = line(correction?.text ?? previous?.content?.message)
  const candidateRoot = nested && replyTo !== root ? byId.get(root) : null
  const threadRoot = verifiedCommentAtReply(coordinates, candidateRoot, anchor) && rootRow(candidateRoot) ? candidateRoot : null
  const pictures = {
    source:verifiedCommentPictureCount(coordinates,anchor,anchor),
    parent:previous !== anchor ? verifiedCommentPictureCount(coordinates,previous,anchor) : 0,
    root:verifiedCommentPictureCount(coordinates,threadRoot,anchor),
  }
  return {
    text,
    ctime:Number(anchor.ctime ?? 0),
    targetId:replyTo,
    targetCtime:Number(previous?.ctime ?? 0),
    targetText,
    verifiedParent:Boolean(previous),
    conflictingParent:Boolean(parent && !previous),
    ...(correction ? { selfCorrection:true } : {}),
    ...(correction?.withdrawnScope ? { withdrawnScope:correction.withdrawnScope } : {}),
    rootText:line(threadRoot?.content?.message),
    ...(Object.values(pictures).some(Boolean) ? { pictures } : {}),
  }
}

function subtitleHint(item, coordinates, location, body, context) {
  if (coordinates?.type !== 1 || !location?.video || !(coordinates.bvid || coordinates.referer)) return ''
  const subject = { verified: true, type: 1, oid: coordinates.oid }
  const selection = chooseBiliSubtitleLookup({
    reply: { ...subject, id:coordinates.parent, parentId:context?.targetId, createdAt:context?.ctime || item.t, text:body },
    parent: context?.targetId ? { ...subject, id:context.targetId, createdAt:context.targetCtime, text:context.targetText } : null,
  })
  if (selection.status !== 'lookup') return ''
  const address = `subtitles --aid ${selection.oid}`
  const time = selection.at == null ? '' : ` --at ${selection.at / 1000}`
  const quote = selection.quote ? '，用 --quote 把已知引文作为单个参数传入' : ''
  return `可用当前视频做定点查证：${address}${time}${quote}。多分 P 先确认分 P 再给 --part；没有可靠位置时只回答已核实的部分。`
}

// 摘要与守望共用。字段齐全时直接用收件箱；回查只取能对上来信与线程的原话。
export function createIncomingReplyReader({ headers, raw = false, maxLookups = 20, offerSubtitleLookup = false } = {}) {
  let lookups = 0
  let checkedCompleteCorrection = false
  const limit = Number.isFinite(maxLookups) ? Math.min(20, Math.max(0, Math.trunc(maxLookups))) : 20
  const pages = new Map()
  let signal
  function readPage(url) {
    if (!pages.has(url)) {
      signal ??= AbortSignal.timeout(8000)
      if (signal.aborted) return null
      pages.set(url, fetchWithTimeout(url, { headers, signal, redirect:'error' }, 2500)
        .then(res => res.ok === false ? null : readCommentJson(res)).catch(() => null))
    }
    return pages.get(url)
  }
  return async (item) => {
    const base = item.kind === 'reply' || item.isComment === true ? replyCoordinates(item) : null
    const location = noticeLocation(item.uri)
    const coordinates = base ? { ...base, ...replySelector(item, base, location) } : null
    const text = line(item.source)
    const nested = coordinates && coordinates.root !== coordinates.parent
    const quote = nested && item.targetId && item.targetId !== item.parent ? line(item.target) : ''
    const canRead = !raw && coordinates && item.mid && limit > 0
    const missingText = !text || (nested && !quote)
    const shouldRead = canRead && lookups < limit && missingText
    const checkCorrection = canRead && nested && text && quote && !checkedCompleteCorrection && hasExplicitSelfCorrection(text)
    let context = null
    if (shouldRead) {
      lookups += 1
      context = await readReplyThread(coordinates, item.mid, item.targetId, readPage)
    } else if (checkCorrection) {
      checkedCompleteCorrection = true
      context = await readReplyThread(coordinates, item.mid, item.targetId, readPage, 1)
    }
    if (context?.conflict) return { text:'', hint:'', ctime:item.t, coordinates:null }
    const body = context?.text || text
    const lookup = offerSubtitleLookup && !raw ? subtitleHint(item, coordinates, location, body, context) : ''
    const sourceHint = offerSubtitleLookup && !raw && !lookup && coordinates?.type === 1 &&
      (coordinates.bvid || coordinates.referer) ? unresolvedBiliSourceHint(body) : ''
    const targetText = context?.verifiedParent ? context.targetText : context?.conflictingParent ? '' : quote
    return {
      text:body,
      hint:raw || item.kind !== 'reply' ? (!body ? line(item.title) : '') : '',
      ctime:context?.ctime || item.t,
      targetText,
      targetOrigin:context?.verifiedParent ? '楼层核实' : '收件箱引用',
      rootText:context?.rootText || '',
      ...(!raw && nested && !targetText && !context?.verifiedParent ? { parentUnavailable:true } : {}),
      coordinates:body ? coordinates : null,
      ...(context?.selfCorrection ? { selfCorrection:true } : {}),
      ...(context?.withdrawnScope ? { withdrawnScope:context.withdrawnScope } : {}),
      ...(context?.pictures ? { pictures:context.pictures,
        pictureCoordinates:{ type:coordinates.type, oid:coordinates.oid, root:coordinates.root, rpid:coordinates.parent } } : {}),
      ...(lookup ? { subtitleLookup:lookup } : {}),
      ...(sourceHint ? { sourceHint } : {}),
    }
  }
}

const excerpt = (text, length) => text.length > length ? text.slice(0, length) + '…' : text

export function formatIncomingReply(reply, bodyLimit = 80) {
  const lines = [reply.text ? `来信原话：${excerpt(reply.text, bodyLimit)}`
    : reply.hint ? `收件箱提示（未核实正文）：${excerpt(reply.hint, 80)}` : '未取得来信正文，需查看原楼。']
  if (reply.withdrawnScope) {
    const scope = /^(?:出处|作者)$/u.test(reply.withdrawnScope) ? `有关${reply.withdrawnScope}的说法` : `${reply.withdrawnScope}的归属`
    lines.push(`同一人已撤回${scope}（楼层核实）`)
    if (reply.targetText) lines.push(`同一人的其他上文：${excerpt(reply.targetText, 160)}`)
  } else if (reply.targetText) {
    const label = reply.selfCorrection ? '同一人正在更正上文（楼层核实，以下是旧说法）' : `对方在回（${reply.targetOrigin}）`
    lines.push(`${label}：${excerpt(reply.targetText, 160)}`)
  } else if (reply.parentUnavailable) {
    lines.push('未核实直接父评。')
  }
  if (reply.rootText) lines.push(`所在主楼（楼层核实）：${excerpt(reply.rootText, 160)}`)
  lines.push(...formatCommentPictureNotice(reply.pictures,reply.pictureCoordinates))
  if (reply.coordinates) {
    const { type, oid, root, parent, bvid, referer } = reply.coordinates
    const selector = bvid ? ` bvid=${bvid}` : referer ? ` referer=${referer}` : '（缺发言页面，需查原帖）'
    lines.push(`回复坐标：type=${type} oid=${oid} root=${root} parent=${parent}${selector}`)
  }
  if (reply.subtitleLookup) lines.push(reply.subtitleLookup)
  else if (reply.sourceHint) lines.push(reply.sourceHint)
  return lines
}
