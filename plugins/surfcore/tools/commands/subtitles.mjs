import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { accountBili } from '../lib/state-paths.mjs'
import { readBiliSubtitleTrack } from '../lib/bili-subtitle-source.mjs'
import { isBiliSubtitleSelector, locateBiliSubtitle, parseBiliSubtitleTime } from '../lib/bili-subtitle-lookup.mjs'

const usage = [
  '用法：node bili.mjs subtitles <BV> [--part N] [--lan ai-zh] [--out 目录] [--print 12]',
  '定点查证：node bili.mjs subtitles <BV 或 --aid 视频稿件号> [--part N] [--lan ai-zh] [--quote 原话] [--at m:ss]',
  '定点查证至少提供 --quote 或 --at，输出短 JSON。全文导出保留原来的三个文件。',
].join('\n')

const formatTime = seconds => `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`
const isLookup = process.argv.slice(2).some(arg => /^(?:--quote|--at)(?:=|$)/u.test(arg))
const printLookup = payload => console.log(JSON.stringify(payload))

function invalid(lookup) {
  if (lookup) printLookup({ status: 'invalid-input' })
  else console.error(usage)
  process.exitCode = 2
}

function readArguments(argv) {
  try {
    return parseArgs({ args: argv, allowPositionals: true, options: {
      part: { type: 'string' }, lan: { type: 'string' }, out: { type: 'string' }, print: { type: 'string' },
      quote: { type: 'string' }, at: { type: 'string' }, aid: { type: 'string' }, help: { type: 'boolean' },
    } })
  } catch { return null }
}

function legacyReport(result, options) {
  if (result.video) {
    const { title, owner, duration, aid, cid } = result.video
    console.log(`标题: ${title}`)
    console.log(`UP: ${owner}   时长: ${duration}s   aid=${aid} cid=${cid}`)
  }
  if (result.tracks) {
    const { api, aiStatus, tracks } = result
    console.log(`字幕来源: ${api}   轨道数=${tracks.length}   ai_status=${aiStatus ?? '-'}（0=无AI字幕 1=有 2=生成中）`)
    for (const track of tracks) {
      console.log(`   ${track.language.padEnd(6)} ${track.label.padEnd(10)} auth_key=${track.temporaryAccess ? '有' : '无(会403)'}`)
    }
  }
  if (result.status === 'no-track') {
    console.log('\n没有可用字幕轨道——这视频大概率只把字幕烧进了画面（那种要走 watch-video + SUBS）')
    return
  }
  if (result.status !== 'ok') {
    console.error(`字幕未取得：${result.status}`)
    process.exitCode = result.status === 'invalid-input' ? 2 : result.video ? 4 : 3
    return
  }
  const { video, track, rawText, body } = result
  console.log(`选定: ${track.language} (${track.label})`)
  console.log(`字幕行数: ${body.length}   覆盖 ${formatTime(body[0].from)} → ${formatTime(body.at(-1).to ?? body.at(-1).from)}`)

  const outDir = options.out ?? path.join(process.env.USERPROFILE || process.env.HOME || '/', '.dsh', 'shots', 'subs')
  const part = options.part === undefined ? '' : `-p${video.page}`
  fs.mkdirSync(outDir, { recursive: true })
  const base = path.join(outDir, `${video.bvid}${part}-${track.language}`)
  fs.writeFileSync(`${base}.json`, rawText)
  const timeText = row => `[${formatTime(row.from)}] ${row.content}`
  fs.writeFileSync(`${base}.txt`, `${video.title}\n${video.owner}  ${video.bvid}  ${video.duration}s\n\n` + body.map(timeText).join('\n'))
  fs.writeFileSync(`${base}-plain.txt`, body.map(row => row.content).join('\n'))
  console.log(`\nJSON : ${base}.json（原始）`)
  console.log(`TXT  : ${base}.txt（带 [mm:ss] 时间戳，适合复述成时间线）`)
  console.log(`PLAIN: ${base}-plain.txt（纯文本，适合直接喂模型）`)
  const n = Number(options.print ?? 12)
  console.log(`\n--- 前 ${n} 行 ---`)
  for (const row of body.slice(0, n)) console.log(timeText(row))
}

function reportLookup(result, criteria) {
  if (result.status !== 'ok') return printLookup({ status: result.status })
  const { bvid, aid, cid, page, duration } = result.video
  const located = locateBiliSubtitle(result.body, { ...criteria, duration })
  if (located.status !== 'matched') return printLookup({ status: located.status })
  const credentialInText = /(?:[?&](?:auth_key|w_rid|token|signature)=|(?:SESSDATA|bili_jct|api_key)\s*[:=])/iu
  if (located.lines.some(line => credentialInText.test(line.text))) return printLookup({ status: 'subtitle-unavailable' })
  const { language, source } = result.track
  const link = new URL(`https://www.bilibili.com/video/${bvid}/`)
  link.searchParams.set('p', String(page))
  link.searchParams.set('t', String(Math.floor(located.range.from)))
  return printLookup({ status: located.status, video: { bvid, aid, cid, page, url: link.href },
    track: { language, source }, lines: located.lines, range: located.range, matchedBy: located.matchedBy })
}

async function main() {
  const parsed = readArguments(process.argv.slice(2))
  if (!parsed) return invalid(isLookup)
  const { values: options, positionals: [bvid, ...extra] } = parsed
  if (options.help) { console.log(usage); return }
  const aid = options.aid
  const part = options.part === undefined ? undefined : Number(options.part)
  const at = options.at === undefined ? null : parseBiliSubtitleTime(options.at)
  const quote = options.quote?.trim()
  const video = isLookup && aid !== undefined ? !bvid && /^[1-9]\d{0,21}$/u.test(aid) :
    aid === undefined && /^BV[A-Za-z0-9]{10}$/u.test(bvid ?? '')
  if (!video || extra.length ||
      (part !== undefined && (!/^[1-9]\d*$/u.test(options.part) || !Number.isSafeInteger(part))) ||
      (options.at !== undefined && !Number.isSafeInteger(at)) ||
      (isLookup && (options.out !== undefined || options.print !== undefined || !isBiliSubtitleSelector({ quote, at })))) return invalid(isLookup)

  let cred
  try {
    cred = JSON.parse(fs.readFileSync(accountBili('credentials.json'), 'utf8'))
    if (!cred || typeof cred.sessdata !== 'string' || !cred.sessdata) throw new Error('missing credentials')
  }
  catch {
    if (isLookup) printLookup({ status: 'credentials-unavailable' })
    else console.error('B 站字幕凭据不可读')
    process.exitCode = isLookup ? 0 : 3
    return
  }
  const headers = { cookie: `SESSDATA=${cred.sessdata}; bili_jct=${cred.bili_jct ?? ''}; buvid3=${cred.buvid3 ?? ''}` }
  const result = await readBiliSubtitleTrack({ bvid, aid, part, language: options.lan, strict: isLookup, headers })
  if (isLookup) reportLookup(result, { quote, at })
  else legacyReport(result, options)
}

await main()
