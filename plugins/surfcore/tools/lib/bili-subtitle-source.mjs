import { createHash } from 'node:crypto'

const apiBase = 'https://api.bilibili.com'
const userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const appOrigin = 'https://www.bilibili.com/'
const wbiTable = [46,47,18,2,53,8,23,32,15,50,10,31,58,3,45,35,27,43,5,49,33,9,42,19,29,28,14,39,12,38,41,13,37,48,7,16,24,55,40,61,26,17,0,1,60,51,30,4,22,25,54,21,56,59,6,63,57,62,11,36,20,34,44,52]
const bvPattern = /^BV[A-Za-z0-9]{10}$/u
const languagePattern = /^[a-z]{2,8}(?:-[a-z0-9]{2,8}){0,3}$/iu
const subtitleLimit = 16 * 1024 * 1024

function exactId(value) {
  if (typeof value !== 'string' && !Number.isSafeInteger(value)) return ''
  const id = String(value)
  return /^[1-9]\d{0,21}$/u.test(id) ? id : ''
}

function findVideo(data, { bvid, aid, part, strict }) {
  const officialBvid = data?.bvid
  const officialAid = exactId(data?.aid)
  if (typeof officialBvid !== 'string' || !bvPattern.test(officialBvid) || !officialAid ||
      (bvid && bvid !== officialBvid) || (aid && aid !== officialAid)) return { status: 'video-mismatch' }
  const pages = Array.isArray(data.pages) ? data.pages : []
  if (strict && part === undefined && (pages.length > 1 || Number(data.videos) > 1)) return { status: 'part-required' }
  const pageNumber = part ?? 1
  const matching = pages.filter(page => page?.page === pageNumber)
  if ((strict || part !== undefined) && (!pages.length || matching.length !== 1 ||
      (strict && Number(data.videos) > pages.length))) return { status: 'part-unavailable' }
  const selected = matching[0]
  const cid = exactId((strict || part !== undefined) ? selected?.cid : data.cid ?? selected?.cid)
  const fullVideoDefault = !strict && part === undefined
  const duration = Number(fullVideoDefault ? data.duration ?? selected?.duration
    : selected?.duration ?? (pages.length === 1 ? data.duration : NaN))
  if (!cid || !Number.isFinite(duration) || duration <= 0) return { status: 'part-unavailable' }
  return { status: 'ok', video: { bvid: officialBvid, aid: officialAid, cid, page: pageNumber, duration,
    title: typeof data.title === 'string' ? data.title : '', owner: typeof data.owner?.name === 'string' ? data.owner.name : '' } }
}

function wbiQuery(params, images) {
  const stem = url => typeof url === 'string' ? /\/([a-f0-9]{32})\.[a-z]+$/iu.exec(url)?.[1] : undefined
  const image = stem(images?.img_url)
  const sub = stem(images?.sub_url)
  if (!image || !sub) return null
  const raw = image + sub
  const mixin = wbiTable.map(index => raw[index]).join('').slice(0, 32)
  const query = new URLSearchParams({ ...params, wts: String(Math.round(Date.now() / 1000)) })
  query.sort()
  query.set('w_rid', createHash('md5').update(query.toString() + mixin).digest('hex'))
  return query
}

function subtitleUrl(value) {
  if (typeof value !== 'string' || !value) return null
  try {
    const url = new URL(value.startsWith('//') ? `https:${value}` : value)
    const allowed = ['hdslb.com', 'bilibili.com', 'bilivideo.com'].some(domain =>
      url.hostname === domain || url.hostname.endsWith(`.${domain}`))
    return url.protocol === 'https:' && !url.username && !url.password && !url.port && !url.hash && allowed ? url : null
  } catch { return null }
}

function getTracks(player) {
  const entries = player?.code === 0 && Array.isArray(player.data?.subtitle?.subtitles) ? player.data.subtitle.subtitles : []
  return entries.filter(entry => typeof entry?.lan === 'string' && languagePattern.test(entry.lan))
}

function safeTrack(row) {
  const language = row.lan
  const automatic = /^ai-/iu.test(language) || row.ai_type === 1
  return { language, source: automatic ? 'automatic' : 'unknown',
    label: typeof row.lan_doc === 'string' ? row.lan_doc.slice(0, 100) : '',
    temporaryAccess: typeof row.subtitle_url === 'string' && row.subtitle_url.includes('auth_key=') }
}

function chooseTrack(entries, language, strict) {
  if (!strict) {
    const pick = entries.find(row => row.lan === (language ?? 'ai-zh')) ?? entries.find(row => row.lan === 'zh-CN')
      ?? entries.find(row => row.lan.startsWith('zh')) ?? entries[0]
    return pick ? { status: 'ok', pick } : { status: 'no-track' }
  }
  const chinese = entries.filter(row => /^zh(?:-|$)/iu.test(row.lan) && safeTrack(row).source !== 'automatic')
  const candidates = language ? entries.filter(row => row.lan.toLowerCase() === language.toLowerCase())
    : chinese.length ? chinese : entries.filter(row => /^ai-zh$/iu.test(row.lan))
  if (candidates.length !== 1) return { status: candidates.length ? 'ambiguous-track' : 'no-track' }
  return { status: 'ok', pick: candidates[0] }
}

function validBody(value, strict) {
  return Array.isArray(value) && value.length > 0 && value.every(row => row &&
    typeof row.content === 'string' && Number.isFinite(row.from) && row.from >= 0 &&
    (!strict && row.to == null || Number.isFinite(row.to) && row.to >= row.from))
}

export async function readBiliSubtitleTrack({ bvid, aid, part, language, strict = true, headers, signal, fetchImpl = fetch } = {}) {
  const aidId = aid === undefined ? '' : exactId(aid)
  if ((bvid !== undefined && (typeof bvid !== 'string' || !bvPattern.test(bvid))) ||
      (aid !== undefined && !aidId) || (!bvid && !aidId) ||
      (part !== undefined && (!Number.isSafeInteger(part) || part < 1)) ||
      (language !== undefined && (typeof language !== 'string' || !languagePattern.test(language)))) return { status: 'invalid-input' }

  const timer = AbortSignal.timeout(18_000)
  const requestSignal = signal ? AbortSignal.any([signal, timer]) : timer
  if (requestSignal.aborted) return { status: 'aborted' }
  let video
  const failed = status => ({ status: requestSignal.aborted ? 'aborted' : status, ...(video ? { video } : {}) })
  try {
    const received = new Headers(headers)
    const readHeaders = { 'user-agent': received.get('user-agent') ?? userAgent,
      referer: bvid ? `${appOrigin}video/${bvid}/` : appOrigin }
    const apiHeaders = { ...readHeaders }
    if (received.has('cookie')) apiHeaders.cookie = received.get('cookie')
    const getJson = async (route, query) => {
      requestSignal.throwIfAborted()
      const url = new URL(route, apiBase)
      if (query) url.search = query.toString()
      const response = await fetchImpl(url, { headers: apiHeaders, credentials: 'omit', redirect: 'error', signal: requestSignal })
      return response.ok === false ? null : response.json()
    }

    const query = new URLSearchParams(bvid ? { bvid } : { aid: aidId })
    const view = await getJson('/x/web-interface/view', query)
    if (view?.code !== 0) return failed('video-unavailable')
    const found = findVideo(view.data, { bvid, aid: aidId, part, strict })
    if (found.status !== 'ok') return failed(found.status)
    video = found.video
    readHeaders.referer = apiHeaders.referer = `${appOrigin}video/${video.bvid}/`

    const nav = await getJson('/x/web-interface/nav')
    const signed = wbiQuery({ bvid: video.bvid, cid: video.cid }, nav?.data?.wbi_img)
    const player = signed ? await getJson('/x/player/wbi/v2', signed) : null
    if (strict && (!signed || player?.code !== 0)) return failed('subtitle-unavailable')
    const echoedCid = player?.data?.cid
    if (strict && echoedCid !== undefined && exactId(echoedCid) !== video.cid) return failed('video-mismatch')

    let entries = getTracks(player)
    let api = 'x/player/wbi/v2'
    if (!entries.length && !strict && part === undefined && !requestSignal.aborted) {
      const fallback = new URLSearchParams({ oid: video.aid, pid: video.aid,
        context_ext: JSON.stringify({ video_type: 1 }), type: '1', cur_production_type: '0',
        preferred_language: 'ai-zh', playlist_switch: '0' })
      const oldPlayer = await getJson('/x/v2/subtitle/web/view', fallback).catch(() => null)
      entries = getTracks(oldPlayer)
      if (entries.length) api = 'x/v2/subtitle/web/view'
    }
    const diagnostics = { api, aiStatus: Number.isSafeInteger(player?.data?.subtitle?.ai_status) ? player.data.subtitle.ai_status : null,
      tracks: entries.map(safeTrack) }
    const { status, pick } = chooseTrack(entries, language, strict)
    if (status !== 'ok') return { ...failed(status), ...diagnostics }

    const url = subtitleUrl(pick.subtitle_url)
    if (!url) return failed('subtitle-unavailable')
    requestSignal.throwIfAborted()
    const response = await fetchImpl(url, { headers: readHeaders, credentials: 'omit', redirect: 'error', signal: requestSignal })
    if (response.ok === false || Number(response.headers?.get?.('content-length')) > subtitleLimit) return failed('subtitle-unavailable')
    const rawText = await response.text()
    if (rawText.length > subtitleLimit) return failed('subtitle-unavailable')
    const body = JSON.parse(rawText)?.body
    if (!validBody(body, strict)) return failed('subtitle-unavailable')
    if (requestSignal.aborted) return failed('aborted')
    return { status: 'ok', video, track: safeTrack(pick), rawText, body, ...diagnostics }
  } catch {
    return failed(video ? 'subtitle-unavailable' : 'video-unavailable')
  }
}
