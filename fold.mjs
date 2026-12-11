/**
 * dsh-memory-fold · L1 原地折叠引擎
 *
 * 为什么不是「再压一层摘要」：
 *   六层记忆（memory.mjs）解决的是「历史去哪里」——冷历史被收进 DL 库，
 *   会话里只留 [[MEM_REF:xxx]] 占位。但它只有两档：全留（工作模式）或全替（记忆接管）。
 *   中间那一大段「已经用完、但还没到该归档」的对话没有去处，于是长会话只能二选一：
 *   要么上下文一直涨，要么整段历史一次性消失。
 *
 * 折叠补的就是这一档：把**最旧的一整段**对话原地折成一个摘要块，
 * 原文逐字落到本地磁盘，随时能解压回来。
 *
 * 三条硬性质（改代码前先看）：
 *   ① 顺序不变：折叠块落在被折那段**原来的位置**，前后消息一条不动。
 *      而且只折「最旧的一段」——所以折叠块永远是从头往后排队出现的，
 *      已经折过的块和它前面的内容逐字不变，可复用的前缀缓存不会被打断。
 *   ② 唯一标识 + 可逆：每块一个 foldId，原文（含被屏蔽的系统快照）一条不漏
 *      写进 <storage.dir>/folds/blocks/<id>.json；解压能还原成原文。
 *   ③ 只碰 L1：系统提示、人格、记忆注入快照、[[MEM_REF:...]] 占位、
 *      已有的折叠块，一律不参与折叠（要么不折，要么只是被屏蔽但不进摘要）。
 *
 * 与 billion-context 的异同：
 *   同——增量折叠、块 ID、可逆、只有模型判断「压什么」、压缩调用本身不进历史，
 *      以及**多代蒸馏**（tier-1 块再合成 tier-2、tier-3，罗汉塔式衰减）；
 *   异——这里不接代理转发、不校验包大小，也不改写历史里的消息 ID。
 *
 * 多代蒸馏为什么仍然守着「只碰 L1」：
 *   tier-2/3 折的不是消息，而是**已经在 L1 里的折叠块**。操作的仍然是同一层：
 *   把队首连续的 K 个块换成一个更高的块，落点还是第一个块的位置，顺序不变、
 *   块前面的字节逐字不变。所以前缀缓存的承诺没有破，只是「块」这一层也有了压缩。
 */

import {
  mkdirSync, writeFileSync, readFileSync, appendFileSync, existsSync,
  readdirSync, statSync, renameSync, unlinkSync,
} from 'node:fs'
import { join } from 'node:path'

// ============================================================
// 标记
// ============================================================

/** 折叠块头：`[[FOLD:fb_x1y2]]`。正则只认这一种写法，解压/检索都靠它。 */
export const FOLD_TAG = 'FOLD'
export const FOLD_RE = /\[\[FOLD:([A-Za-z0-9_-]+)\]\]/g
/** 记忆接管占位：`[[MEM_REF:mref_ab12]]`。这是原版的「冷历史已归档」锚点。 */
export const MEM_REF_RE = /\[\[MEM_REF:([A-Za-z0-9_-]+)\]\]/
export const RESTORE_TAG = 'FOLD-RESTORE'

/** 哪些说话人算「对话内容」（只有这些进摘要） */
const DIALOG_KINDS = new Set(['user', 'model', 'tool'])

/** 表面节点类型（DSH 的 surface 只有这五种会产生消息） */
const SURFACE_TYPES = new Set([
  'system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result',
])

// ============================================================
// 小工具
// ============================================================

const now = () => Date.now()

/** 稳定短哈希：同一输入永远同一输出（用于 MEM_REF / 折叠块的主题指纹） */
export function shortHash(s) {
  const str = String(s || '')
  let h = 5381
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0
  return (h >>> 0).toString(36)
}

/**
 * 折叠块 ID：`fb_<时间36><进程内计数36><随机4>`。
 *
 * 为什么要进程内计数：只靠「毫秒时间戳 + 4 位随机」时，同一毫秒连造几十块
 * 就会撞（500 次里约 7%，实测确实撞过）。计数保证同进程绝不重复，
 * 随机位再把两个进程共用一个库的情况盖住。
 */
let __foldSeq = 0
export function nextFoldId() {
  __foldSeq = (__foldSeq + 1) % 1679616
  return `fb_${Date.now().toString(36)}${__foldSeq.toString(36)}${Math.random().toString(36).slice(2, 6)}`
}

const charsOf = (list) => (Array.isArray(list) ? list : []).reduce((n, x) => n + String(x?.text ?? x ?? '').length, 0)

/** 本地时间戳：`2026-11-28 22:01`。只用于**已固定的**块头与归档记录，绝不每轮重算。 */
export function stamp(ts = now()) {
  const d = new Date(Number(ts) || 0)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

const squeeze = (s, n) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, Math.max(0, n - 1))}…` : t
}

// ============================================================
// 读一条 surface 事件
// ============================================================

/**
 * 把一条 surface 事件的 content 渲染成可读文本。
 *
 * 只取「真的会进模型输入」的部分：reasoning 是草稿、image 只留占位、
 * 工具调用连参数一起留（参数里常有路径和命令，是复盘的关键）。
 */
export function renderMessageText(msg) {
  if (!msg) return ''
  const content = msg.content
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const out = []
  for (const b of content) {
    if (!b || typeof b !== 'object') continue
    switch (b.type) {
      case 'text':
        if (typeof b.text === 'string' && b.text.trim()) out.push(b.text.trim())
        break
      case 'tool-call': {
        const a = typeof b.arguments === 'string' ? b.arguments : JSON.stringify(b.arguments ?? {})
        out.push(`调用 ${b.name || '?'}：${String(a).slice(0, 600)}`)
        break
      }
      case 'tool-result': {
        const c = b.content ?? b.output ?? ''
        const t = typeof c === 'string' ? c : JSON.stringify(c)
        out.push(`${b.isError ? '工具失败' : '工具结果'}：${t}`)
        break
      }
      case 'image':
        out.push('[图片]')
        break
      case 'file':
        out.push(`[文件 ${b.name || b.filename || ''}]`)
        break
      default:
        // reasoning / 未知块：不参与折叠（草稿不是结果），也不占位
        break
    }
  }
  return out.join('\n').trim()
}

/**
 * 一条 surface 节点的判定。
 *
 * 三个互不相同的问题，别混：
 *   · shadowable —— 能不能被折叠块**遮蔽**（进被替换的范围）；
 *   · summarizable —— 内容能不能进摘要（只认真人/模型/工具）；
 *   · blocking —— 出现它就必须**停下**，范围到此为止。
 *
 * 「系统注入快照」这类节点：可以遮蔽（反正下一轮会重新注入），但不进摘要，
 * 原文仍然落盘——所以「不参与折叠」与「可逆」两件事同时成立。
 */
export function nodeInfo(event, index = 0) {
  if (!event || !SURFACE_TYPES.has(event.type)) return null
  const isUser = event.type === 'user/message'
  const msg = isUser ? event.data : event.data?.message
  const kind = String(msg?.source?.kind || '')
  const text = renderMessageText(msg)
  const role = String(msg?.role || (isUser ? 'user' : ''))
  const seq = Number(event.seq)

  const immutable = event.type === 'system/message' || event.type === 'developer/message'
  const isMemRef = MEM_REF_RE.test(text)
  const foldMatch = new RegExp(`\\[\\[${FOLD_TAG}:([A-Za-z0-9_-]+)\\]\\]`).exec(text)
  const isFold = !!foldMatch || kind === 'fold'
  const foldId = foldMatch ? foldMatch[1] : (kind === 'fold' ? String(msg?.source?.foldId || '') : '')
  const isRestore = text.includes(`[[${RESTORE_TAG}:`) || kind === 'fold-restore'
  const dialog = DIALOG_KINDS.has(kind) && !!text && !isMemRef && !isFold && !isRestore

  return {
    index, seq, type: event.type, role, kind, text,
    chars: text.length,
    realUser: isUser && kind === 'user',
    isMemRef, isFold, isRestore, immutable, foldId,
    // 占据位（没内容也给个位置）的节点：assistant 空消息 / 系统空消息不产生消息
    summarizable: dialog,
    shadowable: !immutable && !isMemRef && !isFold && !isRestore,
    blocking: immutable || isMemRef || isFold || isRestore,
  }
}

/** 从会话对象取当前 surface 的全部节点判定；坏事件直接跳过（不因一条怪事件整段瘫） */
export function collectNodes(session) {
  const seqs = session?.surface?.nodes
  if (!Array.isArray(seqs) || !seqs.length) return []
  const out = []
  for (let i = 0; i < seqs.length; i++) {
    let ev = null
    try { ev = session.eventAt(seqs[i]) } catch { ev = null }
    const info = nodeInfo(ev, i)
    if (info) out.push(info)
  }
  return out
}

// ============================================================
// 折叠计划：折哪一段
// ============================================================
//
// 这一节是「前缀缓存」与「别切坏对话」两条约束的实现处，
// 改之前先把这两条想清楚：
//
//   前缀缓存 —— 只折最旧的一段，且折叠块落在原位。于是表面形如
//               [系统…][块1][块2][…原文…]，块只会一个个往后排；
//               已折部分逐字不变 → 可复用前缀只增不减。
//   别切坏   —— 范围边界不能落在 assistant（可能带 tool-call）与它的
//               tool/result 之间，否则下一次请求就是「有调用没结果」。

export const PLAN_REASON = {
  EMPTY: 'empty',
  NO_RANGE: 'no-range',
  TOO_SMALL: 'too-small',
  UNDER_TRIGGER: 'under-trigger',
}

// ============================================================
// 触发闸门：需求侧（窗口填充 + 增速门）
// ============================================================
//
// 为什么不是一个固定字数：
//   · 固定字数与真实窗口无关 —— 换模型（128K / 204K）就失准；
//   · 只看绝对字数会忘了「这段是不是刚折过」。折完之后表面掉到线以下没几轮又越线，
//     就会反复折很小的增量（碎折），块越造越多，反而更快把上下文占满。
//
// 所以三个条件**同时**满足才折（billion-context 的门控口径）：
//   ① 绝对下限 triggerChars（兜底，防窗口探测失败时退化）
//   ② 窗口填充 ≥ minFillRatio × windowChars（真到该压的时候了）
//   ③ 自上次折叠以来增长 ≥ growthGateChars（只压**已经消费掉的增量**，
//      这样折掉的不是正在用的内容——这是「折完模型还能接着干活」的第一条机制）
// 三个都用「0/未配置 = 不启用该条」，任何一条没配就退回旧行为，不改变既有部署的手感。

export const GATE_REASON = {
  OK: 'ok',
  UNDER_TRIGGER: 'under-trigger',
  UNDER_FILL: 'under-fill',
  UNDER_GROWTH: 'under-growth',
}

/**
 * @param {object} o
 * @param {number} o.surfaceChars       当前可见消息的正文总字数
 * @param {number|null} [o.baselineChars] 上次折叠后的表面字数（没有基线 = 第一次折）
 * @param {object} [o.cfg]              fold.* 配置
 * @returns {{ok:boolean, reason:string, chars:number, trigger:number, windowChars:number,
 *   fillRatio:number, growthGateChars:number, baselineChars:number|null,
 *   fill:number|null, delta:number|null, needed:number|null}}
 */
export function shouldFold({ surfaceChars = 0, baselineChars = null, cfg = {} } = {}) {
  const chars = Math.max(0, Number(surfaceChars) || 0)
  const trigger = Math.max(0, Number(cfg.triggerChars) || 0)
  const windowChars = Math.max(0, Number(cfg.windowChars) || 0)
  const rawFill = Number(cfg.minFillRatio)
  const fillRatio = Number.isFinite(rawFill) && rawFill > 0 && rawFill <= 1 ? rawFill : 0
  const growthGateChars = Math.max(0, Number(cfg.growthGateChars) || 0)
  const baseline = Number.isFinite(Number(baselineChars)) && baselineChars !== null
    ? Number(baselineChars)
    : null
  const fill = windowChars > 0 && fillRatio > 0 ? chars / (windowChars * fillRatio) : null
  const delta = baseline === null ? null : chars - baseline

  const base = { chars, trigger, windowChars, fillRatio, growthGateChars, baselineChars: baseline, fill, delta }
  if (trigger > 0 && chars < trigger) {
    return { ok: false, reason: GATE_REASON.UNDER_TRIGGER, needed: trigger, ...base }
  }
  if (windowChars > 0 && fillRatio > 0 && chars < windowChars * fillRatio) {
    return { ok: false, reason: GATE_REASON.UNDER_FILL, needed: Math.ceil(windowChars * fillRatio), ...base }
  }
  if (growthGateChars > 0 && delta !== null && delta < growthGateChars) {
    return { ok: false, reason: GATE_REASON.UNDER_GROWTH, needed: baseline + growthGateChars, ...base }
  }
  return { ok: true, reason: GATE_REASON.OK, needed: null, ...base }
}

// ============================================================
// 去重：折叠前先把同一段工具输出只留一份
// ============================================================
//
// 长编码会话里最占字数的从来不是结论，而是**同一份文件的重复读取、
// 同一条命令的重复输出**。摘要预算有限，把这些重复内容折进去，
// 等于用宝贵的摘要字数复述同一件事。
//
// 只对工具输出做：真人/模型说的话逐字不同才是重点（重复＝强调），不能去重。
// 原文一律全量落盘，去重只影响「进摘要的内容」。

/**
 * @param {Array} nodes collectNodes() 的节点
 * @param {object} [o]
 * @param {string[]} [o.kinds=['tool']] 对哪些说话人做去重
 * @returns {{nodes:Array, dups:number, dupChars:number}}
 */
export function dedupeNodes(nodes, { kinds = ['tool'] } = {}) {
  const list = Array.isArray(nodes) ? nodes : []
  const set = new Set(kinds)
  const seen = new Set()
  const out = []
  let dups = 0
  let dupChars = 0
  for (const n of list) {
    if (!n || !n.summarizable || !set.has(n.kind) || !n.chars) { out.push(n); continue }
    const key = shortHash(String(n.text || '').replace(/\s+/g, ' ').trim())
    if (seen.has(key)) { dups++; dupChars += n.chars; continue }
    seen.add(key)
    out.push(n)
  }
  return { nodes: out, dups, dupChars }
}

/**
 * @param {Array} infos  collectNodes() 的结果
 * @param {object} opts
 * @param {number} [opts.keepRecentMsgs=24]   尾部保护：最近这么多条不折
 * @param {number} [opts.minSpanChars=2000]   小于这么多字不值得折
 * @param {number} [opts.maxSpanChars=40000]  单块最多揽多少字（一块太大就少折几条）
 * @param {boolean} [opts.protectIntent=true] 永远保留第一条真人消息（任务意图）
 * @returns {{ok:boolean, reason?:string, startIdx?:number, endIdx?:number, nodes?:Array, chars?:number, summarized?:number}}
 */
export function planFold(infos, opts = {}) {
  const list = Array.isArray(infos) ? infos : []
  if (!list.length) return { ok: false, reason: PLAN_REASON.EMPTY }
  const keepRecent = Math.max(0, Number(opts.keepRecentMsgs ?? 24))
  const minChars = Math.max(0, Number(opts.minSpanChars ?? 2000))
  const maxChars = Math.max(minChars, Number(opts.maxSpanChars ?? 40000))
  const protectIntent = opts.protectIntent !== false

  // ① 跳过最前面的系统提示 / 开发者消息（它们原地不动，也不该被卷进范围）
  let start = 0
  while (start < list.length && list[start].immutable) start++
  if (start >= list.length) return { ok: false, reason: PLAN_REASON.NO_RANGE }

  // ② 任务意图保护：第一条真人消息永远留在上下文里（折掉它 = 模型忘了要干什么）
  const firstUserIdx = protectIntent ? list.findIndex((x) => x.realUser) : -1
  if (protectIntent && firstUserIdx >= 0 && firstUserIdx >= start) start = firstUserIdx + 1

  // ③ 跳过头部已有的「不可遮蔽」节点：折叠块、[[MEM_REF:...]] 占位、系统消息。
  //    ★ 必须跳过而不是停下：折叠块就排在意图之后，停下的话「折过一次就再也折不动了」。
  //      跳过它们也正好保证块只会一个个往后排队 —— 已折部分逐字不变（前缀缓存）。
  while (start < list.length && list[start].blocking) start++
  if (start >= list.length) return { ok: false, reason: PLAN_REASON.NO_RANGE }

  // ④ 从 start 往后找连续可遮蔽区；遇到下一个 blocking 节点就停
  let limit = start
  while (limit < list.length && !list[limit].blocking) limit++
  if (limit <= start) return { ok: false, reason: PLAN_REASON.NO_RANGE }

  // ⑤ 尾部保护区：最后 keepRecent 条一律不动（本轮对话永远不折）
  const lastAllowed = Math.min(limit - 1, list.length - 1 - keepRecent)
  if (lastAllowed < start) return { ok: false, reason: PLAN_REASON.UNDER_TRIGGER }

  const spansChars = (s, e) => {
    let n = 0
    for (let i = s; i <= e; i++) if (list[i].summarizable) n += list[i].chars
    return n
  }
  // 边界是否合法：不切 tool/result、不以真人消息（自己的问题）收尾
  const boundaryOk = (e) => {
    const cur = list[e]
    const next = list[e + 1]
    if (!cur || !cur.shadowable) return false
    if (next && next.type === 'tool/result') return false      // 别把调用和结果切开
    if (cur.realUser) return false                              // 别把「问题」单独折走
    return true
  }

  // ⑧ 边界合法化：不切 tool/result、不以真人消息（自己的问题）收尾。
  //    单条就够大的情况（一次几万字的工具输出）也允许：所以判据是 end >= start。
  let end = lastAllowed
  while (end >= start && !boundaryOk(end)) end--
  if (end < start) return { ok: false, reason: PLAN_REASON.NO_RANGE }

  // ⑦ 控制单块体量：太大就往前收（仍保持边界合法）
  while (spansChars(start, end) > maxChars) {
    if (end <= start) break
    let e = end - 1
    while (e >= start && !boundaryOk(e)) e--
    if (e < start) break
    end = e
  }

  const chars = spansChars(start, end)
  if (chars < minChars) return { ok: false, reason: PLAN_REASON.TOO_SMALL }

  const nodes = list.slice(start, end + 1)

  return {
    ok: true,
    startIdx: start,
    endIdx: end,
    startSeq: list[start].seq,
    endSeq: list[end].seq,
    nodes,
    chars,
    summarized: nodes.filter((x) => x.summarizable).length,
    shadowed: nodes.filter((x) => !x.summarizable).length,
  }
}

// ============================================================
// 多代蒸馏计划：折哪几个块
// ============================================================
//
// 「散文上的 LSM 树」：tier-1 块堆到一定体量，就把**队首连续的一段块**
// 合成一个 tier-2 块，tier-3 同理。为什么这不会让上下文又涨回去：
//   块的总量不是线性增长的 —— 每合并一次，常驻的块数就少 (K-1) 个，
//   而每个块的体量受摘要预算约束。于是常驻摘要的字数随会话长度**亚线性**增长，
//   这正是「一个会话跑几天不撑爆」的来源。
//
// 前缀安全的实现方式与消息折叠完全一致：
//   替换的区间是「连续的一段块」，落点是其中第一个块的位置；
//   这段块之前的字节逐字不变，只压掉这段内部的重复。

export const DISTILL_REASON = {
  NO_BLOCKS: 'no-blocks',
  TOO_FEW: 'too-few',
  UNDER_BUDGET: 'under-budget',
  MAX_TIER: 'max-tier',
}

/**
 * @param {Array} infos  collectNodes() 的结果
 * @param {object} o
 * @param {(id:string)=>object|null} o.read  按块 id 取记录（store.read）
 * @param {number} [o.blockBudgetChars=12000] 队首连着的块累计到这么多字才值得合并
 * @param {number} [o.minBlocks=3]            至少这么多块才合并（2 块合 1 块省不了几个字）
 * @param {number} [o.maxBlocks=12]           一次最多吞多少块
 * @param {number} [o.maxTier=3]              最高层数
 * @returns {{ok:boolean, reason?:string, tier?:number, chars?:number, startSeq?:number,
 *   endSeq?:number, items?:Array<{info:object, rec:object, tier:number}>, from?:number, to?:number}}
 */
export function planDistill(infos, o = {}) {
  const list = Array.isArray(infos) ? infos : []
  const read = typeof o.read === 'function' ? o.read : null
  if (!read) return { ok: false, reason: DISTILL_REASON.NO_BLOCKS }
  const budget = Math.max(0, Number(o.blockBudgetChars ?? 12000))
  const minBlocks = Math.max(2, Number(o.minBlocks ?? 3))
  const maxBlocks = Math.max(minBlocks, Number(o.maxBlocks ?? 12))
  const maxTier = Math.min(3, Math.max(2, Number(o.maxTier ?? 3)))

  // 块只会在队首连续堆积（折叠只折最旧的一段），所以第一段连续的折叠块就是队首。
  // 中间遇到非块节点就停：越过它去合并后面的块会让位置关系变化。
  const first = list.findIndex((x) => x && x.isFold && x.foldId)
  if (first < 0) return { ok: false, reason: DISTILL_REASON.NO_BLOCKS }
  const run = []
  for (let i = first; i < list.length && list[i]?.isFold && list[i]?.foldId; i++) run.push(list[i])

  const recs = run.map((x) => read(x.foldId))
  // 表面上还挂着、库里却读不到（或已经解压/被吞）的块：整体放弃，宁可不动
  if (recs.some((r) => !r || r.active === false)) return { ok: false, reason: DISTILL_REASON.NO_BLOCKS }

  // 顶层块（tier == maxTier）不能再被吞：从队首跳过它们，找它后面那段
  let cursor = 0
  while (cursor < run.length && (Number(recs[cursor].tier) || 1) >= maxTier) cursor++
  if (cursor >= run.length) return { ok: false, reason: DISTILL_REASON.MAX_TIER, maxTier }

  const items = []
  let chars = 0
  for (let i = cursor; i < run.length; i++) {
    const tier = Number(recs[i].tier) || 1
    if (tier >= maxTier) break           // 段内遇到顶层块就停（它不再往下吞）
    items.push({ info: run[i], rec: recs[i], tier })
    chars += run[i].chars
    if (items.length >= maxBlocks) break
    // budget = 0 表示「不看预算」（手动 distill / 测试），绝不能理解成「立刻停」
    if (budget > 0 && chars >= budget) break
  }
  if (items.length < minBlocks) return { ok: false, reason: DISTILL_REASON.TOO_FEW, blocks: items.length, minBlocks }
  if (chars < budget) return { ok: false, reason: DISTILL_REASON.UNDER_BUDGET, chars, budget }

  const times = items.map((x) => Number(x.rec.span?.from) || 0).filter((n) => n > 0)
  const tos = items.map((x) => Number(x.rec.span?.to) || 0).filter((n) => n > 0)
  return {
    ok: true,
    tier: Math.max(...items.map((x) => x.tier)) + 1,
    chars,
    blocks: items.length,
    startSeq: items[0].info.seq,
    endSeq: items[items.length - 1].info.seq,
    items,
    from: times.length ? Math.min(...times) : 0,
    to: tos.length ? Math.max(...tos) : 0,
  }
}

// ============================================================
// 摘要：模型优先，抽不到就退回「结构化抽取」
// ============================================================

/** 折叠摘要的目标字数（不是硬上限：模型多写两句也比丢信息强） */
export const FOLD_SUMMARY_CHARS = 900

/**
 * 折叠块的「主题」。
 *
 * ★ 只能从**进摘要**的节点里取（真人 > 模型 > 工具），因为：
 *   系统注入快照（runtime-context、技能目录、时间上下文）是**可遮蔽但不进摘要**的，
 *   它们内容每轮都变、且跟对话主题无关。以前兜底写成「任何一条有文字的原文」，
 *   结果块头主题实测变成了 `MNEMON VIEW ROUTES (quoted routing data…` —— 一条
 *   记忆注入快照。块头是给人扫一眼的，主题跑偏等于块头失效，
 *   `context_search` 的主题打分也跟着被污染。
 *
 * @param {Array<{kind?:string,text?:string,summarizable?:boolean}>} dialect 进摘要的节点
 * @param {number} [max] 截断长度（本函数自己截，不指望调用方再截一遍）
 */
export function fallbackTopic(dialect, max = 60) {
  const n = Math.max(8, Number(max) || 60)
  const list = (dialect || []).filter((x) => x && x.summarizable !== false && String(x.text || '').trim())
  const pick = list.find((x) => x.kind === 'user')
    || list.find((x) => x.kind === 'model')
    || list[0]
  if (!pick) return ''
  const prefix = pick.kind === 'user' ? '用户：' : pick.kind === 'model' ? '模型：' : ''
  return squeeze(prefix + String(pick.text || ''), n)
}

/**
 * 抽取式摘要（没有模型时用）。
 *
 * 不是「随便截一段」：按 billion-context 的 KEEP/DROP 规则做**可解释**的取舍 ——
 *   真人说的：全留（意图、约束、纠正都在这里）；
 *   模型说的：留开头（结论）+ 结尾（收口），中间过程压掉；
 *   工具结果：留首行（通常就是结果）+ 末行（通常就是成败），中间压掉。
 * 压掉的量、以及「原文在哪」，都会写进摘要本身，模型不会误以为这就是全部。
 */
export function extractiveSummary(nodes, { budget = FOLD_SUMMARY_CHARS, perLine = 200, dedupe = false } = {}) {
  const base = (nodes || []).filter((x) => x.summarizable)
  const dialog = dedupe ? dedupeNodes(base).nodes.filter((x) => x.summarizable) : base
  if (!dialog.length) return ''
  const lines = []
  const push = (tag, body) => {
    const t = squeeze(body, perLine)
    if (t) lines.push(`- ${tag}${t}`)
  }
  for (const n of dialog) {
    const text = n.text
    if (n.kind === 'user') { push('用户：', text); continue }
    if (n.kind === 'model') {
      const rows = text.split('\n').map((s) => s.trim()).filter(Boolean)
      if (rows.length <= 2) { push('模型：', rows.join(' ')); continue }
      push('模型：', `${rows[0]} … ${rows[rows.length - 1]}`)
      continue
    }
    // 工具：命令头 + 结果的起止
    const rows = text.split('\n').map((s) => s.trim()).filter(Boolean)
    const head = rows[0] || ''
    const tail = rows.length > 1 ? rows[rows.length - 1] : ''
    push('工具：', `${head}${tail && tail !== head ? ` … ${tail}` : ''}`)
  }
  // 超预算：从中间丢（开头是任务、结尾是最近的结论，都别动）
  let used = 0
  const kept = []
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]
    if (used + l.length > budget && kept.length >= 4) continue
    kept.push(l)
    used += l.length + 1
  }
  const dropped = lines.length - kept.length
  const out = kept.join('\n')
  return dropped > 0 ? `${out}\n（抽取式摘要：另有 ${dropped} 行过程细节未列入，原文可用解压取回）` : out
}

/** 把被折的节点拼成给模型看的转录（带角色与时间，便于它写「什么时候发生了什么」） */
export function transcriptOf(nodes, { maxChars = 120000, dups = 0 } = {}) {
  const rows = []
  let used = 0
  for (const n of nodes) {
    if (!n.summarizable) continue
    const who = n.kind === 'user' ? '用户' : n.kind === 'model' ? '模型' : '工具'
    const line = `[${who}] ${String(n.text || '').replace(/\s+/g, ' ').trim()}`
    if (used + line.length > maxChars) {
      rows.push(`…（后续 ${nodes.filter((x) => x.summarizable).length - rows.length} 条过长，已截断送审）`)
      break
    }
    rows.push(line)
    used += line.length + 1
  }
  // 去重掉的那几条要在转录里**显式说明**：否则模型会以为工具只跑过一次
  if (dups > 0) rows.push(`（另有 ${dups} 条内容完全相同的工具输出已省略，原文仍在块内存档）`)
  return rows.join('\n')
}

/**
 * 拼接式蒸馏摘要（没有模型时用）。
 *
 * 不是把摘要硬拼起来：同一行在多个块里重复出现只留一次，逐块压到 perLine，
 * 超预算从**中间**丢（块尾部是最近的结论，块头部是最初的目标，都别动）。
 */
export function extractiveDistill(items, { budget = 900, perLine = 180 } = {}) {
  const rows = []
  const seen = new Set()
  for (const it of items || []) {
    const rec = it.rec || it
    const head = `- [${rec.id}]${rec.topic ? ` ${rec.topic}` : ''}：`
    const body = String(rec.summary || '')
      .split('\n')
      .map((s) => s.replace(/^[-*]\s*/, '').replace(/\s+/g, ' ').trim())
      .filter(Boolean)
    if (!body.length) continue
    for (const line of body) {
      // 去重按**摘要行本身**算，不按「加了块头的整行」算：同一句结论出现在两个块里时，
      // 带上不同块头就不再相等，去重会失效。
      const key = shortHash(line)
      if (seen.has(key)) continue
      seen.add(key)
      const t = line.length > perLine ? `${line.slice(0, perLine - 1)}…` : line
      rows.push(`${head}${t}`)
    }
  }
  if (!rows.length) return ''
  let used = 0
  const kept = []
  for (let i = 0; i < rows.length; i++) {
    const l = rows[i]
    if (used + l.length > budget && kept.length >= 3) continue
    kept.push(l)
    used += l.length + 1
  }
  const note = '（拼接式蒸馏：模型不可用，这里按块顺序合并并去掉重复行；原文仍可逐层解压）'
  return `${kept.join('\n')}\n${note}`
}

// ============================================================
// 存储：每块一个文件，原文一条不漏
// ============================================================

/**
 * 折叠库。
 *
 * 布局（都在 storage.dir 下面，和六层记忆同一个库）：
 *   folds/blocks/<id>.json   一块一个文件，正文 = 元信息 + 原文条目（唯一真源）
 *   folds/files/<id>.md      解压成文件的落地页（decompress mode=file）
 *   folds/ledger.jsonl       造块/解压的流水（可读、可审计；不是真源）
 *
 * 为什么不把块塞进六层 json：那五层的语义是「记忆条目」，会被分流/融合/遗忘
 * 改写成摘要；折叠块要求「原文不许被模型改写」，塞进去迟早被加工掉。
 */
export function createFoldStore({ dir, log = () => {} }) {
  const root = join(dir, 'folds')
  const blockDir = join(root, 'blocks')
  const fileDir = join(root, 'files')
  const ledgerPath = join(root, 'ledger.jsonl')
  for (const p of [root, blockDir, fileDir]) {
    try { mkdirSync(p, { recursive: true }) } catch { /* 已存在 / 只读 */ }
  }

  function atomicWrite(p, body) {
    const tmp = `${p}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
    try {
      writeFileSync(tmp, body, 'utf8')
      renameSync(tmp, p)
      return true
    } catch (e) {
      try { unlinkSync(tmp) } catch { /* 清不掉无所谓 */ }
      throw new Error(`写折叠块失败 ${p}: ${e?.message ?? e}`)
    }
  }

  const blockPath = (id) => join(blockDir, `${id}.json`)

  function ledger(row) {
    try {
      appendFileSync(ledgerPath, `${JSON.stringify({ ...row, at: now() })}\n`, 'utf8')
    } catch { /* 流水写不了不影响主流程 */ }
  }

  function save(rec) {
    if (!rec?.id) throw new Error('折叠块缺少 id')
    atomicWrite(blockPath(rec.id), JSON.stringify(rec, null, 1))
    return rec
  }

  function read(id) {
    const clean = String(id || '').trim().replace(/[^A-Za-z0-9_-]/g, '')
    if (!clean) return null
    try { return JSON.parse(readFileSync(blockPath(clean), 'utf8')) } catch { return null }
  }

  function patch(id, fields) {
    const rec = read(id)
    if (!rec) return null
    const next = { ...rec, ...fields }
    save(next)
    return next
  }

  function list({ sessionId = null, limit = 500 } = {}) {
    let files = []
    try { files = readdirSync(blockDir).filter((f) => f.endsWith('.json')) } catch { return [] }
    const rows = []
    for (const f of files) {
      const rec = read(f.replace(/\.json$/, ''))
      if (!rec) continue
      if (sessionId && String(rec.sessionId || '') !== String(sessionId)) continue
      rows.push(rec)
    }
    rows.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
    return rows.slice(-Math.max(1, limit))
  }

  function filesOf(id) {
    return join(fileDir, `${String(id).trim()}.md`)
  }

  function writeFileOf(id, body) {
    const p = filesOf(id)
    try { atomicWrite(p, body) } catch (e) { log('FOLD_FILE_FAIL', String(e?.message ?? e)); return null }
    return p
  }

  function stats() {
    let blocks = 0
    let bytes = 0
    let files = 0
    try {
      for (const f of readdirSync(blockDir)) {
        if (!f.endsWith('.json')) continue
        blocks++
        try { bytes += statSync(join(blockDir, f)).size } catch { /* 读不到就算了 */ }
      }
    } catch { /* 没目录 */ }
    try { files = readdirSync(fileDir).filter((f) => f.endsWith('.md')).length } catch { /* 没目录 */ }
    let ledgerRows = 0
    try { ledgerRows = readFileSync(ledgerPath, 'utf8').split('\n').filter(Boolean).length } catch { /* 还没写过 */ }
    return { blocks, bytes, files, ledgerRows, dir: root }
  }

  /** 关键词检索：主题 + 摘要 + 原文（原文命中也要能找回来，这是「可逆」的检索面） */
  function search(query, { limit = 6, sessionId = null, scanOriginals = true } = {}) {
    const q = String(query || '').toLowerCase().trim()
    if (!q) return []
    const terms = [...new Set(q.split(/[\s,，。！？!?、；;:：""''（）()\[\]]+/).filter((w) => w.length >= 2))]
    if (!terms.length) terms.push(q)
    const score = (text) => {
      const s = String(text || '').toLowerCase()
      let n = 0
      for (const t of terms) {
        let i = -1
        while ((i = s.indexOf(t, i + 1)) !== -1) { n++; if (n > 40) break }
      }
      return n
    }
    const hits = []
    for (const rec of list({ sessionId })) {
      let sc = score(rec.topic) * 3 + score(rec.summary) * 2
      let where = '摘要'
      if (scanOriginals && rec.originals) {
        const os = rec.originals.map((o) => o.text).join('\n')
        const so = score(os)
        if (so > 0) { sc += so; where = '原文' }
      }
      if (sc > 0) hits.push({ rec, score: sc, where })
    }
    hits.sort((a, b) => b.score - a.score)
    return hits.slice(0, Math.max(1, limit))
  }

  // ── 每会话的折叠基线 ──
  // 增速门要回答「自上次折叠以来涨了多少」，所以必须把「上次折完的字数」记下来。
  // 放 folds/state.json：和块放一起，删块/搬库时一起走，不会留下对不上的基线。
  const statePath = join(root, 'state.json')

  function readState() {
    try {
      const j = JSON.parse(readFileSync(statePath, 'utf8'))
      return j && typeof j === 'object' ? j : {}
    } catch { return {} }
  }

  function writeState(obj) {
    try { atomicWrite(statePath, JSON.stringify(obj || {}, null, 1)); return true } catch (e) {
      log('FOLD_STATE_FAIL', String(e?.message ?? e))
      return false
    }
  }

  /** 上次折叠后的表面字数；从没折过返回 null（＝第一次折，不受增速门约束） */
  function getBaseline(sessionId = 'default') {
    const row = readState()[String(sessionId || 'default')]
    const n = Number(row?.baselineChars)
    return Number.isFinite(n) && n >= 0 ? n : null
  }

  function setBaseline(sessionId = 'default', chars = 0, extra = {}) {
    const key = String(sessionId || 'default')
    const st = readState()
    st[key] = { baselineChars: Math.max(0, Number(chars) || 0), at: now(), ...extra }
    return writeState(st)
  }

  return {
    root, blockDir, fileDir, ledgerPath, statePath,
    save, read, patch, list, filesOf, writeFileOf, stats, search, ledger,
    readState, writeState, getBaseline, setBaseline,
  }
}

// ============================================================
// 渲染：折叠块正文 / 解压正文
// ============================================================

/**
 * 折叠块正文（写进会话的那一条消息）。
 *
 * ★ 这段文字一旦写进日志就**不能再变**：它是可复用前缀的一部分，
 *   每轮重算一次时间戳就等于每轮丢一次缓存。所以时间只写「被折那段」的起止，
 *   块 ID、条数、字数都是造块那一刻定死的。
 */
export function renderFoldBlock(rec) {
  const span = rec.span || {}
  const from = stamp(span.from)
  const to = stamp(span.to)
  const tier = Math.max(1, Number(rec.tier) || 1)

  // tier ≥ 2：这一条代表的是「若干个块」而不是若干条消息。措辞必须让模型分清
  // 「现在手里是合并后的摘要」和「原文还在、只是又深了一层」。
  if (tier >= 2) {
    const blocks = Array.isArray(rec.sourceBlockIds) ? rec.sourceBlockIds.length : (Number(span.blocks) || 0)
    const msgs = Number(span.messages) || 0
    const chars = Number(span.chars) || 0
    const head = `[[FOLD:${rec.id}]] 蒸馏块（L1 即时层 · 多代蒸馏 tier-${tier}）`
    const meta = `合并 ${blocks} 个块 · 覆盖 ${from} ~ ${to} · 原 ${chars.toLocaleString()} 字 / ${msgs} 条消息`
    const topic = rec.topic ? `主题：${rec.topic}` : ''
    const by = rec.by === 'model'
      ? '摘要由模型搬家式合并（只压重复与过程，不重新抽象）'
      : '摘要为拼接式（当时没有可用模型）'
    const hint = `想看这一层合并前的 ${blocks} 个分块：decompress {id:"${rec.id}"}（按原位置放回）；`
      + `想要全部原文：decompress {id:"${rec.id}", mode:"file"}（递归取出所有后代原文写成一个文件，不占上下文）。`
    return [head, meta, topic, '', '摘要：', String(rec.summary || '（无）'), '', by, hint]
      .filter((x) => x !== null && x !== undefined)
      .join('\n')
  }

  const msgs = Number(span.messages) || (rec.originals?.length ?? 0)
  const chars = Number(span.chars) || 0
  const head = `[[FOLD:${rec.id}]] 折叠块（L1 即时层 · 原地折叠）`
  const meta = `覆盖 ${from} ~ ${to} · ${msgs} 条消息 · ${chars.toLocaleString()} 字`
  const topic = rec.topic ? `主题：${rec.topic}` : ''
  const by = rec.by === 'model' ? '摘要由模型生成' : '摘要为抽取式（当时没有可用模型）'
  const hint = `原文 ${chars.toLocaleString()} 字已逐字保存：要看全文调用 decompress {id:"${rec.id}"}，`
    + `只想拿文件用 decompress {id:"${rec.id}", mode:"file"}（不占上下文）。`
  return [head, meta, topic, '', '摘要：', String(rec.summary || '（无）'), '', by, hint]
    .filter((x) => x !== null && x !== undefined)
    .join('\n')
}

/** 解压正文（mode=inline 时替换折叠块的那一条消息） */
export function renderRestore(rec) {
  const span = rec.span || {}
  const lines = [
    `[[${RESTORE_TAG}:${rec.id}]] 折叠块 ${rec.id} 已解压`,
    `原折叠范围 ${stamp(span.from)} ~ ${stamp(span.to)} · ${Number(span.messages) || 0} 条消息 · ${Number(span.chars) || 0} 字`,
    '（下面按原有顺序列出被折叠的原文；role 是当时的说话人，seq 是原始事件序号）',
    '',
  ]
  for (const o of rec.originals || []) {
    const who = o.kind === 'user' ? 'user' : o.kind === 'model' ? 'assistant' : o.kind === 'tool' ? 'tool' : (o.kind || 'ctx')
    lines.push(`[seq ${o.seq} · ${who} · ${stamp(o.time)}]`)
    lines.push(String(o.text || ''))
    lines.push('')
  }
  return lines.join('\n')
}

/**
 * tier ≥ 2 的「解一层」正文：把这一块合并掉的那几个块**按原顺序**列出来。
 *
 * 注意这里故意不写 `[[FOLD:...]]` 标记：解压包是一条消息，里面塞多个块标记会让
 * 节点判定把它当成一个块（并只认第一个 id），后续计划器就会错乱。
 */
export function renderDistillRestore(rec, sources = []) {
  const span = rec.span || {}
  const lines = [
    `[[${RESTORE_TAG}:${rec.id}]] 蒸馏块 ${rec.id} 已解一层（tier-${Number(rec.tier) || 2} → ${sources.length} 个分块）`,
    `原合并范围 ${stamp(span.from)} ~ ${stamp(span.to)} · ${Number(span.blocks) || sources.length} 个块 · ${Number(span.chars) || 0} 字`,
    '（下面是这几个块当时的摘要，按原顺序；每块原文仍在本机 folds/blocks 下，可继续用 decompress 取）',
    '',
  ]
  for (const s of sources) {
    const sp = s.span || {}
    lines.push(`〔块 ${s.id} · tier-${Number(s.tier) || 1} · ${stamp(sp.from)} ~ ${stamp(sp.to)} · ${Number(sp.chars) || 0} 字〕`)
    if (s.topic) lines.push(`主题：${s.topic}`)
    lines.push(String(s.summary || '（无摘要）'))
    lines.push('')
  }
  return lines.join('\n')
}

/**
 * 递归取一块的**全部原文条目**（tier-2/3 会一路向下展开到 tier-1 的 originals）。
 * 找不到的源块会在 missing 里留痕，不静默丢。
 */
export function collectOriginals(rec, read, { depth = 0 } = {}) {
  const out = []
  const missing = []
  if (!rec) return { originals: out, missing }
  if (Array.isArray(rec.originals) && rec.originals.length) {
    for (const o of rec.originals) out.push({ ...o, blockId: rec.id, tier: Number(rec.tier) || 1 })
    return { originals: out, missing }
  }
  const ids = Array.isArray(rec.sourceBlockIds) ? rec.sourceBlockIds : []
  for (const sid of ids) {
    const sub = typeof read === 'function' ? read(sid) : null
    if (!sub) { missing.push(sid); continue }
    const r = collectOriginals(sub, read, { depth: depth + 1 })
    out.push(...r.originals)
    missing.push(...r.missing)
  }
  return { originals: out, missing }
}

/** 全量原文正文（mode=file 用；tier≥2 时是所有后代原文拼起来的，带来源块标注） */
export function renderRestoreDeep(rec, read) {
  const { originals, missing } = collectOriginals(rec, read)
  const span = rec.span || {}
  const tier = Number(rec.tier) || 1
  const lines = [
    `[[${RESTORE_TAG}:${rec.id}]] 折叠块 ${rec.id} 全部原文（tier-${tier}）`,
    `覆盖 ${stamp(span.from)} ~ ${stamp(span.to)} · 原文共 ${originals.length} 条`,
    missing.length ? `⚠ 有 ${missing.length} 个源块读不到：${missing.join(', ')}` : '',
    '',
  ].filter((x) => x !== '')
  let lastBlock = null
  for (const o of originals) {
    if (o.blockId !== lastBlock) {
      lines.push(`── 来自块 ${o.blockId}（tier-${o.tier || 1}）──`)
      lastBlock = o.blockId
    }
    const who = o.kind === 'user' ? 'user' : o.kind === 'model' ? 'assistant' : o.kind === 'tool' ? 'tool' : (o.kind || 'ctx')
    lines.push(`[seq ${o.seq} · ${who} · ${stamp(o.time)}]`)
    lines.push(String(o.text || ''))
    lines.push('')
  }
  return { body: lines.join('\n'), originals, missing }
}

// ============================================================
// 手动 compress 死螺旋刹车
// ============================================================

/**
 * 判断一次「手动 compress」是否还放行——纯函数，方便单测，不碰会话状态。
 *
 * 背景：compress 工具是 force:true，绕过所有触发/增速/填充门。模型一旦
 * 进入「反复调用 compress」的死螺旋，就会把工具自己的结果也折掉，任务
 * 永远推进不了。更要命的是失败循环：可折区太小导致每次 compress 都返回
 * 「too-small」，模型继续调，调用参数与失败结果又撑大上下文，永远出不来。
 * 所以这里按「每个真人轮次的 compress 调用次数」设预算——成功、失败都算，
 * 而不是只数成功折叠（只数成功挡不住失败螺旋，实测单会话刷了 1588 次）。
 *
 * @param {{calls?:number, folds?:number}} state  该会话本轮已用额度
 * @param {{manualMaxPerTurn?:number}} cfg        折叠配置
 * @returns {{ok:boolean, reason?:string, calls:number, folds:number, limit:number}}
 */
export function compressBrakeDecision(state = {}, cfg = {}) {
  const folds = Math.max(0, Number(state.folds) || 0)
  // 调用次数（含失败）为主；老 state 可能只有 folds，取两者较大者兼容。
  const calls = Math.max(folds, 0, Number(state.calls) || 0)
  const limit = Math.max(0, Number(cfg.manualMaxPerTurn) || 0)
  // 0（或未配）= 关闭刹车，保持旧行为。
  if (limit === 0) return { ok: true, calls, folds, limit }
  if (calls >= limit) return { ok: false, reason: 'budget-exhausted', calls, folds, limit }
  return { ok: true, calls, folds, limit }
}

/**
 * 剥掉模型误传给 compress 的 content 正文参数。
 *
 * 实测（session-37d75e99）：1596/1656 次调用把正文塞进 content（最长 8718 字、
 * 平均 3041 字），工具说明明明写了「不要塞」，模型仍照塞。这些正文既占调用体积、
 * 又成为下一段可折内容，直接喂大死螺旋。这里在入口统一丢弃并记录字数，
 * 让调用方据此给模型一句纠正反馈——正文绝不进摘要、不进 topicHint。
 *
 * @param {object} args
 * @returns {{args:object, droppedContent:boolean, droppedChars:number}}
 */
export function sanitizeCompressArgs(args = {}) {
  const clean = {}
  let droppedChars = 0
  let droppedContent = false
  for (const key of Object.keys(args || {})) {
    if (key === 'content') {
      const v = args[key]
      droppedChars += typeof v === 'string' ? v.length : JSON.stringify(v ?? '').length
      droppedContent = true
      continue
    }
    clean[key] = args[key]
  }
  return { args: clean, droppedContent, droppedChars }
}

// ============================================================
// 折叠 / 解压
// ============================================================

/**
 * 折一次：挑最旧的一段 → 摘要 → **先落盘** → 才替换表面。
 *
 * 顺序是安全边界：原文没写成功就绝不 replace（历史没了、磁盘上也没有 = 真失忆）。
 *
 * @param {object} o
 * @param {object} o.session       dsh 的 Session（要有 surface / eventAt / append）
 * @param {object} o.store         createFoldStore 的返回值
 * @param {object} [o.cfg]         折叠配置（见 settings.mjs 的「折叠」组）
 * @param {Function} [o.summarize] async (transcript, meta) => string|null 模型摘要
 * @param {Function} [o.log]       (kind, detail) => void
 * @param {string} [o.reason]      'auto' | 'manual' | 'tool'
 * @param {number} [o.keepRecentMsgs] 覆盖配置（模型可主动多留一点）
 * @param {boolean} [o.force]      不检查触发阈值（手动/工具调用都算 force）
 */
export async function foldSurface(o = {}) {
  const session = o.session
  const store = o.store
  const cfg = o.cfg || {}
  const log = typeof o.log === 'function' ? o.log : () => {}
  const summarize = typeof o.summarize === 'function' ? o.summarize : null
  const reason = String(o.reason || 'auto')
  const force = o.force === true

  if (!session || typeof session.append !== 'function') return { ok: false, reason: 'no-session' }
  if (!store) return { ok: false, reason: 'no-store' }
  if (cfg.enabled === false && !force) return { ok: false, reason: 'disabled' }

  const infos = collectNodes(session)
  if (!infos.length) return { ok: false, reason: PLAN_REASON.EMPTY }

  const surfaceChars = infos.reduce((n, x) => n + x.chars, 0)
  const gate = shouldFold({ surfaceChars, baselineChars: o.baselineChars ?? null, cfg })
  if (!force && !gate.ok) {
    return { ok: false, reason: gate.reason, surfaceChars, trigger: gate.trigger, gate }
  }

  const keepRecentMsgs = Math.max(0, Number(o.keepRecentMsgs ?? cfg.keepRecentMsgs ?? 24))
  // 「让折叠能成功」：手动/工具调用是 force，本就该折一段；但 minSpanChars 默认
  // 8000，实测部署后 535 次返回 too-small、只有 12 次真折成——模型拿不到成功反馈，
  // 只会反复重试把死螺旋刷得更深。所以 force 时把单块下限放宽到 forcedMinSpanChars，
  // 只要有一段合法可遮区就真折掉；自动折叠仍走完整 minSpanChars，免得块越造越多。
  const fullMin = Math.max(0, Number(cfg.minSpanChars ?? 2000))
  const minSpanChars = force
    ? Math.min(fullMin, Math.max(0, Number(cfg.forcedMinSpanChars ?? 200)))
    : fullMin
  const plan = planFold(infos, {
    keepRecentMsgs,
    minSpanChars,
    maxSpanChars: cfg.maxSpanChars,
    protectIntent: cfg.protectIntent !== false,
  })
  if (!plan.ok) return { ...plan, surfaceChars, trigger: gate.trigger, gate }

  const id = nextFoldId()
  // 去重只影响「进摘要的内容」，原文照样一条不漏落盘（可逆性不受影响）
  const cleaned = cfg.dedup === false
    ? { nodes: plan.nodes, dups: 0, dupChars: 0 }
    : dedupeNodes(plan.nodes)
  const dialect = cleaned.nodes.filter((x) => x.summarizable)

  // 原文：**每条都留**（含被遮蔽但不进摘要的系统快照），这是可逆的底
  const originals = plan.nodes.map((x) => ({
    seq: x.seq,
    type: x.type,
    kind: x.kind || x.type,
    role: x.role,
    time: (() => { try { return Number(session.eventAt(x.seq)?.time) || 0 } catch { return 0 } })(),
    summarized: !!x.summarizable,
    chars: x.chars,
    text: x.text,
  }))

  // 摘要
  let summary = ''
  let by = 'extractive'
  if (summarize && cfg.useModel !== false) {
    try {
      const out = await summarize(transcriptOf(cleaned.nodes, { dups: cleaned.dups }), {
        from: stamp(plan.nodes[0] && originals[0]?.time),
        to: stamp(originals[originals.length - 1]?.time),
        messages: originals.length,
        chars: plan.chars,
      })
      const text = String(out || '').trim()
      if (text) { summary = text; by = 'model' }
    } catch (e) {
      log('FOLD_MODEL_FAIL', String(e?.message ?? e))
    }
  }
  if (!summary) summary = extractiveSummary(cleaned.nodes, { budget: Number(cfg.summaryChars) || FOLD_SUMMARY_CHARS })
  if (!summary) return { ok: false, reason: 'no-summary' }

  const rec = {
    version: 1,
    id,
    sessionId: String(session.id || 'default'),
    tier: 1,
    generation: 'young',
    survivedCount: 0,
    sourceBlockIds: [],
    createdAt: now(),
    reason,
    by,
    topic: squeeze(
      String(cfg.topicHint || '').trim() || fallbackTopic(dialect),
      60,
    ),
    summary,
    span: {
      from: originals[0]?.time || 0,
      to: originals[originals.length - 1]?.time || 0,
      messages: originals.length,
      summarized: dialect.length,
      shadowed: originals.filter((x) => !x.summarized).length,
      dups: cleaned.dups,
      dupChars: cleaned.dupChars,
      chars: plan.chars,
      startSeq: plan.startSeq,
      endSeq: plan.endSeq,
    },
    originals,
    blockSeq: null,
    active: true,
  }

  // ① 先落盘
  try { store.save(rec) } catch (e) {
    log('FOLD_SAVE_FAIL', String(e?.message ?? e))
    return { ok: false, reason: 'save-failed', error: String(e?.message ?? e) }
  }
  store.ledger({ kind: 'fold', id, sessionId: rec.sessionId, chars: rec.span.chars, messages: rec.span.messages, by })

  // ② 再替换表面：折叠块落在被折那段的位置上（顺序不变 = 前缀缓存不断）
  let ev = null
  try {
    ev = session.append('user/message', {
      role: 'user',
      id: `fold-${id}`,
      content: [{ type: 'text', text: renderFoldBlock(rec) }],
      source: { kind: 'fold', foldId: id },
    }, {
      surfaceOp: { op: 'replace', startSeq: plan.startSeq, endSeq: plan.endSeq },
      sourceEventSeqs: plan.nodes.map((x) => x.seq),
    })
  } catch (e) {
    log('FOLD_REPLACE_FAIL', String(e?.message ?? e))
    try { store.patch(id, { active: false, error: String(e?.message ?? e) }) } catch { /* 留个记号 */ }
    return { ok: false, reason: 'replace-failed', error: String(e?.message ?? e), id }
  }

  try { store.patch(id, { blockSeq: Number(ev?.seq) }) } catch { /* 无 blockSeq 也能按 id 解压 */ }
  log('FOLD_OK', `id=${id} reason=${reason} shadowed=${rec.span.messages} summarized=${rec.span.summarized}`
    + ` dups=${rec.span.dups || 0} chars=${rec.span.chars} by=${by}`)
  return {
    ok: true, id, block: renderFoldBlock(rec), by, tier: 1,
    span: rec.span, topic: rec.topic,
    surfaceChars, surfaceCharsAfter: surfaceChars - rec.span.chars + renderFoldBlock(rec).length,
    gate,
  }
}

/**
 * 多代蒸馏：把队首连续的几个折叠块合成一个更高的块（tier-2 / tier-3）。
 *
 * 步骤与 foldSurface 完全相同（先落盘 → 才替换表面 → 源块标记被吞），
 * 区别只有输入：这里读的是**块摘要**，不是消息原文。
 *
 * 为什么「源块停用」而不是删除：谱系要留着。decompress 这一块能把它们原样放回，
 * 它们各自的 originals 也还完整，所以可逆性只多一层、没有丢失。
 *
 * @param {object} o
 * @param {object} o.session
 * @param {object} o.store
 * @param {object} [o.cfg]
 * @param {Function} [o.summarize] async (transcript, meta) => string|null  蒸馏摘要（llm.distillSummary）
 * @param {Function} [o.log]
 * @param {string} [o.reason]
 * @param {boolean} [o.force] 不检查体量预算
 */
export async function distillBlocks(o = {}) {
  const session = o.session
  const store = o.store
  const cfg = o.cfg || {}
  const log = typeof o.log === 'function' ? o.log : () => {}
  const reason = String(o.reason || 'auto')
  const force = o.force === true
  if (!session || typeof session.append !== 'function') return { ok: false, reason: 'no-session' }
  if (!store) return { ok: false, reason: 'no-store' }
  if (cfg.enabled === false && !force) return { ok: false, reason: 'disabled' }

  const infos = collectNodes(session)
  const plan = planDistill(infos, {
    read: (bid) => store.read(bid),
    blockBudgetChars: force ? 0 : cfg.blockBudgetChars,
    minBlocks: force ? 2 : cfg.minBlocksPerMerge,
    maxBlocks: cfg.maxBlocksPerMerge,
    maxTier: cfg.maxTier,
  })
  if (!plan.ok) return { ...plan }

  const items = plan.items
  const sources = items.map((x) => x.rec)
  // 送审的不是原文，是这些块的摘要：体量小、几乎是纯缓存读，所以这一步很便宜
  const transcript = sources.map((r) => {
    const t = String(r.summary || '').replace(/\s+/g, ' ').trim()
    return `[块 ${r.id} · tier-${Number(r.tier) || 1}${r.topic ? ` · ${r.topic}` : ''}] ${t}`
  }).join('\n')

  let summary = ''
  let by = 'extractive'
  const summarize = typeof o.summarize === 'function' ? o.summarize : null
  if (summarize && cfg.useModel !== false) {
    try {
      const out = await summarize(transcript, {
        from: stamp(plan.from), to: stamp(plan.to),
        blocks: sources.length, tier: plan.tier, chars: plan.chars, distill: true,
      })
      const text = String(out || '').trim()
      if (text) { summary = text; by = 'model' }
    } catch (e) {
      log('FOLD_DISTILL_MODEL_FAIL', String(e?.message ?? e))
    }
  }
  if (!summary) summary = extractiveDistill(sources, { budget: Number(cfg.summaryChars) || FOLD_SUMMARY_CHARS })
  if (!summary) return { ok: false, reason: 'no-summary' }

  const id = nextFoldId()
  const flatDups = sources.reduce((n, r) => n + (Number(r.span?.dups) || 0), 0)
  const rec = {
    version: 1,
    id,
    sessionId: String(session.id || sources[0]?.sessionId || 'default'),
    tier: plan.tier,
    generation: plan.tier >= 3 ? 'old' : 'young',
    survivedCount: 0,
    sourceBlockIds: sources.map((r) => r.id),
    sourceTiers: sources.map((r) => Number(r.tier) || 1),
    createdAt: now(),
    reason,
    by,
    topic: squeeze(
      String(cfg.topicHint || '').trim()
        || (sources.map((r) => r.topic).filter(Boolean).join(' / ') || '多块合并'),
      60,
    ),
    summary,
    span: {
      from: plan.from,
      to: plan.to,
      blocks: sources.length,
      messages: sources.reduce((n, r) => n + (Number(r.span?.messages) || 0), 0),
      chars: plan.chars,
      dups: flatDups,
      startSeq: plan.startSeq,
      endSeq: plan.endSeq,
    },
    originals: [],      // 这一层没有直接原文：原文在它下面的块里
    blockSeq: null,
    active: true,
  }

  // ① 先落盘
  try { store.save(rec) } catch (e) {
    log('FOLD_SAVE_FAIL', String(e?.message ?? e))
    return { ok: false, reason: 'save-failed', error: String(e?.message ?? e) }
  }

  // ② 替换表面：新块落在第一个源块的位置，这段块之前逐字不变
  let ev = null
  try {
    ev = session.append('user/message', {
      role: 'user',
      id: `fold-${id}`,
      content: [{ type: 'text', text: renderFoldBlock(rec) }],
      source: { kind: 'fold', foldId: id, tier: rec.tier },
    }, {
      surfaceOp: { op: 'replace', startSeq: plan.startSeq, endSeq: plan.endSeq },
      sourceEventSeqs: items.map((x) => x.info.seq),
    })
  } catch (e) {
    log('FOLD_REPLACE_FAIL', String(e?.message ?? e))
    try { store.patch(id, { active: false, error: String(e?.message ?? e) }) } catch { /* 记号 */ }
    return { ok: false, reason: 'replace-failed', error: String(e?.message ?? e), id }
  }

  try { store.patch(id, { blockSeq: Number(ev?.seq) }) } catch { /* 无 blockSeq 也能按 id 解压 */ }
  // ③ 源块停用 + 记血统（不删除：decompress 这一块就能把它们放回来）
  for (const r of sources) {
    try {
      store.patch(r.id, {
        active: false,
        mergedInto: id,
        mergedAt: now(),
        mergedSeq: Number(ev?.seq),
        survivedCount: (Number(r.survivedCount) || 0) + 1,
      })
    } catch { /* 单块标不上不影响主流程 */ }
  }
  store.ledger({
    kind: 'distill', id, tier: rec.tier, sessionId: rec.sessionId,
    sources: rec.sourceBlockIds, chars: plan.chars, by,
  })
  log('FOLD_DISTILL', `id=${id} tier=${rec.tier} sources=${sources.length}`
    + ` chars=${plan.chars} by=${by} reason=${reason}`)
  return {
    ok: true, id, tier: rec.tier, by, topic: rec.topic,
    block: renderFoldBlock(rec), span: rec.span,
    sources: rec.sourceBlockIds, chars: plan.chars,
    blockChars: renderFoldBlock(rec).length,
  }
}

/**
 * 解压一块。
 *
 * @param {object} o
 * @param {object} o.session
 * @param {object} o.store
 * @param {string} o.id
 * @param {'inline'|'file'} [o.mode='inline']  inline = 原文回到上下文（替换折叠块那一条）；file = 只写文件
 * @param {number} [o.maxInlineChars=20000]    inline 超过这么多字就自动改走 file（别拿解压把上下文撑爆）
 */
export function decompress(o = {}) {
  const { session, store } = o
  const log = typeof o.log === 'function' ? o.log : () => {}
  const id = String(o.id || '').trim()
  const mode = o.mode === 'file' ? 'file' : 'inline'
  const maxInlineChars = Math.max(1000, Number(o.maxInlineChars ?? 20000))
  if (!store) return { ok: false, reason: 'no-store' }
  if (!id) return { ok: false, reason: 'no-id' }
  const rec = store.read(id)
  if (!rec) return { ok: false, reason: 'not-found', id }

  const tier = Math.max(1, Number(rec.tier) || 1)
  const read = (bid) => store.read(bid)
  // 「全部原文」：tier-1 就是自己的 originals；tier≥2 递归展开所有后代块。
  // 这是「解压到文件」的强形态：KV 前缀一点不动，同时拿到全部保真度。
  const deep = () => (tier >= 2 ? renderRestoreDeep(rec, read) : { body: renderRestore(rec), originals: rec.originals || [] })

  if (mode === 'file') {
    const { body, originals } = deep()
    const p = store.writeFileOf(id, `${body}\n`)
    if (!p) return { ok: false, reason: 'file-write-failed', id }
    try { store.patch(id, { lastFileAt: now(), lastFile: p }) } catch { /* 记不上也无妨 */ }
    store.ledger({ kind: 'decompress-file', id, sessionId: rec.sessionId, path: p, tier })
    log('FOLD_DECOMPRESS', `id=${id} mode=file tier=${tier} chars=${body.length} originals=${originals.length}`)
    return { ok: true, id, mode: 'file', tier, path: p, chars: body.length, messages: originals.length }
  }

  // inline：tier-1 放回原文；tier≥2 放回「这一层合并掉的那几个块的摘要」（解一层）
  const sources = tier >= 2
    ? (rec.sourceBlockIds || []).map((sid) => store.read(sid)).filter(Boolean)
    : []
  const body = tier >= 2 ? renderDistillRestore(rec, sources) : renderRestore(rec)

  if (body.length > maxInlineChars) {
    const { body: fileBody, originals } = deep()
    const p = store.writeFileOf(id, `${fileBody}\n`)
    store.ledger({ kind: 'decompress-file', id, sessionId: rec.sessionId, path: p, auto: 'too-large', tier })
    log('FOLD_DECOMPRESS', `id=${id} mode=file(auto) tier=${tier} chars=${fileBody.length} limit=${maxInlineChars}`)
    return {
      ok: true, id, mode: 'file', auto: true, tier, path: p, chars: fileBody.length,
      reason: 'too-large', limit: maxInlineChars, messages: originals.length,
    }
  }

  if (!session || typeof session.append !== 'function') return { ok: false, reason: 'no-session', id }
  const nodes = (() => { try { return [...(session.surface?.nodes || [])] } catch { return [] } })()
  const blockSeq = Number(rec.blockSeq)
  const inSurface = Number.isFinite(blockSeq) && nodes.includes(blockSeq)
  if (!inSurface) {
    // 块已经被后续压缩/记忆接管移走了：内容还在磁盘上，只能按文件恢复
    const { body: fileBody, originals } = deep()
    const p = store.writeFileOf(id, `${fileBody}\n`)
    store.ledger({ kind: 'decompress-file', id, sessionId: rec.sessionId, path: p, auto: 'detached', tier })
    log('FOLD_DECOMPRESS', `id=${id} mode=file(detached) tier=${tier} blockSeq=${blockSeq}`)
    return {
      ok: true, id, mode: 'file', auto: true, tier, path: p, chars: fileBody.length,
      reason: 'detached', messages: originals.length,
      note: '这一块已经被后续压缩或记忆接管移出上下文了，原文仍在磁盘上，只能按文件恢复。',
    }
  }

  try {
    const ev = session.append('user/message', {
      role: 'user',
      id: `unfold-${id}-${Date.now().toString(36)}`,
      content: [{ type: 'text', text: body }],
      source: { kind: 'fold-restore', foldId: id, tier },
    }, {
      surfaceOp: { op: 'replace', startSeq: blockSeq, endSeq: blockSeq },
      sourceEventSeqs: [blockSeq],
    })
    try {
      store.patch(id, { active: false, decompressedAt: now(), decompressMode: 'inline', restoredSeq: Number(ev?.seq) })
    } catch { /* 记不上也能用 */ }
    // tier≥2：把这一层的源块重新标成「在用」（它们的块体已随解压包放回上下文）
    if (tier >= 2) {
      for (const s of sources) {
        try {
          store.patch(s.id, { active: true, mergedInto: null, restoredIn: Number(ev?.seq), restoredAt: now() })
        } catch { /* 单块标不上不影响 */ }
      }
    }
    store.ledger({ kind: 'decompress-inline', id, sessionId: rec.sessionId, chars: body.length, tier, sources: tier >= 2 ? sources.length : 0 })
    log('FOLD_DECOMPRESS', `id=${id} mode=inline tier=${tier} chars=${body.length}`)
    return {
      ok: true, id, mode: 'inline', tier, chars: body.length,
      messages: tier >= 2 ? sources.length : (rec.originals?.length || 0),
      ...(tier >= 2 ? { sources: sources.map((s) => s.id), note: '已解一层：这几个块的摘要按原位置放回上下文，各自原文仍可 decompress（id）取回。' } : {}),
    }
  } catch (e) {
    log('FOLD_DECOMPRESS_FAIL', `id=${id} ${e?.message ?? e}`)
    return { ok: false, reason: 'replace-failed', id, error: String(e?.message ?? e) }
  }
}

/** 折叠库的一句话概况（状态页 / 指令 / 工具都用它） */
export function foldSummaryLine(store, sessionId = null) {
  const s = store.stats()
  const rows = store.list({ sessionId, limit: 500 })
  const active = rows.filter((x) => x.active !== false)
  const foldedChars = rows.reduce((n, x) => n + (Number(x.span?.chars) || 0), 0)
  // 多代折叠的账：每层各几块、常驻摘要一共占多少字（这是「块有没有失控」的唯一直接证据）
  const byTier = {}
  let residentChars = 0
  let dups = 0
  for (const r of active) {
    const t = Math.max(1, Number(r.tier) || 1)
    byTier[t] = (byTier[t] || 0) + 1
    residentChars += renderFoldBlock(r).length
    dups += Number(r.span?.dups) || 0
  }
  const deepest = active.reduce((m, r) => Math.max(m, Math.max(1, Number(r.tier) || 1)), 1)
  return {
    ...s,
    sessionBlocks: rows.length,
    sessionActive: active.length,
    sessionFoldedChars: foldedChars,
    byTier,
    deepestTier: deepest,
    residentChars,
    dups,
  }
}
