# scripts/ — 测试规范

所有测试脚本共用 `lib/harness.mjs`，别各写各的输出格式。

## 现有脚本

| 脚本 | 干什么 | 何时跑 |
|---|---|---|
| `smoke.mjs` | 端到端冒烟：库结构 / 读写往返 / 守卫四类规则 / 脱敏 / 召回 / 注入文本 / 取代链 / dream 窗口 / 工具注册与默认值 | 每次改完代码 |
| `eval.mjs` | 召回回归：`fixtures/golden.json` 里的正负例，按真实注入口径算 success@1/@5/MRR | 动召回打分或门槛前后 |

```bash
node scripts/smoke.mjs
node scripts/eval.mjs
node scripts/smoke.mjs --filter=守卫     # 只跑组名/用例名含「守卫」的
node scripts/eval.mjs --json            # 给 CI 解析
```

退出码：`0` 全过 / `1` 有用例失败 / `2` 环境问题（库不存在）。

## 写新脚本的规矩

1. 只 `import { test, group, assert, eq, contains, notContains, near, tempDir, done } from './lib/harness.mjs'`；
2. 不加自己的 `console.log` 结果输出 —— harness 负责打印与汇总，你的 `console.log` 只用于附加诊断；
3. 用例之间不许有顺序依赖；需要库的用例用 `tempDir()` 拷一份真库到临时目录（**sqlite 要连 `-wal`/`-shm` 一起拷**，否则读不到最新数据）；
4. 断言失败信息写「期望 vs 实际」，别只写「失败」；
5. 脚本最后一行 `await done('标题')`；
6. 涉及时间的用例注入固定 `Date`（`new Date(2026, 10, 30, h, 30)`），别依赖当前时刻；
7. 涉及守卫/召回文本的断言，注意脱敏占位是 `[BLOCKED]:<规则id>`，规则 id 本身可能含关键词（断言别误判）。

## 负例怎么写（踩过的坑）

`fixtures/golden.json` 里负例的句子**必须是记忆库里保证没出现过的**。2026-11-30 踩过两次：把测试 query 原句写进了 lesson 正文，于是回归永远命中那几条记忆自己，看着像算法坏了。

写 lesson 举例时只描述类别（「一条无关闲聊」），别抄原句。
