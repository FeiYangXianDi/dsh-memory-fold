# dsh-memory-fold

给 [DeepSeek Harness](https://github.com/deepseek-ai) 用的**六层记忆 + L1 原地折叠**插件。

它是在 `dsh-memory-tiers`（原版六层记忆）之上做的融合版：

- **六层记忆原样保留**：L1 即时层 / L2 巩固层 / L3 长期视图 / DL2 原文库 / DL1 遗忘池 / DL3 摘要库，
  以及记忆接管（冷历史换成 `[[MEM_REF:xxx]]` 占位）、工作模式、人格槽位、记忆星图、配置页，全部沿用；
- **新增 L1 原地折叠**：六层分流做完之后，把 L1 里**最旧的一整段已经用完的对话**原地折成一个
  带唯一 ID 的摘要块，原文逐字落到本地磁盘，随时可逆解压；
- **多代蒸馏（2.1.0）**：块堆到一定体量就把队首连续的几个块合成一个更高的块（tier-1 → 2 → 3），
  常驻摘要随会话长度**亚线性**增长 —— 否则 100 次折叠就是 100 个块头+摘要，折叠的收益会被自己的块头吃回去；
- **需求侧触发（2.1.0）**：不只按绝对字数折，而是「窗口填充 ≥ 比例」**且**「自上次折叠以来涨够门槛」才折，
  只压已经用完的增量；折叠前先去掉重复的工具输出；
- **不接任何代理转发**：没有 bili-gate、没有包体校验、不拦截模型请求，只保留折叠算法本身。

`memory.mjs`（六层引擎）与原生**逐字节相同**，所以**原有记忆数据继续可用**，
配置文件也仍然读 `<DSH_HOME>/memory-tiers/config.json`。

---

## 三条硬性质

改代码前先把这三条想清楚，破一条就不是这个插件了：

1. **顺序不变** —— 折叠块落在被折那段**原来的位置**，前后消息一条不动；
   而且只折「最旧的一段」（块只会一个个往后排队），所以已折部分的字节逐轮不变，
   可复用的前缀缓存不会被打断。这是「保护前缀缓存」的实现方式，不是顺带的好处。
2. **唯一 ID + 可逆** —— 每块一个 `fb_…` ID，原文（连同被遮蔽的系统注入快照）一条不漏写进
   `<storage.dir>/folds/blocks/<id>.json`；`decompress` 能还原成原文。
   落盘成功才允许替换历史——原文没写下来就绝不丢历史。
3. **只碰 L1** —— 系统提示、人格、记忆注入块、`[[MEM_REF:...]]` 占位、已有折叠块、已解压段，
   一律不参与**消息折叠**；任务意图（第一条真人消息）与尾部保护区永远留在上下文里。
   多代蒸馏也只发生在 L1 的块这一层（把 L1 里的块合成更高的块），不下探到别的层。
   下沉到 DL 库的历史**只能检索，不能 decompress 还原**（它已经不是原文存放处了）。

---

## 文件

| 文件 | 干什么 |
|---|---|
| `memory.mjs` | 六层记忆引擎：读写、分流/融合/遗忘、检索、注入块（**与原生逐字节相同**） |
| `scope.mjs` | **新增**：工作区作用域。会话工作目录 → 稳定的库目录键（`slug-sha256前16位`） |
| `fold.mjs` | **新增**：折叠引擎。选区规划（消息折叠 + 多代蒸馏）、触发闸门、去重、摘要、落盘、替换表面、解压、检索 |
| `index.mjs` | dsh 适配：订阅事件、注入上下文、8 个工具、`/memory` 与 `/context` 命令、装载诊断 |
| `llm.mjs` | 模型层：OpenAI 兼容 HTTP +「跟随当前会话模型」通道；**新增** `foldSummary` / `distillSummary` |
| `settings.mjs` | 配置：唯一字段表 + 读写迁移 + 配置页接口；**新增「折叠」组 19 项** |
| `client.mjs` | 配置页（设置 → 记忆）与会话模式标记，字段全部由服务端 schema 渲染 |
| `star.mjs` | 记忆星图页面与数据函数 |
| `cordis.patch.yml` | 告诉 dsh 把这个包装进配置树 |
| `test/` | `fold.test.mjs`（引擎 34 条）、`plugin.test.mjs`（接线 6 条）、`session.test.mjs`（会话模型通道 10 条）、`scope.test.mjs`（工作区隔离 6 条） |
| `README-memory-tiers.md` | 原版 README，留作对照（六层语义以它为准） |

---

## 工作区隔离（每个目录一本账）

默认 `storage.scope = workspace`：**一个会话工作目录 = 一份独立的六层记忆库**。

```
<storage.dir>/
  workspaces/<slug>-<sha256前16位>/   ← 每个 cwd 一份：L1/L2/L3/DL1/DL2/DL3 + vectors/ + graveyard/
  folds/                              ← 折叠块（按会话隔离，不分工作区）
  archive/                            ← /memory reset 与迁移备份
```

- **键只由 cwd 决定**：`D:\a` 与 `d:/a/` 是同一个库（大小写/斜杠/尾斜杠归一），不同目录必然不同库。
- **分账在存储层**：每个工作区跑自己的引擎实例，不是「一个库里加 where 过滤」——
  所以不存在「某条读路径漏了过滤」这种漏网，分流/融合/摘要也各在各的工作区里做。
- **拿不到 cwd 不猜**：落到 `workspaces/_unknown/` 这个隔离桶，绝不回退到进程 cwd。
- 读侧同一套作用域：注入块、`memory_search`、`/memory status`、配置页都按会话的库走
  （配置页可加 `?ws=<键>` 指定看哪个工作区的库，键见 `GET /dsh-memory/api/workspaces`）。
- 想退回老行为（所有目录共用一份）：`storage.scope = global`，改完重载插件。

> 一次性迁移（把老的「全局单池」历史按来源工作区归位）用的两个脚本在
> `D:\software\AI\DSH_DATA\workspace\`：`_fold_attr_map.mjs`（在会话日志里按正文指纹判来源，
> 结果落 `_fold_attr.json`）+ `_fold_scope_migrate.mjs`（按判定结果拆库，`--apply` 才落盘，
> 旧文件备份到 `archive/pre-scope-<时间>/`，兜底归位的条目逐条记进 `_fold_scope_migration.json`）。
> 判定是「唯一命中才算数」，两个工作区都命中的当冲突不猜。

---

## 装上

```bash
# 1) 先停用/卸载原版 dsh-memory-tiers（两者会抢同一个配置目录和同一批指令）
# 2) 在 dsh 的 profile 里 link 这个包（包根目录 = 本目录）
pnpm add "link:<这个目录的绝对路径>"
# 3) 重载插件
```

装完 `设置 → 记忆` 里能看到「折叠」分组（19 项）。会话里 `/memory status` 与 `/context status`
能立刻看到折叠有没有生效。

> 配置目录**故意**沿用 `<DSH_HOME>/memory-tiers/`（`config.json` / `log.txt` / `status.json` /
> `sessions.json`），这样原有配置与记忆库不用搬。代价是原插件必须停用。

---

## 流程里折叠在哪

原版七步：**收**（写 L1）→ **分**（分类 + 摘要 + 分流）→ **合**（融合去重）→
**沉**（L2 满了再压）→ **忘**（清理，先写台账）→ **喂**（注入块）→ **替**（压缩历史）。

本版在后面加一步，顺序是硬要求（用户口径：「六层分流完成之后」才折 L1）：

```
一轮结束 → ① 收进 L1 → ② 压缩历史（写成功才丢，占位带 [[MEM_REF:id]]）
        → ③ organize()（分/合/沉/忘）→ ④ 折叠（消息折成块）→ ⑤ 多代蒸馏（块再合成块）
```

④ 只在**没有整段接管**的时候真会折：`compaction.keepTurns=0` 时表面上只剩一条占位，
没有可折的东西（计划器返回 `no-range`，日志留痕）。真正会折的是：

- `compaction.enabled=false`（不接管，历史原样保留）；
- `compaction.keepTurns>0`（留几轮原文，但前面越积越多）；
- 工作模式 / 已豁免会话 —— 但默认**不折**（它们的承诺是「历史一点都不动」），
  要保护这类长会话得显式打开 `fold.inWorkMode`。

---

## 折叠怎么选、怎么折

### 选区（`planFold`）

```
[系统提示][意图][ ……可折区…… ][尾部保护区]
            ↑ 从这里开始   ↑ 最后 keepRecentMsgs 条不折
```

- **跳过**最前面的系统提示 / 开发者消息，以及意图消息（`fold.protectIntent`）；
- **跳过**头部已有的折叠块、`[[MEM_REF:...]]` 占位（所以块只会往后排队，前缀不动）；
- 从第一个可遮蔽节点往后取**连续**一段，遇到下一个「硬边界」就停：
  系统消息、`[[MEM_REF:...]]` 占位、已有的折叠块、已解压段；
- 边界必须合法：**不把 assistant 的 tool-call 和它的 tool/result 切开**
  （否则下一次请求就是「有调用没结果」），也**不以真人消息收尾**；
- 单块体量受 `fold.maxSpanChars` 约束，太大就往前收；不足 `fold.minSpanChars` 就不折。

### 触发闸门（什么时候折，`shouldFold`）

三个条件**同时**满足才折（`fold.mjs` 的 `shouldFold`；每条都可以单独关掉）：

| 条件 | 配置 | 作用 |
|---|---|---|
| ① 绝对下限 | `fold.triggerChars` | 兜底：不到这个字数就不折。窗口探测失败时也不会退化 |
| ② 窗口填充 | `fold.windowChars` × `fold.minFillRatio` | 真到该压的时候了才压；换模型只需改窗口字数，不用重新猜阈值 |
| ③ 增速门 | `fold.growthGateChars` | 自上次折叠以来**至少涨这么多字**才允许再折 |

为什么要有③：折完一次后表面会掉到线以下，如果不看「涨了多少」，几轮之后又越线 → 反复折很小的增量。
那样既费钱，**又最容易折走正在用的内容**（这一段就是「块出来了但模型忘事」的根因）。
增速门保证每次折的是一整段已经消费掉的增量，而不是每轮去啃刚写下的那几句。

基线（上次折完的字数）按会话存在 `folds/state.json`，只有真的折成功（或蒸馏成功）才更新。
`/context status` 的【触发闸门】一行会直接写「还差多少字 / 卡在哪一条」。

### 折叠前先去重

同一段工具输出在一个区间里出现多次（重复读同一个文件、同一条命令）时，**只保留一份进摘要**
（`fold.dedup`，默认开）。摘要字数花在复述重复内容上等于白花；
原文照样一条不漏落盘，去重只影响「进摘要的内容」，不影响可逆性。被去掉几条会记在块里，
送审转录里也会写明「另有 N 条内容完全相同的工具输出已省略」。

### 什么进摘要、什么只是被遮蔽

| 节点 | 能被遮蔽 | 进摘要 | 原文落盘 |
|---|---|---|---|
| 真人消息 / 模型回复 / 工具结果 | ✅ | ✅ | ✅ |
| 系统注入快照（runtime-context、技能目录、时间上下文） | ✅（下一轮会重新注入） | ❌ | ✅ |
| 系统提示 / 开发者消息 | ❌ | ❌ | — |
| `[[MEM_REF:...]]` 占位 | ❌ | ❌ | — |
| 折叠块 / 已解压段 | ❌ | ❌ | — |

四种「不参与折叠」各自有不同含义，别混：**不进摘要**不等于**不能被遮蔽**，
而原文一律落盘，所以「不参与折叠」与「可逆」同时成立。

### 折叠块长什么样（写进会话的那一条）

```
[[FOLD:fb_m9x2k1a3q7]] 折叠块（L1 即时层 · 原地折叠）
覆盖 2026-11-28 21:40 ~ 2026-11-28 22:05 · 14 条消息 · 8,420 字
主题：用户：帮我把折叠做完：先读 a.mjs…
摘要：
- 决定：块必须留在原位，已折前缀逐字不变…
原文 8,420 字已逐字保存：要看全文调用 decompress {id:"fb_m9x2k1a3q7"}，
只想拿文件用 decompress {id:"fb_m9x2k1a3q7", mode:"file"}（不占上下文）。
摘要由模型生成
```

块头里的时间、条数、字数都是**造块那一刻定死**的——它属于可复用前缀，每轮重算等于每轮丢缓存。

### 多代蒸馏：块再合成块（tier-1 → 2 → 3）

只折最旧的一段，会让块在队首一个接一个排队。长会话里块数线性增长，而**每块都带块头**，
于是「折了 100 次」= 100 份块头 + 100 段摘要常驻上下文 —— 折叠的收益被自己的开销吃回去。

多代蒸馏就是补这一层（billion-context 的「散文上的 LSM 树」）：

```
[系统][意图][tier-3][tier-2][块][块][块][ …原文… ][尾部保护区]
                      ↑ 队首连着的块累计超过预算 → 合成更高一层的块
```

- 判据（`planDistill`）：队首**连续**的块累计 ≥ `fold.blockBudgetChars`（默认 12000 字）
  且至少 `fold.minBlocksPerMerge`（默认 3）个 → 合成 `tier = 最大层 + 1`；
  顶层块（`fold.maxTier`，默认 3）不再被吞；一次最多吞 `fold.maxBlocksPerMerge` 个。
- 为什么这样仍然前缀安全：替换区间是**连续的一段块**，落点是其中第一个块的位置，
  这段之前逐字不变 —— 和折消息是同一个操作，只是输入从消息换成了块。
- 新块的记录里带 `sourceBlockIds`（谱系）与 `generation`；**源块不删除、只标 `active:false`**
  并记 `mergedInto`，所以随时能解一层捞回来。
- 每合并一次，常驻块数少 (K−1) 个，摘要体量因此随会话长度**亚对数/亚线性**增长。
- 模型的 prompt 用的是另一套（`llm.distillSummary`）：**搬家而不是抽象** ——
  上一层摘要里的路径、数值、报错串要整段抄过去，只压重复与过程，不许再抽象一次。

块头长这样：

```
[[FOLD:fb_k2n8x1p0zz]] 蒸馏块（L1 即时层 · 多代蒸馏 tier-2）
合并 4 个块 · 覆盖 2026-11-29 09:10 ~ 2026-11-29 14:32 · 原 51,204 字 / 96 条消息
主题：折叠插件：多代蒸馏…
摘要：
- …
摘要由模型搬家式合并（只压重复与过程，不重新抽象）
想看这一层合并前的 4 个分块：decompress {id:"fb_k2n8x1p0zz"}（按原位置放回）；
想要全部原文：decompress {id:"fb_k2n8x1p0zz", mode:"file"}（递归取出所有后代原文写成一个文件，不占上下文）。
```

### 摘要由谁写

- 有模型（`fold.useModel` 且 summary 阶段可用）：走 `llm.foldSummary`，
  prompt 按 KEEP/DROP 规则写死：路径行号、签名、承重代码、精确报错串、精确数值、
  带理由的决定、用户约束与纠正**必须逐字保留**；结论已拿到的冗长日志、重复读取、
  死胡同过程（留教训）可以压掉。
- 没模型 / 关掉模型摘要：退回**抽取式**摘要——真人说的全留、模型说的留头尾、
  工具结果留首末行，并写明「另有 N 行过程细节未列入，原文可解压取回」。
- 两种情况下原文都落盘，都能解压。**没有任何模型也绝不假装整理过**（原版同一条规矩）。

### 解压（两种模式）

| 模式 | 做什么 | 什么时候用 |
|---|---|---|
| `inline`（默认） | 把原文按原有顺序放回上下文，**替换那条折叠块**（顺序不变） | 真的要接着用这段原文 |
| `file` | 只把原文写成 `<storage.dir>/folds/files/<id>.md`，返回路径 | 块很大、只想核对细节 |

tier-2/tier-3 块上这两种模式各降一层 / 全展开：

| 块 | `inline` | `file` |
|---|---|---|
| tier-1 | 放回原文条目 | 原文 `originals` 全量写出 |
| tier≥2 | **解一层**：把它合并掉的那几个块的摘要按原顺序放回上下文，源块重新标成「在用」 | **递归**取出所有后代原文（多层合并后仍能拿回逐字原文），带「来自块 xxx」标注 |

`inline` 超过 `fold.maxInlineChars`（默认 20000 字）会**自动改走 file**；
块已经被后续压缩/接管移出上下文时也自动走 file（原文永远在磁盘上）。
递归里读不到的源块会在文件头上写「⚠ 有 N 个源块读不到」，不静默丢。

---

## 工具与指令

### 工具（模型可调用）

| 名字 | 干什么 |
|---|---|
| `memory_write` / `memory_search` / `memory_attend` / `memory_forget` / `memory_stats` | 原版五个，语义不变（`memory_stats` 多了一行折叠概况） |
| **`compress`** | 现在就折：把最旧的已用完的一段折成块（可带 `keepRecentMsgs`、`topicHint`） |
| **`decompress`** | 取回原文：`{id, mode: inline\|file\|list}`；省略 `id` 或 `mode:"list"` 时列出所有块 |
| **`context_search`** | 在被折叠的历史里检索（块主题 + 摘要 + 落盘原文） |

> `memory_search` 查长期记忆库，`context_search` 查折叠块，别串。

### 指令

| 指令 | 作用 |
|---|---|
| `/memory status` | 六层 + 整理 + 注入 + 历史替代 + 折叠 + 本会话接管状态 |
| `/memory anchor [off]` | 把本会话钉住：历史不再被接管、也不再折叠（= 工作模式）；`off` 解除 |
| `/memory compact` | 立刻整理一轮（分 / 合 / 沉 / 忘），打印前后分层条数 |
| `/memory context [all]` | 导出「模型这一轮收到什么」（默认写 `context.txt`，`all` 直接刷屏） |
| `/memory list` | 看六层记忆条目 |
| `/memory star` | 记忆星图地址 |
| `/memory reset [confirm]` | 清空六层（**挪**进 `archive/reset-<时间>/`，不删除；折叠块不动） |
| **`/context compress [多留N条]`** | 立刻折一次（折完若队首块够厚会自动蒸馏一层） |
| **`/context distill [主题]`** | 立刻把队首连续的块合成一个更高层的块（手动触发，不看预算） |
| **`/context decompress [id] [file\|inline]`** | 不带 id 时列出所有块；tier≥2 的块 inline 是「解一层」，file 是「取全部后代原文」 |
| **`/context search <关键词>`** | 在折叠块与落盘原文里检索 |
| **`/context status`** | 可见上下文条数/字数、**触发闸门还差多少**、各层块数与常驻摘要字数、折叠库统计 |

---

## 配置（设置 → 记忆 → 折叠）

| 字段 | 默认 | 说明 |
|---|---|---|
| `fold.enabled` | `true` | 折叠总开关 |
| `fold.autoOnTurnEnd` | `true` | 每轮结束自动折；关掉就只靠工具/命令 |
| `fold.triggerChars` | `60000` | 绝对下限：可见正文超过这么多字才考虑折（≈3 万 token） |
| `fold.windowChars` | `0` | 模型窗口字数（字 ≈ token × 2）；`0` = 不启用填充判据 |
| `fold.minFillRatio` | `0.45` | 窗口用到这个比例才开始折（只在 `windowChars>0` 时生效） |
| `fold.growthGateChars` | `22500` | 增速门：距上次折叠至少再涨这么多字才允许再折；`0` = 不启用 |
| `fold.keepRecentMsgs` | `24` | 尾部保护区：最近这么多条不动 |
| `fold.minSpanChars` | `8000` | 可折区不足这么多字就先不折（太小会造出一堆碎块） |
| `fold.maxSpanChars` | `40000` | 单块最多揽多少字（超了下次再折剩下的） |
| `fold.summaryChars` | `900` | 抽取式摘要的预算 |
| `fold.useModel` | `true` | 关掉/模型不可用时退回抽取式 |
| `fold.protectIntent` | `true` | 第一条真人消息永不折 |
| `fold.maxInlineChars` | `20000` | 解压回上下文的上限，超了自动走文件 |
| `fold.dedup` | `true` | 折叠前去掉重复的工具输出（只影响摘要，原文照旧全存） |
| `fold.distill` | `true` | 多代蒸馏总开关（块再合成块） |
| `fold.blockBudgetChars` | `12000` | 队首块累计到这么多字才合一层 |
| `fold.minBlocksPerMerge` | `3` | 一次至少合并几块 |
| `fold.maxBlocksPerMerge` | `12` | 一次最多合并几块 |
| `fold.maxTier` | `3` | 最高层数（`2` = 只做一层合并） |

另有一个不在页面上的开关 `fold.inWorkMode`（默认 `false`）：让工作模式 / 已豁免会话也受折叠保护。
默认关，是为了不改「工作模式不动历史」这个承诺。

`<storage.dir>/folds/` 下：`blocks/<id>.json`（真源，含谱系 `sourceBlockIds`）、
`files/<id>.md`（解压落地）、`ledger.jsonl`（造块/蒸馏/解压/`[[MEM_REF:...]]` 台账，可审计）、
`state.json`（每会话的折叠基线，增速门用）。

---

## 与 billion-context 的异同

**同样的**：增量折叠（只压上次折叠以来的新增）、块唯一 ID、原文可逆取回、
摘要工艺的 KEEP/DROP 规则、「压缩调用本身不进历史」、
**多代分层蒸馏（tier-1 → 2 → 3）**、**需求侧触发（窗口填充 + 增速门）**、折叠前去重。

**刻意不同的**：

| 方面 | billion-context | 本插件 |
|---|---|---|
| 接入方式 | 代理 / 改写请求 | **无转发**：直接改 dsh 的会话表面（`surfaceOp: replace`） |
| 包体校验 | 8MB 限制 | 无（不涉及） |
| 层级 | tier-1 → 2 → 3，模型可指定任意区间 | tier-1 → 2 → 3，但**只沿队首往后排队**（保证前缀安全），层数上限 3 |
| 消息 ID | 改写消息，注入 `mNNNNN` 引用标签 | 不改写历史消息 ID，靠折叠块 ID 寻址 |
| 折叠范围 | 可由模型指定任意中间区间 | 只折**最旧的一段**（保证前缀缓存与前缀安全） |
| 解压语义 | 重新激活块的来源并停用该块 | 同左（tier≥2 解一层；`file` 递归取全部后代原文） |
| 与长期记忆关系 | 无 | 与六层记忆同一 `storage.dir`，占位 `[[MEM_REF:...]]` 是折叠加的硬边界 |
| 缓存度量 | 有命中率归因（`/acp-cache`） | **暂无**（下一步） |

---

## 排障

日志在 `<DSH_HOME>/memory-tiers/log.txt`（UTF-8；PowerShell 5.1 的 `Get-Content` 要加 `-Encoding UTF8`），
状态在 `status.json` 的 `fold` 段。

| 关键字 | 含义 |
|---|---|
| `FOLD_OK id=… shadowed=… summarized=… dups=… by=model\|extractive` | 一次成功折叠（`dups` ≥ 0 表示这次去重掉了几条重复工具输出） |
| `FOLD_SKIP reason=no-range\|too-small\|under-trigger\|under-fill\|under-growth\|disabled` | 为什么没折（`no-range` 最常见：历史已被整段接管；`under-growth` 是增速门：还没涨够） |
| `FOLD_SKIP reason=session-work` | 本会话是工作模式/已豁免（要折就开 `fold.inWorkMode`） |
| `FOLD_DISTILL id=… tier=… sources=… chars=… by=…` | 一次多代蒸馏（几个块 → 一个更高层的块） |
| `FOLD_DISTILL_SKIP reason=under-budget\|too-few\|no-blocks\|max-tier` | 为什么没蒸馏（最常见是 `under-budget`，块还不够厚） |
| `FOLD_SAVE_FAIL` / `FOLD_REPLACE_FAIL` | 落盘失败（没有替换历史）/ 写表面失败（原文已存盘，可重试） |
| `FOLD_MODEL_FAIL` / `FOLD_DISTILL_MODEL_FAIL` | 摘要/蒸馏模型失败 → 自动退回抽取式（折叠照做） |
| `FOLD_DECOMPRESS id=… mode=inline\|file(auto\|detached)` | 解压结果与原因（多层时带 `tier=`） |
| `FOLD_STATE_FAIL` | 基线写不进 `folds/state.json`（增速门会退化成「每轮重新判断」，不影响正确性） |
| `COMPACT_OK … ref=mref_…` | 历史接管写完，占位里带了哪个 `[[MEM_REF:]]` |
| `SESSION_STATE OK provider/model` | 会话模型通道可用（只在状态变化时记一次） |
| `SESSION_STATE provider "x" 没有已注册的 adapter …` | **会话模型跳过了**，折叠摘要退回抽取式（见下方第 3 条） |
| `SESSION_DOWN 连续失败 N 次，熔断 60 秒` | 会话模型连续失败，已停手 60 秒，别再无谓重试 |

常见现象：

- **一直不折**：先看 `/context status` 的【触发闸门】一行——它会写清卡在哪一条：
  绝对下限（`triggerChars`）、窗口填充（`windowChars × minFillRatio`）、还是增速门（`growthGateChars`）。
  三条都过还不折，再看尾部保留是不是把可折区吃完了（`fold.keepRecentMsgs`）。
- **块很多但上下文还是涨**：看【折叠块】那行的各层块数。如果全在 tier-1，
  说明蒸馏没触发（`fold.distill` 关了，或块累计还没到 `fold.blockBudgetChars`）；
  想立刻压一次用 `/context distill`。
- **块出来了但模型好像"忘事"**：先看是不是折掉了还在用的内容——调大 `keepRecentMsgs`
  或调小 `maxSpanChars`；也可以 `decompress` 那一块验证原文完好。
- **块出来了，但摘要全是「抽取式」**：`/context status` 的【折叠摘要】一行会直接写原因。
  最常见的是会话模型通道不可用（`fold.useModel` 是开的，可它跟的会话模型没就绪），
  这时摘要按设计退回抽取式——原文照样全部落盘、照样能解压，只是摘要没那么精炼。
  修好会话模型后下一块就会用模型摘要，不需要重装。
- **解压没回到上下文，给的是文件路径**：原文超过 `fold.maxInlineChars`，
  或该块已被后续压缩/接管移出表面（`reason=detached`）。
- **工作模式下完全不折**：默认行为（不替用户改承诺），需要就开 `fold.inWorkMode`。

### 三条排障要点（2.0.1 补）

**1. `no adapter registered for provider "xxx"` 刷满日志**

`agentDefaultModel` 里存的只是一个 `{provider, model}` **字符串**，它不保证那个
provider 现在还挂着 adapter。profile 换过 provider、或插件被卸过之后，它会继续
返回一个早已没有 adapter 的名字（本机实测是 `opencode2api`）。

2.0.1 起，调用前先用 `llm.listProviders()` 对一遍：**对不上就一次都不发起**，
直接判不可用并留一行 `SESSION_STATE` 说明原因。以前是每批分类/摘要都去撞一次墙，
一轮几十条 `MODEL_FAIL`，把真正有用的日志全埋掉。

> 这是**优雅降级**，不是报错：记忆照常写、折叠照常做，只是摘要退回抽取式。
> 把 profile 里的 `agent-default-model` 改回一个真实存在的 provider，最长 5 秒自动恢复。

**2. `会话模型调用失败` 挂 90 秒**

摘要阶段的超时配的是 90 秒（`summaryTimeoutMs`），实测出现过一次 90002ms 的调用
把一整轮对话挂住。2.0.1 起单次调用被 `maxTimeoutMs`（默认 60 秒）封顶。
需要更久可以调大，但**不建议超过 60 秒**：记忆整理是后台工作，不该拖住对话。

**3. 连续失败之后还在反复重试**

上游 5xx / 网络抖动时，连续失败 3 次就熔断 60 秒（`SESSION_DOWN`），
熔断期内直接快速失败、不再发起请求；成功一次即清零计数。

---

## 已验证

| 项 | 结果 |
|---|---|
| 折叠引擎单测 `test/fold.test.mjs` | **34 / 34 通过**（顺序不变、多次折叠排队、tool-call 不切开、MEM_REF 硬边界、先存后换、解压两种模式、抽取式摘要保数字、三闸门触发、去重、多代蒸馏与 tier-2 解压/递归取原文） |
| 接线集成测试 `test/plugin.test.mjs` | **3 / 3 通过**（8 工具 + 2 指令注册、一轮结束 收→整理→折 全链路、`/context`、`/memory` 子命令） |
| 会话模型通道单测 `test/session.test.mjs` | **10 / 10 通过**（无 adapter 时零调用、原因只留痕一次、adapter 回来能恢复、熔断与恢复、超时封顶、`resolveStage` 必给 reason） |
| 与原版存储兼容 | `memory.mjs` 与原生 SHA256 完全一致；真实记忆库复制后读出 `L1=6 L2=96` 共 102 条，注入块 3573 字正常 |
| 与现有配置兼容 | 真实 `config.json` 过 `normalize()`：**0 error / 0 ignored**，原有 60+ 项数值不变，仅补齐「折叠」组默认值 |
| 多代蒸馏的效果（60 轮同负载模拟，`_fold_sim.mjs`） | 关：块 **29** 个 / 常驻摘要 **33,759** 字 / 可见 39,454 字，每 10 轮线性 +5.8k；开：块 **9** 个 / 常驻摘要 **10,520** 字 / 可见 **16,215** 字，并在 30 轮后**封顶**（50 轮回到 10,376） |

跑测试：

```bash
node --test test/*.test.mjs
# 或在受限沙箱里（不允许 spawn 子进程）逐个跑：
node test/fold.test.mjs && node test/plugin.test.mjs && node test/session.test.mjs
```

---

## 版本

`2.2.0`：按工作区隔离记忆库（**每个会话工作目录一本账**），六级记忆不再全区共用一个池。

- 新增 `scope.mjs`：`cwd` → 库目录键（`slug-sha256前16位`），只做等价折叠（大小写/斜杠/尾斜杠），
  拿不到 cwd 一律进 `workspaces/_unknown/`，绝不回退进程 cwd。
- `index.mjs` 改成「一库一引擎 + 异步上下文定位」：`mem.xxx()` 的调用点一行没改，
  作用域由 `AsyncLocalStorage` 跟着事件的异步链走——两个工作区的会话交替跑也不会写错库。
  注入（`systemPrompt.context`）、5 个记忆工具、`/memory` 命令、配置页接口、
  自动整理、语义预取（缓存也按库分开）全部走同一套作用域。
- 新增配置项 `storage.scope`（`workspace` 默认 / `global` 退回旧行为），属重载项。
  新增 `GET /dsh-memory/api/workspaces`、`/memory ws` 子命令、状态里的 `scope` 段。
- 历史数据迁移：先在会话日志里按正文指纹判定来源（1028 条里 965 条唯一命中），
  再按工作区拆库；判不出的 63 条兜底进主工作区并在 `_fold_scope_migration.json` 里逐条留痕。
- 新增 `test/scope.test.mjs`（6 条）：键的稳定性、两工作区互不可见、`global` 回退、无 cwd 隔离桶。

`2.1.0`：补齐 billion-context 的两个结构性长处（**多代蒸馏** 与 **需求侧触发**），外加折叠前去重。

- **多代蒸馏 tier-1 → 2 → 3**（`planDistill` / `distillBlocks`）：队首连续块累计 ≥ `blockBudgetChars`
  就合成上一层；新块带 `sourceBlockIds` 谱系，源块 `active:false` 保留可捞回。
  这是「块数不随会话长度线性涨」的唯一解法：以前 100 次折叠 = 100 份块头常驻，
  折叠的收益被自己的开销吃回去。`llm.mjs` 新增 `distillSummary`（搬家式 prompt，
  只压重复不重新抽象）。
- **需求侧触发**（`shouldFold`）：绝对下限 + 窗口填充比例 + 增速门三闸门同时满足才折，
  基线按会话存 `folds/state.json`。只压已经消费掉的增量，减少「折走正在用的内容」。
- **折叠前去重**（`dedupeNodes`）：重复的工具输出只保留一份进摘要，原文照旧全量落盘。
- **解压升级**：tier≥2 的 `inline` 是「解一层」（源块重新标成在用），
  `file` 递归取出全部后代原文（`collectOriginals`），多层合并后仍能拿回逐字原文。
- `/context distill` 新增；`/context status` 新增【触发闸门】【折叠块】两行
  （还差多少字、各层块数、常驻摘要字数），`/memory status` 与 `status.json` 同步补字段。
- 默认值调整：`minSpanChars` 2000 → **8000**（碎块会让块数涨得更快）。

`2.0.1`：修会话模型通道的三处空转（本机实测出问题的正是这里）。

- **调用前验 adapter**：`agentDefaultModel` 返回的 provider 可能已经没有 adapter
  （本机实测 `opencode2api`）。以前每个分类/摘要批次都要到 dispatch 才抛
  `no adapter registered`，一轮刷几十条 `MODEL_FAIL`（全日志 360 条），
  折叠摘要 3 次全部退回抽取式。现在用 `llm.listProviders()` 预检，
  对不上就**一次都不发起**，原因只留一行 `SESSION_STATE`。
- **超时封顶**：单次调用不超过 `maxTimeoutMs`（默认 60 秒）。
  实测出现过一次 90002ms 的调用把一整轮对话挂住。
- **失败熔断**：连续失败 3 次停手 60 秒（`SESSION_DOWN`），成功一次清零。
- **可观测**：`resolveStage()` 新增 `reason` 字段（以前只有 `ready:false`，
  排障必须翻日志）；`/context status` 新增【折叠摘要】一行，直接告诉你
  这一块是模型写的还是抽取式的、以及为什么。

`2.0.2`：修 **client 半边整块不挂载**。浏览器脚本 `client.mjs` 里
`window.__ModuleLoader__.load({ id })` 的 id 沿用了旧包名 `dsh-memory-tiers`，
而宿主端 `ClientModuleRegistry` 是按**包名**去 factories 里找注册项的
（`bundle <url> loaded without registering "<包名>" via __ModuleLoader__.load`）。
对不上时既不弹错也不写明显日志，结果是模式徽标、设置页「记忆」段、记忆星图
**全部静默消失**，看起来像插件没启用——但宿主端（记忆接管、折叠）其实一直在跑。
现在 id 与 `package.json` 的 `name` 一致，并加了两条测试钉死这条规则：
id 必须等于包名；注册的 slot 必须是宿主真实存在的。

`2.0.0`：在原版 `dsh-memory-tiers 1.3.1` 基础上融合折叠。
新增 `fold.mjs`；`index.mjs` 新增折叠接线、3 个工具、`/context` 指令与 `/memory` 的
status / anchor / compact / star / reset 子命令；`llm.mjs` 新增 `foldSummary`；
`settings.mjs` 新增「折叠」组；记忆接管占位由「（历史已归档到长期记忆）」升级为带
`[[MEM_REF:<id>]]` 的稳定锚点。六层引擎与存储格式未动。

## 本机安装位置（2026-11-29 起）

- **真实文件**：`C:\Users\11249\.dsh\profiles\desktop\plugins\dsh-memory-fold`
- **`node_modules` 入口**：`C:\Users\11249\.dsh\profiles\desktop\node_modules\dsh-memory-fold`，
  是指向上面目录的 Junction（由 `package.json` 的 `"dsh-memory-fold": "link:./plugins/dsh-memory-fold"` 生成）。
- 原位置 `D:\software\AI\DSH_DATA\workspace\dsh-memory-fold` 已删除；改代码只改 `plugins\` 下的文件，
  重启 DSH 即生效，不需要重装。

### 为什么不把文件夹直接放进 `node_modules`（实测结论，勿重犯）

| 尝试 | 实测结果 |
| --- | --- |
| 裸目录塞进 `node_modules`（无依赖记录） | `pnpm install` 会把它挪到 `node_modules\.ignored\`，等于被删 |
| 自指链接 `link:./node_modules/dsh-memory-fold` | 报 `Symlink path is the same as the target path`，目录先被挪走 |
| `pnpm pack` 后用 `file:...tgz` 安装 | 确实是 `node_modules` 里的真实目录，但文件是被 **硬链接到 pnpm store** 的，就地编辑会污染全局 store，重装即回滚 |

所以采用「真实文件放 profile 自己的 `plugins\`，`node_modules` 里放 link」：pnpm 认这条记录，
不会挪走；文件是普通文件，可以放心就地改。

### 回滚 / 换回原插件

1. `cordis.patch.yml` 里删掉或改回 `- id: memory-tiers` 的 `disabled: true`；
2. 需要彻底卸掉本插件时，删 `package.json` 的 `dsh-memory-fold` 依赖与 `dsh.profile.bundles` 里的条目，
   再删 `plugins\dsh-memory-fold` 与 `node_modules\dsh-memory-fold` 两个目录。
