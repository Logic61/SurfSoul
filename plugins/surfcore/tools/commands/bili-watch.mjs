// 让 agent 真"看"视频：取直链 → 下载 → ffmpeg 抽帧拼成一张九宫格 → 输出图片路径（再交给 read_image 看）
//
// 用法: node bili-watch.mjs <BV号> [列x行，默认 3x3] [outDir] [--uniform] [--no-history]
//   例: node bili-watch.mjs BV1iLYm6VET3            → 3x3 九宫格
//       node bili-watch.mjs BV1iLYm6VET3 4x4        → 16 格，看得更细
//
// 依赖：ffmpeg（查找顺序见 lib/ffmpeg.mjs：$FFMPEG → PATH → bin/ → ~/.dsh/surfcore/bili/bin → 本机剪映）
import { accountBili } from '../lib/state-paths.mjs'
import fs from 'node:fs'
import path from 'node:path'
import { requireFfmpeg } from '../lib/ffmpeg.mjs'
import { bindWatchHistory } from '../lib/watch-history.mjs'
import { bindBiliExperience } from '../lib/bili-experience.mjs'
import { renderBiliFrameSheet } from '../lib/bili-frame-sheet.mjs'

let FFMPEG
try { FFMPEG = requireFfmpeg() } catch (e) { console.error(String(e.message)); process.exit(2) }
const args = process.argv.slice(2)
const noHistory = args.includes('--no-history')
const uniform = args.includes('--uniform')
const [bvid, grid = '3x3', output] = args.filter(arg => arg !== '--no-history' && arg !== '--uniform')
const outDir = output ?? path.join((process.env.USERPROFILE || process.env.HOME || '/'), '.dsh', 'shots', 'video')
if (!bvid) { console.error('用法: node bili-watch.mjs <BV号> [列x行] [outDir] [--uniform] [--no-history]'); process.exit(2) }
const [cols, rows] = grid.toLowerCase().split('x').map(Number)
if (!cols || !rows) { console.error('格子格式应是 3x3 这样'); process.exit(2) }
const watchHistory = bindWatchHistory()
const rememberFrames = bindBiliExperience(watchHistory.roleKey)

const cred = JSON.parse(fs.readFileSync(accountBili('credentials.json'), 'utf8'))
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const H = { 'user-agent': UA, referer: 'https://www.bilibili.com/', cookie: `SESSDATA=${cred.sessdata}; bili_jct=${cred.bili_jct}; buvid3=${cred.buvid3}` }

const view = await (await fetch(`https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`, { headers: H })).json()
if (view.code !== 0) { console.error(`view 失败 code=${view.code} ${view.message}`); process.exit(3) }
const { cid, title, duration, owner } = { ...view.data, owner: view.data.owner?.name }
console.log(`标题: ${title}`)
console.log(`UP: ${owner}   时长: ${duration}s   cid=${cid}`)

// 画质实测（2026-10-14）：html5 + qn=32 会被压到 360p（返回 quality=16，界面小字全糊）；
// 改 platform=pc + qn=80 可拿到 720p（返回 quality=64），依旧是普通 mp4 直链，不必碰 dash。
const p = await (await fetch(`https://api.bilibili.com/x/player/playurl?bvid=${bvid}&cid=${cid}&qn=80&fnval=1&platform=pc&high_quality=1`, { headers: H })).json()
const url = p.data?.durl?.[0]?.url
if (!url) { console.error(`没拿到直链（code=${p.code}）——有些视频要登录或只有 dash 流`); process.exit(4) }
const QN = { 16: '360P', 32: '480P', 64: '720P', 80: '1080P' }
const qualityText = QN[p.data.quality] ?? String(p.data.quality ?? '?')
console.log(`实际画质: ${qualityText}`)

fs.mkdirSync(outDir, { recursive: true })
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const mp4 = path.join(outDir, `${bvid}-${stamp}.mp4`)

const r = await fetch(url, { headers: { 'user-agent': UA, referer: 'https://www.bilibili.com/', range: 'bytes=0-' } })
if (!r.ok) { console.error(`下载失败 HTTP ${r.status}`); process.exit(5) }
fs.writeFileSync(mp4, Buffer.from(await r.arrayBuffer()))
console.log(`已下载: ${mp4}  (${(fs.statSync(mp4).size / 1024 / 1024).toFixed(2)} MB)`)

let sheet, subs
try {
  ({ sheet, subs } = renderBiliFrameSheet({ ffmpeg: FFMPEG, mp4, cols, rows, duration, uniform }))
} catch (e) {
  console.error('ffmpeg 抽帧失败：' + e.message)
  process.exit(6)
}
console.log(`（原片留着: ${mp4}；换参数重抽不必重新下载。加 --uniform 可强制等间隔）`)
console.log('（提示：这条视频若有官方字幕，先跑 `node bili.mjs subtitles <BV>` 更省也更准——' +
  '抽帧是给"字幕没官方轨、或要看画面/界面"的情况用的）')

// 观看历史：直接调 watch-video 时记一笔；被 debrief 调用时由 debrief 统一记账，避免重复。
if (!noHistory && !process.env.SURFCORE_WATCH_PARENT) {
  const rec = watchHistory.append({
    at: new Date().toISOString(),
    bvid,
    aid: String(view.data.aid ?? ''),
    title,
    up: owner,
    upMid: view.data.owner?.mid ?? '',
    duration,
    tname: view.data.tname ?? '',
    mode: 'frames',
    frames: true,
    source: process.env.SURFCORE_WATCH_SOURCE || 'watch',
    sheet,
    subs,
  })
  if (rec.ok) console.log(`[观看历史] 已记一笔：${bvid}（抽帧）`)
  else if (rec.reason === 'stale-role') console.log('[观看历史] 角色归属已变化或无法确认，跳过本次登记')
}
if (!noHistory && (!view.data.bvid || view.data.bvid === bvid)) {
  rememberFrames({kind:'frames',bvid,text:title})
}
