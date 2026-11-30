import { DEFAULT_BILI_FISH_GUARD, normalizeBiliFishGuard } from './fish-guard.mjs';
import { DEFAULT_LIMITS, normalizeLimits } from './limits.mjs';
import { normalizeDynamics } from './kinds.mjs';
import { clone, deepMerge, isPlainObject, finiteNumber } from './config-values.mjs';

export const biliSandbox = value => value === 'danger-full-access' ? value : 'workspace-write';
export const DEFAULTS = {
  persona: {
    name: '<角色名>',
    ownerTitle: '你',      // 助手怎么称呼使用者
    selfClaim: '我',       // 助手怎么自称
    diaryTitle: '今日摘要', // diary show 的标题（想用自己的口吻就改这里）
  },
  preferences: {
    like: ['AI 工具与插件', '鬼畜与怀旧向剪辑', '猫咪', 'Live2D/模型'],
    dislike: ['带货', '擦边', '标题党', '纯搬运'],
    // 每个偏好关键词的权重（0~5；0 = 停用，1 = 默认）。键名就是关键词本身。
    weights: {},
  },
  notify: { type: 'none', url: '', template: 'text', cmd: '' },   // none | desktop | webhook | command（见 commands/notify.mjs）
  aliases: [],                  // 历史昵称（兜底用；当前昵称仍从 nav 动态读）
  // 使用者本人（分享型评论要 @ 的人）：mid 用于白名单/查询，name 用于正文里的 @昵称
  // （acc/info 查询会风控，所以 name 缓存一份；改过就用 thread 的 `@到:` 验一下）
  owner: { mid: '', name: '' },
  self: { mid: '', name: '' },
  diary: { push: true, enabled: true },
  toolsPath: '',
  quota: { shareDaily: 3 },
  // 四本账的硬闸门（2026-10-22 从代码搬到配置；设置页可改）。默认值与旧行为一致。
  //   普通评论 / 回找我的人 / 主动搭话 / 动态回复 / 各冷却。
  limits: { ...DEFAULT_LIMITS },
  // 四类动态（2026-10-22 可编辑）：总开关、两条之间的最小间隔、每类的时段/长度/开头。
  //   kinds 里只存"被改过的字段"；缺省值在 tools/lib/kinds.mjs 的 DEFAULT_KINDS。
  dynamics: { enabled: true, gapMin: 30, kinds: {} },
  // 2026-10-23 用户定：默认发自己的动态（视频卡片），不再默认评论区 @ 主人。
  share: { enabled: true, via: 'dynamic', minScore: 13, silentAfterDays: 3, decayPerDay: 1 },  // 分享型开关与评分阈值
  // 倾听（2026-10-18 补默认值，与设置页对齐）：评论区 + 直播间
  listen: { comment: true, commentIntervalSec: 300, scope: 'both', oncePerPerson: false, allDay: false, dm: false, live: false, liveRoom: '', liveScope: 'owner' },
  // 作息：windows[] = 每天允许醒来的时段（每个窗口 = 一次机会）；maxWakesPerDay 缺省 = 窗口数（硬上限 3）
  night: { windows: [{ start: '20:00', end: '24:00', wakes: 1 }], skipChance: 0.3, maxVideos: 5, minGapMin: 20 },
  // 评论区鱼群保护：鱼太多不发新楼层；优先回鱼；给鱼点赞（设置页可改）。
  fishGuard: DEFAULT_BILI_FISH_GUARD,
  agent: { sandbox: 'workspace-write' },
}

function normalizeKeywordList(value) {
  const source = Array.isArray(value) ? value : String(value ?? '').split(/[,，、\n]/);
  const out = [];
  const seen = new Set();
  for (const raw of source) {
    const label = String(raw ?? '').replace(/\s+/g, ' ').trim();
    if (!label) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(label.slice(0, 40));
    if (out.length >= 40) break;
  }
  return out;
}

/**
 * 偏好权重：只保留当前 like / keywords 里存在的词；0~5，保留两位小数。
 * 删掉关键词后它的权重也一起清掉，避免配置里越积越多的孤儿键。
 */
function normalizePreferenceWeights(value, labels) {
  if (!isPlainObject(value)) return {};
  const known = new Map(labels.map((label) => [label.toLowerCase(), label]));
  const out = {};
  for (const [rawKey, rawValue] of Object.entries(value)) {
    const label = known.get(String(rawKey ?? '').trim().toLowerCase());
    if (!label) continue;
    if (rawValue === '' || rawValue == null) continue;
    out[label] = Math.round(finiteNumber(rawValue, 1, 0, 5) * 100) / 100;
  }
  return out;
}

/** 保存前的 B 站侧收敛（沿用旧 bili-whale 设置页的边界）。 */
export function normalizeBiliConfig(input) {
  const cfg = deepMerge(clone(DEFAULTS), input);
  cfg.agent = { ...cfg.agent, sandbox: biliSandbox(cfg.agent?.sandbox) };
  cfg.night = isPlainObject(cfg.night) ? cfg.night : {};
  if (!Array.isArray(cfg.night.windows) || cfg.night.windows.length === 0) {
    cfg.night.windows = [{ start: '20:00', end: '24:00', wakes: 1 }];
  }
  cfg.night.windows = cfg.night.windows.map((w) => ({
    start: String(w?.start ?? '20:00').slice(0, 5),
    end: String(w?.end ?? '24:00').slice(0, 5),
    wakes: finiteNumber(w?.wakes, 1, 1, 12, { integer: true }),
  }));
  cfg.night.maxWakesPerDay = finiteNumber(
    cfg.night.maxWakesPerDay,
    cfg.night.windows.reduce((sum, w) => sum + (Number(w.wakes) || 1), 0),
    0, 12, { integer: true },
  );
  cfg.night.skipChance = finiteNumber(cfg.night.skipChance, 0.3, 0, 0.95);
  cfg.night.maxVideos = finiteNumber(cfg.night.maxVideos, 5, 1, 20, { integer: true });
  cfg.night.minGapMin = finiteNumber(cfg.night.minGapMin, 20, 0, 120, { integer: true });
  cfg.quota = isPlainObject(cfg.quota) ? cfg.quota : {};
  cfg.quota.shareDaily = finiteNumber(cfg.quota.shareDaily, 3, 0, 20, { integer: true });
  // 四本账额度：越界值收敛回 [min,max]；不认识的键丢弃（只认 LIMIT_RULES 里的九个）。
  cfg.limits = normalizeLimits(cfg.limits);
  // 四类动态：只保留可编辑字段（enabled/slot/minLen/maxLen/prefix），其他键丢掉。
  cfg.dynamics = normalizeDynamics(cfg.dynamics);
  cfg.share = isPlainObject(cfg.share) ? cfg.share : {};
  // 2026-10-23 用户定：默认发自己的动态（视频卡片），不再默认去评论区 @ 主人。
  cfg.share.via = ['dynamic', 'comment', 'dm'].includes(cfg.share.via) ? cfg.share.via : 'dynamic';
  cfg.share.minScore = finiteNumber(cfg.share.minScore, 13, 0, 20, { integer: true });
  cfg.share.silentAfterDays = finiteNumber(cfg.share.silentAfterDays, 3, 0, 60, { integer: true });
  cfg.share.decayPerDay = finiteNumber(cfg.share.decayPerDay, 1, 0, 10, { integer: true });
  cfg.listen = isPlainObject(cfg.listen) ? cfg.listen : {};
  cfg.listen.commentIntervalSec = finiteNumber(cfg.listen.commentIntervalSec, 300, 60, 86_400, { integer: true });
  cfg.listen.dmScope = cfg.listen.dmScope === 'all' ? 'all' : 'owner';
  cfg.listen.liveScope = cfg.listen.liveScope === 'mention' ? 'mention' : 'owner';
  // 口味：统一在这里收敛，避免 UI 里逗号分隔/大小写变体把权重表弄脏。
  cfg.preferences = isPlainObject(cfg.preferences) ? cfg.preferences : {};
  cfg.preferences.like = normalizeKeywordList(cfg.preferences.like);
  cfg.preferences.keywords = normalizeKeywordList(cfg.preferences.keywords);
  cfg.preferences.dislike = normalizeKeywordList(cfg.preferences.dislike);
  // 同一个词同时出现在「爱看」和「额外关键词」→ 以爱看为准，避免两处各算一次。
  const likeKeys = new Set(cfg.preferences.like.map((label) => label.toLowerCase()));
  cfg.preferences.keywords = cfg.preferences.keywords.filter((label) => !likeKeys.has(label.toLowerCase()));
  cfg.preferences.weights = normalizePreferenceWeights(
    cfg.preferences.weights,
    [...cfg.preferences.like, ...cfg.preferences.keywords],
  );
  cfg.fishGuard = normalizeBiliFishGuard(cfg.fishGuard ?? DEFAULT_BILI_FISH_GUARD);
  cfg.notify = isPlainObject(cfg.notify) ? cfg.notify : {};
  cfg.notify.type = ['none', 'desktop', 'dm', 'webhook', 'command'].includes(cfg.notify.type) ? cfg.notify.type : 'none';
  cfg.notify.template = cfg.notify.template === 'markdown' ? 'markdown' : 'text';
  cfg.notify.args = Array.isArray(cfg.notify.args) ? cfg.notify.args.map(String) : [];
  cfg.diary = isPlainObject(cfg.diary) ? cfg.diary : {};
  cfg.diary.enabled = true;
  cfg.diary.push = cfg.diary.push !== false;
  cfg.toolsPath = String(cfg.toolsPath ?? '');
  return cfg;
}

