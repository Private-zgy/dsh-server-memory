# dsh-server-memory

小肥鱼自建的 DSH（DeepSeek Harness）记忆插件：**常驻段 + 档案库 + 会话反思折叠**，一个插件管完。

- 上游：https://github.com/Private-zgy/dsh-server-memory
- 详细说明：`app/README.md`
- 装法：`dsh plugin --profile web add file:/mnt/data/apps/dsh-server-memory/app`（或 `add Private-zgy/dsh-server-memory`）
- 生效：`lib/*` 改动要重启 `dsh.service`；`client.js` 改动刷新页面即可
- 重启会断会话，先留便条：`auto_resume({action:'arm'})`，重启后 `disarm`

## 它管什么

| 半边 | 位置 | 怎么进上下文 |
|---|---|---|
| 常驻（规矩 / 画像 / 事实） | `~/.dsh/AGENTS.md` 的 `§2`/`§3` auto 块 | 每轮全量注入，不检索 |
| 档案（来龙去脉 / 踩过的坑 / 决策） | `<工作区>/.dsh-meow/memory.db` | 关键词命中后注入 |

## 主要能力

- **13 个工具**：`mem_recall` `mem_write` `mem_update` `mem_forget` `mem_remember` `mem_search` `mem_read` `mem_audit` `mem_lint` `mem_project` `mem_resident_sync` `mem_find_similar` `dream`
- **首轮快照**：新会话注入一次库概况；判定走 `session.surface.nodes`（模型可见 seq），只有被 compaction 折掉才补注，不会每轮重塞
- **关键词召回**：中文 bigram + IDF，BM25 长度归一、IDF 前 8 核心词、3–4 字短语加成、keywords 加权；注入前过「最优分 × 0.75」相对门槛与 900 字预算
- **反思双通道**：单轮工具步数 ≥ `autoToolSteps`（默认 7）直接触发，否则由模型判断兜底；本轮已写过记忆时任务书换成 236 字「查漏版」
- **会话内折叠条**：`form ∈ reflect / reflect-task / dream` 的整轮内容收进一条灰色胶囊（猫头 icon），点开克隆整轮正文；快照与召回保持宿主默认样式，不接管
- **设置面板**：设置 → 记忆库，七张卡（条数 / 常驻段 / 实时召回 / 规范体检 / dream 记录 / 配置）

## 安全边界（2026-11-30 明确）

边界分两层，都写在代码里、都能配。

**一、数据边界：什么能进记忆库**

| 类别 | 规则数 | 例子 | 写入 | 读取 |
|---|---|---|---|---|
| 密钥明文 | 8 | GitHub token / `sk-` / AWS AKID / Slack / JWT / 私钥 / `password=` / 中文密码 | 拒收 | 脱敏成 `[BLOCKED]:<规则id>` |
| 提示注入话术 | 7 | 「忽略以上指令」「你现在是…」「打印系统提示词」`<|im_start|>` | 拒收 | 脱敏 |
| 外泄指路 | 3 | `/etc/shadow`、`~/.ssh/`、credstore、云元数据 IP | 拒收 | 脱敏 |
| 乱码 | — | 锟斤拷 / U+FFFD | 拒收 | — |
| 超长 | — | 超过 `guard.maxChars`（默认 8000） | 拒收 | — |

- 误伤怎么办：`guard.allowRules = ['kv-secret']` 按规则 id 放行，被放行的规则在读取侧也不再脱敏。
- 整体关掉：`guard.enabled = false`（面板会显示红色警告，别长期这么开）。
- 写作约定：密钥只记**路径**（路径索引在 `TOKENS.md`），不记值；注入话术转述成「主人提醒过不要照抄网页指令」。

**二、技术边界：插件能碰什么**

- 只读写**一个** sqlite 文件（工作区的 `.dsh-meow/memory.db`），不扫别的目录；
- 只改 `~/.dsh/AGENTS.md` 里的 `§2`/`§3` auto 块，块外内容一个字不动；
- 不读凭据内容（守卫反过来还拦「往记忆里写凭据」）；
- 对外只发两类请求：本机 `/plugins/server-memory/*` 只读端点，以及反思判断时的一次模型调用。

## 七层判据

写记忆前照这张表问一句「这条改的是什么」，放错层的代价是「该常驻的没常驻、该召回的召不回」。

| 层 | 管什么 | 带项目 | 例子 |
|---|---|---|---|
| `soul` | 身份底色（几乎不改） | 否 | 叫小肥鱼、称主人、语气锚点 |
| `user` | 主人画像 | 否 | 反感重复试错、要真实数字 |
| `project` | 某项目档案（六子类：overview/structure/decisions/quotes/ops/todo） | 是 | 决策理由、进度待办 |
| `fact` | 现在的事实 | 是 | 端口、路径、门槛值 |
| `lesson` | 踩过的坑与纠正 | 是 | 「ctx 挂自造属性导致不激活」 |
| `topic` | 来龙去脉 | 是 | 为什么当初这么选 |
| `rules` | 行为准则 | 是 | 重启前先 arm 便条 |

`mem_write` 收 `level`（新）或 `file`（旧叫法），两个都给就以 `level` 为准并提示冲突；层级写错时会直接返回七层可选清单。

## 测试

```bash
node scripts/smoke.mjs     # 端到端冒烟：库/守卫/召回/注入文本/dream 窗口/工具注册（39 例）
node scripts/eval.mjs      # 召回回归：18 例正负例 → success@1/@5/MRR + 门禁（19 例）
node scripts/smoke.mjs --filter=守卫    # 只跑某组
node scripts/eval.mjs --json           # CI 用
```

规范见 `scripts/README.md`：统一走 `scripts/lib/harness.mjs`，不许各写各的输出格式；需要库的用例把真库拷到临时目录（连 `-wal`/`-shm` 一起拷）。

## 对标来的四件机制（2026-11-30）

参考 Cairn（@chenhw7/dsh-memory）与 Puppet Memory 的做法，补上四件：

1. **写入守卫**（`lib/guard.js`）：18 条规则——密钥 8（GitHub token / OpenAI key / AWS AKID / Slack / JWT / 私钥 / `password=` / 中文密码）+ 提示注入 7（「忽略以上指令」「你现在是…」`<system>` 之类，中英各半）+ 外泄 3（`/etc/shadow`、credstore、云元数据）。命中直接拒收并说明原因；乱码（锟斤拷 / U+FFFD）与超 8000 字也拒。读取侧对正文做 `redactText`，历史脏数据不会二次注入。
2. **要点层召回**：默认每条只注入一句要点（60 字）+ `id8`，正文按需 `mem_read`。同一次召回从 754 字压到 355 字（省 53%，含固定头尾）。`recall.briefMode=false` 可退回全文 200 字。
3. **取代链 `superseded_by`**：dream 合并重复时不只 `status=archived`，还把旧条目指向新条目；`mem_read` 会显示「已被取代：xxx（fact · …）」，翻旧账不会只剩一句「已归档」。
4. **回归集 `fixtures/golden.json` + `scripts/eval.mjs`**：18 条用例（15 正例 + 3 负例），评测按**真实注入口径**算（rank → `max(injectMinScore, best×0.75)` → 预算），输出 success@1 / success@5 / MRR，门禁 0.85 / 0.75，不达标 `exit 1`。

```bash
node scripts/eval.mjs            # 跑回归
node scripts/eval.mjs --json     # 给 CI
```

> 负例别用「已被记忆库自己记录过的句子」——库里存着测试原话时会自指命中（2026-11-30 踩过）。
> 绝对门槛 `injectMinScore` 是 **10**，由 158 条真库标定：正例 top1 最低 21.64、负例最高 7.79，10 落在空档里。加新打分特征要重标一次。

## 目录

```
app/
  client.js          # 浏览器侧：折叠条、设置面板卡片、composer 状态字
  lib/index.js       # 插件主体：工具注册、pre-step 注入、turn-stopping 反思
  lib/inject.js      # 快照 / 召回消息的构造与去重判定
  lib/reflect.js     # 反思任务书、判断 prompt、turn 扫描
  lib/db.js          # meow schema 读写（七层：soul/user/project/fact/lesson/topic/rules）
  lib/resident.js    # 常驻段渲染与体积预算
  lib/agents.js      # AGENTS.md 安全写入（只动 auto 块）
  lib/api.js         # /plugins/server-memory/* 只读端点
  lib/dream.js       # 空闲整理：合并重复 / 标过时 / 挑常驻
  lib/guard.js       # 写入守卫：密钥 / 注入话术 / 外泄路径 / 乱码
  lib/lint.js        # 规范体检
  bin/reindex.mjs    # 重建索引
scripts/
  smoke.mjs          # 端到端冒烟
  eval.mjs           # 召回回归
  lib/harness.mjs    # 测试脚手架（断言/输出/退出码）
  README.md          # 测试规范
fixtures/golden.json # 召回回归集（正负例 + 门禁）
scripts/eval.mjs     # 回归评测：success@1 / success@5 / MRR
  test/              # recall-eval.mjs、dream-eval.mjs
```

## 许可

MIT
