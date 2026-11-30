/**
 * dsh-memory-fold · 插件接线集成测试（假宿主，不起 dsh）
 *
 * 目的：验证「装进 dsh 之后真的会动」这件事——注册了哪些工具与指令、
 * 一轮对话结束后 收 → 分 → 折 的顺序有没有断、折叠块有没有真的落到会话表面上。
 *
 * 用假 ctx 提供一个最小宿主：tools / systemPrompt / commands / session 事件。
 * 不加载模型（caps 全 false），折叠应当退回抽取式摘要——这正是「没模型也不能瞎折」的场景。
 *
 * 跑：node --test test/*.test.mjs
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, readdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const T0 = Date.UTC(2026, 10, 28, 13, 0, 0)

// ============================================================
// 假宿主
// ============================================================

function fakeCtx() {
  const tools = new Map()
  const commands = new Map()
  const handlers = new Map()
  const promptContexts = []
  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
    tools: { register(t) { tools.set(t.name, t) } },
    systemPrompt: {
      context(o) { promptContexts.push(o); return () => {} },
      getContextOrder() { return undefined },
    },
    commands: { register(c) { commands.set(c.name, c) } },
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(fn)
      return () => {
        const list = handlers.get(event) || []
        const i = list.indexOf(fn)
        if (i >= 0) list.splice(i, 1)
      }
    },
    effect(fn) {
      try {
        const dispose = typeof fn === 'function' ? fn() : null
        return dispose
      } catch { return null }
    },
    provide(name, api) { ctx[name] = api },
    get(name) { return ctx[name] ?? null },
    inject() { /* 本测试里所有服务都直接可 get，不需要等待注入 */ },
  }
  const emit = (session, event) => {
    for (const fn of handlers.get('session/event') || []) fn(session, event)
  }
  return { ctx, tools, commands, promptContexts, emit, handlers }
}

/** 假会话：表面 + eventAt + append（带 surfaceOp: replace 的最小实现） */
function fakeSession(id = 'sess-it') {
  const log = []
  let surface = []
  const push = (type, data, extra = {}) => {
    const ev = { seq: log.length, type, time: T0 + log.length * 1000, data, ...extra }
    log.push(ev)
    return ev
  }
  return {
    id,
    get surface() { return { nodes: surface } },
    eventAt(seq) { return log[seq] },
    deriveMessages() { return surface.map((s) => (log[s].data?.message ?? log[s].data)) },
    append(type, data, opts = {}) {
      const ev = push(type, data, opts.surfaceOp ? { surfaceOp: opts.surfaceOp } : {})
      const op = opts.surfaceOp
      if (!op || op === 'append') surface = [...surface, ev.seq]
      else {
        const si = surface.indexOf(op.startSeq)
        const ei = surface.indexOf(op.endSeq)
        if (si < 0 || ei < 0) throw new Error('invalid range')
        surface = [...surface.slice(0, si), ev.seq, ...surface.slice(ei + 1)]
      }
      return ev
    },
    texts() {
      return surface.map((s) => {
        const ev = log[s]
        const m = ev.type === 'user/message' ? ev.data : ev.data?.message
        return String((m?.content || []).map((b) => b.text ?? b.content ?? '').join(''))
      })
    },
  }
}

const userEvent = (text) => ({
  type: 'user/message',
  data: { id: `u-${Math.random().toString(36).slice(2, 8)}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
})
const botEvent = (text) => ({
  type: 'assistant/message',
  data: { message: { id: `a-${Math.random().toString(36).slice(2, 8)}`, role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model', provider: 'p', model: 'm' } } },
})

/** 等异步链（写 L1 → 整理 → 折叠）跑完：轮询表面，最多等 3 秒 */
async function until(predicate, ms = 3000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (predicate()) return true
    await new Promise((r) => setTimeout(r, 25))
  }
  return false
}

// ============================================================
// 测试
// ============================================================

test('接线：注册 8 个工具与 2 条指令，配置里出现「折叠」组', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dfold-home-'))
  const store = join(home, 'store')
  mkdirSync(store, { recursive: true })
  mkdirSync(join(home, 'memory-tiers'), { recursive: true })
  writeFileSync(join(home, 'memory-tiers', 'config.json'), JSON.stringify({
    version: 2,
    storage: { dir: store },
    compaction: { enabled: false },
    fold: { enabled: true, triggerChars: 2000, keepRecentMsgs: 4, minSpanChars: 200, maxSpanChars: 100000, useModel: false },
  }), 'utf8')

  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const mod = await import('../index.mjs')
    assert.equal(mod.name, 'memory-fold')
    assert.deepEqual(mod.inject, ['tools'])

    const host = fakeCtx()
    const out = mod.apply(host.ctx)
    assert.ok(out?.mem, '记忆引擎应当创建成功')

    // 工具：5 个记忆 + 3 个折叠
    for (const n of ['memory_write', 'memory_search', 'memory_attend', 'memory_forget', 'memory_stats']) {
      assert.ok(host.tools.has(n), `缺工具 ${n}`)
    }
    for (const n of ['compress', 'decompress', 'context_search']) {
      assert.ok(host.tools.has(n), `缺折叠工具 ${n}`)
    }
    assert.equal(host.tools.size, 8)

    // 指令：/memory 与 /context
    assert.ok(host.commands.has('memory'))
    assert.ok(host.commands.has('context'))
    assert.ok(String(host.commands.get('context').description).includes('折叠'))

    // 配置：折叠组补齐默认值，且文件里能看到
    const cfg = JSON.parse(readFileSync(join(home, 'memory-tiers', 'config.json'), 'utf8'))
    assert.equal(cfg.fold.enabled, true)
    assert.equal(cfg.fold.triggerChars, 2000)
    assert.equal(cfg.fold.protectIntent, true)
    assert.equal(cfg.fold.autoOnTurnEnd, true, '没写到的字段要补默认值')

    // 状态文件里记下了折叠分组
    const status = JSON.parse(readFileSync(join(home, 'memory-tiers', 'status.json'), 'utf8'))
    assert.equal(status.fold.enabled, true)
    assert.equal(status.boot.steps.fold, 'ok')

    // 记忆块注入通道挂上了
    assert.ok(host.promptContexts.length >= 2, '人格 + 记忆块两条 context 贡献')
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
  }
})

test('一轮结束后：先收进 L1，再整理，最后把最旧的一段折成块（表面顺序不破）', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dfold-home-'))
  const store = join(home, 'store')
  mkdirSync(store, { recursive: true })
  mkdirSync(join(home, 'memory-tiers'), { recursive: true })
  writeFileSync(join(home, 'memory-tiers', 'config.json'), JSON.stringify({
    version: 2,
    storage: { dir: store },
    compaction: { enabled: false },
    capture: { enabled: true },
    organize: { everyMin: 1440 },
    fold: {
      enabled: true, autoOnTurnEnd: true, triggerChars: 2000,
      keepRecentMsgs: 4, minSpanChars: 200, maxSpanChars: 100000,
      useModel: false, protectIntent: true,
    },
  }), 'utf8')

  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const mod = await import('../index.mjs')
    const host = fakeCtx()
    mod.apply(host.ctx)

    const session = fakeSession()
    // 系统消息先落地（真宿主里它自己会写；这里模拟一下）
    session.append('system/message', { message: { id: 'sys', role: 'system', content: [{ type: 'text', text: '你是编码 agent' }], source: { kind: 'system-prompt' } } })

    // 每条约 200 字：11 条可见消息能稳过 2000 字的触发线，可折区又远大于 minSpanChars
    const pad = (s) => s + '——' + '补充说明：这一段是刻意写长的，用来把可见上下文推过折叠触发线。'.repeat(6)
    const turns = [
      { user: pad('帮我把折叠做完：先读 a.mjs，再改三处，最后跑测试'), bot: pad('先看代码结构：a.mjs 300 行，b.mjs 120 行，读完之后动手改三处') },
      { user: pad('继续，注意前缀缓存：块必须留在原位，别把已折部分再动一遍'), bot: pad('已经把块放在原位，顺序没动；已折前缀逐字不变') },
      { user: pad('再跑一遍测试，把结果贴出来'), bot: pad('跑完了：12 个用例全部通过，耗时 103ms') },
      { user: pad('把 README 里的折叠说明补上'), bot: pad('补好了，README 第 3 节新增「折叠」小节') },
      { user: pad('再说一遍规则，我确认下你记住了'), bot: pad('规则：L2/L3 与 [[MEM_REF:...]] 占位不参与折叠；原文落盘可解压') },
    ]
    for (const t of turns) {
      // 真宿主会自己把消息落到会话表面；这里模拟宿主这一半动作
      const ue = userEvent(t.user)
      session.append('user/message', ue.data)
      host.emit(session, ue)
      const be = botEvent(t.bot)
      session.append('assistant/message', be.data)
      host.emit(session, be)
      host.emit(session, { type: 'turn/end', data: {} })
      // 等这一轮的异步链（写 L1 → organize → fold）跑完再进下一轮
      await new Promise((r) => setTimeout(r, 150))
    }

    const folded = await until(() => session.texts().some((t) => t.includes('[[FOLD:')))
    assert.ok(folded, `应当出现折叠块，实际表面：${JSON.stringify(session.texts().map((t) => t.slice(0, 40)))}`)

    const texts = session.texts()
    // 顺序：系统 → 意图 → 折叠块 → 后面的消息
    assert.ok(texts[0].includes('你是编码 agent'))
    assert.ok(texts[1].includes('帮我把折叠做完'), '第一条真人消息（任务意图）必须留着')
    assert.ok(texts[2].includes('[[FOLD:') || texts.slice(1).some((t) => t.includes('[[FOLD:')), '折叠块应当在意图之后')
    const blockIdx = texts.findIndex((t) => t.includes('[[FOLD:'))
    assert.ok(blockIdx >= 1, '折叠块不能跑到意图前面')

    // 原文落盘 + 折叠块头带 ID 且能对上文件
    const id = /\[\[FOLD:([A-Za-z0-9_-]+)\]\]/.exec(texts.join('\n'))[1]
    const recFile = join(store, 'folds', 'blocks', `${id}.json`)
    assert.ok(existsSync(recFile), `折叠块文件应当在 ${recFile}`)
    const rec = JSON.parse(readFileSync(recFile, 'utf8'))
    assert.equal(rec.id, id)
    assert.ok(rec.originals.length > 0)
    assert.ok(rec.summary.length > 0)
    assert.equal(rec.sessionId, 'sess-it')

    // 流水里应当有 fold 与（可能的）mem-ref 记录
    const ledger = readFileSync(join(store, 'folds', 'ledger.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.ok(ledger.some((r) => r.kind === 'fold' && r.id === id))

    // L1 里也真的收到了这一轮（收 → 分 那两步没被折叠顶掉）
    const statsTool = host.tools.get('memory_stats')
    const statsText = await statsTool.execute({})
    assert.ok(/总条数 [1-9]/.test(statsText), `L1 应当有内容：${statsText}`)

    // 折叠工具能列出、能解压成文件
    const listText = await host.tools.get('decompress').execute({ mode: 'list' }, { agent: { session } })
    assert.ok(listText.includes(id), `list 应能看到 ${id}：${listText}`)
    const fileRes = await host.tools.get('decompress').execute({ id, mode: 'file' }, { agent: { session } })
    assert.ok(/已解压/.test(fileRes), fileRes)
    const mdPath = /→ (.+\.md)/.exec(fileRes)?.[1]
    assert.ok(mdPath && existsSync(mdPath.trim()), `md 应当写出来：${fileRes}`)
    const mdBody = readFileSync(mdPath.trim(), 'utf8')
    // 任务意图（第一条真人消息）是受保护的，不进折叠；被折的是它之后的回复
    assert.ok(mdBody.includes('a.mjs 300 行'), 'md 里应当是被折那段原文')
    assert.equal(mdBody.includes('帮我把折叠做完'), false, '任务意图受保护，不该被折进去')
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
  }
})

test('/context status 与 /memory status 在真实表面上给出可用数字', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dfold-home-'))
  const store = join(home, 'store')
  mkdirSync(store, { recursive: true })
  mkdirSync(join(home, 'memory-tiers'), { recursive: true })
  writeFileSync(join(home, 'memory-tiers', 'config.json'), JSON.stringify({
    version: 2, storage: { dir: store }, compaction: { enabled: false }, fold: { triggerChars: 999999 },
  }), 'utf8')

  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const mod = await import('../index.mjs')
    const host = fakeCtx()
    mod.apply(host.ctx)
    const session = fakeSession('sess-cmd')
    session.append('user/message', { role: 'user', id: 'u1', content: [{ type: 'text', text: '你好呀' }], source: { kind: 'user' } })

    const ctxCmd = host.commands.get('context')
    const status = await ctxCmd.handler({ rawInput: 'status', agent: { session } })
    assert.equal(status.kind, 'success')
    assert.ok(/可见上下文/.test(status.text), status.text)
    assert.ok(/折叠开关/.test(status.text))

    const noArg = await ctxCmd.handler({ rawInput: '', agent: { session } })
    assert.ok(/子命令/.test(noArg.text))

    const memCmd = host.commands.get('memory')
    const memStatus = await memCmd.handler({ rawInput: 'status', agent: { session } })
    assert.equal(memStatus.kind, 'success')
    assert.ok(/【六层】/.test(memStatus.text), memStatus.text)
    assert.ok(/【折叠】/.test(memStatus.text))

    const help = await memCmd.handler({ rawInput: 'whatever', agent: { session } })
    assert.ok(help.text.includes('/memory anchor'))

    const searchNoQ = await ctxCmd.handler({ rawInput: 'search', agent: { session } })
    assert.equal(searchNoQ.kind, 'error')

    const decompressMissing = await ctxCmd.handler({ rawInput: 'decompress fb_nope', agent: { session } })
    assert.equal(decompressMissing.kind, 'error')
    assert.ok(/没有这块折叠记录/.test(decompressMissing.text))
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
  }
})

// ============================================================
// 客户端半边：注册 id 必须逐字等于包名
// ============================================================

test('client.mjs 的 __ModuleLoader__ id 必须等于 package.json 的 name', () => {
  // 宿主端 ClientModuleRegistry 按包名去 factories 里找注册项：
  //   `bundle ${url} loaded without registering "${id}" via __ModuleLoader__.load`
  // 对不上时不会弹错，而是整个 client 半边静默不挂载（模式徽标、设置页「记忆」、
  // 星图一起消失）。本插件改过名（dsh-memory-tiers → dsh-memory-fold），
  // 这里把它钉死，改名时漏改 client.mjs 会立刻红。
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const src = readFileSync(new URL('../client.mjs', import.meta.url), 'utf8')
  const m = /__ModuleLoader__\.load\(\s*\{[\s\S]*?\bid:\s*'([^']+)'/.exec(src)
  assert.ok(m, 'client.mjs 里没找到 __ModuleLoader__.load({ id })')
  assert.equal(m[1], pkg.name, `client.mjs 注册 id "${m[1]}" 与包名 "${pkg.name}" 不一致：client 半边会整块不挂载`)
})

test('client 半边注册的 slot 都真实存在于宿主 UI 包里', () => {
  // 宿主包名 → 声明这些 slot 的包。宿主升级改了 slot 名时这里会红，
  // 比"按钮忽然不见了"更容易定位。
  const known = new Set([
    'settings.section',
    'conversation.input.right',
    'shell.overlay',
    'conversation.session.header.actions',
  ])
  const src = readFileSync(new URL('../client.mjs', import.meta.url), 'utf8')
  const used = new Set([...src.matchAll(/ctx\.slots\.inject\('([^']+)'/g)].map((m) => m[1]))
  assert.ok(used.size > 0, 'client.mjs 没有注册任何 slot')
  for (const name of used) assert.ok(known.has(name), `client.mjs 注册了未知 slot "${name}"`)
})

test('真的执行一遍 client.mjs：按包名注册，且 apply 能挂上 4 个 slot', () => {
  // 上一条只做静态匹配（可能被注释里的示例骗过）。这里用一个最小
  // __ModuleLoader__ 真跑一遍浏览器脚本，把「注册 id → factory 执行 →
  // apply 里 inject 的 slot」整条链路走通；宿主改 slot 或改 loader 约定时
  // 这一步会先红，而不是等用户发现按钮没了。
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const src = readFileSync(new URL('../client.mjs', import.meta.url), 'utf8')

  const registered = []
  const prevLoader = globalThis.window
  globalThis.window = {
    __ModuleLoader__: { load: (r) => registered.push(r) },
  }
  try {
    // 浏览器脚本是 classic script：用 Function 求值，注入 window
    // eslint-disable-next-line no-new-func
    new Function('window', src)(globalThis.window)
  } finally {
    globalThis.window = prevLoader
  }

  assert.equal(registered.length, 1, '应当只注册一个模块')
  assert.equal(registered[0].id, pkg.name, '注册 id 必须等于包名')

  // 执行 factory：只要不抛错、导出的 apply 是函数，说明模块体是干净的
  const fakeReact = {
    createElement: () => null,
    useCallback: (f) => f,
    useEffect: () => {},
    useRef: () => ({ current: null }),
    useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
  }
  const mod = registered[0].factory((name) => {
    if (name === 'react') return fakeReact
    throw new Error(`未预期的 require: ${name}`)
  })
  assert.equal(typeof mod.apply, 'function')
  assert.deepEqual(mod.inject, ['slots'])

  // apply：收集它注册到哪些 slot 上
  const slots = []
  const ctx = {
    effect: (fn) => { fn() },
    slots: {
      inject: (name, fn) => { slots.push(name); fn() },
      register: () => () => {},
    },
  }
  mod.apply(ctx)
  assert.deepEqual(slots.sort(), [
    'conversation.input.right',
    'conversation.session.header.actions',
    'settings.section',
    'shell.overlay',
  ])
})
