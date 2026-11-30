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
  lib/lint.js        # 规范体检
  bin/reindex.mjs    # 重建索引
  test/              # recall-eval.mjs、dream-eval.mjs
```

## 许可

MIT
