import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { hasBiliFrameOutput } from './bili-experience.mjs'

function sceneTimes(ffmpeg, file, threshold) {
  try {
    const out = execFileSync(ffmpeg, ['-hide_banner', '-i', file, '-vf',
      `select='gt(scene,${threshold})',metadata=print:file=-`, '-an', '-f', 'null', '-'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024 })
    const times = [...out.matchAll(/pts_time:([0-9.]+)/g)].map(match => Number(match[1]))
    return [...new Set(times)].filter(time => time > 0.2)
  } catch { return [] }
}

function chooseFrames({ ffmpeg, mp4, count, duration, from, to, uniform }) {
  const end = to || duration
  const interval = (end - from) / count
  const times = Array.from({ length: count }, (_, index) => from + (index + 0.5) * interval)
  const evenly = `等间隔（每 ${interval.toFixed(1)} 秒一帧）`
  if (from > 0 || end < duration) return { times, method: `${from}–${end} 秒内${evenly}`, windowed: true }
  if (uniform) return { times, method: evenly }

  // The original whole-video path keeps uniform coverage while snapping close to scene cuts.
  let cuts = [], threshold = 0.3
  for (const value of [0.3, 0.15, 0.08]) {
    threshold = value
    cuts = sceneTimes(ffmpeg, mp4, value)
    if (cuts.length >= count) break
  }
  if (!cuts.length) return { times, method: evenly }
  let snapped = 0
  const selected = times.map(time => {
    const nearby = cuts.filter(cut => Math.abs(cut - time) <= interval / 2)
    if (!nearby.length) return time
    snapped += 1
    return nearby.reduce((prior, cut) => Math.abs(cut - time) < Math.abs(prior - time) ? cut : prior)
  })
  return { times: selected, method: `等间隔骨架 + 画面变化点（阈值 ${threshold}，${snapped}/${count} 帧）` }
}

function displayTime(seconds, precise) {
  const minutes = String(Math.floor(seconds / 60)).padStart(2, '0')
  const whole = String(Math.floor(seconds % 60)).padStart(2, '0')
  return `${minutes}:${whole}${precise ? `.${String(Math.floor(seconds * 100) % 100).padStart(2, '0')}` : ''}`
}

/** Render both views from the same, already downloaded source. */
export function renderBiliFrameSheet({ ffmpeg, mp4, cols, rows, duration, from = 0, to = 0, uniform = false, line = console.log }) {
  const count = cols * rows
  const end = to || duration
  if (!Number.isFinite(duration) || !Number.isFinite(from) || !Number.isFinite(end) || from < 0 || end <= from || end > duration ||
      !Number.isSafeInteger(cols) || cols < 1 || !Number.isSafeInteger(rows) || rows < 1) throw Error('取帧范围无效')
  const { times, method, windowed } = chooseFrames({ ffmpeg, mp4, count, duration, from, to, uniform })
  const base = mp4.slice(0, -path.extname(mp4).length)
  const sheet = `${base}-${cols}x${rows}.jpg`
  const strip = `${base}-subs.jpg`
  const temporary = fs.mkdtempSync(path.join(path.dirname(mp4), '.frames-'))
  const single = times.map((_, index) => path.join(temporary, `f${String(index).padStart(2, '0')}.jpg`))
  const pattern = path.join(temporary, 'f%02d.jpg')
  const draw = args => execFileSync(ffmpeg, ['-y', '-loglevel', 'error', ...args], { stdio: 'inherit' })
  line(`取帧方式: ${method}`)
  line(`时间点  : ${times.map((time, index) => `${index + 1}=${displayTime(time, windowed)}`).join('  ')}`)
  let subs = ''
  try {
    times.forEach((time, index) => draw(['-ss', windowed ? String(time) : time.toFixed(2), '-i', mp4,
      '-frames:v', '1', single[index]]))
    draw(['-i', pattern, '-vf', `scale=480:-1,tile=${cols}x${rows}`, '-frames:v', '1', sheet])
    if (!hasBiliFrameOutput(sheet)) throw Error('九宫格没生成')
    line(`\nSHEET: ${sheet}`)
    try {
      draw(['-i', pattern, '-vf', `crop=iw:ih*0.17:0:ih*0.83,scale=1280:-1,tile=1x${count}`, '-frames:v', '1', strip])
      if (hasBiliFrameOutput(strip)) {
        subs = strip
        line(`SUBS:  ${subs}\n（同一批帧的底部字幕带，竖排 ${count} 条）`)
      }
    } catch { line('（字幕条版生成失败，忽略——不影响 SHEET）') }
  } finally {
    for (const file of single) fs.rmSync(file, { force: true })
    fs.rmdirSync(temporary)
  }
  return { sheet, subs }
}
