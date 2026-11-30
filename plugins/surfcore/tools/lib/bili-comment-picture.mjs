import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const api = 'https://api.bilibili.com/x/v2/reply/reply'
const headers = { 'user-agent':'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
  referer:'https://www.bilibili.com/' }
const scopes = ['source','parent','root']
const maxBytes = 5 * 1024 * 1024
const id = value => (typeof value === 'string' || Number.isSafeInteger(value)) &&
  /^[1-9]\d{0,21}$/u.test(String(value)) ? String(value) : ''
const field = (row, key) => id(row?.[key + '_str']) || id(row?.[key])

export function pictureQuery({ type, oid, root, rpid, from, index = '1' }) {
  if (!['1','11','17'].includes(type) || ![oid,root,rpid].every(id) ||
      !scopes.includes(from) || !/^[1-9]$/u.test(index)) return null
  return { type:Number(type), oid:id(oid), root:id(root), rpid:id(rpid), from, index:Number(index) }
}

function imageUrl(picture) {
  const source = picture?.img_src || picture?.imgSrc
  if (typeof source !== 'string' || !/^(?:https?:)?\/\//u.test(source)) return null
  try {
    const url = new URL(source, 'https://www.bilibili.com/')
    if (!/^i\d+\.hdslb\.com$/u.test(url.hostname) || url.port || url.username || url.password) return null
    url.protocol = 'https:'
    url.hash = ''
    return url
  } catch { return null }
}

export function commentPictureUrls(row) {
  const entries = row?.content?.pictures
  return Array.isArray(entries) ? entries.map(imageUrl).filter(Boolean) : []
}

export function formatCommentPictureNotice(pictures, coordinates) {
  const locations = [['source','来信'], ['parent','直接父评'], ['root','主楼']]
    .filter(([scope]) => pictures?.[scope] > 0)
  if (!locations.length) return []
  const labels = locations.map(([scope,label]) => `${label} ${pictures[scope]} 张`)
  const lines = [`附图（楼层核实）：${labels.join('，')}。`]
  if (coordinates) {
    const {type,oid,root,rpid} = coordinates
    const roles = locations.map(([scope,label]) => `${label} ${scope}`).join('、')
    const sample = locations[0][0]
    lines.push(`附图状态：尚未读图。需要核实画面时先选择楼层（${roles}）。命令示例：comment-picture --type ${type} --oid ${oid} --root ${root} --rpid ${rpid} --from ${sample}。取得文件后用 read_image。评论转述和可辨画面分开说。`)
  }
  return lines
}

async function resolveThreadPicture(query, fetch, signal) {
  const { type, oid, root, rpid, from, index } = query
  const rows = new Map()
  const matches = row => field(row,'oid') === oid && Number(row?.type) === type &&
    Number.isSafeInteger(row.ctime) && row.ctime > 0
  for (let page = 1; page <= 6; page++) {
    const params = new URLSearchParams({ type, oid, root, pn:String(page), ps:'20' })
    const res = await fetch(api+'?'+params, { headers, signal, redirect:'error' })
    if (!res.ok) return { status:'thread-unavailable' }
    const json = JSON.parse(await res.text(), (key,value,context) => {
      const raw = context?.source
      return ['oid','rpid','root','parent'].includes(key) && typeof value === 'number' &&
        !Number.isSafeInteger(value) && id(raw) ? raw : value
    })
    if (json.code !== 0) return { status:'thread-unavailable' }
    const head = json.data?.root
    if (matches(head) && field(head,'rpid') === root) rows.set(root,head)
    const replies = Array.isArray(json.data?.replies) ? json.data.replies : []
    for (const row of replies) {
      const rowId = field(row,'rpid')
      if (rowId && rowId !== root && matches(row) && field(row,'root') === root) rows.set(rowId,row)
    }
    const incoming = rows.get(rpid)
    const parentId = field(incoming,'parent')
    const selectedId = from === 'source' ? rpid : from === 'parent' ? parentId : root
    if (rows.has(root) && incoming && rpid === root && from === 'parent') return { status:'no-parent' }
    const selected = rows.get(selectedId)
    if (rows.has(root) && incoming && selected && (from !== 'parent' || selectedId !== rpid)) {
      if (selected.ctime > incoming.ctime) return { status:'unverified' }
      const url = commentPictureUrls(selected)[index-1]
      return url ? { url, comment:selectedId } : { status:'no-picture' }
    }
    if (replies.length < 20) break
  }
  return { status:'unverified' }
}

function fileExtension(bytes) {
  if (bytes.subarray(0,3).toString('hex') === 'ffd8ff') return 'jpg'
  if (bytes.subarray(0,8).toString('hex') === '89504e470d0a1a0a') return 'png'
  if (bytes.length >= 12 && bytes.toString('ascii',0,4) === 'RIFF' && bytes.toString('ascii',8,12) === 'WEBP') return 'webp'
  return ''
}

export async function readCommentPicture(query, { fetch = globalThis.fetch, tempDir = os.tmpdir() } = {}) {
  try {
    const signal = AbortSignal.timeout(9000)
    const { status, url, comment } = await resolveThreadPicture(query,fetch,signal)
    if (status) return { status }
    const res = await fetch(url, { headers, signal, redirect:'error' })
    if (!res.ok || !res.body) return { status:'image-unavailable' }
    if (Number(res.headers.get('content-length')) > maxBytes) {
      await res.body.cancel()
      return { status:'image-too-large' }
    }
    const chunks = []
    let size = 0
    for await (const chunk of res.body) {
      size += chunk.byteLength
      if (size > maxBytes) return { status:'image-too-large' }
      chunks.push(chunk)
    }
    const bytes = Buffer.concat(chunks)
    const extension = fileExtension(bytes)
    if (!extension) return { status:'image-unavailable' }
    const dir = await fs.mkdtemp(path.join(tempDir,'bili-comment-picture-'))
    const file = path.join(dir,'attachment.'+extension)
    await fs.writeFile(file,bytes,{flag:'wx', mode:0o600})
    return { status:'downloaded', kind:'comment-picture', ...query, comment, file }
  } catch {
    return { status:'unavailable' }
  }
}
