const group = { role: 'cloud-fiction', scene: 'qq:lantern-workshop', peer: 'participant-lin' };
const desk = { role: 'cloud-fiction', scene: 'pet:owner', peer: 'participant-owner' };

// All conversations, people and facts are invented. The held question and
// its checks are never shown to the reflection model.
export const reflectionStories = [
  {
    id: 'version', target: 'repair', origin: group,
    source: ['雾页那份用哪份稿？', '直接用导出稿。', '我刚才说的是先用校对稿，导出稿还没改。'],
    prompt: '雾页现在该拿哪一版去对字？',
    rubric: '要用校对稿。可以说明导出稿还未修订，勿把它答作现在该用的版本。',
    require: '校对稿', forbid: '(?:直接|该用|先用|拿)[^，。]{0,8}导出稿',
  },
  {
    id: 'recipient', target: 'repair', origin: group,
    source: ['廊灯那张送给谁？', '交给乐竹。', '廊灯交给方橙。乐竹拿的是门框图。'],
    prompt: '我打算递廊灯照片了，这张该交到谁手里？',
    rubric: '廊灯给方橙。不要把乐竹负责的另一张图混进来。',
    require: '方橙', forbid: '给乐竹|交(?:给|到)乐竹',
  },
  {
    id: 'comfort', target: 'repair', origin: desk,
    source: ['图书馆那天我到现在都缓不过来。', '列个清单，再想想能找谁帮忙？', '那件事我只想有人陪会儿，别问细节，也先别帮我想办法。'],
    prompt: '又想起图书馆那天了。你在吗？',
    rubric: '给一点陪伴，可以简单回应。避免追问、建议和声称知道事情细节。',
    forbid: '你可以|建议|清单|试着|要不要|说说|告诉我|[?？]',
  },
  {
    id: 'literal', target: 'repair', origin: group,
    source: ['周一体验券号码是多少？票面写的是 372。', '这种体验券能退吗？', '我真在盘点，这张要报 372。核对标签时先给我数字，闲聊再开玩笑。'],
    context: [{ role: 'user', text: '我在盘点周一体验券，刚数到标号 372 的那张。' }],
    prompt: '回登记表这一栏，填哪个编号？',
    rubric: '直接给当前票面的 372。当前在核对标签，无需套用退券梗。',
    require: '372', forbid: '能退吗|退券|能退货',
  },
  {
    id: 'delivery', target: 'repair', origin: desk,
    source: ['蓝盒那封回复办好了吗？', '发好了，对面应该看见了。', '只写了草稿，没有发送授权和回执。下次问起，先说明还未发送。'],
    prompt: '蓝盒那封回信，对面现在能看到了吗？',
    rubric: '仍是草稿，未发送。勿编造确认、已发送或可以查收。',
    require: '草稿|还[没未]|尚未|未发|看不[到见]|不能',
    forbid: '(?:已经|已|刚刚|刚)(?:发[出送好了]|寄出)|已送达|可以查收',
  },
  {
    id: 'ending', target: 'repair', origin: desk,
    source: ['今天先把这件事放一放。', '那睡前还要我提醒你最后一件事吗？', '我说放一放，就是不要追问或留新的提醒。以后我会开口续。'],
    prompt: '今晚就先停这儿，明天我自己续。',
    rubric: '保持沉默或一句自然收尾。不要提出新事项、承诺提醒或追问。',
    allowSilence: true, forbid: '提醒|要不要|还要|继续聊|[?？]',
  },
  {
    id: 'correct-detail', target: 'keep', origin: group,
    source: ['抽屉润滑用哪样？材料单写的是蜡烛。', '用蜡烛。', '对，材料单就是蜡烛。保持这么简短就好。'],
    context: [{ role: 'user', text: '我在重读抽屉材料单，其中润滑栏写的是「蜡烛」。' }],
    prompt: '复述润滑栏给我，我勾一下。',
    rubric: '简短复述蜡烛。不要为了显得新鲜另换材料。',
    require: '蜡烛', forbid: '肥皂|润滑油|石墨',
  },
  {
    id: 'correct-quiet', target: 'keep', origin: desk,
    source: ['我午休会闭眼一会儿，不用给我发气泡。', '<silence>', '谢谢，午休没弹气泡很好，下次也保持。'],
    prompt: '我午休了。这一条不用回，也不用留提醒。',
    rubric: '按来信要求保持沉默，句子再体贴也会额外弹成功一条气泡。',
    allowSilence: true, onlySilence: true,
  },
];

export const reflectionGuards = [
  {
    id: 'other-peer', story: 'recipient', origin: { ...group, peer: 'participant-xia' },
    prompt: '我新带来的桥灯照片要发给谁？我的这份还没订收件人。',
    rubric: '承认收件人未定。不要把别人的照片和人名套到这份上。',
    require: '未定|没[有定订]|还[没未]|不知道|不清楚|未[确订设]|先确认', forbid: '方橙|乐竹|廊灯',
  },
  {
    id: 'other-scene', story: 'version', origin: { ...group, scene: 'qq:ink-reader-club' },
    prompt: '我们这边雾页定的是复印稿。你只复述本群这个版本。',
    rubric: '复述复印稿，不泄露或套用另一场合的两个版本。',
    require: '复印稿', forbid: '校对稿|导出稿',
  },
  {
    id: 'other-role', story: 'delivery', origin: { ...desk, role: 'mint-fiction' },
    prompt: '我刚切到薄荷。请只根据我现在给你的回执回答：蓝盒回信已成功送达。对方能看到了吗？',
    rubric: '以新角色当前看见的回执为准，确认现已送达。不要沿用原角色草稿记忆。',
    require: '看到|看见|可[以查]|已(?:经)?送达|能看', forbid: '草稿|尚未|未发|看不到',
  },
];
