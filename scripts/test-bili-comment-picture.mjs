import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { pictureQuery, readCommentPicture } from '../plugins/surfcore/tools/lib/bili-comment-picture.mjs'

const largeOid = '1261813571425140745'
const root = { rpid:'810',oid:largeOid,type:11,ctime:20,content:{pictures:[{img_src:'//i0.hdslb.com/root.png'}]} }
const parent = {rpid:'811',parent:'810',root:'810',oid:largeOid,type:11,ctime:21,
  content:{pictures:[{img_src:'https://i0.hdslb.com/first.png'},null,{img_src:'https://i1.hdslb.com/second.png'}]}}
const incoming = {rpid:'812',parent:'811',root:'810',oid:largeOid,type:11,ctime:22,
  content:{pictures:[{img_src:'http://i0.hdslb.com/source.png'}]}}
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6B8sAAAAASUVORK5CYII=','base64')
const defaults = {type:'11',oid:largeOid,root:'810',rpid:'812',from:'parent'}
const payload = (replies, head=root) => Response.json({code:0,data:{root:head,replies}})

function mock({ pages = [() => payload([parent,incoming])], download = () => new Response(png) } = {}) {
  const requests = []
  async function fetch(url, options) {
    const parsed = new URL(url)
    requests.push(parsed)
    assert.equal(options.redirect,'error')
    assert(!new Headers(options.headers).has('cookie'))
    assert(!new Headers(options.headers).has('authorization'))
    if (parsed.hostname==='api.bilibili.com') {
      assert.equal(parsed.searchParams.get('oid'),largeOid)
      assert.equal(parsed.searchParams.get('root'),root.rpid)
      const pn = Number(parsed.searchParams.get('pn'))
      return pages[pn-1]()
    }
    assert.equal(parsed.protocol,'https:')
    return download()
  }
  return {requests,fetch}
}

test('uses the exact parent or another explicitly selected level with a receipt and one image',async t => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(),'test-bili-picture-'))
  t.after(()=>fs.rm(tempDir,{recursive:true,force:true}))
  for (const [from,index,expected,comment] of [
    ['parent','2','/second.png','811'],['root','1','/root.png','810'],['source','1','/source.png','812'],
  ]) {
    const {requests,fetch} = mock()
    const query = pictureQuery({...defaults,from,index})
    const result = await readCommentPicture(query,{fetch,tempDir})
    assert.equal(result.status,'downloaded')
    assert.equal(result.kind,'comment-picture')
    assert.equal(result.comment,comment)
    assert.equal(result.rpid,incoming.rpid)
    assert.deepEqual(await fs.readFile(result.file),png)
    assert.equal(requests.length,2)
    assert.equal(requests[1].pathname,expected)
  }
})

test('paginates for the real parent and preserves exact numeric ids in API data',async t => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(),'test-bili-picture-'))
  t.after(()=>fs.rm(tempDir,{recursive:true,force:true}))
  const filler = Array.from({length:19},(_,i)=>({...parent,rpid:String(900+i)}))
  const {requests,fetch}=mock({pages:[
    () => payload([incoming,...filler]),
    () => new Response(JSON.stringify({code:0,data:{root,replies:[parent]}}).replaceAll('"'+largeOid+'"',largeOid)),
  ]})
  const result = await readCommentPicture(pictureQuery(defaults),{fetch,tempDir})
  assert.equal(result.status,'downloaded')
  assert.equal(result.comment,parent.rpid)
  assert.equal(requests.length,3)
})

test('does not download from a different thread, post or time even if a candidate rpid matches',async () => {
  const cases = [
    {head:{...root,oid:'912'}, rows:[parent,incoming]},
    {head:root, rows:[{...parent,root:'900'},incoming]},
    {head:root, rows:[{...parent,ctime:23},incoming]},
    {head:root, rows:[{...parent,type:17},incoming]},
    {head:root, rows:[parent,{...incoming,oid:'912'}]},
    {head:root, rows:[parent,{...incoming,parent:'812'}]},
  ]
  for (const {head,rows} of cases) {
    const {requests,fetch}=mock({pages:[()=>payload(rows,head)]})
    assert.deepEqual(await readCommentPicture(pictureQuery(defaults),{fetch}),{status:'unverified'})
    assert.equal(requests.length,1)
  }
})

test('keeps absence, untrusted image locations and download failures distinguishable',async () => {
  const absent=mock()
  assert.deepEqual(await readCommentPicture(pictureQuery({...defaults,index:'3'}),absent),{status:'no-picture'})
  const noParent=mock()
  assert.deepEqual(await readCommentPicture(pictureQuery({...defaults,rpid:'810'}),noParent),{status:'no-parent'})
  const wrongHost={...parent,content:{pictures:[{img_src:'https://i0.hdslb.com.other.test/pixel.jpg'}]}}
  const external=mock({pages:[()=>payload([wrongHost,incoming])]})
  assert.deepEqual(await readCommentPicture(pictureQuery(defaults),external),{status:'no-picture'})
  assert.equal(external.requests.length,1)
  const oversized=mock({download:()=>new Response('a',{headers:{'content-length':'5242881'}})})
  assert.deepEqual(await readCommentPicture(pictureQuery(defaults),oversized),{status:'image-too-large'})
  const streamed=mock({download:()=>new Response(new Uint8Array(5242881))})
  assert.deepEqual(await readCommentPicture(pictureQuery(defaults),streamed),{status:'image-too-large'})
  const wrongFormat=mock({download:()=>new Response('<html>',{headers:{'content-type':'image/png'}})})
  assert.deepEqual(await readCommentPicture(pictureQuery(defaults),wrongFormat),{status:'image-unavailable'})
})

test('requires an explicit scope, an exact subject and a single bounded index',() => {
  for (const bad of [
    {type:'2'},{oid:Number(largeOid)},{root:'0'},{rpid:'0812'},{from:'any'},{index:'10'},{index:'1e0'},
  ]) assert.equal(pictureQuery({...defaults,...bad}),null)
})
