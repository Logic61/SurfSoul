import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { chooseBiliSubtitleLookup, isBiliSubtitleSelector, locateBiliSubtitle, parseBiliSubtitleTime, unresolvedBiliSourceHint } from '../plugins/surfcore/tools/lib/bili-subtitle-lookup.mjs'
import { readBiliSubtitleTrack } from '../plugins/surfcore/tools/lib/bili-subtitle-source.mjs'

const post = (id, text, extra = {}) => ({ id, text, oid: '31', type: 1, verified: true, createdAt: 10, ...extra })
const request = (text, extra) => post('22', text, { parentId: '11', createdAt: 12, ...extra })
const frame = (from, to, content) => ({ from, to, content })

test('time parsing accepts one precise time and keeps decimal seconds distinct', () => {
  for (const [text, expected] of [['01:02.040', 62040], ['0:01:02', 62000], ['１分２秒', 62000], ['62秒', 62000]]) {
    assert.equal(parseBiliSubtitleTime(text), expected)
  }
  for (const value of ['00:60', '1:75:09', '01:30–02:00', '23:59:59.1234', '-1', null]) {
    assert.equal(parseBiliSubtitleTime(value), null)
  }
  assert.equal(isBiliSubtitleSelector({ quote: '两个字' }), false)
  assert.equal(isBiliSubtitleSelector({ at: 0 }), true)
})

test('selects only the source the actual question refers to and a verified earlier direct parent', () => {
  const parent = post('11', '他有空会说「她把背包放在河边」')
  const reply = request('这句在哪一段？')
  assert.deepEqual(chooseBiliSubtitleLookup({ reply, parent }), {
    status: 'lookup', target: 'timestamp', oid: '31', quote: '她把背包放在河边', at: null,
  })
  assert.equal(chooseBiliSubtitleLookup({ reply: request('这个是第几集的啊'), parent }).target, 'episode')
  for (const mismatched of [
    { ...parent, id: '44' }, { ...parent, oid: '68' }, { ...parent, createdAt: 12 }, { ...parent, verified: false },
  ]) assert.equal(chooseBiliSubtitleLookup({ reply, parent: mismatched }).reason, 'no-explicit-anchor')
  assert.equal(chooseBiliSubtitleLookup({ reply: { ...reply, type: 17 }, parent }).status, 'skip')
  assert.equal(chooseBiliSubtitleLookup({ reply: request('几分几秒？我猜在第45秒。'), parent }).at, 45000)
  assert.equal(chooseBiliSubtitleLookup({ reply: request('请问原视频第几集？'), parent }).status, 'skip')
  assert.equal(chooseBiliSubtitleLookup({ reply: request('你觉得他哪一段也不可谓不精彩'), parent }).status, 'skip')
  assert.equal(chooseBiliSubtitleLookup({ reply: request('哪一秒放的BGM？'), parent }).status, 'skip')
  assert.equal(chooseBiliSubtitleLookup({ reply: request('什么时候破亿哒？'), parent }).status, 'skip')
  const twoQuotes = { ...parent, text: '「她把背包放在河边」「她把提包放在林间」' }
  assert.equal(chooseBiliSubtitleLookup({ reply, parent: twoQuotes }).reason, 'ambiguous-anchor')
})

test('unknown sources label clear media requests and leave quotations, claims and nearby jokes alone', () => {
  for (const asks of ['想看，有指路吗[吃瓜][妙啊]','谁给我指个路，华农keep的原视频[笑哭]','求指路',
    '这是成龙和洪金宝吗？求问哪一部[吃瓜]','这是哪一期',
    '我想知道中间那个看起来精神很混乱的小伙子 在哪里能看到完整的','第几集','请问原视频第几集？']) {
    assert.match(unresolvedBiliSourceHint(asks),/出处待核：回复坐标只定位本评论/u,asks)
  }
  for (const other of ['有链接','原片都很鬼畜','出处是麻弓百里香','哪一段也不可谓不精彩','他说「求指路」我没问',
    '上期就有原片','什么时候破亿哒？','谁高了，谁低了，谁没上榜？',null]) {
    assert.equal(unresolvedBiliSourceHint(other),'',other)
  }
})

test('uniquely matches a quote across subtitles and avoids a similar sentence, a gap and numeric rewrites', () => {
  const quote = '她把背包放在河边'
  const first = frame(2, 3.5, '她把背包')
  const near = frame(3.7, 5, '放在河边。')
  const rival = frame(9, 12, '她把提包放在河边。')
  assert.deepEqual(locateBiliSubtitle([first, near, rival], { quote }), {
    status: 'matched', matchedBy: 'quote', range: { from: 2, to: 5 },
    lines: [{ from: 2, to: 3.5, text: '她把背包' }, { from: 3.7, to: 5, text: '放在河边。' }],
  })
  assert.equal(locateBiliSubtitle([first, frame(9, 10, near.content)], { quote }).status, 'no-match')
  assert.equal(locateBiliSubtitle([frame(0, 2, '门票的价格是3.5元')], { quote: '门票的价格是35元' }).status, 'no-match')
  assert.equal(locateBiliSubtitle([frame(0, 2, '相似的句子里不小心暴露 auth_key=abc')], { quote: '相似的句子里' }).status, 'no-match')
})

test('repeated quotes and overlapping timestamp windows stay ambiguous until narrowed', () => {
  const quote = '她把背包放在河边'
  const lines = [frame(2, 3, quote), frame(10, 13, quote), frame(13, 15, '旁白继续讲下一场戏')]
  assert.equal(locateBiliSubtitle(lines, { quote }).status, 'ambiguous-match')
  assert.equal(locateBiliSubtitle(lines, { quote, at: 11000, duration: 15 }).range.from, 10)
  assert.equal(locateBiliSubtitle(lines, { quote, at: 13000, duration: 15 }).status, 'no-match')
  assert.equal(locateBiliSubtitle(lines, { at: 13000, duration: 15 }).range.from, 13)
  assert.equal(locateBiliSubtitle(lines, { at: 12999, duration: 15 }).status, 'ambiguous-match')
  assert.equal(locateBiliSubtitle(lines, { at: 15000, duration: 15 }).status, 'no-match')
})

const video = { bvid: 'BV1AbcdEF123', aid: 515, cid: 516, duration: 55, videos: 2,
  pages: [{ page: 1, cid: 516, duration: 25 }, { page: 2, cid: 517, duration: 30 }] }
const mediaUrl = 'https://aisubtitle.hdslb.com/example?auth_key=fixture-temporary'
const caption = { lan: 'ai-zh', lan_doc: '自动识别', subtitle_url: mediaUrl }

function subtitleFixture({ metadata = video, tracks = [caption], cid, fallbackTracks = [] } = {}) {
  const calls = []
  async function fetchImpl(url, options) {
    calls.push({ url, options })
    let payload
    if (url.pathname === '/x/web-interface/view') payload = { code: 0, data: metadata }
    else if (url.pathname === '/x/web-interface/nav') payload = { code: 0, data: { wbi_img: {
      img_url: `https://i0.hdslb.com/${'a'.repeat(32)}.png`, sub_url: `https://i0.hdslb.com/${'b'.repeat(32)}.png`,
    } } }
    else if (url.pathname === '/x/player/wbi/v2') payload = { code: 0, data: { cid, subtitle: { subtitles: tracks } } }
    else if (url.pathname === '/x/v2/subtitle/web/view') payload = { code: 0, data: { subtitle: { subtitles: fallbackTracks } } }
    else if (url.href === mediaUrl) payload = { body: [frame(11.4, 12.5, '可核对的字幕只在此处')] }
    else throw new Error('unexpected route')
    return new Response(JSON.stringify(payload))
  }
  return { fetchImpl, calls }
}

test('strict source refuses an ambiguous part or a mismatched video before reading subtitles', async () => {
  const { fetchImpl, calls } = subtitleFixture()
  assert.equal((await readBiliSubtitleTrack({ aid: '515', fetchImpl })).status, 'part-required')
  assert.equal(calls.length, 1)
  assert.equal((await readBiliSubtitleTrack({ bvid: video.bvid, aid: '991', part: 2, fetchImpl })).status, 'video-mismatch')
  assert.equal(calls.length, 2)
  const signal = AbortSignal.abort()
  assert.equal((await readBiliSubtitleTrack({ aid: '515', part: 2, signal, fetchImpl })).status, 'aborted')
  assert.equal(calls.length, 2)
})

test('strict source loads the correct part and keeps the cookie on the fixed API host', async () => {
  const { fetchImpl, calls } = subtitleFixture({ cid: 517 })
  const result = await readBiliSubtitleTrack({ bvid: video.bvid, aid: '515', part: 2,
    headers: { cookie: 'session=fixture-only', authorization: 'fixture-unused' }, fetchImpl })
  assert.equal(result.status, 'ok')
  assert.equal(result.video.cid, '517')
  assert.equal(result.video.duration, 30)
  assert.equal(result.track.source, 'automatic')
  assert.match(calls[2].url.searchParams.get('w_rid'), /^[a-f0-9]{32}$/u)
  assert.equal(calls[2].url.searchParams.get('cid'), '517')
  assert(calls.every(call => call.options.redirect === 'error'))
  for (const call of calls) {
    assert.equal(call.options.headers.cookie, call.url.hostname === 'api.bilibili.com' ? 'session=fixture-only' : undefined)
    assert.equal(call.options.headers.authorization, undefined)
  }
  assert(!JSON.stringify(result).includes('fixture-temporary'))
})

test('strict source has no loose fallbacks for extra tracks, a wrong CDN or a mismatched CID', async () => {
  const opts = { bvid: video.bvid, part: 2 }
  for (const [options, status] of [
    [{ tracks: [caption, caption] }, 'ambiguous-track'],
    [{ tracks: [{ ...caption, subtitle_url: 'https://hdslb.com.example.org/fixture' }] }, 'subtitle-unavailable'],
    [{ tracks: [{ ...caption, subtitle_url: 'https://fixture@aisubtitle.hdslb.com/fixture' }] }, 'subtitle-unavailable'],
    [{ tracks: [], fallbackTracks: [caption] }, 'no-track'],
    [{ cid: 999 }, 'video-mismatch'],
  ]) {
    const { calls, fetchImpl } = subtitleFixture(options)
    assert.equal((await readBiliSubtitleTrack({ ...opts, fetchImpl })).status, status)
    assert.equal(calls.length, 3)
  }
  const { fetchImpl, calls } = subtitleFixture({ tracks: [], fallbackTracks: [caption] })
  const legacy = await readBiliSubtitleTrack({ bvid: video.bvid, strict: false, fetchImpl })
  assert.equal(legacy.status, 'ok')
  assert.equal(legacy.video.page, 1)
  assert.equal(calls[3].url.pathname, '/x/v2/subtitle/web/view')
})

function videoTransport() {
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input)
    const hosts = ['api.bilibili.com', 'comment.bilibili.com', 'aisubtitle.hdslb.com']
    if (!hosts.includes(url.hostname)) throw new Error('Unexpected host: ' + url.hostname)
    const cookie = new Headers(options.headers).get('cookie')
    if (cookie && url.hostname !== 'api.bilibili.com') throw new Error('Unexpected cookie on ' + url.hostname)
    const source = { body: [{ from: 4, to: 6, content: '用于隔离测试的真实输出字段' }] }
    if (url.hostname === 'aisubtitle.hdslb.com') {
      if (options.redirect !== 'error') throw new Error('Redirect accepted on a temporary address')
      if (process.env.FIXTURE_SUBTITLE === 'rejected') throw new Error('failure includes ' + url.href)
      return Response.json(source)
    }
    if (url.hostname === 'comment.bilibili.com') return new Response('<i><d p="4,1">一条弹幕</d></i>')
    if (url.pathname === '/x/web-interface/view') return Response.json({ code: 0, data: {
      bvid: 'BV1AbcdEF123', aid: 515, cid: 516, title: '公开视频', tname: '例子', duration: 55,
      pages: [{ cid: 516, page: 1, duration: 55 }], owner: { name: '示例作者' }, desc: '短简介',
      pubdate: 1700000000, pic: 'https://i0.hdslb.com/demo.jpg',
    } })
    if (url.pathname === '/x/web-interface/nav') return Response.json({ code: 0, data: { wbi_img: {
      img_url: `https://i0.hdslb.com/${'a'.repeat(32)}.png`, sub_url: `https://i0.hdslb.com/${'b'.repeat(32)}.png`,
    } } })
    if (url.pathname === '/x/tag/archive/tags') return Response.json({ code: 0, data: [{ tag_name: '实际标签' }] })
    if (url.pathname === '/x/player/wbi/v2') return Response.json({ code: 0, data: { subtitle: { subtitles: [{ lan: 'ai-zh',
      lan_doc: '自动识别', subtitle_url: 'https://aisubtitle.hdslb.com/fixture?auth_key=isolated-temporary-value' }] } } })
    throw new Error('Unknown fixture route')
  }
}

test('ordinary video keeps subtitle text as evidence and does not print signed URLs or call an unrelated repo', t => {
  const base = path.resolve(os.tmpdir())
  const temporary = fs.mkdtempSync(path.join(base, 'surfcore-video-preview-'))
  assert.equal(path.dirname(temporary), base)
  t.after(() => fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 4 }))
  const state = path.join(temporary, 'surfcore', 'bili')
  fs.mkdirSync(state, { recursive: true })
  fs.writeFileSync(path.join(state, 'credentials.json'), JSON.stringify({ sessdata: 'mock-cookie', bili_jct: 'mock-csrf', buvid3: 'mock-id' }))
  const preload = path.join(temporary, 'transport.mjs')
  fs.writeFileSync(preload, `(${videoTransport.toString()})();\n`)
  const cli = fileURLToPath(new URL('../plugins/surfcore/tools/commands/video-content.mjs', import.meta.url))
  function run(mode) {
    return spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, cli, 'BV1AbcdEF123'], {
      encoding: 'utf8', timeout: 6000, env: { ...process.env, DSH_HOME: temporary, FIXTURE_SUBTITLE: mode },
    })
  }
  for (const mode of ['matched', 'rejected']) {
    const response = run(mode)
    assert.equal(response.status, 0, response.stderr)
    const output = response.stdout + response.stderr
    assert.doesNotMatch(output, /(?:isolated-temporary-value|auth_key=|api\.github\.com|mock-cookie)/u)
    assert.match(output, /一条弹幕/u)
    if (mode === 'matched') assert.match(output, /用于隔离测试的真实输出字段/u)
    else assert.match(output, /字幕行数=0/u)
  }
})
