// Dump the whole thread under our root comment: who said what, and how it nests.
import { parseArgs } from 'node:util'
import { fetchWithTimeout } from '../lib/http-timeout.mjs'

const args = process.argv.slice(2)
const check = args[0]?.startsWith('--')
const usage = 'thread <aid> <BV> <root> 或 thread --type <1|11|17> --oid <id> --root <id> --rpid <新回执号>'
if (args.includes('--help') || args.includes('-h')) { console.log(usage); process.exit(0) }
const id = (value) => (typeof value === 'string' || Number.isSafeInteger(value)) && /^[1-9]\d{0,21}$/u.test(String(value))
const key = (row, name) => {
  const value = row?.[`${name}_str`] ?? row?.[name]
  return id(value) ? String(value) : ''
}

let [oid, bvid, rootId] = args
let type = '1'
let receipt
if (check) {
  try {
    const { values } = parseArgs({ args, options:{ type:{ type:'string' }, oid:{ type:'string' }, root:{ type:'string' }, rpid:{ type:'string' } } })
    if (!['1', '11', '17'].includes(values.type) || ![values.oid, values.root, values.rpid].every(id)) throw new Error()
    type = values.type
    oid = values.oid
    rootId = values.root
    receipt = values.rpid
    bvid = undefined
  } catch { console.error(usage); process.exit(2) }
}
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const referer = bvid ? `https://www.bilibili.com/video/${bvid}/` : 'https://www.bilibili.com/'
const signal = check ? AbortSignal.timeout(8000) : undefined
const matchReceipt = row => key(row, 'rpid') === receipt && String(row?.type) === type && key(row, 'oid') === oid
// ⚠️ 楼中楼一页只给 20 条：只读第 1 页会**静默漏报**（超过 20 条时看不见）→ 翻页取全（2026-10-18 修）
async function fetchAll() {
  const all = []
  let root = null
  for (let pn = 1; pn <= 10; pn += 1) {
    const query = new URLSearchParams({ type, oid, root:rootId, pn:String(pn), ps:'20' })
    const r = await fetchWithTimeout(`https://api.bilibili.com/x/v2/reply/reply?${query}`, {
      headers: { 'user-agent': UA, referer, 'accept-language': 'zh-CN,zh;q=0.9' }, signal, redirect:'error',
    }, check ? 2500 : undefined)
    const j = await r.json()
    if (j.code !== 0) return { code: j.code, message: j.message, data: { root, replies: all } }
    const rs = Array.isArray(j.data?.replies) ? j.data.replies : []
    root = root ?? j.data?.root
    if (check && ((key(root, 'rpid') === rootId && matchReceipt(root)) || rs.some(row => key(row, 'root') === rootId && matchReceipt(row)))) {
      return { visible:true }
    }
    all.push(...rs)
    if (rs.length < 20) break          // 不满一页 = 到底了
  }
  return { code: 0, data: { root, replies: all } }
}
if (check) {
  const result = await fetchAll().catch(() => null)
  console.log(JSON.stringify({ status:result?.visible ? 'visible' : 'unconfirmed', type:Number(type), oid, root:rootId, rpid:receipt }))
  process.exit(0)
}

const d = await fetchAll()
if (d.code !== 0) { console.log(`code=${d.code} message=${d.message}`); process.exit(0) }
const root = d.data?.root
console.log('=== 线程根（顶层评论） ===')
console.log(`  ${root.member.uname} (mid ${root.member.mid})  rpid=${root.rpid}  rcount=${root.rcount}`)
console.log(`  ${root.content.message}`)
const members = root.content?.members ?? []
if (members.length) console.log(`  @到: ${members.map((m) => `${m.uname}(mid ${m.mid})`).join(', ')}`)
console.log('')
console.log(`=== 楼中楼（${(d.data?.replies ?? []).length} 条） ===`)
for (const c of d.data?.replies ?? []) {
  const isMine = c.member.mid === root.member.mid
  console.log(`  [${isMine ? '小号' : '主号'}] ${c.member.uname}  rpid=${c.rpid}  parent=${c.parent}  ${new Date(c.ctime * 1000).toLocaleTimeString('zh-CN')}`)
  console.log(`       ${c.content.message}`)
  const m2 = c.content?.members ?? []
  if (m2.length) console.log(`       @到: ${m2.map((x) => `${x.uname}(mid ${x.mid})`).join(', ')}`)
}
console.log('')
console.log(`线程链接: https://www.bilibili.com/video/${bvid}/#reply${root.rpid}`)
