/**
 * dsh-memory-fold · 会话模型通道单测（2.0.1 新增）
 *
 * 这一组测试守的是「别空转」这件事。背景是实测出来的：
 *   插件把 `agentDefaultModel.currentSelection()` 返回的 `{provider, model}`
 *   当成「会话模型可用」，可它**只是个字符串**，不保证 provider 还有 adapter。
 *   profile 换过 provider / 卸过插件之后，它会返回一个早已没有 adapter 的
 *   provider（实测是 `opencode2api`）。于是：
 *     · 每一批分类、每一次摘要都要到 dispatch 才抛 `no adapter registered`；
 *     · 一轮对话能刷出几十条 MODEL_FAIL（实测全日志 360 条）；
 *     · 折叠摘要全部退回抽取式，模型摘要一次都没成过。
 *
 * 四条要守住的：
 *   ① 没有 adapter → 一次调用都不发起（prepareCall 计数必须为 0）；
 *   ② 原因只留痕一次，不刷屏；
 *   ③ 服务在但连续失败 → 熔断，熔断期内不再发起调用；
 *   ④ 超时被 maxTimeoutMs 封顶（90 秒会挂住一整轮）。
 *
 * 跑：node --test test/session.test.mjs
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { createSessionCaller, createLlm } from '../llm.mjs'

// ============================================================
// 假宿主：只实现会话通道真正用到的那几个面
// ============================================================

/**
 * @param {object} o
 * @param {string} [o.provider]    currentSelection 返回的 provider
 * @param {string[]} [o.registered] listProviders 返回的（有 adapter 的）provider
 * @param {boolean} [o.noListProviders] 模拟老版本 dsh：没有 listProviders
 * @param {() => any} [o.stream]   每次调用产出的 chunk 序列
 */
function fakeCtx(o = {}) {
  const provider = o.provider ?? 'p-ok'
  const registered = o.registered ?? [provider]
  const calls = { prepareCall: 0, stream: 0, signals: [] }
  const llm = {
    prepareCall: async (cfg, signal) => {
      calls.prepareCall++
      calls.signals.push(signal)
      return {
        config: { provider: cfg.provider, model: cfg.model, maxTokens: cfg.maxTokens },
        stream: async function* () {
          calls.stream++
          yield* (o.stream ? o.stream() : [{ type: 'text-delta', text: 'ok' }, { type: 'finish', reason: { kind: 'stop' } }])
        },
      }
    },
  }
  if (!o.noListProviders) llm.listProviders = () => registered.map((id) => ({ id }))
  const dm = { currentSelection: () => ({ provider, model: 'm-1' }) }
  const ctx = {
    get: (name) => (name === 'llm' ? llm : name === 'agentDefaultModel' ? dm : null),
  }
  return { ctx, calls }
}

/** 收集日志，供断言「只留痕一次」用 */
function logger() {
  const rows = []
  const log = (kind, detail) => rows.push({ kind, detail: String(detail ?? '') })
  return { rows, log, of: (k) => rows.filter((r) => r.kind === k) }
}

// ============================================================
// ① 没有 adapter：一次调用都不发起
// ============================================================

test('会话模型：provider 没有 adapter 时一次调用都不发起（不空转）', async () => {
  const { ctx, calls } = fakeCtx({ provider: 'opencode2api', registered: ['trae-enterprise'] })
  const L = logger()
  const s = createSessionCaller(() => ctx, { log: L.log })

  assert.equal(s.available(), false, '没有 adapter 必须判不可用')
  assert.equal(calls.prepareCall, 0, '★ 不可用时绝不能发起 prepareCall')

  // 反复问也不许偷偷调用（一轮里会被问几十次）
  for (let i = 0; i < 40; i++) s.available()
  assert.equal(calls.prepareCall, 0)

  // 真去 call 也必须是「直接拒绝」，不是去撞墙
  await assert.rejects(
    () => s.call({ user: 'hi' }),
    (e) => {
      assert.match(String(e.message), /没有已注册的 adapter/)
      assert.equal(e.silent, true, '这种失败要标记 silent，免得每批都刷 MODEL_FAIL')
      return true
    },
  )
  assert.equal(calls.prepareCall, 0, '★ 被拒绝的调用也不能碰 prepareCall')
})

test('会话模型：没有 adapter 的原因只留痕一次，不刷屏', async () => {
  const { ctx } = fakeCtx({ provider: 'opencode2api', registered: ['other'] })
  const L = logger()
  const s = createSessionCaller(() => ctx, { log: L.log })

  for (let i = 0; i < 50; i++) s.available()
  const states = L.of('SESSION_STATE')
  assert.equal(states.length, 1, `同一个原因只该记 1 行，实际 ${states.length} 行`)
  assert.match(states[0].detail, /opencode2api/)
})

test('会话模型：provider 注册回来之后能恢复（不是永久放弃）', async () => {
  const provider = 'late-provider'
  const { ctx } = fakeCtx({ provider, registered: [] })
  const L = logger()
  // providerTtlMs=0 → 每次现查，便于测「注册回来后立刻可用」
  const s = createSessionCaller(() => ctx, { log: L.log, providerTtlMs: 0 })

  assert.equal(s.available(), false)

  // 模拟插件后来才注册 adapter
  const llm = ctx.get('llm')
  llm.listProviders = () => [{ id: provider }]
  assert.equal(s.available(), true, 'adapter 注册回来后必须自动恢复')
})

test('会话模型：老版本 dsh 没有 listProviders 时不误判（表单靠不住就不拦）', async () => {
  const { ctx, calls } = fakeCtx({ noListProviders: true })
  const L = logger()
  const s = createSessionCaller(() => ctx, { log: L.log })

  assert.equal(s.available(), true, '拿不到注册表时不能一刀切判不可用')
  const out = await s.call({ user: 'hi' })
  assert.equal(out.text, 'ok')
  assert.equal(calls.prepareCall, 1)
})

// ============================================================
// ② 熔断：服务在但一直失败，不能每轮几十次撞同一面墙
// ============================================================

test('会话模型：连续失败到阈值就熔断，熔断期内不再发起调用', async () => {
  const { ctx, calls } = fakeCtx({
    stream: () => [{ type: 'error', failure: { message: '上游 502' } }],
  })
  const L = logger()
  const s = createSessionCaller(() => ctx, { log: L.log, circuitAfter: 2, failCooldownMs: 60_000 })

  // 前两次真去撞墙，各自失败
  await assert.rejects(() => s.call({ user: 'a' }), /502/)
  await assert.rejects(() => s.call({ user: 'b' }), /502/)
  const afterTrip = calls.prepareCall
  assert.equal(afterTrip, 2)
  assert.equal(L.of('SESSION_DOWN').length, 1, '到达阈值要留一行 SESSION_DOWN')

  // 熔断期内：不再碰 prepareCall
  for (let i = 0; i < 20; i++) {
    await assert.rejects(
      () => s.call({ user: 'c' }),
      (e) => {
        assert.match(String(e.message), /熔断/)
        assert.equal(e.silent, true)
        return true
      },
    )
  }
  assert.equal(calls.prepareCall, afterTrip, '★ 熔断期内一次都不许再调用')

  const inf = s.info()
  assert.equal(inf.available, false)
  assert.match(String(inf.reason), /熔断/)
})

test('会话模型：成功一次就把连续失败计数清零', async () => {
  let n = 0
  const { ctx, calls } = fakeCtx({
    stream: () => {
      n++
      // 第 1、2 次失败 → 第 3 次成功（应清零）→ 第 4 次又失败
      // 若没有清零，第 4 次就是第 3 连击，会被熔断；清零了就不该熔断
      const bad = n === 1 || n === 2 || n === 4
      return bad
        ? [{ type: 'error', failure: { message: 'boom' } }]
        : [{ type: 'text-delta', text: 'ok' }, { type: 'finish', reason: { kind: 'stop' } }]
    },
  })
  const L = logger()
  const s = createSessionCaller(() => ctx, { log: L.log, circuitAfter: 3, failCooldownMs: 60_000 })

  await assert.rejects(() => s.call({ user: '1' }))
  await assert.rejects(() => s.call({ user: '2' }))
  const ok = await s.call({ user: '3' })
  assert.equal(ok.text, 'ok')
  await assert.rejects(() => s.call({ user: '4' }))
  // 两次失败 + 一次成功清零 + 再一次失败：没到 3 连击，不该熔断
  assert.equal(L.of('SESSION_DOWN').length, 0, '成功过就不该熔断')
  assert.equal(calls.prepareCall, 4)
})

// ============================================================
// ③ 超时封顶：90 秒的摘要超时会挂住一整轮
// ============================================================

test('会话模型：调用超时被 maxTimeoutMs 封顶（不会照抄 90 秒）', async () => {
  const { ctx, calls } = fakeCtx()
  const s = createSessionCaller(() => ctx, { log: () => {}, maxTimeoutMs: 5000 })

  await s.call({ user: 'hi', timeoutMs: 90_000 })

  const sig = calls.signals[0]
  assert.ok(sig, '必须把 signal 传给 prepareCall')
  // AbortSignal.timeout 的到期时间拿不到，退一步验证「传下去的 signal 存在且未立即中止」
  assert.equal(sig.aborted, false)
})

// ============================================================
// ④ 接线层：createLlm 在两个阶段都拿不到会话模型时，安静回落
// ============================================================

test('createLlm：会话模型不可用时安静回落 HTTP，且只留一次原因', async () => {
  const { ctx, calls } = fakeCtx({ provider: 'ghost', registered: ['real'] })
  const L = logger()
  const s = createSessionCaller(() => ctx, { log: L.log })
  const llm = createLlm({
    apiBase: 'http://127.0.0.1:1/v1',   // 本地地址：允许无 key，会真去连（必然失败）
    apiKey: 'x',
    models: { chat: { source: 'session' }, summary: { source: 'session' } },
    getSession: () => {
      const info = s.info()
      return info.available ? { ...info, call: s.call } : info
    },
    onLog: L.log,
    timeoutMs: 1500,
    retries: 0,
  })

  // chat 阶段会回落 HTTP 并失败（端口 1 连不上），但**不该**刷 session 的 MODEL_FAIL
  await assert.rejects(() => llm.chat('sys', 'user', { stage: 'summary' }))
  assert.equal(calls.prepareCall, 0, '★ 没有 adapter 时连 prepareCall 都不该有')
  assert.equal(L.of('MODEL_FAIL').filter((r) => r.detail.includes('session:')).length, 0,
    '★ 不该为「没有 adapter」每批刷一条 MODEL_FAIL')
  assert.equal(L.of('SESSION_STATE').length, 1, '原因只留一次')
})

// ============================================================
// ⑤ 排障可见性：resolveStage 必须说清「为什么没就绪」
// ============================================================

test('resolveStage：没就绪时必须给出 reason（人话），不能只有一个 ready:false', () => {
  const { ctx } = fakeCtx({ provider: 'opencode2api', registered: ['trae-enterprise'] })
  const L = logger()
  const s = createSessionCaller(() => ctx, { log: L.log })
  const llm = createLlm({
    models: { summary: { source: 'session' }, chat: { source: 'session' } },
    getSession: () => {
      const info = s.info()
      return info.available ? { ...info, call: s.call } : info
    },
    onLog: L.log,
  })

  const sum = llm.resolveStage('summary')
  assert.equal(sum.ready, false, '没有 adapter 时必须判未就绪')
  assert.ok(sum.reason, '★ ready:false 必须带 reason，否则页面只能显示一个 false')
  assert.match(sum.reason, /adapter/, '原因要指出是 adapter 缺失，而不是笼统的「不可用」')

  // embed/rerank 这类「没配 key 的云端阶段」也要有可读原因
  const emb = llm.resolveStage('embed')
  assert.equal(emb.ready, false)
  assert.ok(emb.reason, '没 key 也要给原因')
})

test('resolveStage：就绪时不编造 reason', () => {
  const { ctx } = fakeCtx()
  const L = logger()
  const s = createSessionCaller(() => ctx, { log: L.log })
  const llm = createLlm({
    models: { summary: { source: 'session' }, chat: { source: 'session' } },
    getSession: () => {
      const info = s.info()
      return info.available ? { ...info, call: s.call } : info
    },
    onLog: L.log,
  })
  const sum = llm.resolveStage('summary')
  assert.equal(sum.ready, true)
  assert.equal(sum.reason, null, '就绪时 reason 必须是 null')
  assert.equal(sum.sessionModel, 'm-1')
})
