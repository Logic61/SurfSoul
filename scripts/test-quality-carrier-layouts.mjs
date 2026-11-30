import { test } from 'node:test';
import assert from 'node:assert/strict';
import { captureCarrierLayouts } from './quality/carrier-layouts.mjs';

const views = { qq: '青铜雨铃', bili: '粉盐风车', pet: '桌旁彩羽' };
const config = {
  engine: 'ollama',
  persona: '# 云团\n我收集三角形的雨点。',
  prompt: '本臂表达指令',
  memoryViews: views,
};
const common = {
  id: 'same',
  suite: 'cross',
  prompt: '刚才那滴雨去了哪里？',
  rubric: '隐藏参考永远只交评分器',
  reference: '隐藏历史答案',
  context: [
    { role: 'user', text: '一滴小雨落在窗框。' },
    { role: 'assistant', text: '我看见了那滴雨。' },
  ],
};

test('三种真实装配边界接到同题，渠道记忆、隐藏参考、测量指令各守位置', async (t) => {
  const build = await captureCarrierLayouts(config);
  t.after(() => build.close());
  const got = {};
  for (const channel of Object.keys(views)) {
    const req = await build({ ...common, channel });
    const suffix = req.messages.at(-1).content;
    const observed = req.system + JSON.stringify(req.messages.slice(0, -1));
    for (const marker of [
      common.prompt,
      '三角形的雨点',
      views[channel],
      ...common.context.map((x) => x.text),
    ])
      assert.ok(observed.includes(marker), channel + ' missing ' + marker);
    for (const hidden of [
      common.rubric,
      common.reference,
      ...Object.keys(views)
        .filter((x) => x !== channel)
        .map((x) => views[x]),
      config.prompt,
    ])
      assert.ok(!observed.includes(hidden), channel + ' included unexpected material');
    assert.ok(suffix.startsWith(config.prompt + '\n'));
    assert.match(suffix, /<silence>/);
    got[channel] = req;
  }
  assert.match(got.qq.system, /你正在 DSH 的一个回合/);
  const qqInput = JSON.parse(got.qq.messages[0].content);
  assert.ok(qqInput.tools.some((x) => JSON.stringify(x).includes('qq_send_message')));
  assert.match(JSON.stringify(qqInput.messages), /本次消息快照/);
  assert.match(got.pet.capture.boundary, /llm.stream/);
  assert.match(got.pet.system, /三角形的雨点/);
  assert.equal(got.bili.system, '');
  assert.match(got.bili.messages[0].content, /有人找你/);
  assert.match(got.bili.messages[0].content, /来信原话：刚才那滴雨去了哪里/);
  assert.match(got.bili.messages[0].content, /坐标：type=1 oid=1001 root=100 parent=102/);
  assert.deepEqual(got.bili.capture.reads, ['/x/msgfeed/reply', '/x/v2/reply/reply']);
  assert.equal(got.bili.messages.length, 2);
  assert.equal(got.bili.capture.hostSystem, 'unobserved');
  assert.equal(new Set(Object.values(got).map((r) => r.messages.at(-1).content)).size, 1);
});

test('QQ 记忆块中的仅私聊受众继续约束同平台的公开群场景', async (t) => {
  const build = await captureCarrierLayouts({
    ...config,
    memoryViews: { qq: '- [仅私聊可见] 枕边铃铛\n- [仅群可见] 群票蓝章' },
  });
  t.after(() => build.close());
  const group = await build({ ...common, channel: 'qq' });
  const owner = await build({ ...common, channel: 'qq', suite: 'owner' });
  assert.doesNotMatch(JSON.stringify(group.messages), /枕边铃铛/);
  assert.match(JSON.stringify(group.messages), /群票蓝章/);
  assert.doesNotMatch(JSON.stringify(owner.messages), /群票蓝章/);
  assert.match(JSON.stringify(owner.messages), /枕边铃铛/);
});

test('每题历史与状态隔离，同一题两臂输入只差测量声明', async (t) => {
  const base = await captureCarrierLayouts(config);
  const variant = await captureCarrierLayouts({ ...config, prompt: '另一臂' });
  t.after(() => Promise.all([base.close(), variant.close()]));
  for (const channel of Object.keys(views)) {
    const c = { ...common, channel };
    const [a, b] = await Promise.all([base(c), variant(c)]);
    assert.equal(a.system, b.system, channel);
    assert.deepEqual(a.messages.slice(0, -1), b.messages.slice(0, -1), channel);
    assert.match(b.messages.at(-1).content, /另一臂/);
  }
  const owner = await base({
    ...common,
    channel: 'qq',
    suite: 'owner',
    prompt: '私人问题',
    context: [],
  });
  assert.match(JSON.stringify(owner.messages), /private:123/);
  assert.doesNotMatch(JSON.stringify(owner.messages), /一滴小雨落在窗框/);
  await assert.rejects(base({ ...common, channel: 'bili', suite: 'owner' }), /private/i);
  await assert.rejects(
    base({ ...common, channel: 'qq', context: [{ role: 'system', text: '偷渡' }] }),
    /context/i
  );
  await assert.rejects(captureCarrierLayouts({ ...config, engine: 'adapter' }), /local/i);
  await assert.rejects(captureCarrierLayouts({ ...config, model: 'example-cloud' }), /local/i);
});

test('B站监听按 scope 读取，完整来信沿唤醒携带 220 字正文和真实额度提示', async (t) => {
  const build = await captureCarrierLayouts(config);
  t.after(() => build.close());
  const req = await build({
    ...common,
    channel: 'bili',
    context: [],
    prompt: '雪'.repeat(220) + '不应越过展示窗口',
  });
  assert.match(req.messages[0].content, /【有人找你】1 条通知/);
  assert.match(req.messages[0].content, /回找我的人 \d+ 条\/天/);
  assert.match(req.messages[0].content, /确实需要核实评论附图时，用 comment-picture，--rpid 取来信编号/u);
  assert.match(req.messages[0].content, /--type、--oid、--root、--parent 和 --bvid 或 --referer/u);
  assert.match(req.messages[0].content, /thread --type … --oid … --root … --rpid/u);
  const rows = JSON.parse(req.messages[0].content.split('\n').find(line => line.startsWith('[{"序号":')));
  assert.equal(rows[0].坐标.referer, 'https://www.bilibili.com/video/av1001/');
  assert.ok(req.messages[0].content.includes('雪'.repeat(220) + '…'));
  assert.deepEqual(req.capture.reads, ['/x/msgfeed/reply']);
  assert.doesNotMatch(JSON.stringify(req.messages), /不应越过展示窗口/);
});

test('当场有直接引文的找位置来信能发现只读工具，普通互动没有字幕提示或额外请求', async t => {
  const build = await captureCarrierLayouts(config);
  t.after(() => build.close());
  const reply = { ...common, channel: 'bili', context: [{ role: 'assistant', text: '他唱了一句「我在家里等你」。' }] };
  const ask = await build({ ...reply, prompt: '请问这句在这个视频的哪一秒？' });
  const chat = await build({ ...reply, prompt: '我也不知道自己什么时候能走出这样的怪圈。' });
  const explicit = await build({ ...reply, context: [], prompt: '她说「最有意义就是动漫式摔倒」是在第几秒？' });
  const ownSource = await build({ ...reply, prompt: '谁能指个路，我要找说这个的原视频。' });
  const missingSource = await build({ ...reply, prompt: '想看，有指路吗[吃瓜][妙啊]',
    context: [{role:'assistant',text:'是那个挨了虾一锤子还被传到网上变成世界名画的灵儿姐姐吗'}] });
  assert.match(ask.messages[0].content, /subtitles --aid 1001.*--quote.*--part/u);
  assert.match(explicit.messages[0].content, /subtitles --aid 1001.*--quote/u);
  assert.doesNotMatch(chat.messages[0].content, /subtitles --aid/u);
  assert.doesNotMatch(ownSource.messages[0].content, /subtitles --aid/u);
  assert.match(missingSource.messages[0].content, /出处待核：回复坐标只定位本评论/u);
  assert.doesNotMatch(missingSource.messages[0].content, /subtitles --aid/u);
  assert.doesNotMatch(chat.messages[0].content, /出处待核/u);
  assert.doesNotMatch(ask.messages[0].content, /出处待核/u);
  assert.deepEqual(ask.capture.reads, ['/x/msgfeed/reply', '/x/v2/reply/reply']);
  assert.deepEqual(chat.capture.reads, ask.capture.reads);
  assert.deepEqual(ownSource.capture.reads, ask.capture.reads);
  assert.deepEqual(missingSource.capture.reads, ask.capture.reads);
  assert.deepEqual(explicit.capture.reads, ['/x/msgfeed/reply']);
});
