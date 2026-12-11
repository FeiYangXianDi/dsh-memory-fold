/**
 * dsh-memory-fold · dsh 适配层
 *
 * 只做「接线」，记忆逻辑在 memory.mjs，折叠逻辑在 fold.mjs，配置在 settings.mjs：
 *   ① 收：订阅 session/event，一轮结束把「问 / 答 / 工具」写进 L1
 *   ② 分 / 合 / 沉 / 忘：由 memory.organize() 做，这里只负责触发（端结束 + 定时器）
 *   ③ 喂：把记忆块交给 systemPrompt（context() 优先，section() 兜底）
 *   ④ 替：把 dsh 自己的历史压成一条 [[MEM_REF:...]] 占位（写成功才敢丢）
 *   ⑤ 折：六层分流之后，把 L1 里最旧的一段对话原地折成带 ID 的摘要块（原文落盘可解压）
 *   ⑥ 页：注册 /dsh-memory/api/*（配置页的服务端）
 *   ⑦ 具：5 个 memory_* + 3 个折叠工具（compress / decompress / context_search）
 *   ⑧ 令：/memory 与 /context
 *
 * ★ 装载必须分步：每一步单独 try/catch，失败写进插件日志和 status.json，
 *   绝不往外抛。上一版一个小服务名对不上就让整个插件被 dsh 回收，
 *   表现是「工具、注入、设置页全没了，但日志里只有成功记录」——查了一天。
 *   现在最坏的情况是少一个功能，其余照常工作。
 *
 * 关于「一层只做一件事」的顺序：写入 → 压缩 → 整理 → 折叠。
 *   写入失败就不压缩（否则历史丢了、记忆里也没有 = 真失忆）；
 *   折叠排在整理之后（用户口径：「六层分流完成之后」才折 L1），
 *   而整理是异步的、不挡下一轮输入。
 */

import {
  mkdirSync, writeFileSync, appendFileSync, renameSync, unlinkSync,
  existsSync, readdirSync, statSync, readFileSync,
} from 'node:fs'
import { join, dirname, basename } from 'node:path'
import * as zlib from 'node:zlib'
import { randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createMemory } from './memory.mjs'
import {
  SCOPE_GLOBAL, SCOPE_WORKSPACE, UNSORTED_KEY,
  wsKeyOf, isUnsortedKey, cwdOfSession, sessionIdOf,
} from './scope.mjs'
import { createLlm, createSessionCaller } from './llm.mjs'
import { layersFromMemory, buildPayload, renderHtml } from './star.mjs'
import {
  createFoldStore, foldSurface, decompress as decompressFold, foldSummaryLine,
  distillBlocks, shouldFold, collectNodes, shortHash, stamp, compressBrakeDecision,
  sanitizeCompressArgs,
} from './fold.mjs'
import {
  loadConfig, configPath, logPath, statusPath, contextPath, sessionsPath,
  resolveDataDir, toEngineCfg, toLlmCfg, installApi,
  loadSessions, saveSessions, resolveSessionMode, setSessionWorkMode,
  clearSessionExemption, recordSessionTurn, sessionStats,
  SCHEMA, getPath, setPath, isReloadPath,
} from './settings.mjs'

export const name = 'memory-fold'

// 只声明「不接就什么都干不了」的那一个服务：
//   tools —— 不注入它，apply 根本不会被执行
// 其余（systemPrompt / webServer / commands）用「先 get，拿不到再 inject」的办法，
// 这样某个服务缺失只会少一个功能，不会让整个插件装不上。
export const inject = ['tools']

const LOG_MAX_BYTES = 1024 * 1024
const MAX_BUFFER_ROWS = 200
const MAX_BUFFER_CHARS = 200_000

// ============================================================
// 日志 / 状态（插件自己的，不依赖宿主日志）
// ============================================================

function makeAudit(env) {
  const p = logPath(env)
  return function audit(kind, detail = '') {
    const line = `${new Date().toISOString()} ${kind}${detail ? ' ' + String(detail).replace(/[\r\n]+/g, ' ') : ''}\n`
    try {
      mkdirSync(dirname(p), { recursive: true })
      if (existsSync(p) && statSync(p).size > LOG_MAX_BYTES) {
        try { renameSync(p, `${p}.1`) } catch { /* 轮转失败就继续追加 */ }
      }
      appendFileSync(p, line, 'utf8')
    } catch { /* 日志写不了不影响主流程 */ }
  }
}

function writeStatus(env, patch) {
  const p = statusPath(env)
  let cur = {}
  try { cur = JSON.parse(readFileSync(p, 'utf8')) || {} } catch { /* 首次 */ }
  const next = { ...cur, ...patch }
  // 值为 undefined 的键 = 删除（用于清掉上一轮留下的 stoppedAt 之类）
  for (const [k, v] of Object.entries(patch)) if (v === undefined) delete next[k]
  try {
    mkdirSync(dirname(p), { recursive: true })
    const tmp = `${p}.tmp-${process.pid}`
    writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8')
    renameSync(tmp, p)
  } catch { /* 状态写不了没关系 */ }
  return next
}

// ============================================================
// 事件 → 文本
// ============================================================

/** 从 ContentBlock[] 里只取可见文本（reasoning 是草稿、image 是附件，都不进记忆） */
function takeText(blocks) {
  if (!Array.isArray(blocks)) return typeof blocks === 'string' ? blocks.trim() : ''
  return blocks
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
    .trim()
}

// ============================================================
// 历史压缩（第 7 步）
// ============================================================

/**
 * 算出「要替换掉哪一段」。
 *
 * 约束（破一条就会把对话切坏）：
 *   · 选区不能包含开头的 system/message（dsh 只允许系统提示词自己被系统消息改写）
 *   · 结束边界落在 user/message 之前（keepTurns>0 时），否则会把 tool/call 和
 *     tool/result 切开，下一次请求就出现「有调用没结果」
 *   · keepTurns=0 是显式支持的：整段替换（记忆完全替代历史），此时边界取 surface 末尾
 *
 * @returns {{startSeq:any, endSeq:any, slice:any[], rounds:number}|{reason:string}}
 */
export function planCompaction(nodes, eventAt, keepTurns) {
  if (!Array.isArray(nodes) || nodes.length < 2) return { reason: 'empty' }
  let first = 0
  while (first < nodes.length && eventAt(nodes[first])?.type === 'system/message') first++
  if (first >= nodes.length - 1) return { reason: 'only-system' }

  const userIdx = []
  for (let i = first; i < nodes.length; i++) {
    const ev = eventAt(nodes[i])
    if (ev?.type !== 'user/message') continue
    // user/message 有五种来源，只有 source.kind === 'user' 是真人在说话；
    // runtime-context / skill-catalog / time-context / compaction 都不算轮次。
    if ((ev.data?.message ?? ev.data)?.source?.kind !== 'user') continue
    userIdx.push(i)
  }

  const keep = Math.max(0, Math.trunc(Number(keepTurns) || 0))
  if (userIdx.length <= keep) return { reason: 'nothing-to-compact' }
  const keepStart = keep === 0 ? nodes.length : userIdx[userIdx.length - keep]
  if (keepStart <= first) return { reason: 'nothing-to-compact' }

  const slice = nodes.slice(first, keepStart)
  return {
    startSeq: slice[0],
    endSeq: slice[slice.length - 1],
    slice,
    rounds: userIdx.filter((i) => i < keepStart).length,
  }
}

/** 从一段 surface 里抽可归档的文本。只收真人说的 / 模型答的 / 工具结果 */
function archiveLines(session, sliceSeqs, maxChars) {
  const ARCHIVABLE = new Set(['user', 'assistant', 'model', 'tool', 'tool-result'])
  const lines = []
  let used = 0
  let dropped = 0
  for (const seq of sliceSeqs) {
    const ev = session.eventAt(seq)
    if (!ev) continue
    const msg = ev.data?.message ?? ev.data
    const kind = msg?.source?.kind ?? (ev.type === 'user/message' ? 'user' : ev.type === 'assistant/message' ? 'assistant' : 'tool')
    if (!ARCHIVABLE.has(kind)) { dropped++; continue }
    const text = takeText(msg?.content)
    if (!text) { dropped++; continue }
    const role = kind === 'user' ? '用户' : kind === 'assistant' || kind === 'model' ? '模型' : '工具'
    const line = `${role}：${text.replace(/\s+/g, ' ')}`
    if (used + line.length > maxChars) {
      const room = maxChars - used
      if (room > 60) { lines.push(line.slice(0, room - 1) + '…'); used += room }
      dropped += sliceSeqs.length - lines.length
      break
    }
    lines.push(line)
    used += line.length
  }
  return { lines, dropped }
}

/**
 * 把 dsh 的可见历史压成一条占位。
 *
 * 安全顺序（P0 修复的核心）：
 *   ① 先确认这段内容已经进了记忆（本轮 writeTurn 成功，或者这里归档成功）
 *   ② 才允许 surfaceOp: replace
 * 任何一步不成立 → 本轮不压缩，留痕 COMPACT_SKIP。
 *
 * ★ 占位长这样：`（历史已归档到长期记忆 [[MEM_REF:mref_xxx]]；要看原话用 memory_search）`
 *   为什么带 ID：折叠与接管是两套机制，模型必须一眼分出「这段是记忆库里的占位」
 *   和「这段是被折叠的原文块（可以 decompress 回来）」。带 ID 之后：
 *     · 折叠器把 [[MEM_REF:...]] 当硬边界，绝不把它卷进折叠范围；
 *     · 人也能拿着 refId 去 log.txt / 记忆库里对账。
 *   为什么 refId 只跟 sessionId 有关：占位是每轮都会被替换的消息，写在最前面，
 *   它的字节必须逐轮稳定，否则可复用的前缀缓存每轮都被打断。
 */
export async function compactSurface(session, mem, opts = {}) {
  const audit = typeof opts.audit === 'function' ? opts.audit : () => {}
  const keepTurns = opts.keepTurns ?? 0
  const archiveChars = Math.max(100, Number(opts.archiveChars) || 1200)
  const alreadyArchived = opts.alreadyArchived === true

  const nodes = session?.surface?.nodes
  const plan = planCompaction(nodes, (s) => session.eventAt(s), keepTurns)
  if (plan.reason) return { compacted: false, reason: plan.reason }

  let archived = 0
  if (!alreadyArchived) {
    const { lines, dropped } = archiveLines(session, plan.slice, archiveChars)
    if (!lines.length) {
      // 这一段没有任何可归档的内容：宁可留着历史，也不做「删了但没记」
      audit('COMPACT_SKIP', `reason=no-archivable rounds=${plan.rounds} dropped=${dropped}`)
      return { compacted: false, reason: 'no-archivable' }
    }
    if (dropped > 0) lines.push(`…（另有 ${dropped} 条系统注入或过长内容未收录）`)
    const res = await mem.writeTurn([{
      text: `[归档] 前 ${plan.rounds} 轮对话（已被压缩出上下文）：\n${lines.join('\n')}`,
      speaker: 'archive',
      channel: 'dialog',
    }])
    if (!res?.ok) {
      audit('COMPACT_SKIP', `reason=archive-failed rounds=${plan.rounds}`)
      return { compacted: false, reason: 'archive-failed' }
    }
    archived = res.ids?.length || 0
  }

  // 固定锚点：不带轮数、不带时间，保证它作为可缓存前缀的一部分逐轮稳定。
  // DSH 只支持 surfaceOp: replace，没有删除操作；替换必须留一条消息当锚点。
  const refId = `mref_${shortHash(session?.id || 'default')}`
  const placeholder = `（历史已归档到长期记忆 [[MEM_REF:${refId}]]；要看原话用 memory_search）`
  try {
    session.append('user/message', {
      role: 'user',
      id: randomUUID(),
      content: [{ type: 'text', text: placeholder }],
      source: { kind: 'compaction', compactionId: refId },
    }, {
      surfaceOp: { op: 'replace', startSeq: plan.startSeq, endSeq: plan.endSeq },
      sourceEventSeqs: plan.slice,
    })
  } catch (e) {
    audit('COMPACT_SKIP', `reason=replace-failed ${e?.message ?? e}`)
    return { compacted: false, reason: 'replace-failed', archived }
  }
  if (typeof opts.onRef === 'function') {
    try {
      opts.onRef({
        refId,
        sessionId: String(session?.id || 'default'),
        rounds: plan.rounds,
        shadowed: plan.slice.length,
        archived,
      })
    } catch { /* 台账写不了不影响压缩 */ }
  }
  audit('COMPACT_OK', `removed=${plan.slice.length} rounds=${plan.rounds} archived=${archived} ref=${refId}`)
  return { compacted: true, removed: plan.slice.length, rounds: plan.rounds, archived, refId }
}

// ============================================================
// /memory context：原样看模型这轮收到了什么
// ============================================================
// /memory context：看「模型这一轮到底收到了什么」
//
// 只报两件事：**系统提示有多少字**（不展开——它又长又基本不变），
// 然后把**其余消息原样全部打印**（用户 / 运行时上下文 / 助手 / 工具，一字不改）。
// 不列工具定义、不转储请求配置：那些东西对「记忆有没有进去 / 这轮到底说了什么」
// 没有帮助，只会把真正要看的内容顶出屏幕。
// ============================================================

function blockToText(b) {
  if (b == null) return ''
  if (typeof b === 'string') return b
  switch (b.type) {
    case 'text': return String(b.text ?? '')
    case 'reasoning': return `[思考] ${String(b.text ?? '').slice(0, 200)}`
    case 'image': return '[图片]'
    case 'file': return `[文件 ${b.name || b.filename || ''}]`
    case 'tool-call': {
      const a = typeof b.arguments === 'string' ? b.arguments : JSON.stringify(b.arguments ?? {})
      return `调用 ${b.name || '?'}：${a}`
    }
    case 'tool-result': {
      const c = b.content ?? b.output ?? ''
      const out = typeof c === 'string' ? c : JSON.stringify(c)
      return `${b.isError ? '工具失败' : '工具结果'}：${out}`
    }
    default: return `[${b.type ?? '未知块'}]`
  }
}

function messageText(m) {
  const c = m?.content
  if (typeof c === 'string') return c
  return (Array.isArray(c) ? c : []).map(blockToText).join('\n')
}

/** 把消息原样展开（一行一条标题 + 正文），系统提示由调用方单独统计、不在这里 */
export function renderMessages(messages = []) {
  const out = []
  messages.forEach((m, i) => {
    const kind = m?.source?.kind ? ` · ${m.source.kind}` : ''
    const body = messageText(m)
    out.push(`【${i + 1}/${messages.length}】${m?.role || '?'}${kind} · ${body.length} 字`)
    out.push(body)
    out.push('')
  })
  return out.join('\n')
}

// ============================================================
// 主体
// ============================================================

/**
 * 插件入口。
 *
 * @param {object} ctx   dsh 的插件上下文
 * @param {object} [patchConfig] cordis 可能把 patch 里的 config 传进来；
 *   本插件的配置**只认配置文件**（<DSH_HOME>/memory-tiers/config.json），
 *   所以这里刻意不读它——免得「页面改了没生效」又多一条路径。
 */
export function apply(ctx, patchConfig = {}) {
  void patchConfig
  const env = process.env
  const audit = makeAudit(env)
  const boot = { startedAt: new Date().toISOString(), steps: {}, errors: [] }
  const t0 = Date.now()

  /** 一步一个坑：失败只记不炸（上一版就是炸了整个插件的命） */
  const step = (label, fn, fallback = null) => {
    try {
      const r = fn()
      boot.steps[label] = 'ok'
      audit('BOOT_OK', label)
      return r
    } catch (e) {
      boot.steps[label] = 'fail'
      boot.errors.push({ step: label, error: String(e?.message ?? e) })
      audit('BOOT_FAIL', `${label} ${e?.message ?? e}`)
      return fallback
    }
  }

  /**
   * 某个服务：先直接取，取不到再等它注入；两条路都失败就记一笔，不影响别的。
   * fn 收到 (ctx, 服务实例)——服务实例可能来自 ctx.get，也可能来自 inject 回调。
   */
  const withService = (serviceName, fn) => {
    let done = false
    const once = (c, svc) => {
      if (done) return
      done = true
      step(serviceName, () => fn(c, svc))
    }
    const fetchService = (c) => {
      try {
        if (typeof c?.get === 'function') return c.get(serviceName)
        return c?.[serviceName] ?? null
      } catch { return null }
    }
    try {
      const svc = fetchService(ctx)
      if (svc) { once(ctx, svc); return true }
    } catch { /* 没注册过，走 inject */ }
    try {
      if (typeof ctx.inject === 'function') {
        ctx.inject([serviceName], (c) => once(c, fetchService(c)))
        boot.steps[`inject:${serviceName}`] = 'waiting'
        // 看门狗：等太久还没来就记一笔。
        // 没有它，「设置页接口永远是 404」这种事就又要靠猜（上一版就是这样丢的）。
        const waitMs = Number(process.env.MEMORY_TIERS_BOOT_WAIT_MS) || 2000
        const timer = setTimeout(() => {
          if (done) return
          boot.steps[`inject:${serviceName}`] = 'missing'
          boot.errors.push({ step: serviceName, error: `等了 ${waitMs}ms 还没就绪` })
          audit('BOOT_MISSING', serviceName)
          writeStatus(env, { boot })
        }, waitMs)
        if (timer.unref) timer.unref()
        return true
      }
    } catch (e) {
      boot.errors.push({ step: `inject:${serviceName}`, error: String(e?.message ?? e) })
      audit('BOOT_FAIL', `inject:${serviceName} ${e?.message ?? e}`)
    }
    boot.errors.push({ step: serviceName, error: '服务不可用' })
    audit('BOOT_MISSING', serviceName)
    return false
  }

  // ── ① 配置 ──
  const loaded = step('config', () => loadConfig({ env, log: audit }), null)
  // runCfg = 运行中实际生效的配置：热改字段保存后就地替换，需重载字段保留旧值。
  let runCfg = loaded?.config || loadConfig({ env, log: () => {} }).config
  const dataDir = resolveDataDir(runCfg, env)
  const writer = String(runCfg.writer || 'dsh')

  // ── ①.5 会话状态（工作模式按会话 + 接管豁免）──
  const sessionState = step('sessions', () => loadSessions({ env, log: audit }), {
    version: 1, updatedAt: 0, sessions: {}, path: sessionsPath(env),
  })
  let sessionsTimer = null
  const flushSessions = () => {
    if (sessionsTimer) { clearTimeout(sessionsTimer); sessionsTimer = null }
    saveSessions(sessionState, { env, log: audit })
  }
  const scheduleSessions = () => {
    if (sessionsTimer) return
    sessionsTimer = setTimeout(() => { sessionsTimer = null; saveSessions(sessionState, { env, log: audit }) }, 1000)
    if (sessionsTimer.unref) sessionsTimer.unref()
  }

  const globalWorkDefault = () => runCfg.workMode?.enabled === true
  const modeOf = (sid) => resolveSessionMode(sessionState, sid, globalWorkDefault())
  const isWorkLike = (sid) => {
    const m = modeOf(sid)
    return m === 'work' || m === 'exempt'
  }
  /** 共享 L1：只要有一个会话处于工作模式/已豁免，就启用工作模式的大容量 */
  const anyWorkLike = () => {
    if (globalWorkDefault()) return true
    for (const sid of Object.keys(sessionState.sessions || {})) if (isWorkLike(sid)) return true
    return false
  }
  const sessionModeLabel = (sid) => {
    const mode = modeOf(sid)
    if (mode === 'work') return '工作模式'
    if (mode === 'exempt') return '工作模式 · 已豁免'
    const inject = runCfg.inject?.enabled !== false
    const compaction = runCfg.compaction?.enabled !== false
    return inject && compaction ? '记忆接管' : '普通'
  }
  if (globalWorkDefault()) audit('WORK_MODE', 'global-default=on')

  // ── ①.8 人格槽位 ──
  // 配置正文 + 其它插件注册的片段；按 (order, id) 确定性拼接，逐字稳定。
  // 关掉 persona.enabled 时两者都不生效；空文本不产生任何注入。
  const personaParts = new Map()
  const personaApi = {
    register({ id, order = 100, text } = {}) {
      const key = String(id || '').trim()
      const body = String(text || '').trim()
      if (!key || !body) throw new Error('persona.register 需要非空 id 与 text')
      const part = { id: key, order: Number.isFinite(Number(order)) ? Number(order) : 100, text: body }
      personaParts.set(key, part)
      return () => { if (personaParts.get(key) === part) personaParts.delete(key) }
    },
    list() {
      const cmp = (a, b) => (a.order - b.order) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
      return [...personaParts.values()].map((x) => ({ ...x })).sort(cmp)
    },
  }
  try { ctx.provide?.('memoryTiersPersona', personaApi) } catch (e) {
    boot.errors.push({ step: 'persona-api', error: String(e?.message ?? e) })
    audit('BOOT_FAIL', `persona-api ${e?.message ?? e}`)
  }
  function personaText() {
    if (runCfg.persona?.enabled === false) return ''
    const parts = []
    const own = String(runCfg.persona?.text || '').trim()
    if (own) parts.push({ id: 'config', order: 0, text: own })
    for (const p of personaApi.list()) parts.push(p)
    const out = parts.map((p) => p.text.trim()).filter(Boolean).join('\n\n')
    if (out.length <= 8000) return out
    audit('PERSONA_TRUNCATED', `${out.length}→8000`)
    return out.slice(0, 8000)
  }

  // ── ② 引擎 + 模型 ──
  const session = createSessionCaller(() => ctx, { log: (k, d) => audit(k, d) })
  const llm = step('model', () => createLlm({
    ...toLlmCfg(runCfg),
    getSession: () => {
      const info = session.info()
      return info.available ? { ...info, call: session.call } : info
    },
    // 人格只在分流/分类时作为临时 system 前缀；读运行中配置，默认关。
    getPersona: () => personaText(),
    personaInSummary: () => runCfg.persona?.inSummary === true,
    onLog: (kind, detail) => audit(kind, detail),
  }), null)

  const caps = (() => {
    try { return llm?.capabilities?.() ?? {} } catch { return {} }
  })()

  // 向量指纹：换 embed 模型后旧向量不可比较，要能被识别出来（不是静默变乱）
  const embedSig = caps.embed ? `api:${caps.embedModel || 'unknown'}` : 'none'

  let engineCfg = toEngineCfg(runCfg, { workMode: anyWorkLike() })

  // ── ② 引擎 + 工作区作用域 ──
  // 原来只有一个 storage.dir，所有工作区的会话共写一组 DL1/DL2/DL3——别的工作区聊过的事
  // 会出现在这里的注入块里。现在按「会话工作目录」分库，见 scope.mjs 的三条纪律：
  //   workspace 模式（默认）：<storage.dir>/workspaces/<slug>-<hash16>/
  //   global 模式：照旧单池 <storage.dir>（留给「我就要共用一份」的场合）
  const byWorkspace = () => (runCfg.storage?.scope === 'global' ? false : true)
  const wsRoot = () => join(dataDir, 'workspaces')
  const dirOfKey = (key) => join(wsRoot(), isUnsortedKey(key) ? UNSORTED_KEY : key)
  /** cwd → 该工作区的库目录；global 模式恒为 dataDir */
  const dirOfCwd = (cwd) => (byWorkspace() ? dirOfKey(wsKeyOf(cwd)) : dataDir)
  /** 没有会话上下文时（配置页 / 定时器 / 关停刷写）落到这里：先用最近活跃过的库，再退隔离桶 */
  let lastDir = byWorkspace() ? dirOfKey(UNSORTED_KEY) : dataDir

  const engineOpts = (dir) => ({
    dir,
    writer,
    logFile: logPath(env),
    embedSignature: embedSig,
    cfg: engineCfg,
    ...(caps.embed ? { embed: (t) => llm.embed(t) } : {}),
    ...(caps.rerank ? { rerank: (q, d) => llm.rerank(q, d) } : {}),
    ...(caps.summary ? {
      summarizeWithSources: (lines, ch, folks, hint, opts) => llm.summarizeWithSources(lines, ch, folks, hint, opts),
    } : {}),
    ...(caps.chat ? {
      classify: (t) => llm.classify(t),
      classifyBatch: (t) => llm.classifyBatch(t),
      judgeRelation: (a, b) => llm.relation(a, b),
    } : {}),
  })

  const engines = new Map()   // 库目录 → 引擎（一个工作区一个）
  const engineAt = (dir) => {
    const d = dir || lastDir
    const hit = engines.get(d)
    if (hit) return hit
    mkdirSync(d, { recursive: true })
    relocateLegacyFiles(d, audit)
    const m = createMemory(engineOpts(d))
    engines.set(d, m)
    // 每个库自己的定时整理：各工作区的节奏互不干扰，也不会有一个库饿死另一个
    try { m.start() } catch (e) { audit('ENGINE_START_FAIL', `${d} ${e?.message ?? e}`) }
    audit('SCOPE_ENGINE', `${d} · 共 ${engines.size} 个库`)
    return m
  }

  // 同一进程里可能同时有多会话在跑（A 等模型时 B 插进来），所以作用域必须跟着
  // 异步链走，不能用「当前会话」这种全局变量——那会在 await 之间互相串味。
  const scopeAls = new AsyncLocalStorage()
  const activeDir = () => {
    const st = scopeAls.getStore()
    return (st && st.dir) || lastDir
  }
  const runInDir = (dir, fn, note) => {
    const d = dir || lastDir
    if (byWorkspace()) lastDir = d
    return scopeAls.run({ dir: d, note: String(note || '') }, fn)
  }
  /** 当前这次请求的作用域备注（比如「?sid= 没解析出来，退回了最近活跃的库」） */
  const activeNote = () => {
    const st = scopeAls.getStore()
    return (st && st.note) || ''
  }

  // ── 会话 id → cwd 登记表 ──
  // 注入（systemPrompt.context 回调）和命令在有些形状下拿不到 header，靠它兜底；
  // 页面也用它列出「有哪些工作区的库」。和 sessions.json 同目录，读写都不在热路径。
  const wsIndexPath = () => join(dirname(sessionsPath(env)), 'workspaces.json')
  const cwdBySid = new Map()          // sid → cwd
  const wsIndex = new Map()           // key → { cwd, key, lastActiveAt }
  let wsSaveTimer = null
  try {
    const raw = JSON.parse(readFileSync(wsIndexPath(), 'utf8'))
    for (const [sid, rec] of Object.entries(raw?.sessions || {})) {
      if (rec && typeof rec.cwd === 'string' && rec.cwd) cwdBySid.set(sid, rec.cwd)
    }
    for (const [key, rec] of Object.entries(raw?.workspaces || {})) {
      if (rec && typeof rec === 'object') wsIndex.set(key, { ...rec, key })
    }
  } catch { /* 第一次跑没有这份文件，正常 */ }
  const saveWsIndex = () => {
    wsSaveTimer = null
    try {
      const out = { version: 1, updatedAt: Date.now(), sessions: {}, workspaces: {} }
      for (const [sid, cwd] of cwdBySid) out.sessions[sid] = { cwd }
      for (const [key, rec] of wsIndex) out.workspaces[key] = rec
      writeFileSync(wsIndexPath(), JSON.stringify(out, null, 1), 'utf8')
    } catch (e) { audit('SCOPE_INDEX_FAIL', String(e?.message ?? e)) }
  }
  const scheduleWsSave = () => {
    if (wsSaveTimer) return
    wsSaveTimer = setTimeout(saveWsIndex, 2000)
    if (typeof wsSaveTimer?.unref === 'function') wsSaveTimer.unref()
  }
  const noteWorkspace = (sid, cwd) => {
    const key = wsKeyOf(cwd)
    const isNew = !wsIndex.has(key)
    if (sid && cwd) cwdBySid.set(sid, cwd)
    const rec = wsIndex.get(key) || { cwd, key, lastActiveAt: 0 }
    rec.cwd = cwd
    // 注入每轮都会走到这里：时间戳只在超过 5 分钟才刷新，免得每 2 秒写一次登记表
    const bump = Date.now() - (rec.lastActiveAt || 0) > 5 * 60 * 1000
    if (bump) rec.lastActiveAt = Date.now()
    wsIndex.set(key, rec)
    // 新出现的工作区当场落盘（这种时候很少），已有工作区只是刷新时间戳就攒一下再写
    if (isNew) saveWsIndex()
    else if (bump) scheduleWsSave()
  }
  /** 会话对象 → 该会话的库目录（唯一入口：所有读写都从这里取作用域） */
  const dirForSession = (sessionObj) => {
    const sid = sessionIdOf(sessionObj)
    const cwd = cwdOfSession(sessionObj) || (sid ? cwdBySid.get(sid) || '' : '')
    if (cwd) noteWorkspace(sid, cwd)
    return dirOfCwd(cwd)
  }
  const runForSession = (sessionObj, fn) => runInDir(dirForSession(sessionObj), fn)

  // ── sid → cwd：三条来源，一条都不能少 ──
  // 星图浮层只知道自己是哪个会话（?sid=），不知道工作目录。原来唯一的来源是
  // workspaces.json 登记表，而登记表只在「这个会话跑过一轮」（注入/捕获）时才写：
  // 刚切到某个会话、还没发消息就打开星图，sid 查不到 → withScope 退回「最近活跃的库」，
  // 表现就是「进 ni-3 会话看星图，左上角却是 workspace 那本账」。所以补两条：
  //   ① 宿主活会话对象（ctx.get('sessions') → session.header.cwd），最准，且当场登记；
  //   ② 磁盘上的会话头（~/.dsh/sessions/<cwd slug>/<sid>/session*.jsonl[.zstd] 第一行有 cwd）。
  // 查到就写进登记表，下次直接命中；查不到就返回空串，由调用方决定退回哪个库。
  let hostSessions = null
  const pickHostSessions = (c) => {
    try { hostSessions = c?.get?.('sessions') || c?.sessions || null } catch { hostSessions = null }
  }
  pickHostSessions(ctx)
  if (!hostSessions) {
    try { ctx.inject?.(['sessions'], (c) => pickHostSessions(c)) } catch { /* 旧宿主没有这个服务 */ }
  }

  const dshSessionsRoot = () => {
    // sessionsPath() 是 <dsh home>/memory-tiers/sessions.json，往上两级就是 <dsh home>
    try { return join(dirname(dirname(sessionsPath(env))), 'sessions') } catch { return '' }
  }
  const cwdFromSessionHeader = (sid) => {
    const root = dshSessionsRoot()
    if (!root || !sid) return ''
    let slugs = []
    try { slugs = readdirSync(root) } catch { return '' }
    for (const slug of slugs) {
      const dir = join(root, slug, sid)
      if (!existsSync(dir)) continue
      let files = []
      try { files = readdirSync(dir) } catch { continue }
      for (const f of files) {
        if (!/^session.*\.jsonl(\.zstd)?$/.test(f)) continue
        try {
          const p = join(dir, f)
          let text
          if (f.endsWith('.zstd')) {
            const unz = zlib.zstdDecompressSync
            if (typeof unz !== 'function') continue   // 老 Node 没有 zstd：跳过这条来源
            text = unz(readFileSync(p)).toString('utf8')
          } else {
            text = readFileSync(p, 'utf8')
          }
          const head = JSON.parse(text.split('\n', 1)[0])
          const cwd = typeof head?.cwd === 'string' ? head.cwd.trim() : ''
          if (cwd) return cwd
        } catch { /* 坏文件/坏压缩流：跳过，别把星图拖垮 */ }
      }
    }
    return ''
  }
  const resolveSidCwd = (sid) => {
    const id = String(sid || '').trim()
    if (!id) return ''
    const known = cwdBySid.get(id)
    if (known) return known
    let cwd = ''
    try { cwd = cwdOfSession(hostSessions?.get?.(id)) || '' } catch { /* 宿主形状变了 */ }
    if (!cwd) cwd = cwdFromSessionHeader(id)
    if (cwd) {
      noteWorkspace(id, cwd)
      saveWsIndex()
      audit('SCOPE_SID_RESOLVED', `${id} → ${cwd}`)
    }
    return cwd
  }

  /** 库目录 → 人眼标签（面板、/memory status、memory_stats 共用） */
  const wsLabelOf = (dir) => {
    const d = dir || activeDir()
    if (!byWorkspace()) return `全局单池 · ${d}`
    const key = basename(d)
    if (isUnsortedKey(key)) return `未归类（会话没给工作目录） · ${d}`
    const rec = [...wsIndex.values()].find((x) => x.cwd && dirOfCwd(x.cwd) === d)
    return `${rec?.cwd || key}`
  }
  /** 磁盘上真实存在的库清单（页面/命令用来列「有哪几个工作区」） */
  const workspaceList = () => {
    if (!byWorkspace()) return [{ key: 'global', cwd: '', dir: dataDir, active: true }]
    const out = []
    let names = []
    try { names = readdirSync(wsRoot()) } catch { return out }
    for (const key of names) {
      const dir = join(wsRoot(), key)
      try { if (!statSync(dir).isDirectory()) continue } catch { continue }
      const rec = [...wsIndex.values()].find((x) => x.cwd && dirOfCwd(x.cwd) === dir)
      out.push({
        key,
        cwd: rec?.cwd || '',
        dir,
        lastActiveAt: rec?.lastActiveAt || 0,
        active: dir === activeDir(),
        unsorted: isUnsortedKey(key),
      })
    }
    return out.sort((a, b) => (b.lastActiveAt || 0) - (a.lastActiveAt || 0) || a.key.localeCompare(b.key))
  }
  /**
   * 这个库是不是空的（六层全是空数组）。
   * 只读文件大小，不解析 JSON：库一多、DL2 一大，解析会把星图拖慢；
   * 空层落盘就是 {"items":[]…} 这种几十字节，真有条目必然过百。
   */
  const isEmptyLib = (dir) => {
    for (const f of ['L1.json', 'L2.json', 'L3.json', 'DL1.json', 'DL2.json', 'DL3.json']) {
      try { if (statSync(join(dir, f)).size > 120) return false } catch { /* 没这个文件 */ }
    }
    return true
  }

  const bootEngine = step('memory', () => {
    // 根目录只在 global 模式（或者还没有任何工作区库时）才有意义
    if (!byWorkspace()) {
      mkdirSync(dataDir, { recursive: true })
      relocateLegacyFiles(dataDir, audit)
    }
    mkdirSync(byWorkspace() ? wsRoot() : dataDir, { recursive: true })
    // 启动时先把「最近活跃过的库」或隔离桶撑起来：配置页一打开就有东西看
    const recent = [...wsIndex.values()].sort((a, b) => (b.lastActiveAt || 0) - (a.lastActiveAt || 0))[0]
    const first = byWorkspace()
      ? (recent?.cwd ? dirOfCwd(recent.cwd) : dirOfKey(UNSORTED_KEY))
      : dataDir
    lastDir = first
    return engineAt(first)
  }, null)

  // 调用点全部写成 mem.xxx()，作用域由异步上下文决定：这样 memory.mjs 一行都不用改，
  // 也不存在「某个读路径忘了加过滤」这种漏网——库目录本身就不一样。
  const mem = new Proxy({}, {
    get(_t, k) {
      const eng = engineAt(activeDir())
      const v = eng[k]
      return typeof v === 'function' ? v.bind(eng) : v
    },
    has(_t, k) { return k in engineAt(activeDir()) },
  })

  if (!bootEngine) {
    // 引擎起不来就没什么可做的了：把原因写清楚，别静默
    audit('BOOT_DEGRADED', 'memory engine unavailable')
    writeStatus(env, { loadedAt: boot.startedAt, boot, dataDir, configPath: loaded?.path ?? configPath(env) })
    return
  }

  const stats = () => { try { return mem.stats() } catch { return null } }

  // ── ②.5 折叠库 ──
  // 和六层共用 storage.dir，但单独放 folds/ 子目录：那五层的语义是「记忆条目」
  // （会被分流/融合/遗忘改写），折叠块要求「原文不许被模型改写」，不能混在一起。
  const foldStore = step('fold', () => createFoldStore({
    dir: dataDir,
    log: (k, d) => audit(k, d),
  }), null)
  const foldCfg = () => {
    const f = runCfg.fold || {}
    return {
      enabled: f.enabled !== false,
      autoOnTurnEnd: f.autoOnTurnEnd !== false,
      triggerChars: Number(f.triggerChars) || 60000,
      // 需求侧触发（0/未配置 = 该条不启用，行为与 2.0.x 一致）
      windowChars: Math.max(0, Number(f.windowChars) || 0),
      minFillRatio: Number(f.minFillRatio) > 0 ? Number(f.minFillRatio) : 0.45,
      growthGateChars: Math.max(0, Number(f.growthGateChars) || 0),
      keepRecentMsgs: Number(f.keepRecentMsgs) || 24,
      minSpanChars: Number(f.minSpanChars) || 8000,
      maxSpanChars: Number(f.maxSpanChars) || 40000,
      summaryChars: Number(f.summaryChars) || 900,
      useModel: f.useModel !== false,
      protectIntent: f.protectIntent !== false,
      maxInlineChars: Number(f.maxInlineChars) || 20000,
      inWorkMode: f.inWorkMode === true,
      dedup: f.dedup !== false,
      // 多代蒸馏（tier-2/3）
      distill: f.distill !== false,
      blockBudgetChars: Number(f.blockBudgetChars) || 12000,
      minBlocksPerMerge: Number(f.minBlocksPerMerge) || 3,
      maxBlocksPerMerge: Number(f.maxBlocksPerMerge) || 12,
      maxTier: Math.min(3, Math.max(2, Number(f.maxTier) || 3)),
      // 手动 compress 死螺旋刹车：0=关闭；用 isFinite 保留用户显式设的 0。
      manualMaxPerTurn: Number.isFinite(Number(f.manualMaxPerTurn)) ? Math.max(0, Number(f.manualMaxPerTurn)) : 2,
      // 让折叠能成功：手动/工具 force 调用时的单块下限（默认 200 字）
      forcedMinSpanChars: Number.isFinite(Number(f.forcedMinSpanChars)) ? Math.max(0, Number(f.forcedMinSpanChars)) : 200,
    }
  }
  const foldState = () => {
    if (!foldStore) return null
    try { return foldSummaryLine(foldStore) } catch { return null }
  }
  // 折叠摘要走 summary 阶段（和六层分流同一个模型通道）；没有模型就返回 null，
  // fold.mjs 会退回抽取式摘要——两种情况原文都落盘，只是摘要质量不同。
  const foldSummarize = (transcript, meta) => (
    caps.summary && typeof llm?.foldSummary === 'function'
      ? llm.foldSummary(transcript, meta)
      : Promise.resolve(null)
  )
  // 多代蒸馏用的是另一套 prompt：输入是块摘要而不是原文（llm.distillSummary）
  const distillSummarize = (transcript, meta) => (
    caps.summary && typeof llm?.distillSummary === 'function'
      ? llm.distillSummary(transcript, meta)
      : Promise.resolve(null)
  )
  /** 当前可见消息的正文总字数（增速门与状态页共用同一个口径） */
  const surfaceCharsOf = (sessionObj) => {
    try { return collectNodes(sessionObj).reduce((n, x) => n + x.chars, 0) } catch { return 0 }
  }
  // 单飞：同一会话不允许两路折叠同时改表面（会互相遮蔽对方刚挑的区间）
  const folding = new Set()
  // 手动 compress 死螺旋刹车：按会话记「本轮真人消息以来 compress 被调用了几次」。
  // 新一轮真人消息时清零（见 user/message 分支）；0/未配 = 不启用。
  // ★ 关键：计「调用次数」而不是「成功折叠次数」——失败循环（每次都 too-small）
  //   同样会刷屏，只数成功根本挡不住（实测单会话刷了 1588 次全是失败）。
  const compressBrake = new Map()
  const brakeKey = (sessionObj) => sessionObj?.id ? String(sessionObj.id) : 'default'
  const brakeStateOf = (sessionObj) => {
    const k = brakeKey(sessionObj)
    if (!compressBrake.has(k)) compressBrake.set(k, { calls: 0, folds: 0 })
    return compressBrake.get(k)
  }
  // 每次 compress 调用先记账（不管成败），这样失败循环也能触发刹车。
  const noteCompressCall = (sessionObj) => { brakeStateOf(sessionObj).calls += 1 }
  const noteManualFold = (sessionObj) => { brakeStateOf(sessionObj).folds += 1 }
  async function runFold(sessionObj, { reason = 'auto', force = false, keepRecentMsgs, topicHint } = {}) {
    if (!foldStore) return { ok: false, reason: 'no-store' }
    const sid = sessionObj?.id ? String(sessionObj.id) : 'default'
    if (folding.has(sid)) return { ok: false, reason: 'busy' }
    folding.add(sid)
    try {
      // 工作模式 / 已豁免：会话的承诺是「历史一点都不动」。
      // 要让这类会话也受折叠保护（长会话最容易撑爆的就是它们），
      // 得显式打开 fold.inWorkMode —— 不替用户偷偷改承诺。
      if (isWorkLike(sid) && !foldCfg().inWorkMode && !force) {
        audit('FOLD_SKIP', `reason=session-${modeOf(sid)}`)
        return { ok: false, reason: `session-${modeOf(sid)}` }
      }
      const cfgF = foldCfg()
      const baselineChars = (() => {
        try { return foldStore.getBaseline(sid) } catch { return null }
      })()
      const res = await foldSurface({
        session: sessionObj,
        store: foldStore,
        cfg: { ...cfgF, topicHint },
        summarize: foldSummarize,
        log: (k, d) => audit(k, d),
        reason,
        force,
        keepRecentMsgs,
        baselineChars,
      })
      if (!res.ok && res.reason && res.reason !== 'under-trigger' && res.reason !== 'under-growth' && res.reason !== 'under-fill') {
        audit('FOLD_SKIP', `reason=${res.reason} surface=${res.surfaceChars ?? '?'}`)
      }
      // 多代蒸馏：消息折叠之后再看块队列是否该压一层。
      // 不跟消息折叠的触发条件绑在一起：消息折叠解决「新内容涨」，蒸馏解决「块数涨」，
      // 两者互不依赖 —— 增速门挡住新内容时，块队列该压还得压（它有自己的一套预算判据）。
      let distilled = null
      if (cfgF.distill) {
        try {
          distilled = await distillBlocks({
            session: sessionObj,
            store: foldStore,
            cfg: { ...cfgF, topicHint },
            summarize: distillSummarize,
            log: (k, d) => audit(k, d),
            reason,
            force: false,
          })
          if (distilled && !distilled.ok && distilled.reason && distilled.reason !== 'under-budget'
            && distilled.reason !== 'no-blocks' && distilled.reason !== 'too-few') {
            audit('FOLD_DISTILL_SKIP', `reason=${distilled.reason}`)
          }
        } catch (e) {
          audit('FOLD_DISTILL_FAIL', String(e?.message ?? e))
        }
      }
      // 折或蒸馏真改过表面 → 把「现在的字数」记成新基线（增速门从这里起算）
      if (res.ok || distilled?.ok) {
        try { foldStore.setBaseline(sid, surfaceCharsOf(sessionObj), { reason }) } catch { /* 记不上就下轮再算 */ }
      }
      return { ...res, distill: distilled && distilled.ok ? distilled : null }
    } catch (e) {
      audit('FOLD_FAIL', String(e?.message ?? e))
      return { ok: false, reason: 'exception', error: String(e?.message ?? e) }
    } finally {
      folding.delete(sid)
    }
  }
  // 抓取截断：普通模式与工作模式两套；工作模式按会话取，豁免会话也用工作模式那套。
  const normalCap = () => ({
    user: Number(runCfg.capture?.userChars) || 2000,
    bot: Number(runCfg.capture?.botChars) || 400,
    tool: Number(runCfg.capture?.toolChars) || 500,
  })
  const workCap = () => ({
    user: Number(runCfg.workMode?.userChars) || 4000,
    bot: Number(runCfg.workMode?.botChars) || 800,
    tool: Number(runCfg.workMode?.toolChars) || 1200,
  })
  const capFor = (sid) => (isWorkLike(sid) ? workCap() : normalCap())
  // 配置页接口：挂载后记下端口（dsh 的 webServer 有 get port()，listen 之后才有值），
  // 取证工具靠 status.json 里的 baseUrl 自动找到它（端口每次重启都会变）。
  let api = null
  let webServerSvc = null
  const apiPort = () => {
    try { return Number(webServerSvc?.port) || null } catch { return null }
  }
  const apiInfo = () => {
    const port = apiPort()
    return { mounted: api?.mounted || [], port, baseUrl: port ? `http://127.0.0.1:${port}` : null }
  }
  // 状态接口每几秒被页面拉一次，stats() 只算一次（它会读 5 层 + 两个目录）
  const runState = () => {
    const s = stats()
    return {
      loadedAt: boot.startedAt,
      configPath: loaded?.path ?? configPath(env),
      // dataDir 仍是「记忆库根目录」；真正在读写的是 scope.dir（某个工作区的库）
      dataDir: byWorkspace() ? wsRoot() : dataDir,
      scope: {
        mode: byWorkspace() ? SCOPE_WORKSPACE : SCOPE_GLOBAL,
        root: byWorkspace() ? wsRoot() : dataDir,
        dir: activeDir(),
        label: wsLabelOf(activeDir()),
        workspaces: workspaceList(),
      },
      writer,
      layers: s ? { count: s.count, chars: s.chars, bytes: s.bytes } : null,
      pending: s?.pending ?? null,
      vectors: s?.vectors ?? null,
      lock: s?.lock ?? null,
      last: s?.last ?? null,
      boot: { steps: boot.steps, errors: boot.errors },
      capabilities: caps,
      // 四个阶段各自实际用什么（页面开头一眼看清；问题 3 的根因就是这里缺了它）
      stages: (() => {
        const names = ['summary', 'chat', 'embed', 'rerank']
        const out = {}
        for (const n of names) {
          try { out[n] = llm.resolveStage(n) } catch { out[n] = null }
        }
        return out
      })(),
      workMode: {
        enabled: globalWorkDefault(),
        perSession: true,
        hotChars: engineCfg.hotMaxChars,
        consolidateChars: engineCfg.consolidateMaxChars,
        capture: { ...workCap() },
        captureNormal: { ...normalCap() },
        sessions: sessionStats(sessionState),
      },
      persona: { enabled: runCfg.persona?.enabled !== false, chars: personaText().length, inSummary: runCfg.persona?.inSummary === true },
      sessions: sessionStats(sessionState),
      api: apiInfo(),
      star: { url: apiPort() ? `http://127.0.0.1:${apiPort()}/dsh-memory/star` : null },
      session: (() => { try { return session.info() } catch { return null } })(),
      // 会话模型通道的完整快照（含熔断剩余时间与最近原因）。
      // 「为什么摘要一直退回抽取式」这类问题，答案就在 reason 这一行里。
      sessionChannel: (() => { try { return session.snapshot?.() ?? null } catch { return null } })(),
      config: {
        inject: runCfg.inject.enabled !== false,
        injectReason: injection.reason,
        capture: runCfg.capture.enabled !== false,
        compaction: { enabled: runCfg.compaction.enabled !== false, keepTurns: Number(runCfg.compaction.keepTurns) || 0 },
        fold: { ...foldCfg() },
      },
      fold: foldState(),
    }
  }

  // 折叠库的一行/一屏概览：工具、指令、status.json 三处都用它，口径只写一遍
  function foldStatsLine() {
    const s = foldState()
    if (!s) return '折叠：不可用'
    if (!s.blocks) return '折叠：还没有折叠块'
    return `折叠块 ${s.blocks} 个 · 原文 ${(s.bytes / 1024).toFixed(0)} KB · 落盘文件 ${s.files} 个`
  }

  function foldListText(sessionId = null) {
    if (!foldStore) return '折叠库未就绪。'
    const rows = foldStore.list({ sessionId, limit: 200 })
    if (!rows.length) return sessionId ? '本会话还没有折叠块。' : '还没有折叠块。'
    const lines = rows.map((r) => {
      const flag = r.active === false ? '（已解压）' : ''
      const span = r.span || {}
      return `- [${r.id}]${flag} ${stamp(r.createdAt)} · ${span.messages || 0} 条 / ${(span.chars || 0).toLocaleString()} 字 · `
        + `${r.by === 'model' ? '模型摘要' : '抽取式'} · ${r.topic || '（无主题）'}`
    })
    return [
      ...lines,
      '',
      `共 ${rows.length} 块。看全文：decompress {id:"<id>"}（或 /context decompress <id>）`,
    ].join('\n')
  }

  // ── ③ 工具 ──
  const textRender = (_args, value) => [{ type: 'text', text: String(value ?? '') }]
  const output = { schema: {}, render: textRender }
  const tools = [
    {
      name: 'memory_write',
      description:
        '把值得长期记住的信息写入记忆。适用于：用户的偏好/习惯、已确定的决定、'
        + '项目背景、踩过的坑与结论。不要用来记临时性的中间过程。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '一条独立可读的结论，别用代词' },
          importance: { type: 'number', description: '0~1，默认由模型判断；用户明确强调的给 0.8 以上' },
          channel: { type: 'string', description: 'dialog / action / event，默认 dialog' },
        },
        required: ['text'],
      },
      output,
      async execute(args = {}, exec) {
        // 工具调用必须钉在「发起它的那个会话」的库上：否则模型在 A 工作区里一搜，
        // 搜到的可能是 B 工作区的记忆。
        return runForSession(exec?.agent?.session, async () => {
          const text = String(args.text || '').trim()
          if (!text) return '写入失败：text 不能为空'
          const r = await mem.write({
            text,
            speaker: 'user',
            channel: args.channel || 'dialog',
            importance: Number.isFinite(Number(args.importance)) ? Number(args.importance) : null,
          })
          return r?.ok ? `已记住 [${r.ids?.[0] || '?'}]（L1）` : `写入失败：${r?.error || '未知原因'}`
        })
      },
    },
    {
      name: 'memory_search',
      description:
        '检索长期记忆。当用户提到过去聊过的事、旧约定、项目历史时调用。'
        + 'depth：summary（只搜摘要，默认）/ detail（摘要+原文）/ full（再加流水账）。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '关键词或短句，别写整段问题' },
          depth: { type: 'string', description: 'summary / detail / full，默认 summary' },
          limit: { type: 'number', description: '返回条数，默认 6' },
        },
        required: ['query'],
      },
      output,
      async execute(args = {}, exec) {
        return runForSession(exec?.agent?.session, async () => {
          const q = String(args.query || '').trim()
          if (!q) return '检索失败：query 不能为空'
          const r = await mem.search(q, {
            depth: args.depth || 'summary',
            limit: Math.min(20, Number(args.limit) || 6),
          })
          if (!r.hits.length) return '没有找到相关记忆。'
          const lines = r.hits.map((h) => `- [${h.id}] (${h.layer} ${h.when}) ${h.text}`)
          lines.push('', `（${r.advice}）`)
          lines.push('（确认这些确实相关后，请调用 memory_attend 传 id 列表；只搜到不算数）')
          return lines.join('\n')
        })
      },
    },
    {
      name: 'memory_attend',
      description:
        '确认哪些检索结果真的相关。被确认的记忆热度 +1，冷层条目会回到观察层。'
        + '搜到但不调用它，热度不会涨——这是防止回音室的设计。',
      parameters: {
        type: 'object',
        properties: { ids: { type: 'array', items: { type: 'string' }, description: '相关的记忆 id 列表' } },
        required: ['ids'],
      },
      output,
      async execute(args = {}, exec) {
        return runForSession(exec?.agent?.session, async () => {
          const ids = Array.isArray(args.ids) ? args.ids : (args.ids ? [args.ids] : [])
          if (!ids.length) return '没有提供 id'
          const n = mem.attend(ids)
          return `已提交 ${n} 条关注（下次整理生效）`
        })
      },
    },
    {
      name: 'memory_forget',
      description: '删除一条记错的记忆。发现记忆与用户实际说法冲突时，先 forget 再 write，不要硬留。',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', description: '要删除的记忆 id' } },
        required: ['id'],
      },
      output,
      async execute(args = {}, exec) {
        return runForSession(exec?.agent?.session, async () => {
          if (!args.id) return '删除失败：id 不能为空'
          mem.forget(String(args.id))
          return `已提交删除 ${args.id}（下次整理生效）`
        })
      },
    },
    {
      name: 'memory_stats',
      description: '查看六层记忆分布、调用统计和待整理队列。排查"为什么它想不起来"时先调这个。',
      parameters: { type: 'object', properties: {} },
      output,
      async execute(_args = {}, exec) {
        return runForSession(exec?.agent?.session, async () => {
          const s = stats()
          if (!s) return '记忆系统未就绪。'
          const layers = Object.entries(s.count).map(([k, v]) => `${k}=${v}`).join(' ')
          const calls = Object.entries(s.calls || {})
            .filter(([, v]) => v && v.rounds)
            .map(([k, v]) => `${k}:${v.rounds}`)
            .join(' ')
          return [
            `总条数 ${s.total} · 向量 ${s.vectors}`,
            `分层 ${layers}`,
            `待整理 ${s.pending ?? 0} 条 · 调用 ${calls || '（无）'}`,
            `整理 ${s.lock?.held ? `进行中（${s.lock.owner || '?'}）` : '空闲'}`,
            `工作区 ${wsLabelOf(activeDir())}`,
            foldStatsLine(),
          ].filter(Boolean).join('\n')
        })
      },
    },

    // ── 折叠工具（billion-context 那一套：compress / decompress / 检索）──
    {
      name: 'compress',
      description:
        '把当前会话里【最旧的一段已经用完的对话】原地折成摘要块：消息顺序不变（保住前缀缓存），'
        + '原文逐字存到本地，随时能用 decompress 还原。系统提示、记忆注入块、'
        + '[[MEM_REF:...]] 占位、已有的折叠块都不会被折。'
        + '折完如果队首已经堆了几个够厚的块，会自动把它们再合成一个更高层的块（多代蒸馏），'
        + '所以你看到块数没有线性膨胀是正常的。'
        + '默认每轮自动折（fold.autoOnTurnEnd），这个工具用于「现在就折」——'
        + '比如长任务跑完一个阶段、上下文明显变冗长时。'
        + '它只接受 keepRecentMsgs / topicHint 两个参数；误传的 content 正文会被自动丢弃并提示，不会进入折叠。'
        + '同一轮里手动 force 折叠已放宽单块下限（fold.forcedMinSpanChars，默认 200 字），让小段也能真折成功。'
        + '注意：同一个真人轮次里 compress 的调用次数有限（fold.manualMaxPerTurn，默认 2，成功失败都算），'
        + '超了会被拦下——不要反复调用本工具，反复调用只会卡住任务、推不动进展。',
      parameters: {
        type: 'object',
        properties: {
          keepRecentMsgs: { type: 'number', description: '这次多留多少条最近的消息不折（默认按配置）' },
          topicHint: { type: 'string', description: '这一块的主题（不填就用被折第一句的用户话）' },
        },
      },
      output,
      async execute(args = {}, exec) {
        // content 参数处理：模型大量误传 content 正文（实测 1598 次、最长 8718 字），
        // 既撑大调用又喂大死螺旋。入口统一丢弃并给一句纠正反馈，正文绝不进折叠。
        const sanitized = sanitizeCompressArgs(args)
        args = sanitized.args
        const contentNote = sanitized.droppedContent
          ? `\n（已忽略你误传的 content 参数 ${sanitized.droppedChars} 字：compress 不接收正文，请只传 keepRecentMsgs / topicHint。）`
          : ''
        if (sanitized.droppedContent) audit('COMPRESS_DROP_CONTENT', `${sanitized.droppedChars} chars`)
        const session = exec?.agent?.session
        if (!session) return '折叠失败：拿不到当前会话对象。' + contentNote
        // ★ 死螺旋刹车：手动 compress 不受内部触发门约束（force:true），
        //   且失败（too-small）也算一次调用——必须在入口按「本轮真人消息以来
        //   compress 调用次数」设预算，成功/失败一视同仁，否则失败循环刷不停。
        //   先记账再判断：被拦下的这次也算一次（防止绕过预算无限重试）。
        noteCompressCall(session)
        const brake = compressBrakeDecision(brakeStateOf(session), foldCfg())
        if (!brake.ok && brake.reason === 'budget-exhausted') {
          audit('COMPRESS_BRAKE', `${brakeKey(session)} calls=${brake.calls} folds=${brake.folds}/${brake.limit}`)
          return `已阻止：这一轮你已经调用 compress ${brake.calls} 次（上限 fold.manualMaxPerTurn=${brake.limit}，成功 ${brake.folds} 次）。\n`
            + '继续 compress 只会把工具结果反复折走、或一直返回「可折区太小」，任务无法推进——请停下折叠，直接继续当前任务。\n'
            + '确实需要再折：等下一条真人消息会自动重置计数；或在设置里调高 fold.manualMaxPerTurn（0=不限制）。'
            + contentNote
        }
        const r = await runFold(session, {
          reason: 'tool',
          force: true,
          keepRecentMsgs: Number.isFinite(Number(args.keepRecentMsgs)) ? Number(args.keepRecentMsgs) : undefined,
          topicHint: String(args.topicHint || '').trim() || undefined,
        })
        if (r.ok) noteManualFold(session)
        if (!r.ok) {
          const why = {
            'under-trigger': '可折区还不够大（比 fold.minSpanChars 小），先不折。',
            'too-small': '可折区太小，不值得折。',
            'no-range': '没有可折的区间：历史可能已经被记忆接管（只剩 [[MEM_REF:...]] 占位），或尾部保护区吃掉了全部内容。',
            disabled: '折叠已在配置里关闭（fold.enabled）。',
            'no-summary': '拿不到摘要（模型不可用且抽取式也没内容），为了不丢信息这次不折。',
            'save-failed': '原文落盘失败，按规矩这次不替换历史。',
            'replace-failed': '写会话表面失败，原文已存盘，可以重试。',
            busy: '同一会话正在折，稍后重试。',
            empty: '会话里还没有消息。',
            'under-growth': `距上次折叠只涨了 ${(r.gate?.delta ?? 0)} 字，没到增速门（fold.growthGateChars=${foldCfg().growthGateChars}）。`
              + '这是有意的：只折已经用完的增量，才不会把正在用的内容折走。急着折可以忽略——它每轮都会再判断一次。',
            'under-fill': `上下文还没用到窗口的 ${Math.round(foldCfg().minFillRatio * 100)}%（fold.windowChars × 比例），先不折。`,
          }[r.reason]
          return `没有折叠：${why || r.reason}` + contentNote
        }
        return [
          `已折叠 [${r.id}]：${r.span.messages} 条消息 / ${r.span.chars} 字 → 摘要块（${r.by === 'model' ? '模型摘要' : '抽取式摘要'}）`,
          `主题：${r.topic}`,
          r.span.dups ? `（折叠前去掉 ${r.span.dups} 条重复工具输出，原文仍全部落盘）` : '',
          `会话可见字数 ${r.surfaceChars} → ${r.surfaceCharsAfter}（估算）`,
          r.distill ? `顺带多代蒸馏：${r.distill.sources.length} 个块 → tier-${r.distill.tier} 块 [${r.distill.id}]` : '',
          `要看原文：decompress {id:"${r.id}"}；只拿文件：decompress {id:"${r.id}", mode:"file"}`,
        ].filter(Boolean).join('\n') + contentNote
      },
    },
    {
      name: 'decompress',
      description:
        '把折叠块的原文取回来。mode=inline（默认）把原文放回上下文（替换那条折叠块，顺序不变）；'
        + 'mode=file 只把原文写成 md 文件并返回路径（不占上下文，块再大也安全）；'
        + 'mode=list 或省略 id 时列出所有折叠块。原文超过 fold.maxInlineChars 会自动改走 file。'
        + '块头写着「多代蒸馏 tier-2/tier-3」的块代表它合并了几个块：inline 会把那一层解回成分块的摘要，'
        + 'file 会递归取出它的**全部后代原文**（多层合并后仍能拿回逐字原文）。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '折叠块 ID（形如 fb_xxx，见折叠块头）' },
          mode: { type: 'string', description: 'inline / file / list，默认 inline' },
        },
      },
      output,
      async execute(args = {}, exec) {
        if (!foldStore) return '折叠库未就绪。'
        const mode = String(args.mode || '').toLowerCase()
        const id = String(args.id || '').trim()
        const session = exec?.agent?.session || null
        if (mode === 'list' || !id) {
          return foldListText(session?.id ? String(session.id) : null)
        }
        const r = decompressFold({
          session,
          store: foldStore,
          id,
          mode: mode === 'file' ? 'file' : 'inline',
          maxInlineChars: foldCfg().maxInlineChars,
          log: (k, d) => audit(k, d),
        })
        if (!r.ok) {
          if (r.reason === 'not-found') return `没有这块折叠记录：${id}`
          return `解压失败：${r.reason}${r.error ? `（${r.error}）` : ''}`
        }
        if (r.mode === 'file') {
          const why = r.reason === 'too-large'
            ? `原文 ${r.chars} 字，超过 fold.maxInlineChars=${r.limit}，改走文件`
            : r.reason === 'detached'
              ? '这一块已被后续压缩/记忆接管移出上下文，只能按文件恢复'
              : r.tier >= 2 ? `这是 tier-${r.tier} 块，已递归取出全部后代原文` : '按你的要求写文件'
          return `已解压 [${r.id}] → ${r.path}\n（${why}；共 ${r.messages} 条原文 / ${r.chars} 字）`
        }
        if (r.tier >= 2) {
          return `已解一层 [${r.id}]（tier-${r.tier}）：${r.sources.length} 个分块按原位置放回上下文，共 ${r.chars} 字。\n`
            + `要各自原文：decompress {id:"${r.sources[0]}"} …；要全部原文一次拿：decompress {id:"${r.id}", mode:"file"}`
        }
        return `已解压 [${r.id}] 回上下文：${r.messages} 条原文 / ${r.chars} 字，位置就是原折叠块那一处。`
      },
    },
    {
      name: 'context_search',
      description:
        '在被折叠的历史里做关键词检索（折叠块的主题、摘要，以及落盘原文）。'
        + '注意区别：查长期记忆用 memory_search，查「被折叠进块里的这段原话」用这个。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '关键词或短句' },
          limit: { type: 'number', description: '返回条数，默认 6' },
        },
        required: ['query'],
      },
      output,
      async execute(args = {}, exec) {
        if (!foldStore) return '折叠库未就绪。'
        const q = String(args.query || '').trim()
        if (!q) return '检索失败：query 不能为空'
        const sid = exec?.agent?.session?.id ? String(exec.agent.session.id) : null
        const hits = foldStore.search(q, { limit: Math.min(20, Number(args.limit) || 6), sessionId: sid })
        if (!hits.length) return '被折叠的历史里没有匹配。'
        return [
          ...hits.map((h) => `- [${h.rec.id}] ${stamp(h.rec.createdAt)} ${h.rec.topic}\n  ${h.where}命中 · ${String(h.rec.summary || '').replace(/\s+/g, ' ').slice(0, 120)}`),
          '',
          '（要看全文调用 decompress {id:"<上面的 id>"}）',
        ].join('\n')
      },
    },
  ]

  step('tools', () => {
    let n = 0
    for (const t of tools) {
      try { ctx.tools.register(t); n++ } catch (e) {
        boot.errors.push({ step: `tool:${t.name}`, error: String(e?.message ?? e) })
        audit('BOOT_FAIL', `tool:${t.name} ${e?.message ?? e}`)
      }
    }
    boot.steps.tools = `ok(${n})`
    return n
  })

  // ── ④ 抓取：session/event → L1 ──
  const captureEnabled = () => runCfg.capture?.enabled !== false
  const buffers = new Map()

  // 相关旧事（可选）：注入走的是同步取值，而检索是异步的。
  // 所以收到用户消息时先起一次检索，注入时读已经完成的结果；带 TTL，
  // 免得把隔夜的话题塞进这一轮。配置热改时这里每次现读。
  const semanticOn = () => runCfg.capture?.semantic?.enabled === true && !!caps.embed
  const semanticCfg = () => ({
    topK: Number(runCfg.capture?.semantic?.topK) || 5,
    minSim: Number(runCfg.capture?.semantic?.minSim) ?? 0.35,
    ttlMs: (Number(runCfg.capture?.semantic?.ttlMin) || 3) * 60 * 1000,
  })
  const semCaches = new Map()   // 库目录 → { text, at }
  let semBusy = false

  function prefetchSemantic(query) {
    if (!semanticOn() || semBusy) return
    const q = String(query || '').trim()
    if (!q) return
    const sc = semanticCfg()
    // 检索结果必须钉在本会话的库上，并且按库分开缓存：
    // 用一个全局缓存的话，A 工作区的「相关旧事」会被塞进 B 工作区的注入块。
    const dir = activeDir()
    const put = (val) => { semCaches.set(dir, val) }
    semBusy = true
    Promise.resolve()
      .then(() => engineAt(dir).search(q.slice(0, 200), { limit: sc.topK }))
      .then((res) => {
        const keep = (res?.hits || []).filter((h) => Number(h.rel ?? h.score ?? 0) >= sc.minSim)
        put(keep.length
          ? { text: ['## 相关的旧事', ...keep.map((h) => `- ${h.when} [${h.layer}] ${String(h.text).replace(/\s+/g, ' ')}`)].join('\n'), at: Date.now() }
          : { text: '', at: 0 })
      })
      .catch((e) => { audit('SEMANTIC_FAIL', String(e?.message ?? e)); put({ text: '', at: 0 }) })
      .finally(() => { semBusy = false })
  }

  const semanticExtra = () => {
    if (!semanticOn()) return null
    const c = semCaches.get(activeDir())
    if (!c || !c.text) return null
    if (Date.now() - c.at > semanticCfg().ttlMs) return null
    return c.text
  }

  const bufOf = (sid) => {
    if (!buffers.has(sid)) buffers.set(sid, { user: [], bot: [], tools: new Map(), chars: 0, cwd: '' })
    return buffers.get(sid)
  }

  const writeRows = async (rows, stat) => {
    if (!rows.length) { audit('WRITE_TURN_SKIP', `user=${stat.user} bot=${stat.bot} tool=${stat.tool}`); return false }
    const res = await mem.writeTurn(rows)
    const l1 = stats()?.count?.L1 ?? '?'
    if (res?.ok) {
      audit('WRITE_TURN', `user=${stat.user} bot=${stat.bot} tool=${stat.tool} rows=${rows.length} L1=${l1}`)
      return true
    }
    audit('WRITE_TURN_FAIL', `${res?.error || 'unknown'} rows=${rows.length}`)
    return false
  }

  const tidy = (s) => String(s || '')
    .replace(/```[\s\S]*?```/g, '[代码]')
    .replace(/\s+/g, ' ')
    .trim()

  /**
   * 工作模式骨架：一条轮次只留「地点 / 事件 / 做了什么 / 结论」。
   * 时间由条目 createdAt 承载（注入与摘要都会渲染日期时间），不重复写进正文。
   */
  const makeSkeletonRows = (buf, { sid, at }) => {
    const sk = runCfg.workMode?.skeleton || {}
    const userChars = Math.max(20, Number(sk.userChars) || 240)
    const botChars = Math.max(20, Number(sk.botChars) || 200)
    const userText = tidy(buf.user.join(' ')).slice(0, userChars)
    const botText = tidy(buf.bot[buf.bot.length - 1] || buf.bot.join('\n')).slice(0, botChars)
    const tools = [...buf.tools.values()].map((c) => {
      const head = c.err ? '失败' : (c.done ? '完成' : '未完成')
      return `${c.name} ${head}`
    })
    const place = buf.cwd ? `@${basename(buf.cwd)} ` : ''
    const bits = [`${place}用户提出：${userText || '（本轮没有文字请求）'}`]
    if (tools.length) bits.push(`做了什么：${tools.join('、')}`)
    if (botText) bits.push(`结论（模型）：${botText}`)
    const turnId = `${writer}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    audit('SKELETON', `session=${sid} chars=${bits.join(' ').length} tools=${tools.length}`)
    return [{
      text: bits.join('；'),
      speaker: 'user', channel: 'event', scene: 'work', turnId,
    }]
  }

  const makeRows = (buf, { sid, at } = {}) => {
    const turnId = `${writer}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    const workLike = isWorkLike(sid)
    if (workLike && runCfg.workMode?.skeleton?.enabled !== false) {
      return makeSkeletonRows(buf, { sid, at: at || Date.now() })
    }
    const cap = capFor(sid)
    const rows = []
    for (const t of buf.user) rows.push({ text: t, speaker: 'user', channel: 'dialog', scene: workLike ? 'work' : 'dsh', turnId })
    if (buf.bot.length) {
      const botText = buf.bot.join('\n').trim()
      if (botText) rows.push({ text: botText.slice(0, cap.bot), speaker: 'bot', channel: 'dialog', scene: workLike ? 'work' : 'dsh', turnId })
    }
    for (const c of buf.tools.values()) {
      const out = c.done ? (c.out || '（无输出）') : '（被中断，无结果）'
      const head = c.err ? '失败' : (c.done ? '完成' : '未完成')
      rows.push({
        text: `运行 ${c.name}「${String(c.args || '').slice(0, 120)}」→ ${head}：${out}`,
        speaker: 'bot', channel: 'action', scene: workLike ? 'work' : 'dsh', turnId,
      })
    }
    return rows
  }

  /** 压缩：单飞 + 只在本轮已进 L1 时才做 */
  let compacting = false
  const compactTurn = async (sessionObj, { alreadyArchived }) => {
    const sid = sessionObj?.id || 'default'
    const mode = modeOf(sid)
    // 工作模式 / 已豁免：会话表现保持正常 —— 历史一点都不动
    if (mode === 'work' || mode === 'exempt') {
      audit('COMPACT_SKIP', `reason=session-${mode}`)
      return null
    }
    if (runCfg.compaction.enabled === false) return null
    if (!sessionObj) return null
    if (runCfg.inject.enabled === false && (Number(runCfg.compaction.keepTurns) || 0) === 0) {
      // 历史全替 + 不注入 = 模型什么都看不到，宁可不替
      audit('COMPACT_SKIP', 'reason=inject-disabled')
      return null
    }
    // 兜底：全替之前确认「记忆块」真的不是空的（没模型、库是空的、全在 DL1 等模型时，
    // 替掉历史就等于让模型失忆）。
    if ((Number(runCfg.compaction.keepTurns) || 0) === 0) {
      let block = ''
      try { block = mem.buildBlock(Number(runCfg.inject.maxChars) || 0, {}) } catch { block = '' }
      if (!block) { audit('COMPACT_SKIP', 'reason=no-context'); return null }
    }
    if (compacting) return null
    compacting = true
    try {
      return await compactSurface(sessionObj, mem, {
        keepTurns: Number(runCfg.compaction.keepTurns) || 0,
        archiveChars: Number(runCfg.compaction.archiveChars) || 1200,
        alreadyArchived,
        audit,
        // 占位台账：refId ↔ 会话 ↔ 归档条数，写进折叠库的流水，
        // 这样「[[MEM_REF:xxx]] 到底代了什么」事后能对得上账。
        onRef: (row) => { try { foldStore?.ledger({ kind: 'mem-ref', ...row }) } catch { /* 台账写不了不影响压缩 */ } },
      })
    } finally {
      compacting = false
    }
  }

  const flushBuffer = async (sid) => {
    const buf = buffers.get(sid)
    if (!buf) return false
    buffers.delete(sid)
    const rows = makeRows(buf, { sid, at: Date.now() })
    const stat = { user: buf.user.length, bot: buf.bot.length, tool: buf.tools.size }
    // 关停时这条路径可能不在任何会话上下文里（没有 ALS 作用域），
    // 所以按缓冲里记下的 cwd 显式指定库，别让它落到「最近活跃」那个库上去。
    if (buf.cwd) return runInDir(dirOfCwd(buf.cwd), () => writeRows(rows, stat))
    return writeRows(rows, stat)
  }

  const captureOff = step('capture', () => {
    if (typeof ctx.on !== 'function') throw new Error('ctx.on 不可用')
    if (!captureEnabled()) audit('CAPTURE_OFF')

    const onEvent = (sessionObj, event) => {
      const d = event?.data || {}
      const sid = sessionObj?.id || 'default'
      if (!captureEnabled()) {
        // 关掉自动记录：不要留着半轮缓冲；下次打开后从新轮次开始
        if (event.type === 'turn/end') buffers.delete(sid)
        return
      }
      const buf = bufOf(sid)
      const cwd = cwdOfSession(sessionObj)
      if (cwd) buf.cwd = cwd

      if (event.type === 'user/message') {
        // 只记真人输入：agent.inject / skill / cron 也走这个事件，但它们 source.kind 不是 'user'
        if (d.source?.kind !== 'user') return
        // 新一轮真人消息：手动 compress 的刹车额度清零（上一轮的折叠已用完）。
        compressBrake.delete(brakeKey(sessionObj))
        const t = takeText(d.content)
        if (!t) return
        buf.user.push(t.slice(0, capFor(sid).user))
        buf.chars += t.length
        prefetchSemantic(t.slice(0, 200))
        return
      }

      if (event.type === 'assistant/message') {
        // 一轮里可能有多条（工具循环），先全收，turn/end 时拼起来再截断
        const t = takeText(d.content ?? d.message?.content)
        if (t) { buf.bot.push(t); buf.chars += t.length }
        return
      }

      if (event.type === 'tool/call') {
        const cid = d.callId ?? d.id ?? d.message?.toolCallId
        if (cid) buf.tools.set(cid, { name: String(d.name || 'tool'), args: String(d.arguments ?? '') })
        return
      }

      if (event.type === 'tool/result') {
        // callId / isError 在 message 里，不在 data 顶层（踩过：写成 d.callId 会让所有 action 静默消失）
        const cid = d.callId ?? d.message?.toolCallId ?? d.message?.source?.callId
        const c = cid ? buf.tools.get(cid) : undefined
        if (c) {
          c.out = takeText(d.message?.content).slice(0, capFor(sid).tool)
          c.err = !!(d.isError ?? d.message?.isError)
          c.done = true
        }
        return
      }

      if (event.type !== 'turn/end') return

      // 缓冲上限：被遗弃的会话不该无限涨
      if (buf.chars > MAX_BUFFER_CHARS || buf.user.length + buf.bot.length + buf.tools.size > MAX_BUFFER_ROWS) {
        audit('BUFFER_TRUNCATED', `session=${sid} chars=${buf.chars}`)
        buf.user.length = Math.min(buf.user.length, 50)
      }

      // 确实产生过真人轮次才记 turns；工作模式/已豁免时置 everWorked（豁免的依据）。
      // 写在压缩之前：即使写 L1 失败，这个会话的历史也不该被压掉。
      if (buf.user.length > 0) {
        const rec = recordSessionTurn(sessionState, sid, { wasWorkLike: isWorkLike(sid) })
        if (rec) scheduleSessions()
      }

      const rows = makeRows(buf, { sid, at: Date.now() })
      const stat = { user: buf.user.length, bot: buf.bot.length, tool: buf.tools.size }
      buffers.delete(sid)

      Promise.resolve()
        .then(async () => {
          const ok = await writeRows(rows, stat)
          // 写入没成功就不压缩：历史丢了、记忆里又没有 = 真失忆
          if (!ok) return
          await compactTurn(sessionObj, { alreadyArchived: true })
        })
        .catch((e) => audit('WRITE_TURN_FAIL', String(e?.message ?? e)))
        // 端结束顺手试一次整理，然后才折。
        // ★ 顺序是用户的硬要求：「六层分流完成之后」才动 L1 折叠。
        //   所以这里等 organize() 返回再折；organize 拿不到钥匙（别的整理在跑）
        //   会很快返回，折叠照做（它只看表面，不依赖这一轮分流出结果）。
        .then(async () => {
          try { await mem.organize() } catch (e) { audit('ORGANIZE_FAIL', String(e?.message ?? e)) }
          if (foldCfg().enabled === false || foldCfg().autoOnTurnEnd === false) return
          try { await runFold(sessionObj, { reason: 'auto' }) } catch (e) { audit('FOLD_FAIL', String(e?.message ?? e)) }
        })
        .catch(() => {})
    }

    // 整条事件链（含 turn/end 之后的异步：写 L1 → 压缩历史 → 整理 → 折叠）
    // 都钉在这个会话的库上。AsyncLocalStorage 会跟着 await 一起走，
    // 所以两个工作区的会话交替跑也不会互相写错库。
    const handler = (sessionObj, event) => runForSession(sessionObj, () => onEvent(sessionObj, event))

    const off = ctx.on('session/event', handler)
    audit('CAPTURE_ON', `normal=${JSON.stringify(normalCap())} work=${JSON.stringify(workCap())}`)
    return () => { try { off?.() } catch { /* 已卸 */ } }
  })

  // ── ⑤ 注入 ──
  // injection.reason：最近一次没注入的原因（work-mode / session-exempt / inject-disabled），页面和 /memory 用得到
  const injection = { mode: 'none', ok: false, reason: null, order: null }

  const sidFromAssembly = (asm) => {
    const id = asm?.agent?.session?.id ?? asm?.agent?.sessionId ?? asm?.sessionId ?? null
    return id ? String(id) : null
  }

  /**
   * DSH 默认把本轮 runtime-context 快照追加在 decision.messages 末尾，
   * 也就是用户消息之后——快照再稳定也进不了可复用前缀。
   * 这里在消息落地前把快照移到最前，等价于宿主的「快照先于本轮输入」。
   * 未来 DSH 自己修好后，快照已在最前，本函数自然 no-op。
   */
  const shouldMoveRuntimeContext = (payload) => {
    try {
      if (personaText().length > 0) return true
      if (runCfg.inject?.enabled === false) return false
      const sid = sidFromAssembly(payload)
      const mode = sid ? modeOf(sid) : (globalWorkDefault() ? 'work' : 'normal')
      return mode !== 'work' && mode !== 'exempt'
    } catch { return false }
  }

  /**
   * 技能目录（skill-catalog）是 dsh-tool-skill 每轮 append 到消息末尾的一条用户消息。
   * 它内容稳定（只有技能增删改才变），但位置落在「用户消息之后」：
   * 用户消息长度每轮不同 → 目录的 token 起点每轮漂移 → 整段 1576 字重付。
   * 它不像记忆块那样随对话增长，可以安全地贴到系统提示后面，和快照一起前置。
   */
  const moveRuntimeContextFirst = async (payload, next) => {
    const decision = await next()
    if (!decision || decision.kind !== 'enter' || !Array.isArray(decision.messages)) return decision
    if (!shouldMoveRuntimeContext(payload)) return decision
    const isRc = (m) => m?.source?.kind === 'runtime-context'
    const isCatalog = (m) => m?.source?.kind === 'skill-catalog'
    const ctx = decision.messages.filter(isRc)
    const catalog = decision.messages.filter(isCatalog)
    if (ctx.length === 0 && catalog.length === 0) return decision
    if (ctx[0] === decision.messages[0] && catalog.length === 0) return decision
    const rest = decision.messages.filter((m) => !isRc(m) && !isCatalog(m))
    if (catalog.length > 0) {
      const len = catalog.reduce((n, m) => {
        const c = m?.content
        if (typeof c === 'string') return n + c.length
        if (Array.isArray(c)) return n + c.reduce((k, p) => k + (typeof p?.text === 'string' ? p.text.length : 0), 0)
        return n
      }, 0)
      audit('INJECT_ORDER', `skill-catalog-first count=${catalog.length} chars=${len}`)
    }
    return { ...decision, messages: [...catalog, ...ctx, ...rest] }
  }

  /**
   * 本轮会注入的记忆块（插件自己按当前库实时构建）。
   *
   * ★ 为什么不从 deriveMessages() 里找：dsh 的 systemPrompt.context() 贡献会被合成
   *   一条 runtime-context 消息，由 agent-loop **在请求组装时**才追加；
   *   而命令执行在组装之前，加上 keepTurns=0 的压缩把上一轮快照替换成了占位，
   *   所以会话消息里必然看不到本轮的块。要「看注入内容」只能自己构建。
   */
  const buildInjectedBlock = (asm = null, forcedSid = null) => {
    const sid = forcedSid || sidFromAssembly(asm)
    const mode = sid ? modeOf(sid) : (globalWorkDefault() ? 'work' : 'normal')
    if (mode === 'work') { injection.reason = 'work-mode'; return '' }
    if (mode === 'exempt') { injection.reason = 'session-exempt'; return '' }
    if (runCfg.inject.enabled === false) { injection.reason = 'inject-disabled'; return '' }
    injection.reason = null
    // 注入也必须钉在工作区上：拿 asm 里的会话对象算库目录；
    // 只有会话 id 没有对象时（/memory context 那条路）用登记表反查 cwd。
    const sess = (() => { try { return asm?.agent?.session || null } catch { return null } })()
    const dir = sess
      ? dirForSession(sess)
      : (sid && cwdBySid.get(sid) ? dirOfCwd(cwdBySid.get(sid)) : lastDir)
    try {
      return runInDir(dir, () => mem.buildBlock(Number(runCfg.inject.maxChars) || 0, {
        notice: Number(runCfg.compaction.keepTurns) === 0 && runCfg.compaction.enabled !== false
          ? '（当前会话的对话历史已由记忆替代；需要原话细节请调用 memory_search）'
          : '',
        extra: semanticExtra(),
      }))
    } catch (e) {
      audit('INJECT_FAIL', String(e?.message ?? e))
      return ''
    }
  }

  /**
   * 记忆块放在「稳定环境段之后、WEB_SURFACE（端口/URL）之前」：
   * 端口重启会变，放在记忆块之后，避免重启时连带丢掉整块记忆缓存；
   * 其余环境段（100–200）稳定，放在记忆块之前可被缓存。
   */
  const memoryContextOrder = (svc) => {
    try {
      if (typeof svc?.getContextOrder === 'function') {
        const web = svc.getContextOrder('WEB_SURFACE')
        if (Number.isFinite(web)) return web - 5
        const harness = svc.getContextOrder('HARNESS_SOURCE')
        if (Number.isFinite(harness)) return harness + 5
      }
    } catch { /* 旧宿主没有该表 */ }
    return 205
  }

  const injectBlock = (c, svcArg) => {
    const svc = svcArg || c?.systemPrompt || ctx.systemPrompt
    if (!svc) throw new Error('没有 systemPrompt 服务')
    // 始终注册：工作模式/注入关闭都由 provider 返回空串决定。
    // 这样按会话切换、保存配置热改都能立刻生效，不需要重载插件。
    const personaFn = () => personaText()
    if (typeof svc.context === 'function') {
      // 90：人格紧跟系统提示；205（动态）：稳定环境段之后、端口块之前。
      svc.context({ name: 'memory-fold-persona', order: 90, text: personaFn, interpolate: false })
      svc.context({ name: 'memory-fold', order: memoryContextOrder(svc), text: (asm) => buildInjectedBlock(asm), interpolate: false })
      injection.mode = 'context'
    } else if (typeof svc.section === 'function') {
      // 旧宿主没有 context() 时才走 section；排在第一方段落之后，避免插在中间。
      svc.section({ name: 'memory-fold-persona', order: 20000, text: personaFn, interpolate: false })
      svc.section({ name: 'memory-fold', order: 20100, text: (asm) => buildInjectedBlock(asm), interpolate: false })
      injection.mode = 'section'
    } else {
      throw new Error('systemPrompt 既没有 context() 也没有 section()')
    }
    injection.ok = true
    injection.order = 'before-user'
    // 挂载状态落一次；具体会话为什么没注入由 /session 与 /memory context 查。
    writeStatus(env, { inject: { enabled: true, mode: injection.mode, order: injection.order, ok: true, reason: null } })
    audit('INJECT_ON', injection.mode)
  }
  withService('systemPrompt', injectBlock)

  // 把 runtime-context 快照提前到本轮所有消息之前；prepend 保证在其它 pre-step 监听之后执行。
  step('inject-order', () => {
    if (typeof ctx.on !== 'function') throw new Error('ctx.on 不可用')
    const register = () => ctx.on('agent/pre-step', moveRuntimeContextFirst, { prepend: true })
    if (typeof ctx.effect === 'function') ctx.effect(register, 'memory-fold: inject order')
    else register()
    audit('INJECT_ORDER', 'runtime-context-before-user')
    return true
  })

  // ── ⑤.5 热改 + 会话接口的公共逻辑 ──
  /** 把保存后的配置里「能热改的字段」换进运行态；重载字段保留旧值，交给页面标「待重载」。 */
  const applyLiveConfig = (next) => {
    const merged = JSON.parse(JSON.stringify(next || {}))
    for (const f of SCHEMA) {
      if (isReloadPath(f.path)) setPath(merged, f.path, getPath(runCfg, f.path))
    }
    runCfg = merged
    recomputeWorkCapacity()
    audit('CONFIG_APPLIED', `live=${SCHEMA.filter((f) => !isReloadPath(f.path)).length} reload=${SCHEMA.filter((f) => isReloadPath(f.path)).length}`)
  }
  function recomputeWorkCapacity() {
    const next = toEngineCfg(runCfg, { workMode: anyWorkLike() })
    // 配置是全局的，已经起来的每个工作区的库都要跟着变（热改立刻生效，不用重载插件）
    for (const [dir, eng] of engines) {
      try { eng.updateConfig(next) } catch (e) { audit('ENGINE_CFG_FAIL', `${dir} ${e?.message ?? e}`) }
    }
    engineCfg = next
  }
  const sessionInfo = (sid) => {
    const rec = sessionState.sessions?.[String(sid)] || null
    const mode = modeOf(sid)
    return {
      sessionId: String(sid),
      mode,
      label: sessionModeLabel(sid),
      workMode: rec?.workMode ?? null,
      everWorked: rec?.everWorked === true,
      turns: rec?.turns || 0,
      lastActiveAt: rec?.lastActiveAt || 0,
      exempt: mode === 'exempt',
      globalWorkMode: globalWorkDefault(),
    }
  }
  const sessionsApi = {
    list() {
      const rows = Object.keys(sessionState.sessions || {})
        .map((sid) => sessionInfo(sid))
        .sort((a, b) => (b.lastActiveAt || 0) - (a.lastActiveAt || 0))
      return { sessions: rows, globalWorkMode: globalWorkDefault(), counts: sessionStats(sessionState) }
    },
    get(sid) { return sessionInfo(sid) },
    setMode(sid, on) {
      const id = String(sid || '').trim()
      if (!id) throw new Error('缺 sessionId')
      setSessionWorkMode(sessionState, id, on === true)
      flushSessions()
      recomputeWorkCapacity()
      audit('SESSION_MODE', `${id} workMode=${on === true}`)
      return sessionInfo(id)
    },
    clearExemption(sid) {
      const id = String(sid || '').trim()
      if (!id) throw new Error('缺 sessionId')
      clearSessionExemption(sessionState, id)
      flushSessions()
      recomputeWorkCapacity()
      audit('SESSION_EXEMPT_CLEAR', id)
      return sessionInfo(id)
    },
  }

  // ── ⑥ 配置页接口 ──
  withService('webServer', (c, wsSvc) => {
    webServerSvc = wsSvc || c?.webServer || ctx.webServer || null
    api = installApi(c || ctx, {
      env,
      log: audit,
      webServer: webServerSvc,
      getMem: () => mem,
      getDataDir: () => activeDir(),
      // 运行中实际生效的配置（页面用来对比文件值、标「待重载」）
      getEffectiveConfig: () => runCfg,
      onConfigSaved: (next) => applyLiveConfig(next),
      getRunState: () => ({ ...runState(), injection: { ...injection } }),
      sessions: sessionsApi,
      // 页面/接口的作用域：?ws=<键> 或 ?sid=<会话 id> 指定看哪个工作区的库；都不传 = 最近活跃的那个。
      // 键只认「字母数字 . _ -」（键是 slug-哈希），别的一律当没传：不能让 ?ws=../../ 跑出库根目录。
      // sid 是给「从 GUI 里打开的页面」用的：页面只知道自己是哪个会话，不知道工作区的哈希键，
      // 所以由客户端把 sid 传进来，这里用登记表反查 cwd 再换算成库目录——这才叫「跟着会话走」。
      withScope: (req, fn) => {
        let key = ''
        let sid = ''
        try {
          const q = new URL(req.url, 'http://127.0.0.1').searchParams
          key = q.get('ws') || ''
          sid = q.get('sid') || ''
        } catch { /* 坏 query 当没传 */ }
        const safe = /^[A-Za-z0-9._-]{1,80}$/.test(key) && !key.includes('..') ? key : ''
        if (safe) return runInDir(dirOfKey(safe), fn)
        const sidKey = String(sid).trim()
        if (sidKey) {
          // 登记表 → 宿主活会话 → 磁盘会话头，三条都试；查到就顺手登记
          const cwd = resolveSidCwd(sidKey)
          if (cwd) return runInDir(dirOfCwd(cwd), fn)
          audit('SCOPE_SID_UNRESOLVED', sidKey)
          // 解析不出来也不能拿别的库冒充「这个会话的库」：页面必须把这句话写出来
          return runInDir(lastDir, fn, `会话 ${sidKey} 的工作目录还没登记（这个会话在本进程里还没跑过一轮），先显示最近活跃的库`)
        }
        return runInDir(lastDir, fn)
      },
      listWorkspaces: () => workspaceList(),
      star: {
        // 星图只画「当前这个工作区」的库（页面顶部写明是哪本账，可下拉切换）。
        // 作用域由外层 route() 统一包的 inScope 事先定好（?ws= / ?sid=），这里 activeDir() 就是那本账。
        payload: () => {
          // ★ 先取数据再列库：取数据会经由 engineAt 把「当前库」的目录建起来。
          //   反过来的话，第一次打开某个从没写过的库时，下拉列表按磁盘目录枚举会漏掉它，
          //   当前项标不出来（旧版就是这样：切到新库后下拉里没有「←当前」）。
          const layers = layersFromMemory(mem)
          const dir = activeDir()
          return buildPayload({
            dir,
            label: wsLabelOf(dir),
            // 库是「怎么选出来的」：?sid= 没解析出来时页面必须说出来，否则就是「怎么不是我这个工作区」
            note: activeNote(),
            workspaces: workspaceList().map((w) => ({
              key: w.key,
              label: w.unsorted ? '未归类（会话没给工作目录）' : (w.cwd || `未登记工作目录 · ${w.key}`),
              active: !!w.active,
              empty: isEmptyLib(w.dir),
            })),
            layers,
          })
        },
        render: (payload) => renderHtml(payload, activeDir()),
      },
    })
    if (!api) throw new Error('webServer 不支持 register')
  })

  // ── ⑦ 命令 ──
  withService('commands', (c, commandsSvc) => {
    const reg = commandsSvc || c?.commands || ctx.commands
    if (!reg?.register) throw new Error('commands.register 不可用')
    const memoryCmd = {
      name: 'memory',
      description: '记忆：/memory status 看六层与折叠 · anchor 钉住本会话 · compact 立刻整理 · context 导出上下文 · list · star · reset',
      input: { hint: '[status | anchor [off] | compact | context [all] | list | star | reset [confirm]]' },
      async handler(invocation) {
        const raw = String(invocation?.rawInput || '').trim()

        if (raw === 'context' || raw.startsWith('context ')) {
          const ses = invocation?.agent?.session
          if (!ses || typeof ses.deriveMessages !== 'function') {
            return { kind: 'error', text: '取不到当前会话对象（这个版本没把 agent.session 传进来）。' }
          }
          let messages = []
          try { messages = ses.deriveMessages() || [] } catch (e) {
            return { kind: 'error', text: `读会话消息失败：${e?.message ?? e}` }
          }
          if (!messages.length) return { kind: 'success', text: '会话里还没有内容（还没发出过请求）。' }

          // 分类三条规则：
          //   · 主系统提示（system-prompt）→ 按字数报 + 全文写入
          //   · 含 <memory_context> 的消息（历史里残留的旧快照）→ 不重复写，只计数
          //   · 其余 system 消息（工具注册、请求配置之类）→ 只在头部提示条数，不写入
          const isInj = (m) => messageText(m).includes('<memory_context>')
          const isSysPrompt = (m) => String(m?.role || '') === 'system'
            && !isInj(m) && (!m?.source?.kind || m.source.kind === 'system-prompt')
          const isReg = (m) => String(m?.role || '') === 'system' && !isSysPrompt(m) && !isInj(m)
          const sysMsgs = messages.filter(isSysPrompt)
          const regMsgs = messages.filter(isReg)
          const historyInj = messages.filter(isInj)
          const rest = messages.filter((m) => !isSysPrompt(m) && !isReg(m) && !isInj(m))
          const sysChars = sysMsgs.reduce((s, m) => s + messageText(m).length, 0)
          const restChars = rest.reduce((s, m) => s + messageText(m).length, 0)
          const sysText = sysMsgs.map(messageText).join('\n')

          // ★ 注入块由插件自己按当前库实时构建（deriveMessages 里没有它，原因见 buildInjectedBlock 的注释）。
          const sid = ses?.id ? String(ses.id) : null
          const persona = personaText()
          const block = buildInjectedBlock(null, sid)
          const blockReason = injection.reason
          const reasonText = blockReason === 'work-mode'
            ? '工作模式开启：不注入记忆'
            : blockReason === 'session-exempt'
              ? '该会话已豁免记忆接管：不注入记忆'
              : blockReason === 'inject-disabled'
                ? '注入已关闭'
                : '注入开着，但库里还没有可注入的内容'
          const blockNote = block
            ? `${block.length.toLocaleString()} 字`
            : `0 字（${reasonText}）`
          const histNote = historyInj.length
            ? ` · 历史里另有 ${historyInj.length} 条旧记忆块（不重复写入）`
            : ''
          const regNote = regMsgs.length
            ? ` · 注册/配置类 ${regMsgs.length} 条（不写入）`
            : ''
          const modeNote = sid ? ` · 当前会话 ${sessionModeLabel(sid)}` : ''
          const head = `系统提示 ${sysChars.toLocaleString()} 字 · 本轮人格 ${persona.length.toLocaleString()} 字 · 本轮记忆块 ${blockNote} · 落位：本轮用户消息之前 · 其余 ${rest.length} 条 / ${restChars.toLocaleString()} 字${modeNote}${histNote}${regNote}`
          // 文件里完整呈现：系统提示全文 + 人格 + 记忆块 + 历史残留 + 其余消息原样。
          // 注册类只在头部提示，不写入。
          const dump = [
            `【系统提示 · ${sysChars.toLocaleString()} 字】`,
            sysText,
            '',
            '【落位：以下人格与记忆块在本轮用户消息之前】',
            `【本轮将注入的人格 · ${persona.length.toLocaleString()} 字】`,
            persona || '（未配置人格）',
            '',
            `【本轮将注入的记忆块 · ${block.length.toLocaleString()} 字】`,
            block || `（${reasonText}）`,
            '',
            ...(historyInj.length
              ? [
                `【历史里残留的旧记忆块 · ${historyInj.length} 条（本轮请求会被新快照替换）】`,
                historyInj.map(messageText).join('\n\n'),
                '',
              ]
              : []),
            `【其余消息 · ${rest.length} 条】`,
            renderMessages(rest),
          ].join('\n')
          const sub = raw.slice(7).trim().toLowerCase()

          if (sub === 'all') {
            // 强制刷屏（调试时想直接在聊天里看的场合）
            const capped = dump.length > 300000 ? dump.slice(0, 300000) + '\n…（超过 30 万字，已截断）' : dump
            return { kind: 'success', text: `${head}\n\n${capped}` }
          }
          // 默认写成文本文件：完整、可翻、不刷屏。内容 = 发给模型的原样。
          try {
            writeFileSync(contextPath(env), `${head}\n\n${dump}`, 'utf8')
            return { kind: 'success', text: `${head}\n\n已写成文本：\n${contextPath(env)}\n（要在聊天里直接看就 /memory context all）` }
          } catch (e) { return { kind: 'error', text: `${head}\n\n导出失败：${e?.message ?? e}` } }
        }

        if (raw === 'list') {
          const all = mem.list()
          if (!all.length) return { kind: 'success', text: '还没有任何记忆。' }
          const byLayer = {}
          for (const it of all) (byLayer[it.layer] = byLayer[it.layer] || []).push(it)
          // 每条：id · 时间 · 通道首字母 · 重要度 · 正文（放宽到 120 字，空白压成单空格）
          const CH = { dialog: '话', action: '作', event: '事', note: '记' }
          const fmt = (it) => {
            const d = new Date(it.createdAt || Date.now())
            const ts = `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} `
              + `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
            const ch = CH[it.channel] || it.channel || '?'
            const imp = typeof it.importance === 'number' ? it.importance.toFixed(2) : '--'
            const text = String(it.text || '').replace(/\s+/g, ' ').trim()
            const shown = text.length > 120 ? text.slice(0, 120) + '…' : text
            return `- [${it.id}] ${ts} ${ch} ${imp} ${shown}`
          }
          const body = Object.entries(byLayer).map(([l, rows]) => [
            `### ${l}（${rows.length}）`,
            ...rows.slice(0, 12).map(fmt),
            rows.length > 12 ? `（还有 ${rows.length - 12} 条，更早的在前）` : '',
          ].filter(Boolean).join('\n')).join('\n\n')
          return {
            kind: 'success',
            text: body + '\n\n（通道：话=dialog 作=action 事=event 记=note；每条最多显示 120 字）',
          }
        }

        // ── /memory status：一眼看清六层 + 折叠 + 本会话接管状态 ──
        if (raw === 'status' || raw === '') {
          const s = stats()
          const sid = invocation?.agent?.session?.id ? String(invocation.agent.session.id) : null
          const layers = s
            ? Object.entries(s.count).map(([k, v]) => `${k}=${v}`).join(' ') + `（L3 是视图，不算总数）`
            : '（未就绪）'
          const calls = s
            ? Object.entries(s.calls || {}).filter(([, v]) => v && v.rounds).map(([k, v]) => `${k}:${v.rounds}`).join(' ')
            : ''
          const lines = [
            `【六层】合计 ${s?.total ?? '?'} 条 · 分层 ${layers}`,
            `【整理】待整理 ${s?.pending ?? '?'} 条 · ${s?.lock?.held ? `进行中（${s.lock.owner || '?'}）` : '空闲'}${calls ? ` · 调用 ${calls}` : ''}`,
            `【注入】${injection.mode === 'none' ? '未挂上' : injection.mode} · ${injection.reason ? `本轮不注入（${injection.reason}）` : '本轮注入'}`,
            `【历史】${runCfg.compaction.enabled !== false ? `用记忆替代（保留 ${Number(runCfg.compaction.keepTurns) || 0} 轮）` : '不替代（历史原样保留）'}`,
            `【折叠】${foldCfg().enabled ? `开 · 触发 ${foldCfg().triggerChars} 字 · 尾部保留 ${foldCfg().keepRecentMsgs} 条` : '关'} · ${foldStatsLine()}`,
            sid ? `【本会话】${sid.slice(0, 18)}… · ${sessionModeLabel(sid)}` : '',
            `【工作区】${wsLabelOf(activeDir())}`,
            `【数据】${activeDir()}${byWorkspace() ? `（共 ${workspaceList().length} 个工作区的库，根目录 ${wsRoot()}）` : ''}`,
          ].filter(Boolean)
          const st = s?.last
          if (st) lines.push('', `上次整理：${st.elapsedMs ? `${st.elapsedMs}ms` : ''} L1=${st.count?.L1 ?? '?'} L2=${st.count?.L2 ?? '?'} L3=${st.count?.L3 ?? '?'}`)
          return { kind: 'success', text: lines.join('\n') }
        }

        // ── /memory anchor [on|off]：把本会话钉住（历史不被接管、也不被折叠）──
        if (raw === 'anchor' || raw.startsWith('anchor ')) {
          const sid = invocation?.agent?.session?.id ? String(invocation.agent.session.id) : null
          if (!sid) return { kind: 'error', text: '取不到当前会话 id，无法锚定。' }
          const sub = raw.slice(6).trim().toLowerCase()
          const on = sub !== 'off' && sub !== '0' && sub !== 'false'
          try {
            sessionsApi.setMode(sid, on)
          } catch (e) {
            return { kind: 'error', text: `设置失败：${e?.message ?? e}` }
          }
          audit('ANCHOR', `${sid} ${on ? 'on' : 'off'}`)
          return {
            kind: 'success',
            text: on
              ? `已锚定本会话：历史不再被记忆接管、也不再被折叠（= 工作模式）。原话一直留在上下文里，代价是上下文会涨。\n解除：/memory anchor off`
              : `已解除锚定：本会话恢复「记忆接管 + 折叠」（历史仍可能被压成 [[MEM_REF:...]] 占位）。`,
          }
        }

        // ── /memory compact：立刻整理一次（分 / 合 / 沉 / 忘）──
        if (raw === 'compact' || raw.startsWith('compact ')) {
          const r = await mem.organize().catch((e) => ({ ok: false, error: String(e?.message ?? e) }))
          if (!r || r.ok === false) {
            return {
              kind: 'error',
              text: `整理没跑成：${r?.error || '未知原因'}（可能是别的整理还在跑，或者库文件有问题，看 log.txt 的 ORGANIZE_*）`,
            }
          }
          const before = r.count || {}
          return {
            kind: 'success',
            text: [
              `已整理一轮：${r.elapsedMs ?? '?'}ms · 融合 ${r.merged ?? 0} 条`,
              `分层 L1=${before.L1 ?? '?'} L2=${before.L2 ?? '?'} DL1=${before.DL1 ?? '?'} DL2=${before.DL2 ?? '?'} DL3=${before.DL3 ?? '?'}`,
              `（历史替代是自动的；想把 L1 里最旧的对话折成块用 /context compress）`,
            ].join('\n'),
          }
        }

        // ── /memory star：打开记忆星图 ──
        if (raw === 'star' || raw === 'star open') {
          const port = apiPort()
          if (!port) return { kind: 'error', text: '星图接口还没挂上（webServer 不可用），看 status.json 的 boot.steps。' }
          return { kind: 'success', text: `记忆星图：http://127.0.0.1:${port}/dsh-memory/star` }
        }

        // ── /memory ws：这一台机器上有哪几个工作区的库 ──
        if (raw === 'ws' || raw === 'workspace') {
          const list = workspaceList()
          if (!byWorkspace()) {
            return { kind: 'success', text: `当前是「全局单池」模式：所有工作区共用 ${dataDir}。\n要按工作区隔离就把 storage.scope 改成 workspace（改完重载插件）。` }
          }
          if (!list.length) return { kind: 'success', text: `还没有任何工作区的库（根目录 ${wsRoot()}）。` }
          const lines = list.map((w) => `${w.active ? '▶' : ' '} ${w.key}`
            + `${w.unsorted ? '（未归类）' : ''}\n    ${w.cwd || '（未知 cwd）'}`
            + `${w.lastActiveAt ? ` · 最近 ${new Date(w.lastActiveAt).toLocaleString()}` : ''}`)
          return {
            kind: 'success',
            text: [`工作区的库（根目录 ${wsRoot()}，共 ${list.length} 个）：`, ...lines].join('\n'),
          }
        }

        // ── /memory reset [confirm]：把六层文件挪进 archive，不删任何东西 ──
        if (raw === 'reset' || raw.startsWith('reset ')) {
          const curDir = activeDir()
          const confirmed = raw.slice(5).trim().toLowerCase() === 'confirm'
          const targets = ['L1.json', 'L2.json', 'L3.json', 'DL1.json', 'DL2.json', 'DL3.json', 'organize.state.json']
          if (!confirmed) {
            return {
              kind: 'success',
              text: [
                `这条会清空**当前工作区**（${wsLabelOf(curDir)}）的六层记忆（原文会被整体挪走，不是删除）。折叠块**不动**。`,
                `将会挪走：${targets.join('、')} → ${join(curDir, 'archive', 'reset-<时间>')}`,
                `确认请执行：/memory reset confirm`,
              ].join('\n'),
            }
          }
          const dest = join(curDir, 'archive', `reset-${stamp().replace(/[-: ]/g, '')}`)
          let moved = 0
          try {
            mkdirSync(dest, { recursive: true })
            for (const f of targets) {
              const src = join(curDir, f)
              if (!existsSync(src)) continue
              try { renameSync(src, join(dest, f)); moved++ } catch { /* 单个文件挪不动就算了 */ }
            }
          } catch (e) {
            return { kind: 'error', text: `重置失败：${e?.message ?? e}` }
          }
          audit('MEMORY_RESET', `moved=${moved} dest=${dest}`)
          return {
            kind: 'success',
            text: `已挪走 ${moved} 个文件 → ${dest}\n（这个工作区的六层从空开始；要找回就把它挪回 ${curDir}。折叠块与 folds/ 没动）`,
          }
        }

        // 其余输入不再注册 search / organize / 概览：检索与整理走模型工具和配置页。
        return {
          kind: 'success',
          text: [
            '可用子命令：',
            '  /memory status          六层 + 折叠 + 本会话接管状态',
            '  /memory anchor [off]    钉住本会话（历史不被接管/折叠）/ 解除',
            '  /memory compact         立刻整理一轮（分 / 合 / 沉 / 忘）',
            '  /memory context [all]   导出「模型这一轮收到什么」',
            '  /memory list            看六层记忆条目',
            '  /memory ws              看这台机器上有哪几个工作区的库',
            '  /memory star            记忆星图地址',
            '  /memory reset [confirm] 清空六层（挪进 archive，不删除）',
            '  /context compress · decompress [id] · search <词> · status   ← 折叠相关',
          ].join('\n'),
        }
      },
    }
    // 命令也钉在本会话的库上：/memory list / status / compact 读写的都是当前工作区的库
    reg.register({
      ...memoryCmd,
      handler: (inv) => runForSession(inv?.agent?.session, () => memoryCmd.handler(inv)),
    })

    // ── /context：折叠的入口（compress / decompress / search / status）──
    reg.register({
      name: 'context',
      description: '上下文折叠：compress 折最旧的一段 · distill 把队首几块合成高层块 · decompress [id] 解压 · search 检索折叠块 · status 看用量',
      input: { hint: '[compress | distill | decompress [id] [file|inline] | search <关键词> | status]' },
      async handler(invocation) {
        const raw = String(invocation?.rawInput || '').trim()
        const [sub = '', ...rest] = raw.split(/\s+/)
        const session = invocation?.agent?.session || null
        const sid = session?.id ? String(session.id) : null

        if (sub === 'compress') {
          if (!session) return { kind: 'error', text: '取不到当前会话对象。' }
          const keep = Number(rest.find((x) => /^\d+$/.test(x)))
          const r = await runFold(session, {
            reason: 'manual',
            force: true,
            keepRecentMsgs: Number.isFinite(keep) ? keep : undefined,
          })
          if (!r.ok) {
            const cfgN = foldCfg()
            const why = {
              'under-trigger': `可折区比 fold.minSpanChars（${cfgN.minSpanChars} 字）小，先不折。`,
              'too-small': '可折区太小，不值得折。',
              'no-range': '没有可折的区间：历史可能已被记忆接管（只剩 [[MEM_REF:...]] 占位），或尾部保护区吃掉了全部内容。'
                + '（若块队列已经很厚，下一步是 /context distill）',
              disabled: '折叠已在配置里关闭（fold.enabled）。',
              'no-summary': '拿不到摘要，为不丢信息这次不折。',
              'save-failed': '原文落盘失败，按规矩没有替换历史。',
              'replace-failed': '写会话表面失败（原文已存盘）。',
              busy: '同一会话正在折，稍后再试。',
              [`session-${modeOf(sid)}`]: `本会话是${sessionModeLabel(sid)}：历史按约定不动。要折就打开 fold.inWorkMode。`,
            }[r.reason]
            return { kind: 'success', text: `没有折叠：${why || r.reason}` }
          }
          return {
            kind: 'success',
            text: [
              `已折叠 [${r.id}] · ${r.span.messages} 条消息 / ${r.span.chars.toLocaleString()} 字 → 摘要块（${r.by === 'model' ? '模型摘要' : '抽取式'}）`,
              `主题：${r.topic}`,
              r.span.dups ? `（折叠前去掉 ${r.span.dups} 条重复工具输出，共 ${(r.span.dupChars || 0).toLocaleString()} 字，原文仍全部落盘）` : '',
              `会话可见字数 ${r.surfaceChars.toLocaleString()} → ${r.surfaceCharsAfter.toLocaleString()}（估算）`,
              r.distill
                ? `顺带蒸馏：${r.distill.sources.length} 个块 → tier-${r.distill.tier} 块 [${r.distill.id}]`
                : '',
              `原文可用 /context decompress ${r.id} 取回（加 file 只写文件，不占上下文）`,
            ].filter(Boolean).join('\n'),
          }
        }

        if (sub === 'distill') {
          if (!session) return { kind: 'error', text: '取不到当前会话对象。' }
          const r = await distillBlocks({
            session,
            store: foldStore,
            cfg: { ...foldCfg(), topicHint: rest.join(' ').trim() || undefined },
            summarize: distillSummarize,
            log: (k, d) => audit(k, d),
            reason: 'manual',
            force: true,
          })
          if (!r.ok) {
            const why = {
              'no-blocks': '表面上没有折叠块可合并（先折几块出来）。',
              'too-few': '连续的块太少（至少要 2 块）。',
              'under-budget': '块还不够厚，先不合并（等块多起来会自动做）。',
              'max-tier': '队首已经是最高层块了，不能再往上一层。',
              'no-summary': '拿不到摘要，这次不合并。',
              'save-failed': '落盘失败，按规矩没有替换。',
              'replace-failed': '写会话表面失败（新块已存盘）。',
            }[r.reason]
            return { kind: 'success', text: `没有蒸馏：${why || r.reason}` }
          }
          try { foldStore.setBaseline(sid || 'default', surfaceCharsOf(session), { reason: 'distill' }) } catch { /* 下轮再算 */ }
          return {
            kind: 'success',
            text: [
              `已蒸馏 [${r.id}] · tier-${r.tier} · 合并 ${r.sources.length} 个块 / ${r.chars.toLocaleString()} 字 → 摘要块 ${r.blockChars} 字`,
              `主题：${r.topic}`,
              `要拆开这一层：/context decompress ${r.id}；要全部原文：/context decompress ${r.id} file`,
            ].join('\n'),
          }
        }

        if (sub === 'decompress') {
          const id = (rest[0] || '').trim()
          const modeArg = (rest[1] || '').trim().toLowerCase()
          if (!id) return { kind: 'success', text: foldListText(sid) }
          if (!session) return { kind: 'error', text: '取不到当前会话对象。' }
          const r = decompressFold({
            session,
            store: foldStore,
            id,
            mode: modeArg === 'file' ? 'file' : 'inline',
            maxInlineChars: foldCfg().maxInlineChars,
            log: (k, d) => audit(k, d),
          })
          if (!r.ok) {
            if (r.reason === 'not-found') return { kind: 'error', text: `没有这块折叠记录：${id}` }
            return { kind: 'error', text: `解压失败：${r.reason}${r.error ? `（${r.error}）` : ''}` }
          }
          if (r.mode === 'file') {
            const why = r.reason === 'too-large' ? `原文 ${r.chars} 字超过上限，改走文件`
              : r.reason === 'detached' ? '该块已被后续压缩/接管移出上下文，只能按文件恢复'
                : r.tier >= 2 ? `这是 tier-${r.tier} 块，已递归取出全部后代原文`
                  : '按要求写文件'
            return { kind: 'success', text: `已解压 [${r.id}] → ${r.path}\n（${why}）` }
          }
          if (r.tier >= 2) {
            return {
              kind: 'success',
              text: `已解一层 [${r.id}]（tier-${r.tier}）：${r.sources.length} 个分块按原位置放回上下文，共 ${r.chars.toLocaleString()} 字\n`
                + `要看全部原文：/context decompress ${r.id} file`,
            }
          }
          return { kind: 'success', text: `已解压 [${r.id}] 回上下文：${r.messages} 条原文 / ${r.chars.toLocaleString()} 字（位置就是原折叠块那一处）` }
        }

        if (sub === 'search') {
          const q = rest.join(' ').trim()
          if (!q) return { kind: 'error', text: '用法：/context search <关键词>' }
          const hits = foldStore ? foldStore.search(q, { limit: 8, sessionId: sid }) : []
          if (!hits.length) return { kind: 'success', text: '被折叠的历史里没有匹配。' }
          return {
            kind: 'success',
            text: hits.map((h) => `- [${h.rec.id}] ${stamp(h.rec.createdAt)} ${h.rec.topic}\n  ${h.where}命中 · ${String(h.rec.summary || '').replace(/\s+/g, ' ').slice(0, 140)}`).join('\n')
              + '\n\n（看全文：/context decompress <id>）',
          }
        }

        // status / 无参数
        const infos = session ? collectNodes(session) : []
        const chars = infos.reduce((n, x) => n + x.chars, 0)
        const f = foldState()
        const cfgF = foldCfg()
        // 摘要走的是哪条通道？没有会话模型时折叠摘要一律退回抽取式，
        // 这是「块出来了但摘要很水」的唯一原因，必须在这里直接说清楚。
        const sumStage = (() => { try { return llm.resolveStage('summary') } catch { return null } })()
        const ch = (() => { try { return session.snapshot?.() ?? null } catch { return null } })()
        const summaryBy = !cfgF.useModel
          ? '抽取式（配置里关了 fold.useModel）'
          : (sumStage?.ready ? '模型' : `抽取式（摘要模型不可用：${sumStage?.reason || ch?.reason || '见日志'}）`)
        // 触发闸门：三个条件同时满足才折（绝对下限 / 窗口填充 / 增速门），
        // 这里把三条**各自差多少**都摊出来——「为什么还不折」不该靠猜。
        const baseline = (() => {
          try { return foldStore?.getBaseline(sid || 'default') ?? null } catch { return null }
        })()
        const gate = shouldFold({ surfaceChars: chars, baselineChars: baseline, cfg: cfgF })
        const gateLine = (() => {
          const parts = [`绝对下限 ${cfgF.triggerChars.toLocaleString()} 字`]
          if (cfgF.windowChars > 0) {
            parts.push(`窗口 ${cfgF.windowChars.toLocaleString()} 字 × ${cfgF.minFillRatio} = ${Math.round(cfgF.windowChars * cfgF.minFillRatio).toLocaleString()} 字`)
          }
          if (cfgF.growthGateChars > 0) {
            parts.push(baseline === null
              ? `增速门 ${cfgF.growthGateChars.toLocaleString()} 字（本会话还没有基线，首次折叠不受它约束）`
              : `增速门 ${cfgF.growthGateChars.toLocaleString()} 字（距上次折叠 ${gate.delta >= 0 ? '+' : ''}${(gate.delta ?? 0).toLocaleString()} 字）`)
          }
          const head = gate.ok ? '可以折' : `还差 ${gate.reason === 'under-fill' ? `填充到 ${gate.needed?.toLocaleString()} 字` : gate.reason === 'under-growth' ? `再涨 ${(gate.needed - chars).toLocaleString()} 字` : `到 ${gate.needed?.toLocaleString()} 字`}`
          return `【触发闸门】${head} · ${parts.join(' · ')}`
        })()
        const tierLine = (() => {
          if (!f) return '【折叠块】不可用'
          const t = f.byTier || {}
          const dist = Object.keys(t).filter((k) => Number(k) >= 2)
            .map((k) => `tier-${k} ${t[k]}`).join(' · ')
          return `【折叠块】未解压 ${f.sessionActive} 块${dist ? `（其中 ${dist}）` : ''} · 常驻摘要 ${(f.residentChars || 0).toLocaleString()} 字`
            + `${f.dups ? ` · 已去重 ${f.dups} 条重复工具输出` : ''}`
        })()
        return {
          kind: 'success',
          text: [
            `【可见上下文】${infos.length} 条消息 / ${chars.toLocaleString()} 字`,
            gateLine,
            `【折叠开关】${cfgF.enabled ? '开' : '关'} · 每轮自动折 ${cfgF.autoOnTurnEnd ? '开' : '关'} · 尾部保留 ${cfgF.keepRecentMsgs} 条 · 单块 ${cfgF.minSpanChars}~${cfgF.maxSpanChars} 字`,
            `【多代蒸馏】${cfgF.distill ? `开 · 队首块累计到 ${cfgF.blockBudgetChars.toLocaleString()} 字就合一层（${cfgF.minBlocksPerMerge}~${cfgF.maxBlocksPerMerge} 块 → tier-${cfgF.maxTier}）` : '关'} · 去重 ${cfgF.dedup ? '开' : '关'}`,
            `【折叠摘要】${summaryBy}`,
            `【折叠库】${f ? `${f.blocks} 块 / ${(f.bytes / 1024).toFixed(0)} KB · 落盘文件 ${f.files} 个` : '不可用'}`,
            tierLine,
            `【本会话】${f ? `${f.sessionBlocks} 块（未解压 ${f.sessionActive}）· 累计折走 ${f.sessionFoldedChars.toLocaleString()} 字` : '?'}`,
            '',
            '子命令：compress［多留 N 条］· distill（手动合一层）· decompress [id] [file|inline] · search <关键词> · status',
          ].join('\n'),
        }
      },
    })
  })

  // ── ⑧ 定时整理 + 卸载清理 ──
  step('timers', () => {
    // 每个工作区的库在第一次被用到时自己 start()（见 engineAt），这里确保启动那个也转起来
    for (const eng of engines.values()) {
      try { eng.start() } catch (e) { audit('ENGINE_START_FAIL', String(e?.message ?? e)) }
    }
    return true
  })

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      try { captureOff?.() } catch { /* 已卸 */ }
      for (const eng of engines.values()) { try { eng.stop() } catch { /* 已停 */ } }
      try { api?.dispose?.() } catch { /* 已卸 */ }
      try { flushSessions() } catch { /* 已写 */ }
      for (const sid of [...buffers.keys()]) {
        Promise.resolve().then(() => flushBuffer(sid)).catch(() => {})
      }
      try { saveWsIndex() } catch { /* 已写 */ }
      writeStatus(env, { stoppedAt: new Date().toISOString() })
      audit('SHUTDOWN', '')
    }, 'memory-fold: lifecycle')
  }

  // ── ⑨ 状态落盘 + 一句总结 ──
  const finalStatus = {
    loadedAt: boot.startedAt,
    // 这个文件的格式版本（不是插件版本）：以后字段形状变了再 +1
    statusVersion: 1,
    configPath: loaded?.path ?? configPath(env),
    // dataDir = 库根目录；每个工作区在 workspaces/<键> 下各有一份，见 scope
    dataDir: byWorkspace() ? wsRoot() : dataDir,
    scope: {
      mode: byWorkspace() ? SCOPE_WORKSPACE : SCOPE_GLOBAL,
      root: byWorkspace() ? wsRoot() : dataDir,
      dir: lastDir,
      count: workspaceList().length,
    },
    writer,
    boot,
    inject: { enabled: runCfg.inject.enabled !== false, mode: injection.mode, order: injection.order, ok: injection.ok, reason: injection.reason },
    capture: captureEnabled(),
    compaction: { enabled: runCfg.compaction.enabled !== false, keepTurns: Number(runCfg.compaction.keepTurns) || 0 },
    fold: {
      enabled: foldCfg().enabled,
      autoOnTurnEnd: foldCfg().autoOnTurnEnd,
      triggerChars: foldCfg().triggerChars,
      keepRecentMsgs: foldCfg().keepRecentMsgs,
      minSpanChars: foldCfg().minSpanChars,
      maxSpanChars: foldCfg().maxSpanChars,
      useModel: foldCfg().useModel,
      inWorkMode: foldCfg().inWorkMode,
      windowChars: foldCfg().windowChars,
      minFillRatio: foldCfg().minFillRatio,
      growthGateChars: foldCfg().growthGateChars,
      dedup: foldCfg().dedup,
      distill: foldCfg().distill,
      blockBudgetChars: foldCfg().blockBudgetChars,
      maxTier: foldCfg().maxTier,
      store: foldState(),
    },
    workMode: {
      enabled: globalWorkDefault(),
      perSession: true,
      hotChars: engineCfg.hotMaxChars,
      consolidateChars: engineCfg.consolidateMaxChars,
      capture: { ...workCap() },
      captureNormal: { ...normalCap() },
      sessions: sessionStats(sessionState),
    },
    persona: { enabled: runCfg.persona?.enabled !== false, chars: personaText().length, inSummary: runCfg.persona?.inSummary === true },
    sessions: { path: sessionState.path || sessionsPath(env), ...sessionStats(sessionState) },
    semantic: { embed: !!caps.embed, rerank: !!caps.rerank, model: caps.embedModel || null },
    session: (() => { try { return session.info() } catch { return null } })(),
    stages: (() => {
      const out = {}
      for (const n of ['summary', 'chat', 'embed', 'rerank']) {
        try { out[n] = llm.resolveStage(n) } catch { out[n] = null }
      }
      return out
    })(),
    // 端口可能还没 listen（OS 分配），先写 null，定时器补一次
    api: apiInfo(),
    // 上一轮进程留下的 stoppedAt 不算本轮状态，清掉（status 是「现在」的快照，不是历史）
    stoppedAt: undefined,
  }
  writeStatus(env, finalStatus)
  // 端口补写：webServer.listen 通常在插件装载之后才完成，这里等 1.5 秒再看一眼
  {
    const timer = setTimeout(() => {
      const now = apiInfo()
      // ★ 同时补 star.url：首次写 status 时端口还是 0，url 只能是 null；
      //   不补的话 status 里永远没有星图地址，设置页/脚本都拿不到入口。
      if (now.port) {
        writeStatus(env, {
          api: now,
          star: { url: `http://127.0.0.1:${now.port}/dsh-memory/star` },
        })
      }
    }, 1500)
    if (timer.unref) timer.unref()
  }
  audit('BOOT_DONE', `ms=${Date.now() - t0} steps=${JSON.stringify(boot.steps)} errors=${boot.errors.length}`)
  if (boot.errors.length) audit('BOOT_DEGRADED', JSON.stringify(boot.errors).slice(0, 800))
  ctx.logger?.info?.('[memory-fold] 装载完成：注入=%s 工具=%d 接口=%d 错误=%d',
    injection.mode, tools.length, api?.mounted?.length || 0, boot.errors.length)
  return { boot, mem, llm, cfg: runCfg, dataDir }
}

/**
 * 旧版本在记忆库根目录留下的文件：向量和遗忘台账现在有子目录了。
 * 只搬不删——认不出来就原样留着，绝不因为「看着像垃圾」丢数据。
 */
export function relocateLegacyFiles(dir, audit = () => {}) {
  try {
    const files = readdirSync(dir)
    const vecDir = join(dir, 'vectors')
    const graveDir = join(dir, 'graveyard')
    let moved = 0
    for (const f of files) {
      const src = join(dir, f)
      try {
        if (/^deep-(meta|part-\d+)\.json$/.test(f)) {
          mkdirSync(vecDir, { recursive: true })
          renameSync(src, join(vecDir, f))
          moved++
        } else if (f === 'forgotten.jsonl') {
          mkdirSync(graveDir, { recursive: true })
          const dst = join(graveDir, 'forgotten.jsonl')
          const body = readFileSync(src, 'utf8')
          if (body.trim()) appendFileSync(dst, body.endsWith('\n') ? body : body + '\n', 'utf8')
          unlinkSync(src)
          moved++
        }
      } catch { /* 单个文件搬不动就算了 */ }
    }
    if (moved) audit('RELOCATE_LEGACY', `${moved} 个文件归位`)
    return moved
  } catch { return 0 }
}
