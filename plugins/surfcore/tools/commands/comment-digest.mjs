// comment-digest.mjs —— "今天谁找过人家"：给主人的日终汇报（只读，一句都不回）
//
// 用途：她过完一天（或主人睡前）时跑一遍，把结果推给主人看 ——
//   回复陌生人要过闸门/要主人点头，**她自己不回**，只负责"让主人知道"。
//
// 数据源（都不需要维护线程清单）：
//   · /x/msgfeed/reply  「回复我的」
//   · /x/msgfeed/at     「@我的」
// 以收件箱正文和引用为起点，缺字段时按来信编号回读同一楼层。
//
// 用法:
//   node bili.mjs comment-digest [--hours 24] [--pages 2] [--only-unread] [--max-resolve 20] [--raw]
//     --raw          只读收件箱字段，缺正文时可展示未核实的提示
import { accountBili } from '../lib/state-paths.mjs'
import fs from 'node:fs'
import { createIncomingReplyReader, formatIncomingReply, makeHeaders, pullFeed } from '../lib/msgfeed.mjs'

const args = process.argv.slice(2)
const get = (k, d) => {
  const i = args.indexOf('--' + k)
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : d
}
const HOURS = Number(get('hours', '24'))
const PAGES = Math.max(1, Number(get('pages', '2')))
const MAX_RESOLVE = Number(get('max-resolve', '20'))
const ONLY_UNREAD = args.includes('--only-unread')
const RAW = args.includes('--raw')

const cred = JSON.parse(fs.readFileSync(accountBili('credentials.json'), 'utf8'))
const H = makeHeaders(cred)
const hhmm = (t) => (t ? new Date(t * 1000).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '时间未知')

const now = Math.floor(Date.now() / 1000)
const since = now - HOURS * 3600
const reply = await pullFeed('reply', { headers: H, pages: PAGES }).catch((e) => ({ items: [], err: e.message, lastView: 0 }))
const at = await pullFeed('at', { headers: H, pages: PAGES }).catch((e) => ({ items: [], err: e.message, lastView: 0 }))
if (reply.err) console.log(`（回复收件箱读不到：${reply.err}）`)
if (at.err) console.log(`（@收件箱读不到：${at.err}）`)

const all = [reply, at].flatMap(({ items, lastView }) => items.filter(({ t }) => {
  const withinHours = t === 0 || t >= since
  const unread = !ONLY_UNREAD || !lastView || t >= lastView
  return withinHours && unread
}))
all.sort((a, b) => a.t - b.t)

const replies = all.filter((x) => x.kind === 'reply')
const ats = all.filter((x) => x.kind === 'at')
console.log(`【B 站 · 谁找过人家】最近 ${HOURS} 小时`)
console.log(`共 ${all.length} 条 —— 回复 ${replies.length} · @ ${ats.length}${ONLY_UNREAD ? '（只看未读）' : ''}${RAW ? '（未核实正文）' : ''}`)
if (!all.length) { console.log('\n安静得很，没人找。'); process.exit(0) }

const readIncomingReply = createIncomingReplyReader({ headers: H, raw: RAW, maxLookups: MAX_RESOLVE })

console.log('')
for (const x of all) {
  const tag = x.kind === 'reply' ? '回复' : '@ '
  const real = await readIncomingReply(x)
  console.log(`· ${hhmm(real.ctime || x.t)} [${tag}] ${x.who}`)
  for (const line of formatIncomingReply(real)) console.log(`    ${line}`)
  if (x.uri) console.log(`    位置：${x.uri}`)
}

const byWho = new Map()
for (const x of all) byWho.set(x.who, (byWho.get(x.who) ?? 0) + 1)
const multi = [...byWho.entries()].filter(([, n]) => n > 1)
if (multi.length) console.log(`\n话最多的：` + multi.map(([w, n]) => `${w}（${n} 条）`).join(' · '))
console.log(`\n⚠️ 这是"别人找我们"，回不回由主人定（回复要过 quota 闸门；陌生人不在白名单）。`)
