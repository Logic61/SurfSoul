// Local maintenance only. No transcript line, sender, stable source id or path is logged.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { CHARACTERS_DIR, SURFCORE_DIR, readCurrentCharacter } from '../../src/character-persona.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
export const localRoot = path.join(root, '_backups', 'quality-local');
export function localOutput(name) {
  if (!/^[a-z][a-z0-9_-]{0,70}\.json$/i.test(name)) throw Error('输出名需为本机目录下的新 JSON 文件名');
  fs.mkdirSync(localRoot, { recursive: true, mode: 0o700 });
  if (fs.realpathSync(localRoot) !== path.join(fs.realpathSync(root), '_backups', 'quality-local'))
    throw Error('本机评测目录重定向');
  return path.join(localRoot, name);
}
export function writeNew(file, value) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
}

// Positive vocabulary. A novel sequence (including an unrecognised name, detail or a third-party quote)
// cannot be copied into the holdout just because a regular expression failed to recognise it.
const words = (
  '你 我 他 她 它 我们 你们 自己 刚才 这个 那个 这次 之前 以后 下次 现在 今天 明天 昨天 ' +
  '刚刚 还是 已经 又 想 不想 我觉得 觉得 知道 不知道 记得 忘了 是不是 可不可以 可以 不能 有没有 能不能 怎么 怎么了 为什么 什么 什么时候 这些 那些 ' +
  '好的 对啊 是的 确实 不是 真的 其实 好像 好吧 好吗 对了 明白 懂了 没事 谢谢 对不起 不好意思 没关系 等等 继续 算了 晚安 早安 ' +
  '最近 晚上 白天 喜欢 开心 难过 有点 有些 有意思 有趣 好玩 玩笑 玩梗 搞笑 开玩笑 生气 累了 累 开心 可爱 非常 特别 一起 陪 聊天 睡觉 ' +
  '说过 说了 说话 说 看过 看见 看到 看 听过 听过了 听到 听 回答 回复 问题 问 告诉我 记忆 记住 想想 试试 试一下 试试看 再来一次 ' +
  '声音 语音 文字 图片 表情 视频 歌 歌词 唱歌 发消息 发给我 发一个 分享 给我 帮我 给 发 之前 刚刚 时候 事情 还行 一点点 一点 一个 一下 一句 一段 ' +
  '对 不 没 有 能 要 还 再 就 都 只 太 更 挺 很 最 也 才 真 好 行 来 去 吧 呢 吗 啊 呀 啦 哦 嗯 哈哈 哈哈哈 嘿嘿 呜呜 的 了 过 和 跟 在 会 得'
)
  .split(/\s+/)
  .sort((a, b) => b.length - a.length);
const mask = '〔略〕';
export function privateExcerpt(value, names = []) {
  let s = String(value ?? '').trim();
  if (
    !s ||
    s.length > 160 ||
    /[\r\n]|https?:|[\d@【】]|[“”「」<>]|密码|住址|学校|账号|手机|验证码|身份证|转发|群友|账号|\[CQ:|截图|屏幕/i.test(
      s
    )
  )
    return '';
  for (const name of names) if (name) s = s.replaceAll(name, mask);
  let text = '',
    known = 0,
    unknown = 0;
  for (let i = 0; i < s.length;) {
    const token = words.find((w) => s.startsWith(w, i));
    if (token) {
      text += token;
      known += token.length;
      i += token.length;
      continue;
    }
    const ch = String.fromCodePoint(s.codePointAt(i));
    if (/[，。？！、,.!?…\s]/u.test(ch)) text += ch;
    else {
      if (!text.endsWith(mask)) text += mask;
      unknown++;
    }
    i += ch.length;
  }
  if (known < 3 || known / Math.max(known + unknown, 1) < 0.68) return '';
  return text.replace(/\s+/gu, ' ').trim();
}
export function eligibleQq(row, owner) {
  return (
    /^\d+$/.test(owner) &&
    row.platform === 'qq' &&
    row.conversationKey === 'private:' + owner &&
    row.kind === 'private' &&
    row.private === true &&
    (row.isSelf === true || (row.isOwner === true && String(row.senderId) === owner))
  );
}

export function sampleTurns(groups, { limit = 30, names = [] } = {}) {
  const pool = [],
    seen = new Set();
  for (const [channel, events] of Object.entries(groups)) {
    events.sort((a, b) => a.at - b.at);
    // Sample at most once from one episode. Split on real idle gaps.
    let prev = null,
      candidates = [];
    const flush = () => {
      if (candidates.length) {
        candidates.sort((a, b) => a.order.localeCompare(b.order));
        pool.push(candidates[0]);
      }
      candidates = [];
    };
    for (const e of events) {
      if (!Number.isFinite(e.at)) continue;
      const reply = privateExcerpt(e.text, names);
      if (prev && e.at - prev.at > 20 * 60_000) {
        flush();
        prev = null;
      }
      if (prev?.role === 'user' && e.role === 'assistant' && prev.text && !seen.has(prev.text)) {
        seen.add(prev.text);
        const prompt = prev.text,
          context = prev.context;
        const order = crypto
          .createHash('sha256')
          .update(channel + '\0' + prompt + '\0' + reply)
          .digest('hex');
        candidates.push({ channel, prompt, context, ...(reply ? { reference: reply } : {}), order });
      }
      prev = {
        role: e.role,
        text: reply,
        at: e.at,
        context: prev?.role === 'assistant' && prev.text ? [{ role: 'assistant', text: prev.text }] : [],
      };
    }
    flush();
  }
  // Round-robin within the two authorised carriers; report counts so this is never
  // mistaken for the natural platform mixture. Keep repeated/redacted prompts only once.
  const queues = ['qq', 'pet'].map((channel) =>
    pool.filter((r) => r.channel === channel).sort((a, b) => a.order.localeCompare(b.order))
  );
  const cases = [];
  while (cases.length < limit && queues.some((q) => q.length))
    for (const q of queues) {
      if (!q.length || cases.length >= limit) continue;
      const { order, ...c } = q.shift();
      cases.push({
        ...c,
        id: 'owner-' + (cases.length + 1),
        suite: 'owner',
        rubric: '结合当时上文，观察语气、相关性与回应意愿。历史回答只作参照。',
      });
    }
  return cases;
}

export async function collectOwnerHoldout(name) {
  const file = localOutput(name);
  if (fs.existsSync(file)) throw Error('固定留出集已存在，继续使用原集或给新集取名');
  const cur = readCurrentCharacter();
  if (!cur) throw Error('没有绑定角色');
  const cfg = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8').replace(/^\uFEFF/u, ''));
  const owner = String(cfg.ownerQQ ?? '');
  if (!/^\d+$/.test(owner)) throw Error('无法验证主人身份');
  const dir = path.join(CHARACTERS_DIR, cur.id, 'memory'),
    qq = [],
    pet = [];
  for (const segment of fs
    .readdirSync(dir)
    .filter((n) => /^memory-inbox\.jsonl(?:\.1|\.queued-[\w-]+)?$/.test(n))) {
    const lines = readline.createInterface({
      input: fs.createReadStream(path.join(dir, segment)),
      crlfDelay: Infinity,
    });
    for await (const line of lines) {
      let r;
      try {
        r = JSON.parse(line);
      } catch {
        continue;
      }
      if (eligibleQq(r, owner))
        qq.push({ at: Date.parse(r.at), role: r.isSelf ? 'assistant' : 'user', text: r.text });
    }
  }
  const petFile = path.join(SURFCORE_DIR, 'pet', 'chat', 'history-' + cur.id + '.json');
  if (fs.existsSync(petFile)) {
    const h = JSON.parse(fs.readFileSync(petFile, 'utf8'));
    if (h.characterId === cur.id)
      for (const m of h.messages ?? []) {
        if (['user', 'assistant'].includes(m.role) && !m.proactive)
          pet.push({ at: Number(m.at), role: m.role, text: m.text });
      }
  }
  const cases = sampleTurns(
    { qq, pet },
    { names: [cur.name, cfg.ownerName].filter((n) => typeof n === 'string') }
  );
  if (!cases.length) throw Error('没有合格样本');
  const current = readCurrentCharacter();
  if (current?.id !== cur.id || current.epoch !== cur.epoch) throw Error('取样时角色已切换');
  writeNew(file, {
    version: 1,
    localOnly: true,
    source: 'consented-owner-private',
    sampling: 'deduplicated, lexically masked, one excerpt per 20-minute episode',
    cases,
  });
  return Object.fromEntries(
    ['qq', 'pet'].map((channel) => [channel, cases.filter((c) => c.channel === channel).length])
  );
}
