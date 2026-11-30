const maximumTime = 24 * 60 * 60 * 1000
const videoQuestion = /(?:在(?:本片|这个视频|这条视频|片里|视频里)?(?:哪一段|哪一分|哪一秒|哪里出现)|(?:第几|哪一|哪)(?:分(?:钟)?|秒|个时间点)|哪(?:一)?段(?:出现|说到|提到)|几分几秒|(?:求|给|发)(?:个|一下)?时间戳|时间点(?:在哪|是啥|是什么)|(?:这句|那句|这段台词|这段话).{0,10}(?:哪儿说的|哪里说的|哪里出现|什么时候说的)|^(?:请问)?哪一段[啊呢呀?？]*$)/u
const episodeQuestion = /^(?:请问[，, ]*)?(?:这个[ ]*)?(?:是[ ]*)?(?:第几|哪一)[集期][的啊呢呀?？。 ]*$/u
const otherWork = /(?:原视频|原版视频|原投稿|原出处|原作|另一[条部个期]|上[一]?期|别的视频|哪(?:一)?首歌|歌名|背景音乐|配乐|BGM|曲名)/iu
const sourceQuestions = [
  episodeQuestion,
  /^(?:求(?:问|个|一下)?|请问|想问|有没有|能(?:不能)?给(?:个|一下)?)(?:原视频|原版视频|原片|原投稿|原链接|出处|链接|指路|哪(?:一)?[部期集])[吗嘛么啊呢呀的 ]*$/u,
  /^有(?:原视频|原片|原链接|出处|链接|指路)[吗嘛么]$/u,
  /^(?:谁|能不能|能否)(?:给我|帮我)?指(?:个|一下)?路.{0,32}$/u,
  /^[那这](?:[个段句条])?是?哪(?:一)?[部期集][吗嘛么啊呢呀的 ]*$/u,
  /^(?:请问 *)?(?:原视频|原版视频|原片|原投稿|原出处|这个片段|这段台词)(?:是|在|的出处是)?(?:哪(?:[里儿部期集]|一[部期集])|第几[期集]|叫啥|叫什么)[吗嘛么啊呢呀的 ]*$/u,
  /^(?:我|也)?想(?:看|找|知道).{0,95}(?:在哪[里儿]?(?:能|可以)?看(?:到)?|哪[里儿](?:有|能看)(?:到)?)(?:原片|原版|完整的?|全集|这个|这段)?[吗嘛么啊呢呀的 ]*$/u,
]
const timeMention = /(?<![\d:])(?:\d{1,2}:)?\d{1,3}:[0-5]\d(?:\.\d{1,3})?(?![\d:])|(?<!\d)\d{1,3}\s*分\s*\d{1,2}(?:\.\d{1,3})?\s*秒|(?<=[第在从到])\d{1,4}(?:\.\d{1,3})?\s*秒/gu
const quoteMention = /“([^”\n]+)”|「([^」\n]+)」|『([^』\n]+)』|"([^"\n]+)"/gu
const unsafeText = /(?:https?:\/\/\S+|\b(?:auth_key|SESSDATA|bili_jct|api[_-]?key)\s*[:=]|\bsk-[\w-]{16,})/iu
const positiveId = /^[1-9]\d{0,19}$/u

export function unresolvedBiliSourceHint(value) {
  if (typeof value !== 'string' || value.length > 2048) return ''
  const text = value.normalize('NFKC').replace(quoteMention, ' ').replace(/\[[^\]\r\n]{1,24}\]/gu, ' ')
  const asks = text.split(/[，,。！？!?、\r\n]+/u).some(piece => sourceQuestions.some(pattern => pattern.test(piece.trim())))
  return asks ? '出处待核：回复坐标只定位本评论。现有材料尚未定位所问片段，可以给基于原话的搜索词或问一个具体线索。' : ''
}

export function parseBiliSubtitleTime(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null
  const text = String(value).normalize('NFKC').trim()
  let seconds
  if (/^\d+(?:\.\d{1,3})?\s*秒?$/u.test(text)) {
    seconds = Number(text.replace(/秒$/u, '').trim())
  } else {
    const colon = /^(?:(\d{1,2}):)?(\d{1,3}):([0-5]\d(?:\.\d{1,3})?)$/u.exec(text)
    const written = /^(\d{1,3})\s*分\s*([0-5]?\d(?:\.\d{1,3})?)\s*秒$/u.exec(text)
    if (colon && (!colon[1] || Number(colon[2]) < 60)) {
      seconds = Number(colon[1] || 0) * 3600 + Number(colon[2]) * 60 + Number(colon[3])
    } else if (written) {
      seconds = Number(written[1]) * 60 + Number(written[2])
    }
  }
  if (!Number.isFinite(seconds)) return null
  const milliseconds = Math.round(seconds * 1000)
  return milliseconds < maximumTime ? milliseconds : null
}

function compareText(text) {
  return text.normalize('NFKC').toLowerCase().replace(/\s/gu, '')
    .replace(/(?<!\d)[,.]|[,.](?!\d)|[。!?、，；;“”「」『』…]/gu, '')
}

function usableQuote(text) {
  if (typeof text !== 'string' || text.length > 120 || unsafeText.test(text)) return ''
  const normalized = compareText(text)
  const han = normalized.match(/\p{Script=Han}/gu)?.length ?? 0
  return han >= 6 || /[a-z]{4}/u.test(normalized) && normalized.length >= 12 ? normalized : ''
}

function commentText(row) {
  return row?.verified === true && row.type === 1 && positiveId.test(row.id ?? '') && positiveId.test(row.oid ?? '') &&
    Number.isSafeInteger(row.createdAt) && row.createdAt > 0 && typeof row.text === 'string' && row.text.length <= 2048
    ? row.text.normalize('NFKC') : ''
}

export function chooseBiliSubtitleLookup({ reply, parent } = {}) {
  const text = commentText(reply).trim()
  const episode = episodeQuestion.test(text)
  if (!text || (!episode && !videoQuestion.test(text)) || otherWork.test(text) || unsafeText.test(text)) {
    return { status: 'skip', reason: 'not-current-video-location' }
  }
  const target = parent?.id === reply.parentId && parent?.oid === reply.oid && parent?.createdAt < reply.createdAt
    ? commentText(parent) : ''
  const quotes = new Map()
  for (const source of [text, target]) for (const match of source.matchAll(quoteMention)) {
    const original = match.slice(1).find(Boolean)
    const key = usableQuote(original)
    if (key) quotes.set(key, original)
  }
  const at = new Set([...text.matchAll(timeMention)].map(match => parseBiliSubtitleTime(match[0])).filter(value => value !== null))
  // A parent's suggested timestamp may point elsewhere. Reuse it only when
  // it was paired with an explicit quote and that pairing can be checked.
  if (quotes.size === 1 && !at.size && target && !otherWork.test(target) && !unsafeText.test(target)) {
    for (const match of target.matchAll(timeMention)) {
      const time = parseBiliSubtitleTime(match[0])
      if (time !== null) at.add(time)
    }
  }
  if (quotes.size > 1 || at.size > 1) return { status: 'skip', reason: 'ambiguous-anchor' }
  if (!quotes.size && !at.size) return { status: 'skip', reason: 'no-explicit-anchor' }
  return { status: 'lookup', target: episode ? 'episode' : 'timestamp', oid: String(reply.oid), quote: quotes.values().next().value ?? null,
    at: at.values().next().value ?? null }
}

function normalizeLine(row, end) {
  if (!Number.isFinite(row?.from) || !Number.isFinite(row?.to) || typeof row.content !== 'string') return null
  const from = Math.round(row.from * 1000)
  const to = Math.round(row.to * 1000)
  const text = row.content.trim()
  if (from < 0 || to <= from || from >= end || to > end + 1000 || !text || text.length > 240 || unsafeText.test(text)) return null
  return { from, to, text, key: compareText(text) }
}

function displayMatch(lines, matchedBy) {
  const display = lines.map(({ from, to, text }) => ({ from: from / 1000, to: to / 1000, text }))
  return { status: 'matched', matchedBy, range: { from: display[0].from, to: display.at(-1).to }, lines: display }
}

const intersectsTime = (from, to, at) => from < at + 1000 && to > at

export function isBiliSubtitleSelector({ quote = null, at = null } = {}) {
  return (quote != null || at != null) && (quote == null || Boolean(usableQuote(quote))) &&
    (at == null || Number.isSafeInteger(at) && at >= 0 && at < maximumTime)
}

export function locateBiliSubtitle(body, { quote = null, at = null, duration } = {}) {
  if (!isBiliSubtitleSelector({ quote, at })) return { status: 'invalid-selector' }
  const needle = quote == null ? '' : usableQuote(quote)
  const end = Number.isFinite(duration) && duration > 0 ? Math.round(duration * 1000) : maximumTime
  if (at != null && at >= end) return { status: 'no-match' }
  if (!Array.isArray(body) || body.length === 0 || body.length > 12000) return { status: 'no-match' }

  const lines = body.map(row => normalizeLine(row, end))
  const matches = new Map()
  function collect(clip) {
    const { from } = clip[0]
    const { to } = clip.at(-1)
    if (at == null || intersectsTime(from, to, at)) {
      const key = JSON.stringify(clip.map(({ from: start, to: finish, key: text }) => [start, finish, text]))
      matches.set(key, clip.slice())
    }
  }
  for (const [index, line] of lines.entries()) {
    if (!line?.key) continue
    if (!needle) {
      if (line.to - line.from <= 16000) collect([line])
      continue
    }
    const clip = []
    let joined = ''
    for (const next of lines.slice(index, index + 3)) {
      const previous = clip.at(-1)
      if (!next?.key || next.to - line.from > 16000 || (previous &&
        (next.from < previous.from || next.to <= previous.to || next.from - previous.to > 1400))) break
      const beforeAppend = joined.length
      clip.push(next)
      joined += next.key
      const found = joined.indexOf(needle)
      if (found < 0) continue
      // Count the smallest span containing the exact quote. Wider context
      // around the same occurrence does not create a competing timestamp.
      if (found < line.key.length && found + needle.length > beforeAppend) collect(clip)
      break
    }
  }
  if (matches.size !== 1) return { status: matches.size ? 'ambiguous-match' : 'no-match' }
  return displayMatch(matches.values().next().value, needle ? at == null ? 'quote' : 'quote-and-time' : 'time')
}
