# dsh-server-memory

小肥鱼自己写的运维记忆插件。给 DSH 加三个工具，让「记住服务器的事」变成可查、可写、可对账的动作。

## 为什么要它

`AGENTS.md` 只能注入一次快照；`MEMORY.md` 越写越长；真正常用的是「这件事我记过吗」「记的东西还成立吗」。
这个插件把记忆目录当数据库，直接给工具。

## 三个工具

| 工具 | 作用 | 是否会改文件 |
|---|---|---|
| `mem_recall` | 在 `AGENTS.md` / `MEMORY.md` / `memory/*.md` 里搜关键词（空格=AND），按文件+小节分组返回，带行号 | 只读 |
| `mem_write` | 往记忆文件写：`append` 追加、`replace_section` 替换某个 `##` 小节 | **默认只预演**，`confirm: true` 才落盘 |
| `mem_audit` | 扫记忆里所有 `/mnt` `/home` `/etc` `/opt` `/usr` `/var` 绝对路径，逐个 `stat` 对账，列出失效的 | 只读 |

设计要点：

- **写入默认 dry-run** —— 先给预览（目标文件、模式、体积变化、前 6 行），确认后再写。防止模型一句话把记忆写歪。
- **`replace_section` 优先于 append** —— 记忆写错要改旧的，不要追加快照，否则越堆越自相矛盾。
- **`mem_audit` 忽略历史行** —— 含「旧路径/曾经/已归档/已停用/漂/搬家」等字样的行不参与对账，`lessons.md` 里的反面教材不会一直报红。
- **`EACCES` 不算失效** —— root 600 的文件（如 `/opt/1panel/db/core.db`）`stat` 会抛权限错，那是能存在，不是不存在。
- **写入留痕** —— 每次落盘往 `memory/.write-log` 追加一行 `ISO 时间 / 文件 / 模式 / 字符增量`。

## 配置

`cordis.patch.yml`：

```yaml
- insert:
    - id: server-memory
      name: dsh-server-memory
      config:
        root: /home/zgy/.dsh
        maxRecall: 40
```

| 键 | 默认 | 说明 |
|---|---|---|
| `root` | `/home/zgy/.dsh` | 记忆根目录；找 `AGENTS.md`、`MEMORY.md`、`memory/*.md` |
| `maxRecall` | `40` | `mem_recall` 最多显示多少行命中 |

## 安装

```bash
/mnt/data/apps/deepseek-harness/app/node_modules/.bin/dsh plugin --profile web add file:/mnt/data/apps/dsh-server-memory/app
sudo systemd-run --on-active=45 --unit=dsh-restart-mem /bin/systemctl restart dsh.service
```

改完 `lib/index.js` 之后要重装（pnpm 用的是拷贝/链接，取决于安装方式）+ 重启 dsh 才生效。

## 冒烟

```bash
node /tmp/smoke.mjs   # 桩 ctx 直接调三个工具
```

## 依赖

只用 node 内置模块 + `@deepseek-ai/dsh-tools`（`defineTool`）。若 ESM 解析不到，代码会退回到
`file:///mnt/data/apps/deepseek-harness/app/node_modules/@deepseek-ai/dsh-tools/lib/index.js`。

## 面板（v2）

设置 → **记忆库**（`settings.section` 里的一页，客户端代码在 `client.js`）。

数据全部来自只读 HTTP 接口 `lib/api.js`，同源 GET，无写操作：

| 端点 | 内容 |
|---|---|
| `/plugins/server-memory/stats?ws=` | 各工作区条数 / 层级分布 / AGENTS.md 常驻段大小 / 最近 dream / 生效配置 |
| `/plugins/server-memory/list?ws=&q=&level=&status=&limit=` | 条目列表；`q` 非空时走**给模型用的同一套 rank 打分** |
| `/plugins/server-memory/dream?ws=&limit=` | dream_log 历史 |
| `/plugins/server-memory/agents` | §2 / §3 正文原文 |
| `/plugins/server-memory/lint?ws=&level=&limit=` | 规范体检：没关键词 / 截断 / 项目名对不上 / 放错层 / 重复 / 重要度越界 |
| `GET /plugins/server-memory/config` | 当前生效配置 + 每项来源（default / overlay） |
| `POST /plugins/server-memory/config` | 改配置：只收白名单键、范围自动 clamp、写前备份、写完立刻生效 |

命令行验证（不用开浏览器）：

```bash
curl -s http://127.0.0.1:PORT/plugins/server-memory/stats | head -c 400
```

客户端要生效，`package.json` 必须有 `exports["./client"]` 与 `dsh.client{platform:'web',immediately:true,inject:[...]}`，
宿主 `clientModules` 会把 `client.js` 当 bundle 原样发布（不构建）。改完 client.js 只刷新页面即可，
改 host 侧（`lib/*.js`）才需要重启。

## 配置（面板可直接改，不用重启）

优先级：**默认值 < `cordis.patch.yml` 的 config < `~/.dsh/server-memory.config.json`（overlay）**。

- overlay 由面板「配置」页写入：白名单键 + 范围 clamp，写前 `.bak-<时间戳>` 备份，写完下一次 pre-step 就 heat-load 生效；
- 面板能改的只有「调参级」：`recall.*`（门槛/条数/时间衰减/自动注入）、`resident.*`（是否写常驻/最低重要度/去重阈值/字节上限）、`dream.*`（开关/空闲分钟/合并阈值/stale 天数）；
- 「部署级」的（库在哪、workspaces、hostProjects、maxBytes 之外的目录）仍写在 `cordis.patch.yml` —— 那些才需要重启。

## 规范体检（mem_lint）

`mem_lint` 工具与 `/lint` 接口同一套规则，抓的都是「将来会搜不到」或「每轮白塞」的条目：

| code | 含义 | 怎么修 |
|---|---|---|
| `no_keywords` | 关键词为空 | 补 8–13 个检索词 |
| `too_many_keywords` | 超过 13 个 | 砍到 13 以内，多了稀释命中 |
| `content_long` | 正文 > 1200 字 | 拆成 topic + 若干 fact |
| `truncated` | 正文以「…」结尾 | 补全，不然只是残片 |
| `bad_project` | 项目名不在库里 | 改成已存在项目名或「全局」 |
| `duplicate` | 与另一条相似度 ≥ 阈值 | 合并，旧的标 archived |
| `cross_level` | 看着像规矩却不在 rules | 改层 |
| `no_title` | project 条目缺 title | project 层靠 title 分类 |

七层归属判据见库里 `rules` 条目「记忆存储规范」，也是 `mem_remember` 该遵循的默认姿势。
