// Reconstruct what a video is about without watching it.
//   metadata + cover + subtitles (if any) + tags + danmaku
import { accountBili } from '../lib/state-paths.mjs'
import fs from 'node:fs'
import crypto from 'node:crypto'
import { parseArgs } from 'node:util'

const { positionals: [BVID, ...extra], values: { repo } } = parseArgs({
  allowPositionals: true, options: { repo: { type: 'string' } },
})
if (extra.length || !/^BV[A-Za-z0-9]{10}$/u.test(BVID ?? '') ||
    (repo !== undefined && (!/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/u.test(repo) || /\/\.{1,2}$/u.test(repo)))) {
  console.error('用法：node bili.mjs video <BV> [--repo owner/name]')
  process.exit(2)
}
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
// [2026-10-14] 字幕必须带登录 cookie 且走 WBI 签名，否则拿到的 subtitle_url 缺 auth_key → CDN 403
const cred = JSON.parse(fs.readFileSync(accountBili('credentials.json'), 'utf8'))
const cookie = `SESSDATA=${cred.sessdata}; bili_jct=${cred.bili_jct}; buvid3=${cred.buvid3}`
const MIXIN_TAB = [46,47,18,2,53,8,23,32,15,50,10,31,58,3,45,35,27,43,5,49,33,9,42,19,29,28,14,39,12,38,41,13,37,48,7,16,24,55,40,61,26,17,0,1,60,51,30,4,22,25,54,21,56,59,6,63,57,62,11,36,20,34,44,52]
const keyOf = (u) => u.slice(u.lastIndexOf('/') + 1, u.lastIndexOf('.'))
const navForWbi = await (await fetch('https://api.bilibili.com/x/web-interface/nav', { headers: { 'user-agent': UA, cookie } })).json()
const wbiRaw = keyOf(navForWbi.data?.wbi_img?.img_url ?? '') + keyOf(navForWbi.data?.wbi_img?.sub_url ?? '')
const wbiMixin = MIXIN_TAB.map((i) => wbiRaw[i]).join('').slice(0, 32)
function wbiQuery(params) {
  const wts = Math.round(Date.now() / 1000)
  const q = Object.keys({ ...params, wts }).sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(k === 'wts' ? wts : params[k]).replace(/[!'()*]/g, ''))}`).join('&')
  return `${q}&w_rid=${crypto.createHash('md5').update(q + wbiMixin).digest('hex')}`
}
const get = async (url, extra = {}) => {
  const r = await fetch(url, { headers: { 'user-agent': UA, referer: `https://www.bilibili.com/video/${BVID}/`, ...extra } })
  const t = await r.text()
  try { return JSON.parse(t) } catch { return null }
}

const view = await get(`https://api.bilibili.com/x/web-interface/view?bvid=${BVID}`)
if (!view || view.code !== 0) { console.log('view failed', view?.code, view?.message); process.exit(0) }
const d = view.data
const cid = d.pages?.[0]?.cid
console.log('=== 元信息 ===')
console.log(`  ${d.title}`)
console.log(`  UP ${d.owner.name} | ${d.tname} | ${d.duration}s | 发布 ${new Date(d.pubdate * 1000).toLocaleString('zh-CN')}`)
console.log(`  aid=${d.aid} cid=${cid}`)
console.log(`  简介原文:\n${(d.desc ?? '').split('\n').map((l) => '    ' + l).join('\n')}`)
console.log(`  封面: ${d.pic}`)

const tag = await get(`https://api.bilibili.com/x/tag/archive/tags?bvid=${BVID}`)
if (tag?.code === 0) console.log('  标签: ' + tag.data.map((t) => t.tag_name).join(' / '))

console.log('\n=== 字幕（有的话就等于读到了台词） ===')
const player = await get(`https://api.bilibili.com/x/player/wbi/v2?${wbiQuery({ bvid: BVID, cid })}`, { cookie })
const subs = player?.data?.subtitle?.subtitles ?? []
console.log(`  player code=${player?.code} 字幕条数=${subs.length}`)
for (const s of subs) console.log(`    ${s.lan_doc} (${s.lan})`)
if (subs.length) {
  const pick = subs.find((s) => s.lan === 'ai-zh') ?? subs.find((s) => s.lan === 'zh-CN') ?? subs[0]
  let first
  try {
    const raw = pick?.subtitle_url
    const url = new URL(raw.startsWith('//') ? 'https:' + raw : raw)
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port && !url.hash &&
      /(?:^|\.)(?:hdslb\.com|bilibili\.com|bilivideo\.com)$/u.test(url.hostname)) {
      const response = await fetch(url, {
        headers: { 'user-agent': UA, referer: `https://www.bilibili.com/video/${BVID}/` },
        redirect: 'error', signal: AbortSignal.timeout(10000),
      })
      if (response.ok) first = await response.json()
    }
  } catch { /* Keep the metadata available when the temporary track cannot be read. */ }
  const body = first?.body ?? []
  console.log(`  字幕行数=${body.length}（轨道 ${pick.lan}），前 40 行：`)
  for (const line of body.slice(0, 40)) console.log(`    [${line.from.toFixed(1)}s] ${line.content}`)
  if (body.length > 40) console.log(`    …（还有 ${body.length - 40} 行；要全文用 bili.mjs subtitles ${BVID}）`)
} else {
  console.log('  (无官方字幕轨道——这种视频只把字幕烧进画面，要走 bili.mjs watch-video 看 SUBS 图)')
}

console.log('\n=== 弹幕 ===')
const dm = await (async () => {
  const r = await fetch(`https://comment.bilibili.com/${cid}.xml`, { headers: { 'user-agent': UA } })
  if (!r.ok) return null
  const x = await r.text()
  const items = [...x.matchAll(/<d p="[^"]*">([^<]*)<\/d>/g)].map((m) => m[1])
  return items
})()
console.log(dm ? `  弹幕 ${dm.length} 条: ${dm.slice(0, 20).join(' | ')}` : '  没取到弹幕')

if (repo) {
  console.log('\n=== 指定的仓库 ===')
  const meta = await (await fetch(`https://api.github.com/repos/${repo}`, { headers: { 'user-agent': 'dsh-recon' } })).json()
  if (meta.full_name) {
    console.log(`  ${meta.full_name}  ★${meta.stargazers_count}  ${meta.pushed_at?.slice(0, 10)}  license=${meta.license?.spdx_id ?? 'NONE'}`)
    console.log(`  ${meta.description ?? ''}`)
    if (typeof meta.default_branch === 'string' && meta.default_branch) {
      const branch = meta.default_branch.split('/').map(encodeURIComponent).join('/')
      const response = await fetch(`https://raw.githubusercontent.com/${repo}/${branch}/README.md`, { headers: { 'user-agent': 'dsh-recon' } })
      if (response.ok) {
        const lines = (await response.text()).split('\n').filter(line => line.trim())
        console.log('  README 前 25 行非空内容:')
        for (const line of lines.slice(0, 25)) console.log(`    ${line.slice(0, 130)}`)
      }
    }
  } else {
    console.log('  未取得该仓库的公开元信息')
  }
}
