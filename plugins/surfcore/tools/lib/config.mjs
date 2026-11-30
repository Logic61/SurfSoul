// 统一配置层 —— 一个文件承载所有"属于使用者"的东西。
//
// 为什么要有它（2026-10-14 外部评审指出的最大架构缺口）：
//   在此之前，"个人化的东西"散在四处、形态还不一样 ——
//     ① `~/.dsh/surfcore/bili/quota.json`（额度/白名单，独立文件）
//     ② `~/.dsh/surfcore/bili/whale-night.config.json`（作息，独立文件）
//     ③ `whale-diary.md` 的叙事段落（偏好被 feed.mjs 解析 Markdown 提取 ✗ 脆弱）
//     ④ 代码里硬编码（历史昵称 SELF_NAMES ✗）
//   使用者的体验是"我得读源码才知道要改哪" ✗ —— 这不是模板，是作者的自用件。
//   现在：**填一个 `bili.config.json` 就完成自定义** ✓，其余全是中性默认值。
//
// 查找顺序：$SURFCORE_BILI_CONFIG → ~/.dsh/surfcore/bili.config.json → 内置默认值（中性）
import fs from 'node:fs'
import { biliConfigPath } from './bili-config-path.mjs'
import { normalizeBiliConfig } from './bili-schema.mjs'
export { DEFAULTS } from './bili-schema.mjs'
import { applyManagedSettings, readManagedState } from '../../../../src/life-settings/runtime.js'

// 受管设置（生活参数）的合并点：B站 域的所有读点都从这里拿到叠加后的配置。
// `applyManagedSettings()` 只叠加 sidecar 里已登记的 bili.* 覆盖值，并在 sidecar
// 损坏/不可读时 fail-safe（返回最后一次成功值或 base 配置）——绝不让 B站 工具链
// 因为「生活参数状态文件坏了」而整条抛 CORRUPT_FILE。
// 保留 mtime/size 缓存语义：文件不变不重读，但受管 revision 独立，每次返回前都要重新叠加。
let managedWarned = false
function withManagedBili(base, requireUserFile = false) {
  try {
    if (requireUserFile && readManagedState().failed) throw new Error('B站受管设置暂时不可读')
    return applyManagedSettings(base, 'bili')
  } catch (error) {
    if (requireUserFile) throw error
    if (!managedWarned) {
      managedWarned = true
      try {
        console.error(`[config] B站受管设置叠加失败，本进程沿用基础配置：${String(error?.message ?? error).slice(0, 160)}`)
      } catch {}
    }
    return base
  }
}

export const configPath = biliConfigPath()

let cache = null
let cacheKey = ''
/**
 * 读取合并后的配置（按文件 mtime/size 缓存）。
 *
 * ⚠️ 2026-10-22：以前是"进程内永久缓存"，长驻的插件宿主改了设置也读不到新值。
 *   现在每次调用先 stat 一下（很便宜）；文件不变就用缓存，变了就重读。
 *   这样调度器/提示词里的额度、四类动态、分享上限都能"改完下一轮生效"。
 *
 * 2026-11-08（生活参数自调）：缓存的是**基础配置**（bili.config.json + DEFAULTS），
 * 每次返回前再叠加受管设置（life-settings sidecar 的 bili.* 覆盖值）。受管 revision
 * 与旧文件 mtime 独立——旧文件不变也要重放覆盖值；返回的是新对象，调用方改它不会污染缓存。
 */
export function config({ fresh = false, requireUserFile = false } = {}) {
  let key = 'none'
  try {
    const stat = fs.statSync(configPath)
    key = `${stat.mtimeMs}:${stat.size}`
  } catch { /* 没有用户配置 */ }
  if (!fresh && !requireUserFile && cache && key === cacheKey) return withManagedBili(cache)
  let user = {}
  try { user = JSON.parse(fs.readFileSync(configPath, 'utf8')) }
  catch (error) { if (requireUserFile) throw error }
  if (requireUserFile && (!user || typeof user !== 'object' || Array.isArray(user) ||
      (Object.hasOwn(user,'preferences') && (!user.preferences || typeof user.preferences !== 'object' || Array.isArray(user.preferences))))) {
    throw new TypeError('B站选片设置格式异常')
  }
  cache = normalizeBiliConfig(user)
  cache.__hasUserFile = Object.keys(user).length > 0
  cacheKey = key
  return withManagedBili(cache, requireUserFile)
}
