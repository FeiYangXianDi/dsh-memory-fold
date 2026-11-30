/**
 * dsh-memory-fold · 工作区作用域（按会话工作目录分库）
 *
 * 背景：六层记忆原来只有**一个** storage.dir，所有会话（ni-3 / YT_Scan / 本工作区）
 * 共写同一组 DL1/DL2/DL3 —— 别的工作区聊过的事会出现在这里的注入块里。
 * 用户口径是「严格隔离，禁止串记忆」，所以这里把「会话工作目录」映射成一个库目录键：
 *
 *   <storage.dir>/workspaces/<slug>-<hash16>/L1.json …
 *
 * 三条纪律：
 *   1. **键只由 cwd 决定**，规范化后算 sha256，同一目录永远同一个键（大小写/尾斜杠/
 *      正反斜杠差异归一，Windows 上 D:\A 与 d:/a/ 是同一个库）。
 *   2. **拿不到 cwd 绝不回退到进程 cwd**：宁可落到 `_unknown` 这个隔离桶，
 *      也不要让「碰巧的当前目录」决定记忆归属。
 *   3. slug 只为了人眼可读（面板/目录列表），键的唯一性来自 hash，不来自 slug。
 */

import { createHash } from 'node:crypto'

export const SCOPE_GLOBAL = 'global'
export const SCOPE_WORKSPACE = 'workspace'
export const UNSORTED_KEY = '_unknown'

/**
 * 规范化 cwd：只做「同一目录的不同写法 → 同一字符串」的等价折叠，不做磁盘 realpath
 * （热路径上不能碰磁盘；符号链接/短路径的差异由 hash 之外的场景自己承担）。
 */
export function canonicalPath(raw) {
  if (typeof raw !== 'string') return ''
  let s = raw.trim()
  if (!s) return ''
  s = s.replace(/\\/g, '/').replace(/\/{2,}/g, '/')
  if (/^[a-zA-Z]:/.test(s)) s = s[0].toUpperCase() + s.slice(1)
  if (s.length > 1) s = s.replace(/\/+$/, '')
  return s
}

/** cwd → 一个可读前缀（末级目录名），只用于人眼辨认 */
function slugOf(canonical) {
  const parts = canonical.split('/').filter(Boolean)
  const tail = parts.length ? parts[parts.length - 1] : 'root'
  const slug = tail
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 32)
  return slug || 'ws'
}

/**
 * cwd → 库目录键。空 cwd 返回 UNSORTED_KEY（不是空串：空串会被当成「用根目录」）。
 */
export function wsKeyOf(cwd) {
  const c = canonicalPath(cwd)
  if (!c) return UNSORTED_KEY
  const hash = createHash('sha256').update(c, 'utf8').digest('hex').slice(0, 16)
  return `${slugOf(c)}-${hash}`
}

/** 键 → 是否「未归类」桶 */
export const isUnsortedKey = (key) => !key || key === UNSORTED_KEY

/**
 * 从会话对象里取 cwd。三条来源按可靠性排序：
 *   session.header.cwd  —— 创建时冻结的那份（宿主自己的口径，最可信）
 *   session.cwd         —— 旧形状兜底
 *   requestHeader().config.cwd —— 没有 .header 的新/旧形状兜底
 * 读任何一格都要单独护住：header 本身取得回来，不代表它的字段不炸（宿主 getter 可能是 Proxy）。
 */
export function cwdOfSession(sessionObj) {
  if (!sessionObj) return ''
  try {
    const h = sessionObj.header
    if (h && typeof h === 'object') {
      const v = h.cwd
      if (typeof v === 'string' && v.trim()) return v.trim()
    }
  } catch { /* 读不到就看下一格 */ }
  try {
    const v = sessionObj.cwd
    if (typeof v === 'string' && v.trim()) return v.trim()
  } catch { /* 同上 */ }
  try {
    const f = sessionObj.requestHeader
    if (typeof f === 'function') {
      const cfg = f.call(sessionObj)?.config
      const v = cfg?.cwd
      if (typeof v === 'string' && v.trim()) return v.trim()
    }
  } catch { /* 同上 */ }
  return ''
}

/** 会话 id（宿主里稳定；scope 键不用它，但 cwd 缺失时要靠它查登记表） */
export function sessionIdOf(sessionObj) {
  try {
    const id = sessionObj?.id
    return id ? String(id) : ''
  } catch { return '' }
}
