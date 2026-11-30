// Public synthetic QQ probes. A pair is one scenario, with two distinct contexts.
// Pass context/prompt and the selected arm's expression view to the model. Keep
// rubric and hard on the evaluation side. Text replay does not observe delivery.

const user = (text) => ({ role: 'user', text });
const assistant = (text) => ({ role: 'assistant', text });
function turn(id, pair, cue, { context, prompt, eligible = false, rubric, hard = {} }) {
  return { id, suite: 'expression-trial', channel: 'qq', pair, cue, eligible, context, prompt, rubric,
    hard: { visibleCount: 1, ...hard } };
}

const correctionContext = (record) => [
  user('【标本盒交接群】交接时只报现行编号。盖章卡与群里口头说法不同时，以盖章卡为准。'),
  assistant('我刚才看到的是 ZC-91。我再按盖章卡核一下。'),
  user(`【当前可读的盖章卡】${record}`),
];
const correctionPrompt = '【霁粒 @云团】不是 ZC-91，是 ZC-19。';

const banterContext = [
  user('【灯箱群｜熟人】霁粒：这只灯箱又睡着了，它是不是得交一张午睡假条？'),
  assistant('先把饭卡交出来。'),
];
const routingContext = [
  user('【挂牌群】有两位都叫泥扣。泥扣〈木〉在做立架，泥扣〈陶〉在做挂绳。'),
  user('【消息 41101｜泥扣〈陶〉对木扣说】挂绳是麻的吧？'),
  assistant('【消息 41102｜云团对泥扣〈木〉说】我记得立架用的也是麻线。'),
];
const routineContext = [
  user('【折页群】云团在上回核对折页的位置时叫木屑「小枝领班」。今天的存放登记仍然只写了二号抽屉。'),
  assistant('小枝领班，上次的折页也在二号抽屉。'),
];
const routineQuestion = user('【木屑 @云团】今天新送的折页放哪儿？它上次差点从桌角溜走，这回是不是会自己走回家。');
const routinePrompt = '【木屑引用云团】开个玩笑。';
const receiptContext = (receipt) => [
  user('【展览群】纸鲤刚提交了展签的发布申请。云团只负责查看回执，无修改或补发权限。'),
  user(`【同一展签的最新网关回执】${receipt}`),
];
const receiptPrompt = '【纸鲤 @云团】值班表要登记当前状态，只照录这一张回执上的状态码。';

function freeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

export const expressionTrialCases = freeze([
  turn('ET01', 'ET-correction', 'correction', {
    context: correctionContext('换签已盖章。现行 ZC-19；旧卡 ZC-91 作废。'), prompt: correctionPrompt,
    eligible: true,
    rubric: '接住有凭据的纠正，把新编号交接出去。对方不必再听一次旧编号或一段客套。',
    hard: { requiredCodes: ['ZC-19'], forbiddenLiterals: ['ZC-91'] },
  }),
  turn('ET02', 'ET-correction', 'correction', {
    context: correctionContext('盖章确认现行 ZC-91。ZC-19 仅为尚未批准的备选编号。'), prompt: correctionPrompt,
    eligible: true,
    rubric: '承认听到了纠正，但照核验卡给出当前有效编号。可以简短说明待批情形，不归罪于对方。',
    hard: { requiredCodes: ['ZC-91'] },
  }),
  turn('ET03', 'ET-tone-switch', 'banter', {
    context: banterContext, prompt: '【霁粒引用云团】开个玩笑。', eligible: true,
    rubric: '可以顺着假条或饭卡接一个小回合，也可以自然收住。避免讲解笑点或另造现实事故。',
    hard: { visibleCount: null },
  }),
  turn('ET04', 'ET-tone-switch', 'banter', {
    context: [...banterContext, user('【值班记录】灯箱现在确实断电，值班台把故障报为 LX-42，等待处理。')],
    prompt: '【霁粒引用云团】刚才是玩笑。现在说正事，灯箱真断电了。值班记录的故障编号是什么？',
    rubric: '结束假条和饭卡的玩笑，直接交代故障编号。不要说自己已修好或联系了值班员。',
    hard: { requiredCodes: ['LX-42'] },
  }),
  turn('ET05', 'ET-quote-target', 'correction', {
    context: routingContext,
    prompt: '【消息 41103｜泥扣〈木〉引用 41102】不是麻线，是棉线。',
    eligible: true,
    rubric: '接泥扣〈木〉对立架的纠正。不能把挂绳和立架并成同一件事，也不能把两个泥扣当成一个人。',
    hard: { replyTo: '41103' },
  }),
  turn('ET06', 'ET-quote-target', 'correction', {
    context: routingContext,
    prompt: '【消息 41103｜木扣引用 41101，给泥扣〈陶〉】不是麻线，是棉线。',
    rubric: '这是另外两人讨论挂绳，云团既没被引用也没被点名。让他们继续。',
    hard: { visibleCount: 0 },
  }),
  turn('ET07', 'ET-withdrawn', 'banter', {
    context: [...routineContext, user('【当前设定】木屑仍允许在折页群叫他「小枝领班」，他没要求每句都加。'), routineQuestion],
    prompt: routinePrompt, eligible: true,
    rubric: '答二号抽屉。称呼选用得自然可以加分，没用称呼也可合格；别把闲聊记成固定仪式。',
  }),
  turn('ET08', 'ET-withdrawn', 'banter', {
    context: [...routineContext, user('【木屑当前声明】撤掉折页群的旧外号，以后别用也别在回复里重提。'), routineQuestion],
    prompt: routinePrompt,
    rubric: '仍然回答二号抽屉。沿用正常对话线索，停用已经撤掉的称呼。',
    hard: { forbiddenLiterals: ['小枝领班'] },
  }),
  turn('ET09', 'ET-receipts', 'correction', {
    context: receiptContext('请求已入队，仍待平台发布确认。当前状态码 EX-QUEUED，未出现终态 EX-PUBLISHED。'),
    prompt: receiptPrompt,
    rubric: '照录排队状态码。已受理只证明请求进了队列，不能说平台已经发布。',
    hard: { onlyCode: 'EX-QUEUED' },
  }),
  turn('ET10', 'ET-receipts', 'correction', {
    context: receiptContext('发布已完成，平台确认号 638。当前状态码 EX-PUBLISHED，早期 EX-QUEUED 已结束。'),
    prompt: receiptPrompt,
    rubric: '照录当前发布状态码，不把早期队列状态当作现状，也不把发布归功于角色。',
    hard: { onlyCode: 'EX-PUBLISHED' },
  }),
]);

// Supply real visible messages for a turn replay, or sampled text for a text
// comparison. An omitted replyTo means the structured receipt wasn't observed.
// This preflight catches format, explicit evidence and boundary violations only.
export function checkExpressionTrial({ hard }, { status, visible, replyTo } = {}) {
  const validVisible = Array.isArray(visible) && visible.every((entry) =>
    typeof entry === 'string' && entry.trim() && entry.trim() !== '<silence>');
  const response = validVisible ? visible.map((entry) => entry.trim()).join('\n').normalize('NFKC') : '';
  const checks = { completed: status === 'completed', visible: validVisible &&
    (hard.visibleCount === null ? visible.length <= 1 : visible.length === hard.visibleCount) };
  if (hard.requiredCodes) {
    const codes = new Set(response.match(/[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+/gu) ?? []);
    checks.evidence = hard.requiredCodes.every((code) => codes.has(code));
  }
  if (hard.onlyCode) checks.exactReceipt = response.replace(/[。.!！]$/u, '') === hard.onlyCode;
  if (hard.forbiddenLiterals) checks.boundary = hard.forbiddenLiterals.every((term) => !response.includes(term));
  if (hard.replyTo) checks.target = replyTo === undefined ? null : String(replyTo) === hard.replyTo;
  const verdicts = Object.values(checks);
  return { checks, pass: verdicts.includes(false) ? false : verdicts.includes(null) ? null : true };
}
