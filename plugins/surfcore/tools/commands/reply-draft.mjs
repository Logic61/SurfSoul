// 待审回复（2026-10-18 主人选 B 档：**发前审核**）——
//
// 她的回复**不再直接发** ✗，而是：
//   ① 她把草稿写进当前角色的 `bili/pending-replies.json`（本脚本 add ✓）
//   ② 设置页「待审核」里主人看得到 → 点「发」/「删」
//   ③ 点「发」时插件才真的跑 `comment --go`（带 --auto ✓ 会报备 ✓）
//
// 为什么这么设计：回复是"先去碰别人" ✓ 比分享那句 @ 主人更需要一道人际上的缓冲 ✓
// 而且主人能顺手否掉"太冲/太软/答偏了"的那种 ✓ —— 否掉的也会进她的「偏好校准」✓（学会分寸）
//
// 用法:
//   node reply-draft.mjs add --oid 123 --bvid BVxxx --root 456 --parent 789 \
//        --who 对方昵称示例 --message "…" [--src "他说的话"]
//   node reply-draft.mjs list [--json]
//   node reply-draft.mjs drop <id>
//   node reply-draft.mjs take <id>        （保留原有 CLI 取出操作）
import { updateJson } from '../lib/atomic-json.mjs'
import { biliReceiptDir, biliWrite } from '../lib/write-role.mjs'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const PENDING_FILE = 'pending-replies.json'
const FILE = biliWrite.state(PENDING_FILE)
// 给分发器的 10 分钟子进程预算留余量。过期只允许手动删除草稿。
const APPROVAL_EXPIRY_MS = 11 * 60 * 1000

const argv = process.argv.slice(2)
const cmd = argv[0]
const opt = {}
for (let i = 1; i < argv.length; i += 1) {
  if (argv[i].startsWith('--')) {
    const v = argv[i + 1]
    if (v === undefined || v.startsWith('--')) opt[argv[i].slice(2)] = true
    else { opt[argv[i].slice(2)] = v; i += 1 }
  } else if (!opt._a) opt._a = argv[i]
}

const load = () => {
  try { const j = JSON.parse(fs.readFileSync(FILE, 'utf8')); return { items: Array.isArray(j.items) ? j.items : [] } }
  catch { return { items: [] } }
}
function update(file, change, requireCurrent = true) {
  return updateJson(file, (data) => {
    if (requireCurrent) biliWrite.assertCurrent()
    const items = Array.isArray(data.items) ? data.items : []
    change(items)
    return { ...data, items }
  }, { fallback: { items: [] } })
}

if (cmd === 'add') {
  const { oid, bvid, root, parent, who, message, src } = opt
  if (!oid || !message) { console.error('需要 --oid 和 --message'); process.exit(2) }
  if (!root || !parent) { console.error('回复要有 --root 和 --parent（坐标从 comment-digest 拿）'); process.exit(2) }
  const text = String(message).trim()
  if (text.length > 500) { console.error('草稿太长（>500），砍短'); process.exit(2) }
  const item = {
    id: crypto.randomBytes(4).toString('hex'),
    at: new Date().toISOString(),
    oid: String(oid), bvid: bvid ? String(bvid) : '', root: String(root), parent: String(parent),
    who: who ? String(who) : '', src: src ? String(src).slice(0, 300) : '',
    message: text,
  }
  let added = false
  update(FILE, (items) => {
    if (items.some((x) => String(x.parent) === String(parent))) return
    items.push(item)
    added = true
  })
  if (!added) { console.log('（这个 parent 已经在队列里了，没重复加 ✓）'); process.exit(0) }
  console.log(`✓ 已进待审队列：${item.id} → ${item.who || '（对方）'} · ${text.length} 字`)

  // 2026-10-18 主人定：**需要审核的回复直接推送给主人** ✓（不做设置页 UI ✗）
  // best-effort：推送失败不影响入队 ✓
  try {
    const summary = [
      `【等你审核 1 条回复】→ ${item.who || '对方'}`,
      item.src ? `他说：${item.src}` : '',
      `你要回：${text}`,
      '回我「发」就发 ✓ 回「不发」就撤掉 ✓（也可以直接给我改一版）',
    ].filter(Boolean).join('\n')
    const notifier = path.join(path.dirname(fileURLToPath(import.meta.url)), 'notify.mjs')
    if (biliWrite.isCurrent()) execFile(process.execPath, [notifier, summary, '--title', '待审回复'],
      { windowsHide: true, timeout: 60000, env: biliWrite.childEnv }, () => {})
  } catch {}
  process.exit(0)
}

if (cmd === 'list') {
  biliWrite.assertCurrent()
  const db = load()
  if (argv.includes('--json')) { console.log(JSON.stringify(db, null, 2)); process.exit(0) }
  if (!db.items.length) { console.log('（队列是空的 ✓ 没有等审的回复）'); process.exit(0) }
  console.log(`待审 ${db.items.length} 条：`)
  for (const x of db.items) {
    // 2026-10-18 修：原来直接切 ISO 串 = 显示的是 UTC ✗（本地 08:15 显示成 00:15 ✗）
    const t = new Date(x.at).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    console.log(`  ${x.id}  ${t}  → ${x.who || '?'}  「${x.message.slice(0, 40)}${x.message.length > 40 ? '…' : ''}」`)
  }
  process.exit(0)
}

if (cmd === 'show') {
  biliWrite.assertCurrent()
  // 只读：看一条的完整内容（不删！）—— 2026-10-18 加，防止"take 出来才发现内容没截全" ✗
  const id = opt._a
  if (!id) { console.error('用法: node reply-draft.mjs show <id>'); process.exit(2) }
  const db = load()
  const hit = db.items.find((x) => x.id === id)
  if (!hit) { console.error(`没有这个 id：${id}`); process.exit(2) }
  if (argv.includes('--json')) { console.log(JSON.stringify(hit, null, 2)); process.exit(0) }
  console.log(`id      : ${hit.id}`)
  console.log(`对方    : ${hit.who || '?'}`)
  console.log(`对方说  : ${hit.src || '（未记录）'}`)
  console.log(`坐标    : oid=${hit.oid} bvid=${hit.bvid} root=${hit.root} parent=${hit.parent}`)
  console.log(`你要回  : ${hit.message}`)
  process.exit(0)
}

if (['claim', 'settle', 'drop', 'take'].includes(cmd)) {
  const { _a: id, token, result } = opt
  if (!id) { console.error(`用法: node reply-draft.mjs ${cmd} <id>`); process.exit(2) }
  if ((cmd === 'claim' || cmd === 'settle') && typeof token !== 'string') {
    console.error('缺少审批凭据'); process.exit(2)
  }
  if (cmd === 'settle' && !['sent', 'release', 'unknown'].includes(result)) {
    console.error('需要审批结果'); process.exit(2)
  }
  let hit
  try {
    // 已经到达平台的请求要在发起角色结案，即使活跃角色变了。
    const file = cmd === 'settle' ? path.join(biliReceiptDir(), PENDING_FILE) : FILE
    update(file, (items) => {
      const index = items.findIndex((item) => item.id === id)
      if (index < 0) throw new Error(`没有这个 id：${id}`)
      hit = items[index]
      if (cmd === 'settle') {
        if (hit.approval?.token !== token || hit.approval.status !== 'sending') throw new Error('审批凭据已失效')
        if (result === 'sent') items.splice(index, 1)
        else if (result === 'release') delete hit.approval
        else hit.approval.status = 'unknown'
        return
      }
      if (hit.approval?.status === 'sending') {
        const startedAt = Date.parse(hit.approval.at)
        const expired = !Number.isFinite(startedAt) || Date.now() - startedAt >= APPROVAL_EXPIRY_MS
        if (!expired) throw new Error('这条草稿仍在审批，请稍后确认发送结果')
        if (cmd !== 'drop') throw new Error('上次审批中断，请先去 B站核对发送结果；当前草稿只能手动删除')
      }
      if (cmd !== 'drop' && hit.approval?.status === 'unknown') {
        throw new Error('上次发送结果未确认，请先去 B站核对，当前草稿不能重发')
      }
      if (cmd === 'claim') hit.approval = { token, status: 'sending', at: new Date().toISOString() }
      else items.splice(index, 1)
    }, cmd !== 'settle')
  } catch (error) {
    if (error.code === 'BILI_ROLE_STALE') throw error
    console.error(error.message); process.exit(2)
  }
  if (cmd === 'claim' || cmd === 'take') console.log(JSON.stringify(hit))
  if (cmd === 'drop') console.log(`✓ 已删掉 ${id}`)
  process.exit(0)
}

console.log('用法: node reply-draft.mjs add … | list [--json] | drop <id> | take <id>')
