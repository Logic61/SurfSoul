import { setTimeout as delay } from 'node:timers/promises'
import { fetchWithTimeout } from './http-timeout.mjs'
import { commentPictureUrls } from './bili-comment-picture.mjs'

export const biliUserAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

export function noticeLocation(value) {
  try {
    const uri = new URL(value)
    if (uri.protocol !== 'https:' || uri.username || uri.password || uri.port) return null
    const host = uri.hostname
    const web = host === 'www.bilibili.com' || host === 'bilibili.com'
    const video = web && /^\/video\/(BV[A-Za-z0-9]{10}|av[1-9]\d{0,21})\/?$/u.exec(uri.pathname)?.[1]
    const dynamic = host === 't.bilibili.com' ? /^\/([1-9]\d{5,21})\/?$/u.exec(uri.pathname)?.[1]
      : web && /^\/opus\/([1-9]\d{5,21})\/?$/u.exec(uri.pathname)?.[1]
    if (!video && !dynamic) return null
    const reply = uri.hash.startsWith('#reply') ? uri.hash.slice(6) : ''
    if (uri.hash.startsWith('#reply') && !/^[1-9]\d{0,21}$/u.test(reply)) return null
    return { video, dynamic, reply }
  } catch { return null }
}

export function exactId(value) {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return ''
  if (typeof value !== 'string' && typeof value !== 'number') return ''
  return /^\d{1,22}$/.test(String(value)) ? String(value) : ''
}

export function realId(value) {
  const id = exactId(value)
  return id === '0' ? '' : id
}

export function hasExplicitSelfCorrection(text) {
  const unquoted = String(text ?? '').replace(/“[^”]*”|「[^」]*」|『[^』]*』|‘[^’]*’|"[^"\r\n]*"/gu, ' ')
  const corrections = unquoted.matchAll(/我(?:刚才|刚刚|之前|前面|先前|当时|上一条|上条)?(?:确实|真的|的确)?(?:看|说|记|写|认|弄|搞|理解)错了(?!\s*[吗么吧？?])/gu)
  for (const match of corrections) {
    const prefix = unquoted.slice(Math.max(0, match.index - 16), match.index)
    if (!/(?:让我说|要我说|当我说|如果|要是|假如|你以为|你想让我|你说|没说)/u.test(prefix)) return true
  }
  return false
}

const commentField = (row, key) => realId(row?.[key + '_str']) || realId(row?.[key])
export const commentAuthor = row => commentField(row,'mid') || commentField(row?.member,'mid')

export function matchesCommentSubject({ type, oid }, row) {
  return row && ((row.oid == null && row.oid_str == null) || commentField(row,'oid') === oid) &&
    (row.type == null || Number(row.type) === type)
}

export function verifiedCommentAtReply(subject, row, incoming) {
  return Boolean(matchesCommentSubject(subject,incoming) && matchesCommentSubject(subject,row) &&
    Number.isSafeInteger(incoming.ctime) && Number.isSafeInteger(row.ctime) && row.ctime > 0 && row.ctime <= incoming.ctime)
}

export function verifiedCommentPictureCount(subject, row, incoming) {
  return verifiedCommentAtReply(subject,row,incoming) ? commentPictureUrls(row).length : 0
}

export function confirmedBiliSelfCorrection({ type, oid }, incoming, previous) {
  const parentId = commentField(previous,'rpid')
  const incomingId = commentField(incoming,'rpid')
  const sender = commentAuthor(incoming)
  if (!incomingId || !parentId || incomingId === parentId || commentField(incoming,'parent') !== parentId ||
      !sender || commentAuthor(previous) !== sender) return false
  for (const row of [incoming, previous]) {
    if (!matchesCommentSubject({type,oid},row) || !Number.isSafeInteger(row.ctime) || row.ctime <= 0) return false
  }
  const text = incoming.content?.message, oldText = previous.content?.message
  return previous.ctime <= incoming.ctime && typeof oldText === 'string' && oldText.trim() !== '' &&
    typeof text === 'string' && text.trim() !== oldText.trim() && hasExplicitSelfCorrection(text)
}

const numberedAttribution = '第[零一二三四五六七八九十两0-9]+[句段首]'
const attributionScope = `(?:${numberedAttribution}|[这那](?:一)?[句段首]|原文|原句|作者|出处)`
const oldAttribution = new RegExp(`^(?:因为|另外)?\\s*(${attributionScope})\\s*(?:是|出自|来自)\\s*(.+)$`, 'u')
const withdrawnAttribution = new RegExp(
  `^(?:(?:woc|卧槽|抱歉|噢|哦|啊)[\\s，,！!]*)?(${attributionScope})?\\s*不是\\s*([《]?[\\p{L}\\p{N}·]{2,22}[》]?)(?:的)?(?=\\s*(?:[，,。！!；;]|我(?:刚才|刚刚|之前|前面|先前|当时|上一条|上条)?(?:确实|真的|的确)?(?:看|说|记|写|认|弄|搞|理解)错了))`, 'iu',
)
const independentAttribution = new RegExp(`^(?:因为|另外)?\\s*(${numberedAttribution})\\s*(?:是|不是|来自|出自|取自|网上)`, 'u')
const attributionName = text => text.trim().replace(/^《([^》]+)》$/u, '$1')

// Keep unedited source data upstream. This is only the old quote shown with the incoming correction.
export function biliSelfCorrectionContext(subject, incoming, previous) {
  if (!confirmedBiliSelfCorrection(subject, incoming, previous)) return null
  const text = previous.content.message
  const current = incoming.content.message.trim()
  if (/[？?]|\[(?:doge|狗头|滑稽)[^\]]*\]/iu.test(current)) return { text }
  const rejected = withdrawnAttribution.exec(current)
  if (!rejected) return { text }

  const value = attributionName(rejected[2].replace(/的$/u, ''))
  const clauses = text.split(/[，,。！!？?；;\r\n]+/u).map(clause => clause.trim()).filter(Boolean)
  const matches = clauses.flatMap(clause => {
    const match = oldAttribution.exec(clause)
    if (!match || (rejected[1] && rejected[1] !== match[1])) return []
    const attributed = attributionName(match[2].replace(/的(?:诗句?|词句?|作品|原文|歌曲?|歌词|台词|发言|片段)$/u, ''))
    return attributed === value ? [match[1]] : []
  })
  if (matches.length !== 1) return { text }

  // Keep separately numbered statements. Unnumbered asides may depend on the withdrawn attribution.
  const scope = matches[0]
  const context = clauses.filter(clause => {
    const independent = independentAttribution.exec(clause)
    return independent && independent[1] !== scope
  })
  return { text:context.join('，'), withdrawnScope:scope }
}

export function replyNoticeCoordinates(item) {
  const uri = String(item?.uri ?? '')
  const sourceId = realId(item?.source_id_str) || realId(item?.source_id)
  const target = exactId(item?.target_id_str) || exactId(item?.target_id)
  const root = exactId(item?.root_id_str) || exactId(item?.root_id)
  const business = Number(item?.business_id ?? 1)
  const location = noticeLocation(uri)
  // Only type 17 may recover a missing comment OID from its own page anchor.
  const oid = realId(item?.subject_id_str) || realId(item?.subject_id) ||
    (business === 17 && sourceId && location?.reply === sourceId ? location.dynamic || '' : '')
  return { uri, sourceId, root, target, targetId:realId(target), business, location, oid }
}

const imageCommentOids = new Map()
const detailTimeoutMs = 1500
async function ownedImageCommentOid(pageId, self, signal, detailFetch) {
  const budget = new AbortController()
  const requestSignal = signal ? AbortSignal.any([signal, budget.signal]) : budget.signal
  try {
    const oid = await Promise.race([
      (async () => {
        const response = await detailFetch(
          `https://api.bilibili.com/x/polymer/web-dynamic/v1/detail?id=${pageId}&features=itemOpusStyle`,
          { headers:{'user-agent':biliUserAgent, referer:'https://www.bilibili.com/'}, signal:requestSignal, redirect:'error' },
          detailTimeoutMs,
        )
        if (!response.ok) return ''
        const payload = await response.json()
        const item = payload?.data?.item
        if (payload?.code !== 0 || item?.id_str !== pageId || Number(item?.basic?.comment_type) !== 11 ||
            realId(item?.modules?.module_author?.mid) !== self) return ''
        return realId(item.basic?.comment_id_str)
      })(),
      delay(detailTimeoutMs, '', { signal:requestSignal, ref:false }),
    ])
    if (oid && !requestSignal.aborted) {
      const key = self + '/' + pageId
      imageCommentOids.delete(key)
      if (imageCommentOids.size >= 64) imageCommentOids.delete(imageCommentOids.keys().next().value)
      imageCommentOids.set(key, { oid, expires:Date.now() + 5 * 60000 })
      return oid
    }
  } catch { /* Mailbox delivery does not depend on optional feedback. */ }
  finally { budget.abort() }
  return ''
}

export async function observeReplyPage(rawItems, { interaction, self, signal, detailFetch = fetchWithTimeout }) {
  self = realId(self)
  if (!interaction || !self || !Array.isArray(rawItems)) return
  const imageLookups = new Map()
  const postComments = []
  for (const notice of rawItems) {
    if (signal?.aborted) break
    const item = notice?.item
    const { sourceId, business, oid, root, target, targetId, location } = replyNoticeCoordinates(item)
    const sender = realId(notice?.user?.mid_str) || realId(notice?.user?.mid)
    const reply = { id:sourceId, sender, self, at:Number(notice?.reply_time ?? 0) * 1000, text:String(item?.source_content ?? '') }
    if (root !== '0') {
      interaction.replied({ type:business, subject:oid, parent:targetId, quotedTargetText:item?.target_reply_content, ...reply })
      continue
    }
    const pageId = location?.dynamic
    if (target !== '0' || !pageId || !oid || location.reply !== reply.id ||
        (business !== 11 && (business !== 17 || oid !== pageId))) continue
    const comment = { pageId, ...reply }
    if (!interaction.needsPostComment(comment)) continue
    if (business === 17) {
      interaction.recordPostComment(comment)
      continue
    }
    const cached = imageCommentOids.get(self + '/' + pageId)
    if (cached?.expires > Date.now()) {
      if (oid === cached.oid) interaction.recordPostComment(comment)
      continue
    }
    if (!imageLookups.has(pageId) && imageLookups.size < 2) {
      imageLookups.set(pageId, ownedImageCommentOid(pageId, self, signal, detailFetch))
    }
    const lookup = imageLookups.get(pageId)
    if (lookup) postComments.push(lookup.then(verifiedOid => {
      if (!signal?.aborted && oid === verifiedOid) interaction.recordPostComment(comment)
    }))
  }
  await Promise.all(postComments)
}
