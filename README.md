# dsh-server-memory（运维记忆插件）

小肥鱼自建 DSH 插件，给会话加三个工具：`mem_recall`（查记忆）/ `mem_write`（写记忆，默认预演）/ `mem_audit`（路径对账）。

- 代码：`app/`（详细说明见 `app/README.md`）
- 装法：`dsh plugin --profile web add file:/mnt/data/apps/dsh-server-memory/app`
- 生效：重启 `dsh.service`（会断会话，用 `systemd-run --on-active`）
- 记忆本体不在这个目录：在 `/home/zgy/.dsh/AGENTS.md` + `~/.dsh/memory/*.md` + `~/.dsh/MEMORY.md`
