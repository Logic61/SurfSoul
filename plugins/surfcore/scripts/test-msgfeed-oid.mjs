/**
 * 收件箱 id 精度回归（2026-10-22 P0）：
 *   · 19 位新版动态 id 超过 JS 安全整数，`JSON.parse` 会丢末几位；
 *   · 优先取精确的评论区 subject，动态页面号独立用于 Referer；
 *   · 回查保留动态类型，按来信编号核对楼层，不采信陈旧标题。
 *
 * 运行：node plugins/surfcore/scripts/test-msgfeed-oid.mjs
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createIncomingReplyReader, formatIncomingReply, idFromUri, pullFeed } from '../tools/lib/msgfeed.mjs';

const realFetch = globalThis.fetch;

// ① 19 位动态：subject_id 已经丢精度，uri 是精确的
{
  const body = '{"code":0,"data":{"last_view_at":0,"cursor":"","items":[{"id":1,"reply_time":1792658122,"user":{"nickname":"鱼","mid":"3546938804799926"},"item":{"business_id":17,"subject_id":1261813571425140745,"root_id":0,"source_id":321492967824,"uri":"https://t.bilibili.com/1261813571425140745#reply321492967824","title":"","source_content":"喜欢大肥鱼捏","target_reply_content":""}}]}}';
  const payload = JSON.parse(body); // 模拟真实 JSON.parse：subject_id 已变成 ...700
  globalThis.fetch = async () => ({ json: async () => payload });
  const feed = await pullFeed('reply', { headers: {}, pages: 1 });
  assert.equal(feed.items.length, 1);
  assert.equal(feed.items[0].oid, '1261813571425140745', '必须从 uri 取 19 位精确 oid');
  assert.equal(feed.items[0].business, 17);
  assert.equal(feed.items[0].parent, '321492967824');
}

// ② 视频：subject_id 是 aid，在安全范围内，照常使用
{
  const payload = { code: 0, data: { last_view_at: 0, cursor: '', items: [{ id: 2, reply_time: 1, user: { nickname: 'a', mid: '1' }, item: { business_id: 1, subject_id: 117468513176610, root_id: 1, source_id: 2, uri: 'https://www.bilibili.com/video/BV1JaJo6jEqH/', title: 't' } }] } };
  globalThis.fetch = async () => ({ json: async () => payload });
  const feed = await pullFeed('reply', { headers: {}, pages: 1 });
  assert.equal(feed.items[0].oid, '117468513176610');
}

// ③ 不安全且没有 uri → 宁可空着，也不能把截断后的 id 当 oid
{
  const payload = { code: 0, data: { last_view_at: 0, cursor: '', items: [{ id: 3, reply_time: 1, user: { nickname: 'a', mid: '1' }, item: { business_id: 17, subject_id: 1261813571425140745, uri: '' } }] } };
  globalThis.fetch = async () => ({ json: async () => payload });
  const feed = await pullFeed('reply', { headers: {}, pages: 1 });
  assert.equal(feed.items[0].oid, '', '不安全 id 且没有 uri 时必须留空（fail-closed）');
}

// 原始响应直接携带长整数，来信、通知与下一页都用同一份无损解析。
{
  const calls = [];
  const firstId = '9007199254740993001';
  const secondId = '9007199254740993002';
  const body = `{"code":0,"data":{"cursor":{"id":${firstId},"time":1792658122,"is_end":false},"items":[{"id":${firstId},"reply_time":1792658122,"user":{"mid":19},"item":{"business_id":17,"subject_id":1261813571425140745,"root_id":0,"source_id":${secondId}}}]}}`;
  globalThis.fetch = async (url) => {
    calls.push(new URL(url));
    return new Response(calls.length === 1 ? body : '{"code":0,"data":{"items":[],"cursor":{"is_end":true}}}');
  };
  const feed = await pullFeed('reply', { headers: {}, pages: 2 });
  assert.equal(calls[1].searchParams.get('id'), firstId);
  assert.equal(calls[1].searchParams.get('reply_time'), '1792658122');
  assert.equal(feed.items[0].id, firstId);
  assert.equal(feed.items[0].parent, secondId);
  assert.equal(feed.items[0].oid, '1261813571425140745');
}

// ④ business=17 的楼层回读必须用 type=17
{
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return { json: async () => ({ code: 0, data: { replies: [] } }) };
  };
  const read = createIncomingReplyReader({ headers: {} });
  const out = await read({
    kind: 'reply',
    business: 17,
    oid: '1261813571425140745',
    root: '321492967824',
    mid: '123',
    parent: '321492967824',
  });
  assert.equal(out.coordinates, null);
  assert.ok(calls[0].includes('type=17'), `business=17 必须用 type=17，实际：${calls[0]}`);
  assert.ok(calls[0].includes('oid=1261813571425140745'));
}

// 同一个人后来回复了自己的上一句。编号和出站坐标都必须仍指向旧通知那句。
{
  const root = {
    rpid_str: '30010', member: { mid: '16' }, ctime:8, content: { message: '主楼原话' },
  };
  const parent = {
    rpid_str: '30011', root_str: '30010', parent_str: '30010',
    mid: 17, ctime:9, content: { message: '实际被回的上一句' },
  };
  const first = {
    rpid_str: '9007199254743011', rpid: 9007199254743012,
    root_str: '30010', parent_str: '30011', mid: 18, ctime: 10,
    content: { message: '第一条来信\n不是收件箱的标题' },
  };
  const later = {
    rpid_str: '30042', root_str: '30010', parent_str: first.rpid_str, mid: 18, ctime: 20,
    content: { message: '同一人后续接话' },
  };
  const notices = [first, later].map((row, index) => ({
    id: index + 1, reply_time: row.ctime, user: { mid: 18 },
    item: { business_id: 1, subject_id: '830', root_id: 30010, source_id: row.rpid,
      source_id_str: row.rpid_str, target_id_str: row.parent_str, title: '复制过来的陈旧标题' },
  }));
  const pages = [];
  globalThis.fetch = async (url) => {
    const endpoint = new URL(url);
    if (endpoint.pathname === '/x/msgfeed/reply') return Response.json({ code: 0, data: { items: notices } });
    const page = endpoint.searchParams.get('pn');
    assert.equal(endpoint.pathname, '/x/v2/reply/reply');
    assert.equal(endpoint.searchParams.get('root'), '30010');
    pages.push(page);
    return Response.json({ code: 0, data: { root, replies: page === '1'
      ? [first, later, ...Array.from({ length: 18 }, (_, i) => ({ rpid: 32000 + i, root: 30010 }))]
      : [parent, { ...parent, rpid_str: '88112', root_str: '77777' }] } });
  };
  const { items } = await pullFeed('reply', { headers: {} });
  assert.deepEqual(items.map(item => [item.parent,item.targetId]), [
    [first.rpid_str,'30011'], ['30042',first.rpid_str],
  ]);
  const read = createIncomingReplyReader({ headers: {} });
  const old = await read(items[0]);
  assert.deepEqual(pages, ['1','2']);
  assert.deepEqual(formatIncomingReply(old), [
    '来信原话：第一条来信 不是收件箱的标题',
    '对方在回（楼层核实）：实际被回的上一句',
    '所在主楼（楼层核实）：主楼原话',
    `回复坐标：type=1 oid=830 root=30010 parent=${first.rpid_str} referer=https://www.bilibili.com/video/av830/`,
  ]);
  const newer = await read(items[1]);
  assert.deepEqual(pages, ['1','2'], '同一次摘要可复用该楼页面，但每条通知独立核对原回复');
  assert.equal(newer.text,'同一人后续接话');
  assert.equal(newer.coordinates.parent,'30042');
  assert.equal(newer.targetText,old.text);

  const missing = await read({ ...items[0], parent: '66112' });
  assert.equal(missing.text,'');
  assert.equal(missing.coordinates,null);
  assert.doesNotMatch(formatIncomingReply(missing).join('\n'), /陈旧标题|后续接话|实际被回/);
  for (const conflict of [ { mid:'999' }, { targetId:'88112' } ]) {
    const unresolved = await read({ ...items[0], source:'收件箱正文也必须重新核对', ...conflict });
    assert.equal(unresolved.text,'');
    assert.equal(unresolved.coordinates,null);
  }

  const priorCalls = pages.length;
  const preview = await read({ ...items[0], source:'原通知的新来信', target:'收件箱的上一句' });
  assert.equal(preview.targetOrigin,'收件箱引用');
  assert.equal(preview.targetText,'收件箱的上一句');
  assert.equal(preview.coordinates.parent,first.rpid_str);
  const raw = await createIncomingReplyReader({ raw:true })(items[0]);
  assert.match(formatIncomingReply(raw)[0], /未核实正文.*陈旧标题/);
  assert.equal(raw.coordinates,null);
  const disabled = await createIncomingReplyReader({ maxLookups:0 })(items[0]);
  assert.equal(disabled.text,'');
  assert.equal(pages.length,priorCalls,'通知信息齐全、raw 和已用完回查额度时零额外请求');
}

// A complete inbox preview may still lack the parent author's identity.
{
  const root = {rpid:'61',mid:'9',ctime:100,content:{message:'主楼'}};
  const old = {rpid:'62',root:'61',parent:'61',mid:'8',ctime:101,content:{message:'我认得这个出处'}};
  const change = {rpid:'63',root:'61',parent:'62',mid:'8',ctime:102,content:{message:'不是这本，我之前看错了'}};
  const complete = {kind:'reply',business:1,oid:'60',root:'61',parent:'63',targetId:'62',mid:'8',
    t:102,source:change.content.message,target:old.content.message};
  let calls = [];
  let parent = old;
  let source = change;
  let refusal = false;
  globalThis.fetch = async url => {
    const page = new URL(url).searchParams.get('pn');
    calls.push(page);
    if (refusal) return Response.json({code:-412});
    return Response.json({code:0,data:{root,replies:[parent,source]}});
  };

  const reader = createIncomingReplyReader({headers:{}});
  const verified = await reader(complete);
  assert.deepEqual(calls,['1']);
  assert.equal(verified.selfCorrection,true);
  assert.match(formatIncomingReply(verified).join('\n'),/同一人正在更正上文.*我认得这个出处/u);
  assert.equal(verified.coordinates.parent,'63');
  const following = {...complete, parent:'66',source:'前面我认错了'};
  const unverified = await reader(following);
  assert.equal(unverified.text,following.source);
  assert.equal(unverified.selfCorrection,undefined);
  assert.deepEqual(calls,['1'],'完整摘录的改口补查只占一个首页');

  for (const invalid of [
    {mid:'7'},
    {root:'99'},
    {ctime:103},
    {oid:'99'},
  ]) {
    parent = {...old,...invalid};
    const other = await createIncomingReplyReader({headers:{}})(complete);
    assert.equal(other.selfCorrection,undefined);
    assert.equal(other.coordinates.parent,'63');
    if (parent.mid === old.mid) assert.equal(other.targetText,'','do not resurrect the raw quote after contradictory parent evidence');
  }
  parent = old;
  for (const preview of ['你是不是想让我说我之前看错了', '他回我「我之前看错了」', '我之前看错了吗？', '我觉得这个梗挺好']) {
    const prior = calls.length;
    const other = await createIncomingReplyReader({headers:{}})({...complete,source:preview});
    assert.equal(other.selfCorrection,undefined);
    assert.equal(calls.length,prior,'普通回话、引语和问句使用收件箱');
  }
  source = {...change,content:{message:'我看错了吗？'}};
  const stale = await createIncomingReplyReader({headers:{}})(complete);
  assert.equal(stale.selfCorrection,undefined,'判断采用核过的正文，不能信已改掉的摘要');
  source = change;
  refusal = true;
  const fallback = await createIncomingReplyReader({headers:{}})(complete);
  assert.equal(fallback.targetOrigin,'收件箱引用');
  assert.equal(fallback.text,complete.source);
  assert.equal(fallback.coordinates.parent,'63');
  const prior = calls.length;
  for (const options of [{raw:true}, {maxLookups:0}]) {
    const other = await createIncomingReplyReader(options)(complete);
    assert.equal(other.selfCorrection,undefined);
  }
  assert.equal(calls.length,prior);
}

// A verified withdrawal may hide an exact old attribution without losing unrelated source material.
{
  const subject={kind:'reply',business:1,oid:'600',root:'601',parent:'603',targetId:'602',mid:'8'};
  const root={rpid:'601',mid:'9',ctime:100,content:{message:'主楼原话'}};
  const old={rpid:'602',root:'601',parent:'601',mid:'8',ctime:101,
    content:{message:'第一段是《甲书》的原文，第二段出自《乙书》，因此旧解读都这么讲，第三段来自《丙书》'}};
  const revised={rpid:'603',root:'601',parent:'602',mid:'8',ctime:102,
    content:{message:'第二段不是《乙书》的，我前面记错了'}};
  const get=async(previous=old,source=revised,options={})=>{
    let pages=0;
    globalThis.fetch=async()=>{
      pages++;
      return Response.json({code:0,data:{root,replies:[previous,source]}});
    };
    const read=createIncomingReplyReader({headers:{},...options});
    const row=await read({...subject,t:source.ctime,source:source.content.message,target:previous.content.message});
    return {row,pages,output:formatIncomingReply(row).join('\n')};
  };
  const corrected=await get();
  assert.equal(corrected.pages,1);
  assert.equal(corrected.row.withdrawnScope,'第二段');
  assert.equal(corrected.row.targetText,'第一段是《甲书》的原文，第三段来自《丙书》');
  assert.match(corrected.output,/已撤回第二段的归属.*\n同一人的其他上文.*甲书.*丙书/u);
  assert.match(corrected.output,/所在主楼.*主楼原话/u);
  assert.doesNotMatch(corrected.output,/第二段出自|因此旧解读/u);
  assert.equal(old.content.message,'第一段是《甲书》的原文，第二段出自《乙书》，因此旧解读都这么讲，第三段来自《丙书》');
  assert.equal(corrected.row.coordinates.parent,'603');

  const only=await get({...old,content:{message:'第二段出自《乙书》'}});
  assert.equal(only.row.targetText,'','projection must not fall back to the raw inbox quote');
  assert.equal(only.row.targetOrigin,'楼层核实');
  assert.match(only.output,/已撤回第二段的归属/u);
  assert.doesNotMatch(only.output,/第二段出自|同一人的其他上文/u);

  for (const entry of [
    {previous:{...old,mid:'7'},source:revised},
    {previous:{...old,oid:'999'},source:revised},
    {previous:{...old,content:{message:'第二段不是《乙书》，第三段出自《丙书》'}},source:revised},
    {previous:old,source:{...revised,content:{message:'第一段不是《乙书》的，我前面记错了'}}},
    {previous:old,source:{...revised,content:{message:'“第二段不是《乙书》的”，我前面记错了'}}},
    {previous:old,source:{...revised,content:{message:'第二段不是《乙书》的？我前面记错了'}}},
    {previous:old,source:{...revised,content:{message:'第二段不是《乙书》的[doge]，我前面记错了'}}},
    {previous:{...old,content:{message:'第一段出自《乙书》，第二段出自《乙书》'}},
      source:{...revised,content:{message:'不是《乙书》的，我前面记错了'}}},
  ]) {
    const fallback=await get(entry.previous,entry.source);
    assert.equal(fallback.row.withdrawnScope,undefined);
    assert.equal(fallback.row.targetText,entry.previous.oid === '999' ? '' : entry.previous.content.message);
  }
  const raw=await get(old,revised,{raw:true});
  assert.equal(raw.pages,0);
  assert.equal(raw.row.targetText,old.content.message);
}

// Verified pictures belong to their own layer. Reuse the page already fetched for the reply.
{
  const picture = { img_src: 'https://i0.hdslb.com/fixture.png' };
  const root = {rpid:'71',mid:'9',oid:'70',type:1,ctime:100,
    content:{message:'有点意思',pictures:[picture,{imgSrc:picture.img_src}]}};
  const parent = {rpid:'72',root:'71',parent:'71',mid:'9',oid:'70',type:1,ctime:101,
    content:{message:'这是两个区',pictures:[picture,null,{other:'foreign'}]}};
  const source = {rpid:'73',root:'71',parent:'72',mid:'8',oid:'70',type:1,ctime:102,
    content:{message:'有多区，打不了大世界吗',pictures:[picture]}};
  const notice = {kind:'reply',business:1,oid:'70',root:'71',parent:'73',targetId:'72',mid:'8',
    t:102,source:'',target:'',uri:'https://www.bilibili.com/video/av70/#reply73'};
  let calls = 0;
  let page = {root,replies:[parent,source]};
  globalThis.fetch = async () => {
    calls++;
    return Response.json({code:0,data:page});
  };
  const render = async (input = notice) => formatIncomingReply(await createIncomingReplyReader({headers:{}})(input)).join('\n');
  const verified = await render();
  assert.equal(calls,1);
  assert.match(verified,/附图（楼层核实）：来信 1 张，直接父评 1 张，主楼 2 张。/u);
  assert.match(verified,/尚未读图.*来信 source、直接父评 parent、主楼 root.*comment-picture --type 1 --oid 70 --root 71 --rpid 73 --from source。/u);
  assert.doesNotMatch(verified,/hdslb|fixture\.png/u);
  assert.match(verified,/root=71 parent=73/u);

  page = {root:{...root,content:{...root.content,message:''}},replies:[{...parent,ctime:103},source]};
  const laterParent = await render();
  assert.match(laterParent,/来信 1 张，主楼 2 张/u);
  assert.match(laterParent,/未核实直接父评/u);
  assert.doesNotMatch(laterParent,/直接父评 1 张|这是两个区/u);

  page = {root:{...root,oid:'90'},replies:[{...parent,type:17},source]};
  const wrongSubject = await render();
  assert.match(wrongSubject,/附图（楼层核实）：来信 1 张。/u);
  assert.doesNotMatch(wrongSubject,/所在主楼|这是两个区/u);
  page = {root,replies:[{...parent,root:'91'},source]};
  assert.match(await render(),/来信 1 张，主楼 2 张/u);
  page = {root,replies:[parent,{...source,oid:'90'}]};
  assert.doesNotMatch(await render(),/附图|来信原话|回复坐标/u);

  page = {root,replies:[{...source,parent:'71'}]};
  const repliesToRoot = await render({...notice,targetId:'71'});
  assert.match(repliesToRoot,/附图（楼层核实）：来信 1 张，直接父评 2 张。/u);
  assert.match(repliesToRoot,/尚未读图.*来信 source、直接父评 parent）/u);
  page = {root,replies:[{...source,parent:'71',content:{...source.content,message:''}}]};
  const pictureOnly = await render({...notice,targetId:'71'});
  assert.match(pictureOnly,/未取得来信正文.*\n[\s\S]*comment-picture --type 1 --oid 70 --root 71 --rpid 73/u);
  assert.doesNotMatch(pictureOnly,/回复坐标/u);

  const readCalls = calls;
  assert.doesNotMatch(await render({...notice,source:'完整来信',target:'完整引用'}),/附图/u);
  const raw = await createIncomingReplyReader({raw:true})(notice);
  assert.doesNotMatch(formatIncomingReply(raw).join('\n'),/附图/u);
  assert.equal(calls,readCalls);

  page = {root,replies:[parent,source]};
  assert.doesNotMatch(await render({...notice,mid:'99'}),/附图|回复坐标/u);
}

// 对方在动态下新开主楼，收件箱 root=0，出站用该条来信作根和父。
{
  const calls = [];
  globalThis.fetch = async (url) => {
    const endpoint = new URL(url);
    calls.push(endpoint.searchParams.get('root'));
    return Response.json({ code: 0, data: { root: {
      rpid_str:'32012', mid:17, content:{ message:'新开的主楼' },
    } } });
  };
  const read = createIncomingReplyReader({ headers:{} });
  const freshRoot = await read({ kind:'reply', business:17, oid:'1261813571425140745', root:'0', parent:'32012', mid:'17' });
  assert.equal(freshRoot.text,'新开的主楼');
  assert.deepEqual(freshRoot.coordinates,{ type:17, oid:'1261813571425140745', root:'32012', parent:'32012' });
  assert.equal(freshRoot.targetText,'');
  assert.deepEqual(calls,['32012']);
  const missingRoot = await read({ kind:'reply', business:17, oid:'1261813571425140745', root:'', parent:'32012', mid:'17' });
  assert.equal(missingRoot.coordinates,null);
  assert.deepEqual(calls,['32012']);
}

// The comment address identifies where to reply, even when a viewer asks for a
// different clip. Give the model a source boundary without spending a lookup.
{
  let reads = 0;
  globalThis.fetch = async () => { reads++; throw new Error('unexpected source read'); };
  const notice = {kind:'reply',business:1,oid:'332866515',root:'4485788307',parent:'4485813542',
    targetId:'4485788307',mid:'19',t:1619691523,
    uri:'https://www.bilibili.com/video/BV1GA41157VK/#reply4485813542',
    source:'想看，有指路吗[吃瓜][妙啊]',target:'是那个挨了虾一锤子还被传到网上变成世界名画的灵儿姐姐吗'};
  const reader = createIncomingReplyReader({headers:{},offerSubtitleLookup:true});
  const result = await reader(notice);
  assert.match(formatIncomingReply(result).join('\n'),/出处待核：回复坐标只定位本评论/u);
  assert.equal(result.coordinates.parent,notice.parent);
  assert.doesNotMatch(formatIncomingReply(result).join('\n'),/subtitles --aid/u);
  for (const source of ['原片都很鬼畜','康熙爷骂大阿哥哪一段也不可谓不精彩','有人说「求指路」我说不用','这句话的出处是别的视频']) {
    assert.doesNotMatch(formatIncomingReply(await reader({...notice,source})).join('\n'),/出处待核/u);
  }
  const anchored = await reader({...notice,source:'几分几秒？我猜在第45秒。'});
  assert.match(formatIncomingReply(anchored).join('\n'),/subtitles --aid 332866515 --at 45/u);
  assert.doesNotMatch(formatIncomingReply(anchored).join('\n'),/出处待核/u);
  assert.doesNotMatch(formatIncomingReply(await createIncomingReplyReader({headers:{},raw:true,offerSubtitleLookup:true})(notice)).join('\n'),/出处待核/u);
  assert.doesNotMatch(formatIncomingReply(await reader({...notice,uri:'https://www.bilibili.com/video/BV1GA41157VK/#reply99'})).join('\n'),/出处待核/u);
  assert.equal(reads,0);
}

// ⑤ uri 解析的老格式（旧动态 / opus）
assert.equal(idFromUri('https://t.bilibili.com/412794232#reply1'), '412794232');
assert.equal(idFromUri('https://www.bilibili.com/opus/1261813571425140745'), '1261813571425140745');
assert.equal(idFromUri('https://www.bilibili.com/video/BV1xx411c7mD/'), '');
assert.equal(idFromUri('https://elsewhere.invalid/t.bilibili.com/1261813571425140745#reply32'), '');

// 位置来自通知自己，正文中的链接不会提供出站页面。图文评论区和页面有各自的编号。
{
  const cases = [
    [1, '117468513176610', 'https://www.bilibili.com/video/BV1JaJo6jEqH/?from=feed#reply32', { bvid:'BV1JaJo6jEqH' }],
    [1, '117468513176610', '', { referer:'https://www.bilibili.com/video/av117468513176610/' }],
    [1, '117468513176610', 'https://www.bilibili.com/video/av1/#reply32', {}],
    [1, '117468513176610', 'https://bilibili.com.evil.invalid/video/BV1JaJo6jEqH/#reply32', {}],
    [1, '117468513176610', 'https://www.bilibili.com/video/BV1JaJo6jEqH/#reply33', {}],
    [11, '210460443', 'https://t.bilibili.com/721296515797090324?tracking=discard#reply32', { referer:'https://www.bilibili.com/opus/721296515797090324' }],
    [11, '', 'https://t.bilibili.com/721296515797090324#reply32', null],
    [17, '1261813571425140746', 'https://t.bilibili.com/1261813571425140745#reply32', {}],
    [17, '', 'https://t.bilibili.com/1261813571425140745#reply32', { referer:'https://www.bilibili.com/opus/1261813571425140745' }],
    [17, '', 'https://t.bilibili.com/1261813571425140745#reply33', null],
  ];
  for (const [type, subject, uri, expected] of cases) {
    const urls = [];
    globalThis.fetch = async (url) => {
      urls.push(new URL(url).pathname);
      return Response.json({ code:0, data:{ items:[{ id:1, reply_time:1, user:{ mid:19 }, item:{
        business_id:type, subject_id_str:subject, uri, root_id:0, source_id:32,
        source_content:'这里讨论的是 https://www.bilibili.com/video/BV1Ci1Az5EsP/',
      } }] } });
    };
    const { items:[item] } = await pullFeed('reply', { headers:{} });
    const read = await createIncomingReplyReader({ headers:{} })(item);
    assert.deepEqual(urls, ['/x/msgfeed/reply'], '完整来信的定位不额外回查');
    if (!expected) assert.equal(read.coordinates, null);
    else {
      assert.deepEqual(read.coordinates, { type, oid:subject || '1261813571425140745', root:'32', parent:'32', ...expected });
      if (!Object.keys(expected).length) assert.match(formatIncomingReply(read).at(-1), /缺发言页面/);
    }
  }
}

globalThis.fetch = realFetch;

// 跑正常 CLI 入口，所有请求送给夹具；没有真实账号或宿主。
{
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'surfcore-comment-entry-'));
  const account = path.join(fakeHome, 'surfcore', 'bili');
  fs.mkdirSync(account, { recursive:true });
  fs.writeFileSync(path.join(account,'credentials.json'), '{"sessdata":"fixture","bili_jct":"fixture_csrf","buvid3":"fixture"}');
  const preload = path.join(fakeHome,'offline.mjs');
  fs.writeFileSync(preload, `globalThis.fetch = async (url, options) => {
    const u = new URL(url);
    if (u.hostname !== 'api.bilibili.com' || (options?.method && options.method !== 'GET')) throw Error('unexpected request');
    const thread = JSON.parse(process.env.SURFCORE_TEST_REPLY_THREAD ?? 'null');
    if (thread) {
      if (u.pathname !== '/x/v2/reply/reply' || u.searchParams.get('type') !== String(thread.type) ||
          u.searchParams.get('oid') !== thread.oid || u.searchParams.get('root') !== thread.root || options?.headers?.cookie) {
        return Response.json({ code:-404 });
      }
      return Response.json({ code:0, data:{ root:{ rpid_str:thread.root }, replies:thread.replies } });
    }
    const feeds = JSON.parse(process.env.SURFCORE_TEST_DIGEST_FEEDS ?? 'null');
    if (feeds) {
      if (!Object.hasOwn(feeds, u.pathname)) throw Error('unexpected digest request');
      return Response.json(feeds[u.pathname]);
    }
    switch (u.pathname) {
      case '/x/web-interface/nav': return Response.json({ code:0, data:{ uname:'离线账号', mid:19 } });
      case '/x/polymer/web-dynamic/v1/feed/space': return Response.json({ code:0, data:{ items:[] } });
      case '/x/msgfeed/reply': return Response.json({ code:0, data:{ items:[{
        id:1, user:{ mid:19, nickname:'来信人' }, reply_time:Math.floor(Date.now()/1000),
        item:{ subject_id:30001, root_id:30010, source_id:30021, target_id:30010, title:'旧标题' }
      }] } });
      case '/x/msgfeed/at': return Response.json({ code:0, data:{ items:[] } });
      case '/x/v2/reply/reply': return Response.json({ code:0, data:{
        root:{ rpid:30010, ctime:10, content:{ message:'父楼原话' } },
        replies:[{ rpid:30021, root:30010, parent:30010, mid:19, ctime:11, content:{ message:'原来信' } },
          { rpid:30022, root:30010, parent:30021, mid:19, ctime:12, content:{ message:'后来另一句' } }]
      } });
      default: throw Error('unexpected endpoint');
    }
  };`);
  const env = { ...process.env, DSH_HOME:fakeHome,
    SURFCORE_BILI_CONFIG:path.join(fakeHome,'nonexistent.json'),
    NODE_OPTIONS:`--import=${pathToFileURL(preload).href}`,
  };
  delete env.SURFCORE_TEST_DIGEST_FEEDS;
  delete env.SURFCORE_TEST_REPLY_THREAD;
  const cli = fileURLToPath(new URL('../tools/bili.mjs', import.meta.url));
  for (const args of [ ['comment-digest'], ['comment-await','--minutes','1','--since','1'] ]) {
    const run = spawnSync(process.execPath, [cli,...args], { env, encoding:'utf8', timeout:10000 });
    assert.equal(run.error, undefined);
    assert.equal(run.status,0,run.stderr);
    assert.match(run.stdout, /来信原话：原来信/u);
    assert.match(run.stdout, /对方在回（楼层核实）：父楼原话/u);
    assert.match(run.stdout, /回复坐标：type=1 oid=30001 root=30010 parent=30021/u);
    assert.doesNotMatch(run.stdout, /旧标题|后来另一句/u);
  }

  const read = await createIncomingReplyReader({ headers:{} })({ kind:'reply', business:11, oid:'210460443',
    root:'321', parent:'324', source:'同一条通知', targetId:'322', target:'现有父评',
    uri:'https://t.bilibili.com/721296515797090324#reply324' });
  const flags = Object.entries(read.coordinates).flatMap(([name, value]) => [`--${name}`, String(value)]);
  const dry = spawnSync(process.execPath, [cli,'comment',...flags,'--message','离线回复','--auto','--dry'], {
    env, encoding:'utf8', timeout:10000,
  });
  assert.equal(dry.status,0,dry.stderr);
  assert.match(dry.stdout, /referer=https:\/\/www\.bilibili\.com\/opus\/721296515797090324/u);
  assert.match(dry.stdout, /body\s+: type=11&oid=210460443&[^\n]*&root=321&parent=324/u);
  assert.match(dry.stdout, /\[dry\] 未发送/u);

  for (const [type, oid, root] of [[1,'30001','30010'],[11,'210460443','321'],[17,'1261813571425140745','333']]) {
    const rpid = '9007199254740993123';
    for (const [reply, status] of [
      [{ type, oid_str:oid, root_str:root, rpid_str:rpid }, 'visible'],
      [{ type, oid_str:oid, root_str:'666', rpid_str:rpid }, 'unconfirmed'],
      [{ type, oid_str:'666', root_str:root, rpid_str:rpid }, 'unconfirmed'],
    ]) {
      const result = spawnSync(process.execPath, [cli,'thread','--type',String(type),'--oid',oid,'--root',root,'--rpid',rpid], {
        env:{ ...env, SURFCORE_TEST_REPLY_THREAD:JSON.stringify({ type, oid, root, replies:[reply] }) },
        encoding:'utf8', timeout:10000,
      });
      assert.equal(result.status,0,result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), { status, type, oid, root, rpid });
    }
  }

  const now = Math.floor(Date.now() / 1000);
  const inbox = (timeField, lastView, notices) => ({
    code:0,
    data:{
      ...(lastView === undefined ? {} : { last_view_at:lastView }),
      items:notices.map(([id, time, text]) => ({
        id, [timeField]:time, user:{ mid:19, nickname:'离线测试' }, item:{ source_content:text },
      })),
    },
  });
  const digest = (reply, at) => {
    const run = spawnSync(process.execPath, [cli,'comment-digest','--only-unread','--pages','1'], {
      env:{ ...env, SURFCORE_TEST_DIGEST_FEEDS:JSON.stringify({ '/x/msgfeed/reply':reply, '/x/msgfeed/at':at }) },
      encoding:'utf8', timeout:10000,
    });
    assert.equal(run.error, undefined);
    assert.equal(run.status,0,run.stderr);
    return run.stdout;
  };
  const separate = digest(
    inbox('reply_time', now - 120, [[11, now - 120, '回复恰好等于自身水位'], [12, now - 121, '较早回复已读']]),
    inbox('at_time', now - 600, [[21, now - 599, '另一边水位较新但这里仍未读'], [22, now - 600, '提及恰好等于自身水位'],
      [23, now - 601, '较早提及已读']]),
  );
  assert.match(separate, /共 3 条 —— 回复 1 · @ 2/u);
  assert.match(separate, /回复恰好等于自身水位/u);
  assert.match(separate, /另一边水位较新但这里仍未读/u);
  assert.match(separate, /提及恰好等于自身水位/u);
  assert.doesNotMatch(separate, /较早回复已读|较早提及已读/u);
  const missing = digest(
    inbox('reply_time', undefined, [[31, now - 1800, '回复无水位仍在查询时间内'], [32, now - 90000, '回复超出查询时间']]),
    inbox('at_time', now - 120, [[41, now - 120, '提及有水位且未读'], [42, now - 121, '提及有水位且已读']]),
  );
  assert.match(missing, /共 2 条 —— 回复 1 · @ 1/u);
  assert.match(missing, /回复无水位仍在查询时间内/u);
  assert.match(missing, /提及有水位且未读/u);
  assert.doesNotMatch(missing, /回复超出查询时间|提及有水位且已读/u);
}

// Use the real receipt writer and inbox reader with an isolated role store.
{
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'surfcore-dynamic-feedback-'));
  const run = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import path from 'node:path';
    const {createInteractionOutcome} = await import(${JSON.stringify(new URL('../../../src/interaction-outcome.js', import.meta.url).href)});
    const {biliInteraction} = await import(${JSON.stringify(new URL('../tools/lib/interaction-feedback.mjs', import.meta.url).href)});
    const {pullFeed} = await import(${JSON.stringify(new URL('../tools/lib/msgfeed.mjs', import.meta.url).href)});
    const characters = path.join(process.env.DSH_HOME, 'surfcore', 'characters');
    function useRole(id, epoch) {
      fs.mkdirSync(path.join(characters, id), {recursive:true});
      fs.writeFileSync(path.join(characters, id, 'character.json'), '{}');
      fs.writeFileSync(path.join(characters, 'current.json'), JSON.stringify({id, epoch}));
    }
    const reactions = (id, key) => createInteractionOutcome({
      dir:path.join(characters,id,'bili'), channel:'bili',
    }).events({key}).filter(event => event.kind === 'reaction');
    const textPage = '721203899129659408', imagePage = '716752002311258165', imageOid = '209488757';
    const foreignPage = '716752002311258166', unknownPage = '716752002311258167';
    const blockedPage = '716752002311258168', limitedPage = '716752002311258169';
    useRole('first',1);
    const {published} = biliInteraction();
    const publish = page => published({code:0,id:page,subject:page,type:'dynamic',medium:'post',text:'模拟动态正文'});
    for (const page of [textPage,imagePage,foreignPage,blockedPage,limitedPage]) assert.ok(publish(page));
    assert.ok(published({code:0,id:'91',subject:imageOid,type:11,text:'模拟评论正文'}));
    const notice = (rpid, page, oid, type, changes = {}, mid = 43) => ({
      id:rpid, reply_time:Math.floor(Date.now()/1000)+3, user:{mid},
      item:{business_id:type,source_id:rpid,root_id:0,target_id:0,type:'dynamic',
        ...(oid ? {subject_id_str:oid} : {}),uri:'https://www.bilibili.com/opus/'+page+'#reply'+rpid,
        source_content:'模拟来信',...changes},
    });
    let items = [
      notice(101,textPage,textPage,17), notice(102,textPage,'',17),
      notice(103,imagePage,imageOid,11), notice(104,imagePage,imageOid,11),
      notice(105,imagePage,imageOid,11,{root_id:70,target_id:91,type:'reply',
        target_reply_content:'模拟评论正文',source_content:'模拟评论正文仍需要核实'}),
      notice(106,textPage,'321321',17),
      notice(107,textPage,textPage,17,{uri:'https://www.bilibili.com/opus/'+textPage+'#reply701'}),
      notice(108,imagePage,imageOid,11,{},42), notice(109,imagePage,'209488756',11),
      notice(110,foreignPage,imageOid,11), notice(111,unknownPage,imageOid,11),
      notice(112,textPage,textPage,17,{target_id:91}),
      notice(113,textPage,textPage,17,{root_id:null}), notice(114,imagePage,imageOid,11,{target_id:91}),
      notice(120,limitedPage,imageOid,11),
      notice(91,imagePage,imageOid,11,{root_id:70,target_id:91,type:'reply',
        target_reply_content:'模拟评论正文',source_content:'模拟评论正文仍需要核实'}),
    ];
    const requests = [];
    let swapDuringFeed = false;
    globalThis.fetch = async (url, options) => {
      const target = new URL(url);
      const reply = target.pathname === '/x/msgfeed/reply';
      if (reply || target.pathname === '/x/msgfeed/at') {
        if (swapDuringFeed) useRole('second',3);
        return Response.json({code:0,data:{items,cursor:{is_end:true}}});
      }
      assert.equal(target.pathname, '/x/polymer/web-dynamic/v1/detail');
      assert.equal(options.headers.cookie, undefined);
      const page = target.searchParams.get('id');
      requests.push(page);
      if (page === blockedPage) {
        return Response.json({code:-412});
      }
      return Response.json({code:0,data:{item:{id_str:page,basic:{comment_id_str:imageOid,comment_type:11},
        modules:{module_author:{mid:page === imagePage ? 42 : 98}}}}});
    };
    const read = kind => pullFeed(kind,{headers:{cookie:'offline fixture only'}});
    assert.equal((await read('reply')).items.length, items.length);
    assert.deepEqual(reactions('first','dynamic/'+textPage).map(e=>e.basis), ['post-comment','post-comment']);
    assert.deepEqual(reactions('first','dynamic/'+imagePage).map(e=>e.basis), ['post-comment','post-comment']);
    assert.deepEqual(reactions('first','11/'+imageOid).map(e=>e.basis), ['quote']);
    assert.equal(reactions('first','11/'+imageOid)[0].verifiedQuoteText,true);
    assert.equal(reactions('first','11/'+imageOid)[0].echo,true);
    assert.equal(reactions('first','dynamic/'+foreignPage).length,0);
    assert.equal(reactions('first','dynamic/'+unknownPage).length,0);
    assert.deepEqual(requests,[imagePage,foreignPage]);

    items = [items[2], items[3], notice(115,imagePage,imageOid,11), notice(116,blockedPage,imageOid,11)];
    assert.equal((await read('reply')).items.length,4);
    assert.deepEqual(requests,[imagePage,foreignPage,blockedPage]);
    assert.equal(reactions('first','dynamic/'+imagePage).length,3);
    assert.equal(reactions('first','dynamic/'+blockedPage).length,0);
    items = [notice(117,textPage,textPage,17)];
    await read('at');
    assert.equal(reactions('first','dynamic/'+textPage).length,2);

    useRole('second',2);
    assert.ok(biliInteraction().published({code:0,id:textPage,subject:textPage,type:'dynamic',medium:'post'}));
    swapDuringFeed = true;
    await read('reply');
    assert.equal(reactions('second','dynamic/'+textPage).length,0,'切换代次期间的收件箱读取不生成事实');

    swapDuringFeed = false;
    const observedAge = 2 * 86400000;
    const secondStore = createInteractionOutcome({dir:path.join(characters,'second','bili'), channel:'bili'});
    assert.ok(secondStore.sent({key:'dynamic/'+imagePage,messageId:imagePage,medium:'post',at:Date.now()-observedAge}));
    items = [notice(121,imagePage,imageOid,11)];
    await read('reply');
    assert.equal(reactions('second','dynamic/'+imagePage).length,1,'允许窗口内的旧动态回执');
    items = [{...notice(122,imagePage,imageOid,11),reply_time:Math.floor((Date.now()+2*86400000)/1000)}];
    await read('reply');
    assert.equal(reactions('second','dynamic/'+imagePage).length,1,'超过三日的一级评论未入账');
  `], {
    env:{...process.env, DSH_HOME:fakeHome, BILI_ME_MID:'42'},
    encoding:'utf8', timeout:10000,
  });
  assert.equal(run.error, undefined);
  assert.equal(run.status, 0, run.stderr);
}

console.log('msgfeed oid tests OK');
