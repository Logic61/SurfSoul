/**
 * 统一配置存储层。
 *
 * 设计原则（很重要）：
 *   · **不搬家**：QQ 仍然读 <surfcore>/config.json，B站工具链仍然读
 *     ~/.dsh/surfcore/bili.config.json。合体插件只是把它们装进同一个窗口，
 *     不制造第二份真相。
 *   · **跨域设置**单独放 ~/.dsh/surfcore/config.json（记忆同步、身份对齐、
 *     扩展与平台接入）。
 *   · 每次写入前自动备份；写入是原子的（临时文件 + rename）。
 *   · 读给 UI 的配置会脱敏；保存时 `********` 表示“保持原值”。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  BACKUP_DIR, BILI_CONFIG, DSH_HOME, HOME, PLUGIN_ROOT, QQBOT_ROOT, QQ_CONFIG,
  QQ_CONFIG_EXAMPLE, UNIFIED_FILE, ensureDirs,
} from './paths.js';
import { normalizeBiliConfig } from '../tools/lib/bili-schema.mjs';
export { normalizeBiliConfig } from '../tools/lib/bili-schema.mjs';
import { clone, deepMerge, isPlainObject, finiteNumber } from '../tools/lib/config-values.mjs';

import { DEFAULT_QQ_FISH_GUARD, normalizeQqFishGuard } from '../../../src/fish-guard.js';
import { adminFromSources, normalizeAdmin } from '../../../src/admin-identity.js';
import { DEFAULT_MEMORY_CARD_CONFIG, normalizeMemoryCardConfig } from './memory-engine.js';
import { normalizeQqBiliSettings } from '../../../src/qq-bili-settings.js';
import { DEFAULT_CODEX_MODEL, requireCodexModel, validateCodexEffort } from './qq-codex-catalog.js';
import { OPENAI_QQ_DEFAULT, requireOpenAiQqModel, requireOpenAiQqEffort } from './qq-openai-api.js';
import { MODELSNEXUS_ENGINE, requireModelsNexusModel } from './qq-modelsnexus.js';

export const MASK = '********';

export const DEFAULT_UNIFIED = {
  version: 1,
  qqbotRoot: QQBOT_ROOT,
  bridge: {
    autoStart: false,
    startupNotify: true,
    consoleBase: 'http://127.0.0.1:3100',
    startScript: 'start.bat',
  },
  persona: {
    // 留空 = 自动取 roles/ 下第一张 .md；新用户不需要改代码，也不需要叫某个固定名字。
    file: '',
    injectInBili: true,
    compactChars: 2200,
  },
  // 管理员身份（QQ ⇄ B站 同一个人）：唯一真相在合体层，保存时投影到
  // QQ config.json 的 ownerQQ 与 B站 bili.config.json 的 owner.mid/name。
  // 默认先留空：升级后 readAll() 会用旧字段推导，不需要用户重填。
  admin: {
    qq: '',
    biliMid: '',
    biliName: '',
    displayName: '',
    gentle: true,
  },
  memory: {
    qqToBili: {
      enabled: false,
      lookbackDays: 7,
      maxMessages: 300,
      maxChars: 6000,
      intervalMs: 1800000,
      includeOwner: false,
      includeAgentReplies: false,
      useNicknames: true,
      includeGroups: [],
    },
    biliToQq: {
      // 真正的开关是 qq.biliBridge.memory.enabled（默认 true，保持原行为）。
      previewOnly: false,
    },
    privacy: {
      blockPrivateMessages: true,
      blockSecrets: true,
      blockPii: true,
      blockContact: true,
      dropUnsafeLines: true,
      audit: true,
      maxAuditEntries: 500,
    },
  },
  alignment: {
    enabled: true,
    priority: 'override-sync',
    injectInQQ: true,
    injectInBili: true,
    autoDetect: true,
    requireApproval: true,
    maxEntries: 200,
  },
  // 记忆卡（角色的长期记忆）：和角色卡分开——角色卡基本不变，记忆卡每天变。
  // 默认值与 src/memory-card.js 的 DEFAULT_MEMORY_CARD_CONFIG 保持同一份，避免两处漂移。
  memoryCard: {
    ...DEFAULT_MEMORY_CARD_CONFIG,
    injectMaxChars: { ...DEFAULT_MEMORY_CARD_CONFIG.injectMaxChars },
  },
  extensions: { enabled: true, disabled: [] },
  platforms: {
    enabled: ['qq', 'bili'],
    planned: ['tieba'],
    // 平台启动开关（2026-10-24 用户要求：不是所有用户都想同时开 QQ 和 B站）。
    // 这是「是否启动」的唯一真相：关掉后插件不会自动拉起该平台，也不会把它带进
    // 「一键启动」；正在跑的那一边由宿主在保存配置时停掉（见 lib/index.js）。
    // QQ 的旧开关 bridge.autoStart 只用于升级迁移，保存时会镜像回这个值。
    start: { qq: true, bili: true },
  },
  ui: { activeTab: 'overview', showAdvanced: false },
  // 组件更新（2026-10-26）：检查 SurfCore 本体 / 语音包 / 桌宠 / 未来登记的扩展。
  // 只做 git 快进；`components` 里可以自己加 `{id,name,dir,branch}` 把别的仓库纳入检查。
  updates: {
    enabled: true,
    checkOnStart: true,
    startDelayMs: 20000,
    intervalMs: 21600000,
    components: [],
    // 构建产物型组件（桌宠）走版本清单：发版时把 version.json 放到 Release 资产里。
    // 默认指向官方 Release 的 latest 直链（无 API 限流）；自建发布源就改这里。
    pet: { versionUrl: 'https://github.com/Mieksido/surfpet/releases/latest/download/version.json' },
    voice: { localVersionUrl: '', cloudVersionUrl: '' },
  },
};

export const SECRET_PATHS = new Set([
  'dsh.authToken',
  'snowluma.accessToken',
  'webSearch.apiKey',
  'consoleToken',
]);


export { clone, deepMerge, isPlainObject } from '../tools/lib/config-values.mjs';

export function getPath(object, parts) {
  let cur = object;
  for (const part of parts) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

export function setPath(object, parts, value) {
  let cur = object;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const key = parts[i];
    if (!isPlainObject(cur[key])) cur[key] = {};
    cur = cur[key];
  }
  cur[parts[parts.length - 1]] = value;
}

/**
 * 详细读取 JSON：区分「文件不存在（首次安装）」和「文件存在但解析失败（损坏）」。
 *
 * 2026-10-30 审计 P1-11：readJson 过去把所有错误都当「没配置」，于是一个坏掉的
 * config.json 会被静默显示成模板默认值，用户再点保存就把默认值落盘，原文件连
 * 备份都不一定成功 —— 用户无法归因也无法回滚。配置类读取改用本函数把损坏暴露出去。
 *
 * @returns {{ value:any, exists:boolean, corrupt:boolean, missing:boolean, error:string|null }}
 */
export function readJsonDetailed(file, fallback = null) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    const missing = error?.code === 'ENOENT' || error?.code === 'ENOTDIR';
    // 文件不存在是正常状态（首次安装/尚未保存），不是损坏。
    return { value: fallback, exists: false, corrupt: false, missing, error: missing ? null : String(error?.message ?? error) };
  }
  try {
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return { value: JSON.parse(text), exists: true, corrupt: false, missing: false, error: null };
  } catch (error) {
    // 读到了文件但解析不了 = 损坏。空文件同样落在这里。
    return { value: fallback, exists: true, corrupt: true, missing: false, error: String(error?.message ?? error) };
  }
}

export function readJson(file, fallback = null) {
  return readJsonDetailed(file, fallback).value;
}

export function writeTextAtomic(file, text, { mode = 0o600 } = {}) {
  ensureDirs();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode });
    try { fs.chmodSync(tmp, mode); } catch {}
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

export function writeJsonAtomic(file, value, options) {
  writeTextAtomic(file, `${JSON.stringify(value, null, 2)}\n`, options);
}

/**
 * 备份文件。返回 `{ dest, error }`：
 *   · 文件不存在（首次安装）→ `{ dest: null, error: null }`，不是错误；
 *   · 成功 → `{ dest, error: null }`；
 *   · 失败 → `{ dest: null, error: '<原因>' }`。
 *
 * 2026-10-30 审计 P1-11：旧版 `catch { return null }` 把「磁盘满/ACL 收紧/备份目录被占」
 * 和「本来就没有文件」混成同一个 null，设置页因此从不提示“这次保存没有备份”，
 * 用户以为随时能回滚。调用方（save*）必须把 error 透传到响应 warnings。
 */
export function backupFile(file, label) {
  if (!fs.existsSync(file)) return { dest: null, error: null };
  try {
    ensureDirs();
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const safe = String(label || path.basename(file)).replace(/[^A-Za-z0-9_.\-\u4e00-\u9fa5]/g, '_');
    const dest = path.join(BACKUP_DIR, `${safe}-${stamp}${path.extname(file) || '.json'}`);
    fs.copyFileSync(file, dest);
    pruneBackups();
    return { dest, error: null };
  } catch (error) {
    return { dest: null, error: String(error?.message ?? error) };
  }
}

/**
 * 把损坏的配置文件改名隔离（`.corrupt-<ts>`），给后续写入让路。
 * 改名失败（占用/ACL）不阻塞保存：退回把坏内容复制进备份目录，仍失败就返回 null，
 * 由调用方把“无法隔离”写进 warnings。
 */
function quarantineCorruptFile(file, label) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = `${file}.corrupt-${stamp}`;
  try {
    fs.renameSync(file, dest);
    return dest;
  } catch (error) {
    try {
      fs.mkdirSync(BACKUP_DIR, { recursive: true });
      const safe = String(label || path.basename(file)).replace(/[^A-Za-z0-9_.\-\u4e00-\u9fa5]/g, '_');
      const fallback = path.join(BACKUP_DIR, `${safe}-corrupt-${stamp}.json`);
      fs.copyFileSync(file, fallback);
      return fallback;
    } catch {
      return null;
    }
  }
}

export function pruneBackups(keep = 40) {
  try {
    // 2026-10-22 审计：旧版是「全局只留 40 条」，而「全部备份」一次就写 8 份，
    // 点 5 次就会把 persona / config 的唯一历史副本挤掉。改为**按来源分别保留**。
    // 2026-10-30 修：旧正则 `T[^-]+` 永远匹配不到 iso 时间里的 `-`（12-00-00），
    // 导致 pruneBackups 实际从不删除（备份目录无限增长，真实 44 个文件）。
    const RE = /^(.*)-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)(\.[A-Za-z0-9]+)?$/;
    const groups = new Map();
    for (const name of fs.readdirSync(BACKUP_DIR)) {
      const full = path.join(BACKUP_DIR, name);
      let mtime = 0;
      try { mtime = fs.statSync(full).mtimeMs; } catch { continue; }
      const label = name.match(RE)?.[1] ?? name;
      if (!groups.has(label)) groups.set(label, []);
      groups.get(label).push({ full, mtime });
    }
    for (const list of groups.values()) {
      list.sort((a, b) => b.mtime - a.mtime);
      for (const item of list.slice(keep)) {
        try { fs.unlinkSync(item.full); } catch {}
      }
    }
  } catch {}
}

export function listBackups(limit = 30) {
  try {
    return fs.readdirSync(BACKUP_DIR)
      .map((name) => {
        const full = path.join(BACKUP_DIR, name);
        const stat = fs.statSync(full);
        return { name, bytes: stat.size, mtime: stat.mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, limit);
  } catch {
    return [];
  }
}

function exampleDefaults() {
  return readJson(QQ_CONFIG_EXAMPLE, {}) ?? {};
}

/** QQ 配置：模板默认值 + 用户文件。只用于展示/合并，不改文件。 */
export function readQqConfig() {
  const defaults = exampleDefaults();
  const userRead = readJsonDetailed(QQ_CONFIG, {});
  const user = userRead.value ?? {};
  return {
    config: deepMerge(defaults, user),
    hasUserFile: Object.keys(user).length > 0,
    // 2026-10-30 P1-11：文件存在但 JSON 坏，不能静默显示成默认值。
    // 调用方（/api/config 等）据此提示用户；saveQqConfig() 会先隔离坏文件再写。
    corrupt: userRead.corrupt,
    corruptError: userRead.error,
  };
}

export function readBiliConfig() {
  const userRead = readJsonDetailed(BILI_CONFIG, {});
  const user = userRead.value ?? {};
  return {
    config: normalizeBiliConfig(user),
    hasUserFile: Object.keys(user).length > 0,
    corrupt: userRead.corrupt,
    corruptError: userRead.error,
  };
}

/**
 * 平台启动开关的归一/迁移（纯函数，给单测与 readUnified 共用）。
 *
 * 优先级：显式 `platforms.start.<id>` > 旧的 `bridge.autoStart`（只对 QQ）>
 * 旧的 `platforms.enabled` 数组 > 默认值。
 * 旧 `platforms.enabled` 一直只是元数据（默认两项都在），不能压过用户真正拨过的
 * `bridge.autoStart`，否则迁移时老用户「QQ 自动启动开着」会被默认数组吞掉。
 *
 * 为什么要迁移：2026-10-24 之前 QQ 的自动启动是 `bridge.autoStart`（默认 false），
 * B站 则无条件随插件启动。直接换新字段会让老用户的显式选择丢失；这里按旧字段
 * 推导一次，用户下一次保存就落到新字段，之后不再看旧字段。
 */
export function platformStartsFrom(user = {}) {
  const explicit = isPlainObject(user?.platforms?.start) ? user.platforms.start : {};
  const enabled = Array.isArray(user?.platforms?.enabled) ? user.platforms.enabled.map(String) : null;
  const legacyAutoStart = isPlainObject(user?.bridge) && typeof user.bridge.autoStart === 'boolean'
    ? user.bridge.autoStart
    : null;
  const fromEnabled = (id, fallback) => (enabled ? enabled.includes(id) : fallback);
  return {
    qq: typeof explicit.qq === 'boolean'
      ? explicit.qq
      : (legacyAutoStart !== null ? legacyAutoStart : fromEnabled('qq', true)),
    bili: typeof explicit.bili === 'boolean' ? explicit.bili : fromEnabled('bili', true),
  };
}

export function readUnified() {
  const userRead = readJsonDetailed(UNIFIED_FILE, {});
  const user = userRead.value ?? {};
  const config = deepMerge(DEFAULT_UNIFIED, user);
  config.platforms = isPlainObject(config.platforms) ? config.platforms : {};
  config.platforms.start = platformStartsFrom(user);
  return {
    config,
    hasUserFile: Object.keys(user).length > 0,
    // 用户文件里是否**明确写过** admin。决定「空值」是显式清空还是还没配置：
    // readUnified() 会合并 DEFAULT_UNIFIED，合并结果里 admin 永远存在（默认空串），
    // 只看合并值会把升级后的旧字段（ownerQQ / owner.mid）永远当不存在。
    hasAdmin: isPlainObject(user.admin),
    // 2026-10-30 P1-11：合体层配置损坏要能看见（首次安装 = 文件不存在，corrupt=false）。
    corrupt: userRead.corrupt,
    corruptError: userRead.error,
  };
}

export function normalizeIdList(value) {
  const list = Array.isArray(value) ? value : String(value ?? '').split(/[\s,，;；]+/);
  return [...new Set(list.map((item) => String(item ?? '').trim()).filter((item) => /^\d{4,15}$/.test(item)))];
}

/** 保存前的 QQ 侧收敛：只做安全范围/类型校正，不认识的键原样保留。 */
export function normalizeQqConfig(input) {
  const cfg = clone(input ?? {});
  cfg.allow = isPlainObject(cfg.allow) ? cfg.allow : {};
  cfg.deny = isPlainObject(cfg.deny) ? cfg.deny : {};
  cfg.allow.private = normalizeIdList(cfg.allow.private);
  cfg.allow.groups = normalizeIdList(cfg.allow.groups);
  // deny.users = 人的黑名单（无论什么群/私聊都不响应）。保存前收敛成纯数字串数组，
  // 与桥接侧 senderBlocked() 的比较口径一致（否则 " 123 " / 123 这种写法会静默失效）。
  cfg.deny.users = normalizeIdList(cfg.deny.users);
  cfg.deny.private = normalizeIdList(cfg.deny.private);
  cfg.deny.groups = normalizeIdList(cfg.deny.groups);
  cfg.allowAllWhenEmpty = cfg.allowAllWhenEmpty === true;
  cfg.ownerQQ = cfg.ownerQQ == null || cfg.ownerQQ === '' ? null : normalizeIdList([cfg.ownerQQ])[0] ?? null;
  cfg.consolePort = finiteNumber(cfg.consolePort, 3100, 1024, 65535, { integer: true });
  cfg.sendDelayMs = finiteNumber(cfg.sendDelayMs, 300, 0, 60_000, { integer: true });
  cfg.questionTimeoutMs = finiteNumber(cfg.questionTimeoutMs, 300_000, 10_000, 3_600_000, { integer: true });
  cfg.fishGuard = normalizeQqFishGuard(cfg.fishGuard ?? DEFAULT_QQ_FISH_GUARD);
  cfg.role = isPlainObject(cfg.role) ? cfg.role : {};
  cfg.role.maxInjectChars = finiteNumber(cfg.role.maxInjectChars, 6000, 1000, 20_000, { integer: true });

  cfg.biliBridge = normalizeQqBiliSettings(cfg.biliBridge);

  if (isPlainObject(cfg.socialV2)) {
    cfg.socialV2.initialPromptMaxChars = finiteNumber(cfg.socialV2.initialPromptMaxChars, 2000, 100, 8000, { integer: true });
    if (isPlainObject(cfg.socialV2.media)) {
      cfg.socialV2.media.maxBytes = finiteNumber(cfg.socialV2.media.maxBytes, 8 * 1024 * 1024, 1024 * 1024, 64 * 1024 * 1024, { integer: true });
      cfg.socialV2.media.maxPixels = finiteNumber(cfg.socialV2.media.maxPixels, 64_000_000, 1_000_000, 256_000_000, { integer: true });
      cfg.socialV2.media.maxCount = finiteNumber(cfg.socialV2.media.maxCount, 5, 1, 20, { integer: true });
    }
    if (isPlainObject(cfg.socialV2.tools)) {
      for (const [key, value] of Object.entries(cfg.socialV2.tools)) cfg.socialV2.tools[key] = value === true;
    }
  }
  return cfg;
}

/** 读给 UI：把秘密替换为 ********。 */
export function redactForUi(value, prefix = '') {
  if (Array.isArray(value)) return value.map((item, index) => redactForUi(item, `${prefix}[${index}]`));
  if (isPlainObject(value)) {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      const next = prefix ? `${prefix}.${key}` : key;
      out[key] = SECRET_PATHS.has(next) && item ? MASK : redactForUi(item, next);
    }
    return out;
  }
  return value;
}

/** 保存时把 ******** 还原成旧值；空串表示用户明确要清空。 */
export function restoreMaskedSecrets(incoming, current, prefix = '') {
  if (!isPlainObject(incoming)) return clone(incoming);
  const out = {};
  for (const [key, value] of Object.entries(incoming)) {
    const next = prefix ? `${prefix}.${key}` : key;
    if (SECRET_PATHS.has(next) && value === MASK) {
      out[key] = getPath(current, next.split('.'));
      continue;
    }
    out[key] = isPlainObject(value) ? restoreMaskedSecrets(value, current, next) : clone(value);
  }
  return out;
}

export function readAll() {
  const qq = readQqConfig();
  const bili = readBiliConfig();
  const unified = readUnified();
  // 管理员只有一个真相入口：合体层还没写 admin 时，用旧字段（ownerQQ / owner.mid）
  // 推导出来给 UI 看；用户下一次保存就会把它落到合体层。
  const admin = adminFromSources({
    unified: unified.hasAdmin ? unified.config : { ...unified.config, admin: undefined },
    qq: qq.config,
    bili: bili.config,
  });
  const unifiedWithAdmin = { ...unified.config, admin: normalizeAdmin(admin) };
  return {
    qq: redactForUi(qq.config),
    bili: redactForUi(bili.config),
    unified: unifiedWithAdmin,
    hasUserFile: { qq: qq.hasUserFile, bili: bili.hasUserFile, unified: unified.hasUserFile },
    // 三份配置各自的损坏状态（文件不存在 ≠ 损坏）。/api/config 用它生成 warnings。
    corrupt: { qq: qq.corrupt, bili: bili.corrupt, unified: unified.corrupt },
  };
}

export function saveQqConfig(incoming) {
  const currentState = readQqConfig();
  const current = currentState.config;
  const restored = restoreMaskedSecrets(incoming, current);
  const next = normalizeQqConfig(deepMerge(current, restored));
  const before = current.dsh ?? {};
  const after = next.dsh ?? {};
  if (after.qqEngine === MODELSNEXUS_ENGINE || after.qqModelsNexusModel !== before.qqModelsNexusModel) {
    requireModelsNexusModel(after.qqModelsNexusModel);
  }
  if (after.qqEngine === 'openai-api' || after.qqOpenAiModel !== before.qqOpenAiModel ||
      after.qqOpenAiEffort !== before.qqOpenAiEffort) {
    requireOpenAiQqModel(after.qqOpenAiModel || OPENAI_QQ_DEFAULT);
    requireOpenAiQqEffort(after.qqOpenAiEffort || 'low');
  }
  const effortChanged = after.qqCodexEffort !== before.qqCodexEffort;
  if (after.qqCodexModel !== before.qqCodexModel || effortChanged ||
      (after.qqEngine === 'codex' && before.qqEngine !== 'codex')) {
    const model = requireCodexModel(after.qqCodexModel || DEFAULT_CODEX_MODEL);
    if (effortChanged && after.qqCodexEffort !== undefined) validateCodexEffort(model, after.qqCodexEffort);
  }
  // 先备份（坏文件也留一份事故现场），再把坏文件隔离成 .corrupt-<ts>，最后原子写。
  const backup = backupFile(QQ_CONFIG, 'qq-config');
  const corruptFile = currentState.corrupt ? quarantineCorruptFile(QQ_CONFIG, 'qq-config') : null;
  writeJsonAtomic(QQ_CONFIG, next);
  return {
    config: redactForUi(next),
    backup: backup.dest,
    backupError: backup.error,
    corrupt: currentState.corrupt,
    corruptFile,
  };
}

export const QQ_MODEL_KEYS = ['qqEngine','qqOpenAiModel','qqOpenAiEffort','qqModelsNexusModel','qqCodexModel','qqCodexEffort','provider','model','reasoningEffort'];
function qqModelFields(dsh) {
  return Object.fromEntries(QQ_MODEL_KEYS.filter(k => typeof dsh?.[k] === 'string').map(k => [k,dsh[k]]));
}

/** A model-only write must not validate or rewrite unrelated B站/persona/voice UI drafts. */
export function saveQqModelSettings(changes, expected) {
  if (!isPlainObject(changes) || !isPlainObject(expected) || !Object.keys(changes).length ||
      Object.entries(changes).some(([k,v])=>!QQ_MODEL_KEYS.includes(k) || typeof v !== 'string' || v.length>120)) {
    throw new Error('无效的模型设置');
  }
  const live=readJsonDetailed(QQ_CONFIG);
  if (live.error || !live.exists || !isPlainObject(live.value) ||
      (live.value.dsh !== undefined && !isPlainObject(live.value.dsh))) {
    throw new Error('无法安全读取 QQ 配置；原文件未改动');
  }
  const current=qqModelFields(readQqConfig().config?.dsh);
  if (QQ_MODEL_KEYS.some(k=>current[k] !== expected[k])) throw new Error('模型设置已被其他窗口修改，请重新读取后再保存');
  const next={...current,...changes};
  if (!['deepseek','codex','openai-api',MODELSNEXUS_ENGINE].includes(next.qqEngine || 'deepseek')) throw new Error('未知的 QQ 引擎');
  if (next.qqEngine === MODELSNEXUS_ENGINE || Object.hasOwn(changes,'qqModelsNexusModel')) requireModelsNexusModel(next.qqModelsNexusModel);
  if (next.qqEngine==='openai-api' || Object.hasOwn(changes,'qqOpenAiModel') || Object.hasOwn(changes,'qqOpenAiEffort')) {
    const model=requireOpenAiQqModel(next.qqOpenAiModel || OPENAI_QQ_DEFAULT);
    if (model.supportsReasoning) requireOpenAiQqEffort(next.qqOpenAiEffort || 'low');
  }
  if ((changes.qqEngine==='codex' && current.qqEngine!=='codex') || Object.hasOwn(changes,'qqCodexModel') || Object.hasOwn(changes,'qqCodexEffort')) {
    const model=requireCodexModel(next.qqCodexModel || DEFAULT_CODEX_MODEL);
    if (Object.hasOwn(changes,'qqCodexEffort')) validateCodexEffort(model,changes.qqCodexEffort);
  }
  for(const k of ['provider','model','reasoningEffort']) {
    if (Object.hasOwn(changes,k) && !/^[A-Za-z0-9_.:-]{1,120}$/.test(changes[k])) throw new Error('DeepSeek 模型标识或档位无效');
  }
  const backup=backupFile(QQ_CONFIG,'qq-model-settings');
  if (backup.error) throw new Error('模型设置备份失败，原文件未改动');
  writeJsonAtomic(QQ_CONFIG,{...live.value,dsh:{...live.value.dsh,...changes}});
  return next;
}

export function saveBiliConfig(incoming) {
  const currentState = readBiliConfig();
  const current = currentState.config;
  const restored = restoreMaskedSecrets(incoming, current);
  const next = normalizeBiliConfig(deepMerge(current, restored));
  const backup = backupFile(BILI_CONFIG, 'bili-config');
  const corruptFile = currentState.corrupt ? quarantineCorruptFile(BILI_CONFIG, 'bili-config') : null;
  writeJsonAtomic(BILI_CONFIG, next);
  return {
    config: redactForUi(next),
    backup: backup.dest,
    backupError: backup.error,
    corrupt: currentState.corrupt,
    corruptFile,
  };
}

export function saveUnified(incoming) {
  const currentState = readUnified();
  const current = currentState.config;
  const next = deepMerge(current, clone(incoming ?? {}));
  next.version = 1;
  // 记忆卡上限必须按引擎的边界收敛：否则输入 999999 会原样落盘，界面显示 999999、
  // 实际注入/容量按 100000 算，用户会以为「改了没生效」。
  next.memoryCard = normalizeMemoryCardConfig(next.memoryCard);
  // 平台启动开关：只收布尔，缺省 true。旧字段 bridge.autoStart 同步镜像一次，
  // 让「降级回旧版」或手工读配置的人看到同一份选择（新代码只认 platforms.start）。
  next.platforms = isPlainObject(next.platforms) ? next.platforms : {};
  const start = isPlainObject(next.platforms.start) ? next.platforms.start : {};
  next.platforms.start = {
    qq: start.qq !== false,
    bili: start.bili !== false,
  };
  next.bridge = isPlainObject(next.bridge) ? next.bridge : {};
  next.bridge.autoStart = next.platforms.start.qq;
  const backup = backupFile(UNIFIED_FILE, 'unified-config');
  const corruptFile = currentState.corrupt ? quarantineCorruptFile(UNIFIED_FILE, 'unified-config') : null;
  writeJsonAtomic(UNIFIED_FILE, next);
  return {
    config: next,
    backup: backup.dest,
    backupError: backup.error,
    corrupt: currentState.corrupt,
    corruptFile,
  };
}

export function pathSummary() {
  return {
    pluginRoot: PLUGIN_ROOT,
    qqbotRoot: QQBOT_ROOT,
    qqConfig: QQ_CONFIG,
    biliConfig: BILI_CONFIG,
    unifiedConfig: UNIFIED_FILE,
    dshHome: DSH_HOME,
    home: HOME,
  };
}
