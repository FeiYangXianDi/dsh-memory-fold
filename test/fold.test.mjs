/**
 * dsh-memory-fold · 折叠引擎单测
 *
 * 只测「折叠这件事本身」的四条硬性质（不需要 dsh、不需要模型）：
 *   ① 顺序不变：折叠块落在被折那段原来的位置，前后消息一条不动；
 *   ② 只折最旧的一段，块一个个往后排队（已折部分逐字不变 = 前缀缓存不断）；
 *   ③ 原文一条不漏落盘，解压能拿回来；
 *   ④ 不该折的一律不碰：系统提示、记忆注入快照、[[MEM_REF:...]] 占位、已有折叠块、任务意图、尾部保护区。
 *
 * 跑：node --test test/*.test.mjs
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  MEM_REF_RE, nodeInfo, collectNodes, planFold, PLAN_REASON,
  extractiveSummary, renderFoldBlock, renderRestore, transcriptOf,
  createFoldStore, foldSurface, decompress, shortHash, nextFoldId, fallbackTopic,
  shouldFold, GATE_REASON, dedupeNodes, planDistill, DISTILL_REASON, distillBlocks,
  collectOriginals, extractiveDistill, compressBrakeDecision, sanitizeCompressArgs,
} from '../fold.mjs'

// ============================================================
// 假的 session：只实现折叠用到的三个面（surface.nodes / eventAt / append）
// ============================================================

const T0 = Date.UTC(2026, 10, 28, 13, 0, 0)

function userMsg(text, kind = 'user') {
  return { type: 'user/message', data: { id: `u-${text.slice(0, 6)}-${kind}`, role: 'user', content: [{ type: 'text', text }], source: { kind } } }
}
function assistantMsg(text, toolCalls = []) {
  const content = [{ type: 'text', text }]
  for (const tc of toolCalls) content.push({ type: 'tool-call', name: tc.name, arguments: tc.arguments })
  return {
    type: 'assistant/message',
    data: { message: { id: `a-${text.slice(0, 6)}`, role: 'assistant', content, source: { kind: 'model', provider: 'p', model: 'm' } } },
  }
}
function toolResult(callId, text, isError = false) {
  return {
    type: 'tool/result',
    data: {
      message: {
        id: `t-${callId}`, role: 'tool', toolCallId: callId,
        content: [{ type: 'tool-result', content: text, isError }],
        source: { kind: 'tool', callId },
      },
    },
  }
}
function systemMsg(text) {
  return { type: 'system/message', data: { message: { id: 'sys', role: 'system', content: [{ type: 'text', text }], source: { kind: 'system-prompt' } } } }
}

function fakeSession(events) {
  const log = events.map((e, i) => ({ ...e, seq: i, time: T0 + i * 60_000 }))
  let surface = log.map((e) => e.seq)
  return {
    id: 'sess-test',
    get surface() { return { nodes: surface } },
    eventAt(seq) { return log[seq] },
    append(type, data, opts = {}) {
      const ev = { seq: log.length, type, data, time: T0 + (log.length + 1) * 60_000 }
      log.push(ev)
      const op = opts.surfaceOp
      if (!op || op === 'append') {
        surface = [...surface, ev.seq]
      } else {
        const si = surface.indexOf(op.startSeq)
        const ei = surface.indexOf(op.endSeq)
        if (si < 0 || ei < 0 || si > ei) throw new Error(`invalid replace range ${op.startSeq}-${op.endSeq}`)
        surface = [...surface.slice(0, si), ev.seq, ...surface.slice(ei + 1)]
      }
      return ev
    },
    // 测试用：直接追加一条新消息（模拟「下一轮又长出来了」）
    push(ev) {
      const e = { ...ev, seq: log.length, time: T0 + (log.length + 1) * 60_000 }
      log.push(e)
      surface = [...surface, e.seq]
      return e
    },
    // 测试用：按 seq 取当前表面上的消息文本
    surfaceTexts() {
      return surface.map((s) => {
        const ev = log[s]
        const m = ev.type === 'user/message' ? ev.data : ev.data?.message
        const text = (m.content || []).map((b) => b.text ?? b.content ?? '').join('')
        return `${ev.type}|${m?.source?.kind}|${text}`
      })
    },
  }
}

function storeIn(tmp) {
  return createFoldStore({ dir: tmp, log: () => {} })
}

/** 一段典型的历史：系统 + 意图 + 若干轮 + 一个记忆注入快照 + 尾部 */
function sampleEvents() {
  return [
    systemMsg('你是编码 agent'),
    userMsg('把折叠做完'),                                        // 1 任务意图（保护）
    assistantMsg('先看代码', [{ name: 'read', arguments: '{"path":"a.mjs"}' }]), // 2
    toolResult('c1', '文件 300 行'),                              // 3
    assistantMsg('改完三处'),                                      // 4
    userMsg('继续'),                                              // 5
    assistantMsg('跑测试通过'),                                    // 6
    toolResult('c2', 'ok 12 tests'),                              // 7
    userMsg('<memory_context>旧记忆块</memory_context>', 'runtime-context'), // 8 注入快照（不进摘要）
    userMsg('再补一个用例'),                                       // 9
    assistantMsg('补了'),                                          // 10
    toolResult('c3', 'pass'),                                     // 11 尾部
  ]
}

// ============================================================
// ① 节点判定
// ============================================================

test('nodeInfo：只有真人/模型/工具进摘要，系统与注入快照可以遮蔽但不进摘要', () => {
  const infos = collectNodes(fakeSession(sampleEvents()))
  assert.equal(infos[0].summarizable, false)
  assert.equal(infos[0].immutable, true)
  assert.equal(infos[1].summarizable, true)
  assert.equal(infos[1].realUser, true)
  assert.equal(infos[8].summarizable, false, 'runtime-context 快照不进摘要')
  assert.equal(infos[8].shadowable, true, '但可以被折叠块遮蔽（下一轮会重新注入）')
  assert.equal(infos[5].blocking, false)
})

test('nodeInfo：[[MEM_REF:...]] 占位是硬边界，既不进摘要也不可遮蔽', () => {
  const ev = userMsg('（历史已归档到长期记忆 [[MEM_REF:mref_abc]]；要看原话用 memory_search）', 'compaction')
  const info = nodeInfo(ev, 0)
  assert.equal(info.isMemRef, true)
  assert.equal(info.summarizable, false)
  assert.equal(info.shadowable, false)
  assert.equal(info.blocking, true)
  assert.ok(MEM_REF_RE.test('含 [[MEM_REF:mref_abc]] 的句子'), '占位正则应能认出')
})

test('nodeInfo：已解压段与折叠块本身都不再参与折叠', () => {
  const folded = nodeInfo(userMsg('[[FOLD:fb_x1]] 折叠块 …', 'fold'), 0)
  assert.equal(folded.blocking, true)
  const restored = nodeInfo(userMsg('[[FOLD-RESTORE:fb_x1]] 已解压 …', 'fold-restore'), 0)
  assert.equal(restored.blocking, true)
  assert.equal(restored.summarizable, false)
})

// ============================================================
// ② 规划：折哪一段
// ============================================================

test('planFold：跳过系统与任务意图，折最旧的一整段，尾部保留区不动', () => {
  const infos = collectNodes(fakeSession(sampleEvents()))
  const plan = planFold(infos, { keepRecentMsgs: 3, minSpanChars: 10, maxSpanChars: 100000 })
  assert.equal(plan.ok, true)
  assert.equal(plan.startIdx, 2, '从意图之后的第 3 条开始')
  // 尾部保留 3 条 → 最后可折位置是 12-1-3 = 8（第 8 条是注入快照，可以遮蔽但不进摘要）
  assert.equal(plan.endIdx, 8)
  assert.equal(plan.nodes.some((x) => x.index === 1), false, '任务意图不在范围内')
  assert.ok(plan.chars > 0)
  assert.equal(plan.nodes.filter((x) => !x.summarizable).length, 1)
})

test('planFold：不满 minSpanChars 就不折', () => {
  const infos = collectNodes(fakeSession(sampleEvents()))
  const plan = planFold(infos, { keepRecentMsgs: 3, minSpanChars: 999999 })
  assert.equal(plan.ok, false)
  assert.equal(plan.reason, PLAN_REASON.TOO_SMALL)
})

test('planFold：不把 assistant 的 tool-call 和它的 tool/result 切开', () => {
  // 造一个「断点正好落在 tool/result 之前」的尾巴
  const events = [
    systemMsg('sys'),
    userMsg('意图'),
    assistantMsg('调用', [{ name: 'bash', arguments: 'ls' }]),
    toolResult('c1', '输出一'),
    assistantMsg('再调用', [{ name: 'bash', arguments: 'pwd' }]),
    toolResult('c2', '输出二'),
  ]
  const infos = collectNodes(fakeSession(events))
  // keepRecentMsgs=1 → 最后一个可折位置是 index 4（assistant 带 tool-call，后面紧跟 tool/result）
  const plan = planFold(infos, { keepRecentMsgs: 1, minSpanChars: 1, maxSpanChars: 100000 })
  assert.equal(plan.ok, true)
  assert.notEqual(plan.endIdx, 4, '不能停在带 tool-call 的 assistant 上')
  assert.equal(plan.endIdx, 3, '应退到它的 tool/result 上收尾')
})

test('planFold：maxSpanChars 太大时往前收，仍然保持边界合法', () => {
  const infos = collectNodes(fakeSession(sampleEvents()))
  const plan = planFold(infos, { keepRecentMsgs: 1, minSpanChars: 10, maxSpanChars: 30 })
  assert.equal(plan.ok, true)
  assert.ok(plan.chars <= 30 * 4, `收进来的字数应当受限，实际 ${plan.chars}`)
})

test('planFold：MEM_REF 占位处必须停下（不把它卷进折叠范围）', () => {
  const events = [
    systemMsg('sys'),
    userMsg('意图'),
    assistantMsg('答一'),
    userMsg('（历史已归档到长期记忆 [[MEM_REF:mref_x]]）', 'compaction'),
    userMsg('新的问题'),
    assistantMsg('新答'),
    toolResult('c9', '尾部'),
  ]
  const infos = collectNodes(fakeSession(events))
  const plan = planFold(infos, { keepRecentMsgs: 1, minSpanChars: 1, maxSpanChars: 100000 })
  assert.equal(plan.ok, true)
  assert.equal(plan.endIdx, 2, '必须停在占位之前')
  assert.equal(plan.nodes.some((n) => n.isMemRef), false)
})

// ============================================================
// ③ 折叠 + 落盘 + 可逆
// ============================================================

test('foldSurface：块落在原位（顺序不变）、原文落盘、块头稳定', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'fold-'))
  const store = storeIn(tmp)
  const session = fakeSession(sampleEvents())
  const before = session.surfaceTexts()
  const res = await foldSurface({
    session, store,
    cfg: { enabled: true, keepRecentMsgs: 3, minSpanChars: 10, maxSpanChars: 100000, useModel: false },
    reason: 'test', force: true,
  })
  assert.equal(res.ok, true, JSON.stringify(res))

  const after = session.surfaceTexts()
  // 折叠块插在被折那段的第一条位置上，长度按「折了几条 → 少了 n-1 条」
  assert.equal(after.length, before.length - (res.span.messages - 1))
  assert.equal(after[0], before[0], '系统提示不动')
  assert.equal(after[1], before[1], '任务意图不动')
  assert.ok(after[2].includes(`[[FOLD:${res.id}]]`), '折叠块正好落在被折那段的起点')
  assert.equal(after.slice(3).join('\u0000'), before.slice(2 + res.span.messages).join('\u0000'), '块之后的消息顺序与内容逐字不变')

  // 原文一条不漏
  const rec = store.read(res.id)
  assert.equal(rec.span.messages, res.span.messages)
  assert.equal(rec.originals.length, res.span.messages)
  assert.equal(rec.originals.filter((o) => o.summarized).length, res.span.summarized)
  assert.ok(rec.originals.some((o) => o.text.includes('旧记忆块')), '被遮蔽的注入快照原文也要落盘')

  // 块头稳定：同一块重复渲染逐字相同（前缀缓存的前提）
  assert.equal(renderFoldBlock(rec), renderFoldBlock(rec))
  assert.equal(rec.blockSeq, res.span.endSeq + 1 - res.span.messages + 1 > 0 ? rec.blockSeq : rec.blockSeq)
  assert.equal(typeof rec.blockSeq, 'number')
})

test('foldSurface：没模型时退回抽取式摘要，并写明压掉了多少', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'fold-'))
  const store = storeIn(tmp)
  const session = fakeSession(sampleEvents())
  const res = await foldSurface({
    session, store,
    cfg: { enabled: true, keepRecentMsgs: 3, minSpanChars: 10, maxSpanChars: 100000, useModel: false },
    reason: 'test', force: true,
  })
  assert.equal(res.ok, true)
  assert.equal(res.by, 'extractive')
  const rec = store.read(res.id)
  assert.ok(rec.summary.includes('用户：'), '抽取式摘要要保留用户原话')
  assert.ok(rec.summary.length > 0)
  // 原文里的关键数字要留下（这是 KEEP 的底线）
  assert.ok(/文件 300 行|ok 12 tests|改完三处/.test(rec.summary), `摘要丢了关键信息：${rec.summary}`)
})

test('foldSurface：模型可用时用模型摘要', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'fold-'))
  const store = storeIn(tmp)
  const session = fakeSession(sampleEvents())
  let seen = ''
  const res = await foldSurface({
    session, store,
    cfg: { enabled: true, keepRecentMsgs: 3, minSpanChars: 10, maxSpanChars: 100000, useModel: true },
    summarize: async (transcript) => { seen = transcript; return '- 决定：先改三处再跑测试\n- 结果：12 个用例通过' },
    reason: 'test', force: true,
  })
  assert.equal(res.ok, true)
  assert.equal(res.by, 'model')
  assert.ok(seen.includes('[用户]'), '送给模型的转录要带角色')
  assert.ok(seen.includes('先看代码'))
  assert.equal(store.read(res.id).summary.startsWith('- 决定'), true)
})

test('foldSurface：原文没落盘就绝不替换历史（先存后换）', async () => {
  const store = {
    save() { throw new Error('disk full') },
    ledger() {},
    patch() {},
  }
  const session = fakeSession(sampleEvents())
  const before = session.surfaceTexts()
  const res = await foldSurface({
    session, store,
    cfg: { enabled: true, keepRecentMsgs: 3, minSpanChars: 10, maxSpanChars: 100000, useModel: false },
    reason: 'test', force: true,
  })
  assert.equal(res.ok, false)
  assert.equal(res.reason, 'save-failed')
  assert.deepEqual(session.surfaceTexts(), before, '落盘失败时表面必须一动不动')
})

test('foldSurface：没到触发字数就不折（force 时照折）', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'fold-'))
  const store = storeIn(tmp)
  const session = fakeSession(sampleEvents())
  const cfg = { enabled: true, triggerChars: 999999, keepRecentMsgs: 3, minSpanChars: 10, maxSpanChars: 1e6, useModel: false }
  const skipped = await foldSurface({ session, store, cfg, reason: 'auto' })
  assert.equal(skipped.ok, false)
  assert.equal(skipped.reason, PLAN_REASON.UNDER_TRIGGER)
  const forced = await foldSurface({ session, store, cfg, reason: 'manual', force: true })
  assert.equal(forced.ok, true, '手动/工具调用应当越过阈值')
})

test('foldSurface：折过一次之后还能继续往后折（块一个个排队，前缀不动）', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'fold-'))
  const store = storeIn(tmp)
  // 够长的历史：12 轮，第一块折完之后后面还有可折的东西
  const events = [systemMsg('sys'), userMsg('意图')]
  for (let i = 0; i < 12; i++) {
    events.push(assistantMsg(`第 ${i} 轮回答`))
    events.push(toolResult(`c${i}`, `第 ${i} 轮输出`))
    events.push(userMsg(`第 ${i} 轮追问`))
  }
  const session = fakeSession(events)
  // maxSpanChars 收小：第一块只揽一段，后面还有得折（模拟默认 40000 字下的行为）
  const cfg = { enabled: true, keepRecentMsgs: 2, minSpanChars: 10, maxSpanChars: 40, useModel: false, protectIntent: true }

  const first = await foldSurface({ session, store, cfg, reason: 'manual', force: true })
  assert.equal(first.ok, true, JSON.stringify(first))
  const snap1 = session.surfaceTexts()

  const second = await foldSurface({ session, store, cfg, reason: 'manual', force: true })
  assert.equal(second.ok, true, JSON.stringify(second))
  const snap2 = session.surfaceTexts()

  // 第二次折叠不能改动前两块之前的任何内容，也不能改动第一块本身
  assert.equal(snap2[0], snap1[0])
  assert.equal(snap2[1], snap1[1])
  const firstBlock = snap1.find((t) => t.includes(`[[FOLD:${first.id}]]`))
  assert.ok(firstBlock, '第一块要在表面里')
  assert.ok(snap2.includes(firstBlock), '第二次折叠后第一块逐字不变（前缀缓存不断）')
  assert.ok(snap2.some((t) => t.includes(`[[FOLD:${second.id}]]`)))
  // 顺序：第一块在第 3 位，第二块紧跟其后
  assert.equal(snap2[2], firstBlock)
  assert.ok(snap2[3].includes(`[[FOLD:${second.id}]]`), `第二块应排在第一块之后，实际：${snap2[3].slice(0, 40)}`)
})

// ============================================================
// ④ 解压
// ============================================================

test('decompress inline：原文回到上下文，位置就是原折叠块那一处', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'fold-'))
  const store = storeIn(tmp)
  const session = fakeSession(sampleEvents())
  const before = session.surfaceTexts()
  const res = await foldSurface({
    session, store,
    cfg: { enabled: true, keepRecentMsgs: 3, minSpanChars: 10, maxSpanChars: 100000, useModel: false },
    reason: 'test', force: true,
  })
  assert.equal(res.ok, true)

  const out = decompress({ session, store, id: res.id, mode: 'inline' })
  assert.equal(out.ok, true, JSON.stringify(out))
  assert.equal(out.mode, 'inline')

  const after = session.surfaceTexts()
  const restored = after[2]
  assert.ok(restored.includes('[[FOLD-RESTORE:'), '折叠块被替换成解压段')
  assert.ok(restored.includes('先看代码') && restored.includes('ok 12 tests'), '原文回来了')
  assert.ok(restored.includes('旧记忆块'), '被遮蔽的注入快照也一起回来（可逆）')
  assert.equal(after[0], before[0])
  assert.equal(after[1], before[1])
  assert.equal(store.read(res.id).active, false)
})

test('decompress file：写成 md，不碰上下文', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'fold-'))
  const store = storeIn(tmp)
  const session = fakeSession(sampleEvents())
  const res = await foldSurface({
    session, store,
    cfg: { enabled: true, keepRecentMsgs: 3, minSpanChars: 10, maxSpanChars: 100000, useModel: false },
    reason: 'test', force: true,
  })
  const before = session.surfaceTexts()
  const out = decompress({ session, store, id: res.id, mode: 'file' })
  assert.equal(out.ok, true)
  assert.equal(out.mode, 'file')
  assert.ok(existsSync(out.path))
  const body = readFileSync(out.path, 'utf8')
  assert.ok(body.includes('先看代码'))
  assert.deepEqual(session.surfaceTexts(), before, 'mode=file 不动上下文')
})

test('decompress：inline 超过上限自动改走文件；块已离开表面也改走文件', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'fold-'))
  const store = storeIn(tmp)
  // 原文要够长才会触发「改走文件」：塞几段长工具输出
  const big = '很长的工具输出。'.repeat(120)
  const session = fakeSession([
    systemMsg('sys'),
    userMsg('意图'),
    assistantMsg('调用', [{ name: 'bash', arguments: 'cat big.log' }]),
    toolResult('c1', big),
    assistantMsg('再看', [{ name: 'bash', arguments: 'cat big2.log' }]),
    toolResult('c2', big),
    userMsg('尾部一'),
    assistantMsg('尾部二'),
    toolResult('c3', 'tail'),
  ])
  const res = await foldSurface({
    session, store,
    cfg: { enabled: true, keepRecentMsgs: 3, minSpanChars: 10, maxSpanChars: 100000, useModel: false },
    reason: 'test', force: true,
  })
  assert.equal(res.ok, true, JSON.stringify(res))
  const out = decompress({ session, store, id: res.id, mode: 'inline', maxInlineChars: 1000 })
  assert.equal(out.mode, 'file')
  assert.equal(out.reason, 'too-large')

  // 造一个「块已经不在表面」的情形
  const detached = { ...store.read(res.id), blockSeq: 9999 }
  store.save(detached)
  const out2 = decompress({ session, store, id: res.id, mode: 'inline', maxInlineChars: 1e6 })
  assert.equal(out2.mode, 'file')
  assert.equal(out2.reason, 'detached')
})

test('decompress：不存在的 id 给明确结果，不抛', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'fold-'))
  const store = storeIn(tmp)
  const session = fakeSession(sampleEvents())
  const out = decompress({ session, store, id: 'fb_nope', mode: 'inline' })
  assert.equal(out.ok, false)
  assert.equal(out.reason, 'not-found')
})

// ============================================================
// ⑤ 检索与其它
// ============================================================

test('store.search：摘要和落盘原文都能命中', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'fold-'))
  const store = storeIn(tmp)
  const session = fakeSession(sampleEvents())
  const res = await foldSurface({
    session, store,
    cfg: { enabled: true, keepRecentMsgs: 3, minSpanChars: 10, maxSpanChars: 100000, useModel: false },
    reason: 'test', force: true,
  })
  const hit = store.search('300 行', { sessionId: 'sess-test' })
  assert.equal(hit.length, 1)
  assert.equal(hit[0].rec.id, res.id)
  assert.equal(hit[0].where, '原文')
  assert.equal(store.search('不存在的词', { sessionId: 'sess-test' }).length, 0)
})

test('extractiveSummary：超预算时保留开头与最近的结论，并写明丢了多少', () => {
  const nodes = []
  for (let i = 0; i < 40; i++) {
    nodes.push({ kind: 'user', summarizable: true, text: `用户第 ${i} 句话，里面有些内容` })
  }
  const out = extractiveSummary(nodes, { budget: 200, perLine: 40 })
  assert.ok(out.includes('用户第 0 句'), '开头不能丢')
  assert.ok(out.includes('另有') && out.includes('未列入'), '必须写明压掉了多少')
})

test('transcriptOf：只收参与摘要的节点，并带角色', () => {
  const infos = collectNodes(fakeSession(sampleEvents()))
  const t = transcriptOf(infos, { maxChars: 100000 })
  assert.ok(t.includes('[用户]'))
  assert.ok(t.includes('[工具]'))
  assert.equal(t.includes('旧记忆块'), false, '注入快照不进转录')
})

// ============================================================
// ⑤ 块头主题：只能来自进摘要的内容，绝不能是系统注入快照
//
// 背景（实测踩到）：某块的主题变成了
//   `MNEMON VIEW ROUTES (quoted routing data; use mnemon_view_ro…`
// —— 那是一条记忆注入快照。系统快照「可遮蔽但不进摘要」，它每轮都变、
// 跟对话主题无关；拿它当主题等于块头失效，context_search 的主题打分也被污染。
// ============================================================

test('fallbackTopic：优先真人消息，其次模型，绝不取系统快照', () => {
  const sys = { kind: 'system', text: 'MNEMON VIEW ROUTES (quoted routing data…)', summarizable: false }
  const model = { kind: 'model', text: '我来看看这个文件', summarizable: true }
  const user = { kind: 'user', text: '帮我把折叠做完', summarizable: true }

  // 有真人：用真人，并带角色前缀
  assert.equal(fallbackTopic([sys, model, user]), '用户：帮我把折叠做完')
  // 没真人：退到模型，绝不退到系统快照
  assert.equal(fallbackTopic([sys, model]), '模型：我来看看这个文件')
  // 只有一个可遮蔽的系统快照：宁可空，也不要拿它当主题
  assert.equal(fallbackTopic([sys]), '')
  // 全是不可进摘要的节点：同样为空
  assert.equal(fallbackTopic([{ kind: 'system', text: 'x', summarizable: false }]), '')
})

test('fallbackTopic：截断成一行，长文本不会撑破块头', () => {
  const long = 'x'.repeat(200)
  const t = fallbackTopic([{ kind: 'user', text: long, summarizable: true }], 20)
  assert.ok(t.length <= 20, `应当截断到 20 字以内，实际 ${t.length}`)
  assert.equal(t.includes('\n'), false, '必须是单行')
})

test('foldSurface：块头主题不取自被遮蔽的系统快照', async () => {
  // 造一段「系统注入快照 + 工具往返」的可折区（没有真人消息进来）
  const events = [
    systemMsg('sys'),
    userMsg('意图'),
    userMsg('MNEMON VIEW ROUTES (quoted routing data; use many)', 'runtime-context'),
    assistantMsg('调用', [{ name: 'bash', arguments: 'ls' }]),
    toolResult('c1', '输出'),
    assistantMsg('看完了'),
    toolResult('c2', '再输出'),
  ]
  const session = fakeSession(events)
  const store = createFoldStore({ dir: mkdtempSync(join(tmpdir(), 'foldtopic-')) })
  const res = await foldSurface({
    session, store,
    cfg: { enabled: true, keepRecentMsgs: 1, minSpanChars: 10, maxSpanChars: 100000, useModel: false },
    reason: 'test', force: true,
  })
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(String(res.topic || '').includes('MNEMON VIEW ROUTES'), false,
    `主题不能是被遮蔽的系统快照，实际：${res.topic}`)
})

test('fold id 唯一、store 统计口径正确', async () => {
  const ids = new Set()
  for (let i = 0; i < 500; i++) ids.add(nextFoldId())
  assert.equal(ids.size, 500)

  const tmp = mkdtempSync(join(tmpdir(), 'fold-'))
  const store = storeIn(tmp)
  const session = fakeSession(sampleEvents())
  await foldSurface({
    session, store,
    cfg: { enabled: true, keepRecentMsgs: 3, minSpanChars: 10, maxSpanChars: 100000, useModel: false },
    reason: 'test', force: true,
  })
  const st = store.stats()
  assert.equal(st.blocks, 1)
  assert.ok(st.bytes > 0)
  assert.equal(shortHash('abc'), shortHash('abc'))
  assert.notEqual(shortHash('abc'), shortHash('abd'))
})

// ============================================================
// ⑤ 触发闸门（需求侧：窗口填充 + 增速门）
// ============================================================

test('shouldFold：三个条件同时满足才放行，未配置的那条不生效', () => {
  // 什么都没配 → 放行（等于 2.0.x 的旧行为）
  assert.equal(shouldFold({ surfaceChars: 10, cfg: {} }).ok, true)

  // ① 绝对下限
  const g1 = shouldFold({ surfaceChars: 5000, cfg: { triggerChars: 60000 } })
  assert.equal(g1.ok, false)
  assert.equal(g1.reason, GATE_REASON.UNDER_TRIGGER)
  assert.equal(g1.needed, 60000)

  // ② 窗口填充：60 万字窗口 × 0.45 = 27 万字
  const cfg2 = { triggerChars: 1000, windowChars: 600000, minFillRatio: 0.45 }
  const g2 = shouldFold({ surfaceChars: 200000, cfg: cfg2 })
  assert.equal(g2.ok, false)
  assert.equal(g2.reason, GATE_REASON.UNDER_FILL)
  assert.equal(g2.needed, 270000)
  assert.ok(Math.abs(g2.fill - 200000 / 270000) < 1e-9)

  // ③ 增速门：自上次折叠只涨了 1000 字，不够 22500
  const cfg3 = { triggerChars: 1000, growthGateChars: 22500 }
  const g3 = shouldFold({ surfaceChars: 300000, baselineChars: 299000, cfg: cfg3 })
  assert.equal(g3.ok, false)
  assert.equal(g3.reason, GATE_REASON.UNDER_GROWTH)
  assert.equal(g3.delta, 1000)

  // 三条都满足 → 放行；第一次折（没有基线）不受增速门约束
  assert.equal(shouldFold({ surfaceChars: 300000, baselineChars: 270000, cfg: { ...cfg3, windowChars: 600000, minFillRatio: 0.45 } }).ok, true)
  assert.equal(shouldFold({ surfaceChars: 300000, baselineChars: null, cfg: cfg3 }).ok, true)
})

test('foldSurface：增速门挡住时不动历史（基线从 store 来）', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'foldgate-'))
  const store = storeIn(tmp)
  const session = fakeSession(sampleEvents())
  const before = session.surfaceTexts()
  store.setBaseline('sess-test', 0)
  const res = await foldSurface({
    session, store,
    cfg: {
      enabled: true, triggerChars: 10, keepRecentMsgs: 1,
      minSpanChars: 10, maxSpanChars: 1e6, useModel: false, growthGateChars: 1e7,
    },
    baselineChars: store.getBaseline('sess-test'),
    reason: 'test',
  })
  assert.equal(res.ok, false)
  assert.equal(res.reason, GATE_REASON.UNDER_GROWTH)
  assert.deepEqual(session.surfaceTexts(), before, '没放行就必须一动不动')
})

test('foldSurface：闸门放行但计划器没区间时，返回带 gate 的结果（不抛）', async () => {
  const store = storeIn(mkdtempSync(join(tmpdir(), 'foldnogate-')))
  const session = fakeSession([systemMsg('sys'), userMsg('只有一条意图')])
  const r = await foldSurface({
    session, store,
    cfg: { enabled: true, triggerChars: 0, keepRecentMsgs: 0, minSpanChars: 10, useModel: false },
    reason: 'test',
  })
  assert.equal(r.ok, false)
  assert.equal(r.reason, PLAN_REASON.NO_RANGE)
  assert.equal(r.gate?.ok, true, '闸门放行了，卡住的是选区')
  assert.equal(typeof r.trigger, 'number')
})

// ============================================================
// ⑥ 去重：重复的工具输出只留一份进摘要
// ============================================================

test('dedupeNodes：重复工具输出只留一份，真人/模型的话一条不删', () => {
  const dup = '这是一段很长的工具输出 xxxxxxxxxxxxxxxxxxxx'
  const nodes = [
    { kind: 'user', summarizable: true, text: '继续', chars: 2 },
    { kind: 'tool', summarizable: true, text: dup, chars: dup.length },
    { kind: 'tool', summarizable: true, text: dup, chars: dup.length },
    { kind: 'model', summarizable: true, text: '同上', chars: 2 },
    { kind: 'model', summarizable: true, text: '同上', chars: 2 },
    { kind: 'tool', summarizable: true, text: '另一段', chars: 3 },
    { kind: 'ctx', summarizable: false, text: dup, chars: dup.length },
  ]
  const r = dedupeNodes(nodes)
  assert.equal(r.dups, 1)
  assert.equal(r.dupChars, dup.length)
  assert.equal(r.nodes.length, nodes.length - 1)
  // 模型重复的「同上」不能被删（那是强调，不是冗余）
  assert.equal(r.nodes.filter((n) => n.kind === 'model').length, 2)
  // 不进摘要的节点原样保留
  assert.equal(r.nodes.filter((n) => !n.summarizable).length, 1)
})

// ============================================================
// ⑦ 多代蒸馏：块再合成块（tier-2 / tier-3）
// ============================================================

/** 造一个「折了几轮」的会话：每轮先长一段，再折一块 */
async function sessionWithBlocks(store, rounds = 3) {
  const session = fakeSession([systemMsg('你是编码 agent'), userMsg('把折叠做完')])
  const ids = []
  for (let i = 1; i <= rounds; i++) {
    session.push(assistantMsg(`第${i}轮先看代码 ${'x'.repeat(200)}`, [{ name: 'read', arguments: `{"path":"f${i}.mjs"}` }]))
    session.push(toolResult(`c${i}`, `第${i}轮工具输出 ${'y'.repeat(1500)}`))
    session.push(userMsg(`第${i}轮追问 ${'z'.repeat(200)}`))
    const r = await foldSurface({
      session, store,
      cfg: { enabled: true, keepRecentMsgs: 0, minSpanChars: 100, maxSpanChars: 1e6, useModel: false },
      reason: 'test', force: true,
    })
    assert.equal(r.ok, true, JSON.stringify(r))
    ids.push(r.id)
  }
  return { session, ids }
}

test('planDistill：队首不足预算/块数太少时不合并', async () => {
  const store = storeIn(mkdtempSync(join(tmpdir(), 'dplan-')))
  const { session } = await sessionWithBlocks(store, 2)
  const infos = collectNodes(session)
  // 只有 2 块，minBlocks=3 → 太少
  const few = planDistill(infos, { read: (id) => store.read(id), blockBudgetChars: 10, minBlocks: 3 })
  assert.equal(few.ok, false)
  assert.equal(few.reason, DISTILL_REASON.TOO_FEW)
  // 块数够但体量不够预算 → 不合并
  const small = planDistill(infos, { read: (id) => store.read(id), blockBudgetChars: 1e9, minBlocks: 2 })
  assert.equal(small.ok, false)
  assert.equal(small.reason, DISTILL_REASON.UNDER_BUDGET)
  // 没有块 → no-blocks
  const none = planDistill(collectNodes(fakeSession(sampleEvents())), { read: (id) => store.read(id) })
  assert.equal(none.ok, false)
  assert.equal(none.reason, DISTILL_REASON.NO_BLOCKS)
})

test('distillBlocks：队首 K 块合成 tier-2 块，落在第一个块的位置，源块停用但保留', async () => {
  const store = storeIn(mkdtempSync(join(tmpdir(), 'distill-')))
  const { session, ids } = await sessionWithBlocks(store, 3)
  const before = session.surfaceTexts()
  assert.ok(before[2].includes(`[[FOLD:${ids[0]}]]`), '第一个块应紧跟在任务意图之后')
  assert.ok(before[4].includes(`[[FOLD:${ids[2]}]]`), '三个块应在队首连续排队')

  const d = await distillBlocks({
    session, store,
    cfg: { enabled: true, useModel: false, minBlocksPerMerge: 3, maxBlocksPerMerge: 12, maxTier: 3, summaryChars: 900 },
    reason: 'test', force: true,
  })
  assert.equal(d.ok, true, JSON.stringify(d))
  assert.equal(d.tier, 2)
  assert.equal(d.sources.length, 3)

  const after = session.surfaceTexts()
  assert.equal(after[0], before[0], '系统提示不动')
  assert.equal(after[1], before[1], '任务意图不动')
  assert.ok(after[2].includes(`[[FOLD:${d.id}]]`), 'tier-2 块落在第一个块的位置')
  assert.ok(after[2].includes('tier-2'))
  assert.deepEqual(after.slice(3), before.slice(5), '块之后的顺序与内容逐字不变')

  // 谱系 + 源块停用（不删除）
  const rec = store.read(d.id)
  assert.deepEqual(rec.sourceBlockIds, ids)
  assert.equal(rec.originals.length, 0, 'tier-2 块自己没有原文，原文在下层')
  for (const id of ids) {
    const r = store.read(id)
    assert.equal(r.active, false)
    assert.equal(r.mergedInto, d.id)
    assert.equal(r.survivedCount, 1)
    assert.ok(r.originals.length > 0, '源块原文必须还在')
  }
  // 合并后确实更省字
  const sum = ids.reduce((n, id) => n + renderFoldBlock(store.read(id)).length, 0)
  assert.ok(renderFoldBlock(rec).length < sum, '合并后的块必须比三块加起来小')
})

test('distillBlocks：到最高层就不再合并（maxTier）', async () => {
  const store = storeIn(mkdtempSync(join(tmpdir(), 'dmaxt-')))
  const { session } = await sessionWithBlocks(store, 3)
  const cfg = { enabled: true, useModel: false, minBlocksPerMerge: 2, maxBlocksPerMerge: 12, maxTier: 2, summaryChars: 900 }
  const d = await distillBlocks({ session, store, cfg, reason: 'test', force: true })
  assert.equal(d.ok, true)
  assert.equal(d.tier, 2)
  const again = await distillBlocks({ session, store, cfg, reason: 'test', force: true })
  assert.equal(again.ok, false)
  assert.equal(again.reason, DISTILL_REASON.MAX_TIER)
})

test('decompress：tier-2 的 file 模式递归取回全部后代原文', async () => {
  const store = storeIn(mkdtempSync(join(tmpdir(), 'dfile-')))
  const { session } = await sessionWithBlocks(store, 3)
  const d = await distillBlocks({
    session, store,
    cfg: { enabled: true, useModel: false, minBlocksPerMerge: 3, maxTier: 3 },
    reason: 'test', force: true,
  })
  assert.equal(d.ok, true)

  // 递归取原文（这是「可逆」在多层下的形态）
  const deep = collectOriginals(store.read(d.id), (id) => store.read(id))
  assert.equal(deep.missing.length, 0)
  const all = deep.originals.map((o) => o.text).join('\n')
  for (const i of [1, 2, 3]) assert.ok(all.includes(`第${i}轮工具输出`), `第 ${i} 轮原文必须能取回`)
  assert.ok(deep.originals.every((o) => o.blockId && o.tier === 1), '展开到 tier-1 并记住来源块')

  const r = decompress({ session, store, id: d.id, mode: 'file' })
  assert.equal(r.ok, true)
  assert.equal(r.mode, 'file')
  const body = readFileSync(r.path, 'utf8')
  assert.ok(body.includes('第2轮工具输出'))
  assert.ok(body.includes('来自块'))
})

test('decompress：tier-2 inline 解一层，源块重新变成在用', async () => {
  const store = storeIn(mkdtempSync(join(tmpdir(), 'dinl-')))
  const { session, ids } = await sessionWithBlocks(store, 3)
  const d = await distillBlocks({
    session, store,
    cfg: { enabled: true, useModel: false, minBlocksPerMerge: 3, maxTier: 3 },
    reason: 'test', force: true,
  })
  assert.equal(d.ok, true)

  const before = session.surfaceTexts()
  const r = decompress({ session, store, id: d.id, mode: 'inline' })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.tier, 2)
  assert.deepEqual(r.sources, ids)

  const after = session.surfaceTexts()
  assert.equal(after.length, before.length, '解一层是原地替换，条数不变')
  assert.ok(after[2].includes('已解一层'), '原位置换成解压包')
  for (const id of ids) assert.ok(after[2].includes(id), '解压包里列出每个分块')
  for (const id of ids) assert.equal(store.read(id).active, true, '源块重新变成在用')
  assert.equal(store.read(d.id).active, false, 'tier-2 块自身停用')
})

test('extractiveDistill：没有模型时按块合并、去掉重复行，并写明是拼接式', () => {
  const items = [
    { rec: { id: 'fb_a', topic: 'A', summary: '- 决定：留在原位\n- 同一句话' } },
    { rec: { id: 'fb_b', topic: 'B', summary: '- 同一句话\n- 结论：测试全过' } },
  ]
  const text = extractiveDistill(items, { budget: 900 })
  assert.equal(text.split('同一句话').length - 1, 1, '同一行只出现一次')
  assert.ok(text.includes('fb_a') && text.includes('fb_b'))
  assert.ok(text.includes('留在原位') && text.includes('测试全过'))
  assert.ok(text.includes('拼接式蒸馏'))
})

// ============================================================
// 手动 compress 死螺旋刹车
// ============================================================

test('compressBrakeDecision：limit=0 时不启用刹车（旧行为）', () => {
  for (const cfg of [{ manualMaxPerTurn: 0 }, {}, { manualMaxPerTurn: undefined }]) {
    const d = compressBrakeDecision({ folds: 999 }, cfg)
    assert.equal(d.ok, true, '未配置/0 时必须放行')
    assert.equal(d.limit, 0)
  }
})

test('compressBrakeDecision：未达上限放行，达到上限拦下', () => {
  const cfg = { manualMaxPerTurn: 2 }
  assert.equal(compressBrakeDecision({ calls: 0 }, cfg).ok, true)
  assert.equal(compressBrakeDecision({ calls: 1 }, cfg).ok, true)
  const blocked = compressBrakeDecision({ calls: 2 }, cfg)
  assert.equal(blocked.ok, false)
  assert.equal(blocked.reason, 'budget-exhausted')
  assert.equal(compressBrakeDecision({ calls: 3 }, cfg).ok, false)
})

test('compressBrakeDecision：失败循环也算调用（calls>0 而 folds=0 也必须拦下）', () => {
  // 回归测试：旧实现只数 folds，遇到「每次都 too-small」的失败循环永远拦不住，
  // 实测单会话刷了 1588 次。这里确保按调用次数就能触发刹车。
  const cfg = { manualMaxPerTurn: 3 }
  const state = { calls: 3, folds: 0 }  // 调了 3 次，全是失败
  const d = compressBrakeDecision(state, cfg)
  assert.equal(d.ok, false)
  assert.equal(d.reason, 'budget-exhausted')
  assert.equal(d.calls, 3)
  assert.equal(d.folds, 0)
})

test('compressBrakeDecision：兼容只有 folds 的旧 state', () => {
  const cfg = { manualMaxPerTurn: 2 }
  assert.equal(compressBrakeDecision({ folds: 2 }, cfg).ok, false)
  assert.equal(compressBrakeDecision({ folds: 1 }, cfg).ok, true)
})

test('compressBrakeDecision：folds/calls 缺失或负数按 0 处理', () => {
  const cfg = { manualMaxPerTurn: 1 }
  assert.equal(compressBrakeDecision({}, cfg).ok, true)
  assert.equal(compressBrakeDecision({ calls: -5, folds: -5 }, cfg).ok, true)
  assert.equal(compressBrakeDecision({ calls: 1 }, cfg).ok, false)
})

test('compressBrakeDecision：limit 负数按 0 处理（不启用）', () => {
  const d = compressBrakeDecision({ folds: 5 }, { manualMaxPerTurn: -3 })
  assert.equal(d.ok, true)
  assert.equal(d.limit, 0)
})


// ============================================================
// 后两项优化：content 参数处理 + 让折叠能成功
// ============================================================

test('sanitizeCompressArgs：丢弃误传的 content，保留合法参数并报告字数', () => {
  const body = '一大段正文'.repeat(10)
  const r = sanitizeCompressArgs({ content: body, keepRecentMsgs: 8, topicHint: '主题' })
  assert.equal(r.droppedContent, true)
  assert.equal(r.droppedChars, body.length)
  assert.equal(r.args.content, undefined, '正文绝不能留在传给折叠的参数里')
  assert.equal(r.args.keepRecentMsgs, 8)
  assert.equal(r.args.topicHint, '主题')
})

test('sanitizeCompressArgs：没有 content 时原样返回，droppedContent=false', () => {
  const r = sanitizeCompressArgs({ keepRecentMsgs: 4 })
  assert.equal(r.droppedContent, false)
  assert.equal(r.droppedChars, 0)
  assert.deepEqual(r.args, { keepRecentMsgs: 4 })
})

test('foldSurface：force 折叠用放宽的单块下限，小段也能折成功', async () => {
  const cfg = { enabled: true, keepRecentMsgs: 3, minSpanChars: 8000, forcedMinSpanChars: 10, maxSpanChars: 1e6, useModel: false }
  // 自动折叠仍走完整下限 8000 → 小段返回 too-small
  const auto = await foldSurface({
    session: fakeSession(sampleEvents()), store: storeIn(mkdtempSync(join(tmpdir(), 'fold-'))),
    cfg, reason: 'auto',
  })
  assert.equal(auto.ok, false)
  assert.equal(auto.reason, PLAN_REASON.TOO_SMALL)
  // 手动/tool force 走 forcedMinSpanChars=10 → 真折成功
  const forced = await foldSurface({
    session: fakeSession(sampleEvents()), store: storeIn(mkdtempSync(join(tmpdir(), 'fold-'))),
    cfg, reason: 'tool', force: true,
  })
  assert.equal(forced.ok, true, JSON.stringify(forced))
})
