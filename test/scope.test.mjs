/**
 * dsh-memory-fold · 工作区作用域（scope.mjs + 接线）
 *
 * 两件事：
 *   ① scope.mjs 的纯函数：键必须只由 cwd 决定，写法差异（大小写/斜杠/尾斜杠）要折叠成同一个键
 *   ② 接线真的按工作区分库：两个不同 cwd 的会话各写一条记忆，
 *      各自的库文件里只有自己的那条，注入块里也看不到对方的
 *
 * 跑：node --test test/*.test.mjs
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  wsKeyOf, canonicalPath, isUnsortedKey, cwdOfSession, sessionIdOf,
  SCOPE_WORKSPACE, SCOPE_GLOBAL, UNSORTED_KEY,
} from '../scope.mjs'

// ============================================================
// ① 纯函数
// ============================================================

test('canonicalPath：同一目录的不同写法归一，空值不硬凑', () => {
  assert.equal(canonicalPath('D:\\software\\AI\\DSH_DATA\\workspace'), 'D:/software/AI/DSH_DATA/workspace')
  assert.equal(canonicalPath('d:/software/AI/DSH_DATA/workspace/'), 'D:/software/AI/DSH_DATA/workspace')
  assert.equal(canonicalPath('  D:\\software\\AI\\DSH_DATA\\workspace//  '), 'D:/software/AI/DSH_DATA/workspace')
  assert.equal(canonicalPath(''), '')
  assert.equal(canonicalPath('   '), '')
  assert.equal(canonicalPath(null), '')
  assert.equal(canonicalPath(undefined), '')
  // 盘符大写、共享目录 \\
  assert.equal(canonicalPath('\\\\nas\\share\\a'), '\\nas/share/a'.replace(/^\\/, '/'))
})

test('wsKeyOf：键只由 cwd 决定（写法差异不分裂），不同目录不同键', () => {
  const a1 = wsKeyOf('D:\\software\\AI\\DSH_DATA\\workspace')
  const a2 = wsKeyOf('d:/software/AI/DSH_DATA/workspace/')
  const b = wsKeyOf('C:\\Users\\11249\\Documents\\Codex\\2026-11-09\\ni-3')
  assert.equal(a1, a2, '同一目录的不同写法必须是同一个键')
  assert.notEqual(a1, b)
  assert.match(a1, /^workspace-[0-9a-f]{16}$/, '键 = 末级目录名 + 16 位哈希，人要看得懂')
  assert.match(b, /^ni-3-[0-9a-f]{16}$/)
  // 空 cwd 不许退化成「根目录」：落到隔离桶
  assert.equal(wsKeyOf(''), UNSORTED_KEY)
  assert.equal(wsKeyOf(null), UNSORTED_KEY)
  assert.ok(isUnsortedKey(wsKeyOf('')))
  assert.ok(!isUnsortedKey(a1))
  // 前缀相同但目录不同，键必须不同（哈希兜住）
  assert.notEqual(wsKeyOf('D:\\a\\workspace'), wsKeyOf('D:\\b\\workspace'))
})

test('cwdOfSession：header 优先，其次 cwd，最后 requestHeader；都不炸', () => {
  assert.equal(cwdOfSession({ header: { cwd: 'D:\\x' } }), 'D:\\x')
  assert.equal(cwdOfSession({ cwd: 'D:\\y' }), 'D:\\y')
  assert.equal(cwdOfSession({ requestHeader: () => ({ config: { cwd: 'D:\\z' } }) }), 'D:\\z')
  assert.equal(cwdOfSession({ header: { cwd: '  ' }, cwd: 'D:\\y' }), 'D:\\y', '空的 header.cwd 要往下找')
  assert.equal(cwdOfSession(null), '')
  assert.equal(cwdOfSession({}), '')
  // 宿主字段可能是 getter，抛了也不能把注入打挂
  assert.equal(cwdOfSession({ get header() { throw new Error('boom') } }), '')
  assert.equal(sessionIdOf({ id: 'sess-1' }), 'sess-1')
  assert.equal(sessionIdOf({}), '')
})

// ============================================================
// ② 接线：两个工作区，两本账
// ============================================================

function fakeCtx(seed = {}) {
  const tools = new Map()
  const commands = new Map()
  const handlers = new Map()
  const promptContexts = []
  const routes = new Map()   // 'exact:/dsh-memory/star' → handler
  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
    tools: { register(t) { tools.set(t.name, t) } },
    systemPrompt: {
      context(o) { promptContexts.push(o); return () => {} },
      getContextOrder() { return undefined },
    },
    commands: { register(c) { commands.set(c.name, c) } },
    // 假 webServer：只为拿到注册进来的 handler，星图的作用域测试靠它
    webServer: {
      register({ kind, path, handler }) {
        routes.set(`${kind}:${path}`, handler)
        return () => routes.delete(`${kind}:${path}`)
      },
    },
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(fn)
      return () => {
        const list = handlers.get(event) || []
        const i = list.indexOf(fn)
        if (i >= 0) list.splice(i, 1)
      }
    },
    effect(fn) { try { return typeof fn === 'function' ? fn() : null } catch { return null } },
    provide(name, api) { ctx[name] = api },
    get(name) { return ctx[name] ?? null },
    inject() {},
    // seed 里可以预置服务（比如宿主的 sessions 活会话表）
    ...seed,
  }
  const emit = (session, event) => {
    for (const fn of handlers.get('session/event') || []) fn(session, event)
  }
  return { ctx, tools, commands, promptContexts, emit, routes }
}

/** 只带 cwd 的最小会话对象（作用域只认 header.cwd / cwd） */
const fakeSession = (id, cwd) => ({ id, header: { cwd }, surface: { nodes: [] } })

const LAYER_FILES = ['L1.json', 'L2.json', 'DL1.json', 'DL2.json', 'DL3.json']

/**
 * 一个库目录里所有「能读到」的条目正文。
 * ★ 刚写进来的条目还在 L1.tmp/<writer>.jsonl 里（要等整理才并进 L1.json），
 *   所以判定「写进哪个库」必须把两处都读，否则会误判成「没写进去」。
 */
function readLayerTexts(dir) {
  const out = []
  for (const f of LAYER_FILES) {
    const p = join(dir, f)
    if (!existsSync(p)) continue
    const items = JSON.parse(readFileSync(p, 'utf8')).items || []
    for (const it of items) out.push(String(it.text || ''))
  }
  const tmpDir = join(dir, 'L1.tmp')
  if (existsSync(tmpDir)) {
    for (const f of readdirSync(tmpDir)) {
      if (!f.endsWith('.jsonl')) continue
      for (const line of readFileSync(join(tmpDir, f), 'utf8').split('\n')) {
        if (!line.trim()) continue
        try { out.push(String(JSON.parse(line).text || '')) } catch { /* 坏行跳过 */ }
      }
    }
  }
  return out
}

async function bootPlugin(storeScope, seed) {
  const home = mkdtempSync(join(tmpdir(), 'dfold-scope-'))
  const store = join(home, 'store')
  mkdirSync(store, { recursive: true })
  mkdirSync(join(home, 'memory-tiers'), { recursive: true })
  writeFileSync(join(home, 'memory-tiers', 'config.json'), JSON.stringify({
    version: 2,
    storage: { dir: store, ...(storeScope ? { scope: storeScope } : {}) },
    compaction: { enabled: false },
    capture: { enabled: true },
    organize: { everyMin: 1440 },
    fold: { enabled: false },
  }), 'utf8')
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const mod = await import('../index.mjs')
  const host = fakeCtx(seed)
  mod.apply(host.ctx)
  return {
    home, store, host, mod,
    done: () => { if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome },
  }
}

test('接线：两个工作区的会话写记忆，各自落到自己的库，互相搜不到', async () => {
  const { home, store, host, done } = await bootPlugin()
  try {
    const cwdA = 'D:\\software\\AI\\DSH_DATA\\workspace'
    const cwdB = 'C:\\Users\\11249\\Documents\\Codex\\2026-11-09\\ni-3'
    const sessA = fakeSession('sess-A', cwdA)
    const sessB = fakeSession('sess-B', cwdB)

    const write = host.tools.get('memory_write')
    await write.execute({ text: 'A 工作区的结论：折叠块要留在原位' }, { agent: { session: sessA } })
    await write.execute({ text: 'B 工作区的结论：YT_Scan 的 artifactId 要小写' }, { agent: { session: sessB } })

    const dirA = join(store, 'workspaces', wsKeyOf(cwdA))
    const dirB = join(store, 'workspaces', wsKeyOf(cwdB))
    assert.notEqual(dirA, dirB, '两个工作区必须是两本账')
    const textA = readLayerTexts(dirA).join('\n')
    const textB = readLayerTexts(dirB).join('\n')
    assert.ok(textA.includes('A 工作区的结论'), 'A 的记忆要进 A 的库')
    assert.ok(!textA.includes('B 工作区的结论'), 'A 的库里不许有 B 的记忆')
    assert.ok(textB.includes('B 工作区的结论'))
    assert.ok(!textB.includes('A 工作区的结论'))

    // 根目录不该被当成共用库（只有 workspaces/ 与 folds/ 这类不分工作区的东西）
    assert.ok(!existsSync(join(store, 'L1.json')), 'workspace 模式下根目录不再放六层文件')

    // 注入块：A 的块里不许出现 B 的内容
    const memCtx = host.promptContexts.find((c) => c.name === 'memory-fold')
    assert.ok(memCtx, '记忆块 context 要挂上')
    const blockA = String(memCtx.text({ agent: { session: sessA } }) || '')
    const blockB = String(memCtx.text({ agent: { session: sessB } }) || '')
    assert.ok(blockA.includes('A 工作区的结论'), `A 的注入块应含 A 的记忆：${blockA.slice(0, 200)}`)
    assert.ok(!blockA.includes('B 工作区的结论'), 'A 的注入块里不许出现 B 的记忆')
    assert.ok(blockB.includes('B 工作区的结论'))
    assert.ok(!blockB.includes('A 工作区的结论'))

    // 检索：工具也要按会话作用域走（刚写的条目还在 L1，检索层不含 L1，
    // 所以这里只能验「搜不到对方的」，正面证据看上面的注入块与库文件）
    const search = host.tools.get('memory_search')
    const rA = String(await search.execute({ query: 'YT_Scan artifact', depth: 'full' }, { agent: { session: sessA } }))
    const rB = String(await search.execute({ query: '折叠块留在原位', depth: 'full' }, { agent: { session: sessB } }))
    assert.ok(!rA.includes('YT_Scan'), `A 里搜不到 B 的事：${rA.slice(0, 200)}`)
    assert.ok(!rB.includes('A 工作区的结论'), `B 里搜不到 A 的事：${rB.slice(0, 200)}`)

    // 登记表：拿不到 header 的旧会话靠它反查
    const wsIndex = JSON.parse(readFileSync(join(home, 'memory-tiers', 'workspaces.json'), 'utf8'))
    assert.equal(wsIndex.sessions['sess-A'].cwd, cwdA)
    assert.equal(wsIndex.sessions['sess-B'].cwd, cwdB)
  } finally {
    done()
  }
})

test('storage.scope=global：照旧共用一本账（旧行为要能一键退回）', async () => {
  const { store, host, done } = await bootPlugin(SCOPE_GLOBAL)
  try {
    const sessA = fakeSession('sess-GA', 'D:\\a')
    const sessB = fakeSession('sess-GB', 'D:\\b')
    const write = host.tools.get('memory_write')
    const wr = await write.execute({ text: '共用池里的一条：不管在哪个目录都看得到' }, { agent: { session: sessA } })
    const text = readLayerTexts(store).join('\n')
    assert.ok(text.includes('共用池里的一条'), `global 模式写在根目录（write=${wr} dir=${store} texts=${JSON.stringify(readLayerTexts(store))}）`)
    const memCtx = host.promptContexts.find((c) => c.name === 'memory-fold')
    const blockB = String(memCtx.text({ agent: { session: sessB } }) || '')
    assert.ok(blockB.includes('共用池里的一条'), 'global 模式下所有人都看得到')
    assert.ok(!existsSync(join(store, 'workspaces', wsKeyOf('D:\\a'))), 'global 模式不建工作区目录')
  } finally {
    done()
  }
})

test('拿不到 cwd 的会话落到隔离桶，不会写进任何一个真实工作区的库', async () => {
  const { store, host, done } = await bootPlugin(SCOPE_WORKSPACE)
  try {
    const unknown = { id: 'sess-unknown', surface: { nodes: [] } }
    const write = host.tools.get('memory_write')
    await write.execute({ text: '没有工作目录的会话写的' }, { agent: { session: unknown } })
    const bucket = join(store, 'workspaces', UNSORTED_KEY)
    assert.ok(readLayerTexts(bucket).join('\n').includes('没有工作目录的会话写的'),
      '没 cwd 就该进 _unknown 桶')
  } finally {
    done()
  }
})

// ============================================================
// ③ 星图：跟着会话走（?sid= / ?ws=），不是永远画「最近活跃」那本账
// ============================================================

const fakeReq = (url) => ({
  method: 'GET', url, headers: {}, socket: { remoteAddress: '127.0.0.1' },
})

function fakeRes() {
  return {
    statusCode: 0, headers: {}, body: '',
    setHeader(k, v) { this.headers[k] = v },
    end(b) { this.body += String(b == null ? '' : b) },
  }
}

test('星图：?sid= 按该会话的工作区取库，?ws= 优先，都不传退最近活跃', async () => {
  const { host, done } = await bootPlugin(SCOPE_WORKSPACE)
  try {
    const cwdA = 'D:\\software\\AI\\DSH_DATA\\workspace'
    const cwdB = 'C:\\Users\\11249\\Documents\\Codex\\2026-11-09\\ni-3'
    const sessA = fakeSession('sess-SA', cwdA)
    const sessB = fakeSession('sess-SB', cwdB)
    const write = host.tools.get('memory_write')
    await write.execute({ text: 'A 库独有：折叠块要留在原位' }, { agent: { session: sessA } })
    await write.execute({ text: 'B 库独有：YT_Scan 的 artifactId 要小写' }, { agent: { session: sessB } })

    const star = host.routes.get('exact:/dsh-memory/star')
    assert.ok(star, 'webServer 可用时星图路由必须注册上')
    const get = async (url) => {
      const res = fakeRes()
      await star(fakeReq(url), res)
      assert.equal(res.statusCode, 200, `状态码 ${res.statusCode}：${res.body.slice(0, 160)}`)
      return res.body
    }

    const bodyB = await get('/dsh-memory/star?sid=sess-SB')
    assert.ok(bodyB.includes('B 库独有'), '带 sid=B 就该画 B 那本账')
    assert.ok(!bodyB.includes('A 库独有'), 'B 的星图里不许出现 A 的记忆')
    assert.ok(bodyB.includes(`"key":"${wsKeyOf(cwdB)}"`), '数据里要有 B 的工作区键')
    assert.ok(bodyB.includes('id="wsSel"'), '页面要有库切换下拉')
    assert.ok(bodyB.includes('id="libLabel"'), '页面要写明当前是哪本账')

    const bodyA = await get('/dsh-memory/star?sid=sess-SA')
    assert.ok(bodyA.includes('A 库独有'))
    assert.ok(!bodyA.includes('B 库独有'), 'A 的星图里不许出现 B 的记忆')

    // ?ws= 直接给键时压过 sid：页面里手选工作区走的是这条
    const bodyByWs = await get(`/dsh-memory/star?ws=${wsKeyOf(cwdA)}&sid=sess-SB`)
    assert.ok(bodyByWs.includes('A 库独有'))
    assert.ok(!bodyByWs.includes('B 库独有'))

    // 都不传 / 未知 sid：退「最近活跃的库」，不许炸
    for (const url of ['/dsh-memory/star', '/dsh-memory/star?sid=nope-not-registered']) {
      const body = await get(url)
      assert.ok(body.includes('记忆星图'), `${url} 也要能正常出页面`)
    }

    // /star/data 是页面 30 秒自动刷新走的路，作用域同样要跟 sid 走
    const dataRoute = host.routes.get('exact:/dsh-memory/star/data')
    assert.ok(dataRoute, '/star/data 也要注册上')
    const resData = fakeRes()
    await dataRoute(fakeReq('/dsh-memory/star/data?sid=sess-SB'), resData)
    const j = JSON.parse(resData.body)
    assert.equal(j.label, cwdB, `label 应是 B 的工作目录，实际 ${j.label}`)
    assert.ok(Array.isArray(j.workspaces) && j.workspaces.length >= 2, '下拉要列出所有工作区的库')
    assert.ok(j.workspaces.some((w) => w.key === wsKeyOf(cwdB) && w.active), 'B 要被标成当前库')
  } finally {
    done()
  }
})

// ★ 真出过的问题：刚切到某个会话、还没发消息就打开星图 → 登记表里没有这个 sid →
//   旧逻辑退回「最近活跃的库」，表现是「进 ni-3 会话，左上角却是 workspace 那本账」。
//   现在要能从宿主的活会话表里把 cwd 捞出来，当场定库并登记。
test('星图：sid 没登记时用宿主活会话的 cwd 定库，不冒充最近活跃的库', async () => {
  const cwdA = 'D:\\software\\AI\\DSH_DATA\\workspace'
  const cwdB = 'C:\\Users\\11249\\Documents\\Codex\\2026-11-09\\ni-3'
  const { store, host, done } = await bootPlugin(SCOPE_WORKSPACE, {
    // 宿主 SessionStore：这个会话从没在插件里跑过一轮，但它知道自己属于谁
    sessions: { get: (id) => (id === 'sess-late' ? { id, header: { cwd: cwdB } } : undefined) },
  })
  try {
    // 先把「最近活跃的库」推成 A：不然后面的断言可能被默认值蒙对
    const write = host.tools.get('memory_write')
    await write.execute({ text: 'A 库独有：折叠块要留在原位' }, { agent: { session: fakeSession('sess-A', cwdA) } })

    const dataRoute = host.routes.get('exact:/dsh-memory/star/data')
    const res = fakeRes()
    await dataRoute(fakeReq('/dsh-memory/star/data?sid=sess-late'), res)
    assert.equal(res.statusCode, 200)
    const j = JSON.parse(res.body)

    const dirB = join(store, 'workspaces', wsKeyOf(cwdB))
    assert.equal(j.dir, dirB, `该画 B 那本账，实际 ${j.dir}`)
    assert.equal(j.label, cwdB, `当前库标签应是 B 的工作目录，实际 ${j.label}`)
    assert.equal(j.note, '', 'sid 解析成功时不该出现「退回了最近活跃的库」这类说明')

    const bRec = j.workspaces.find((w) => w.key === wsKeyOf(cwdB))
    const aRec = j.workspaces.find((w) => w.key === wsKeyOf(cwdA))
    assert.ok(bRec && bRec.active, 'B 要被标成当前库')
    assert.equal(bRec.empty, true, 'B 库是空的，下拉里要标出来（不然只剩背景尘埃，点不动也没解释）')
    assert.equal(aRec.empty, false, 'A 库有记忆，不该被标成空库')
  } finally {
    done()
  }
})
