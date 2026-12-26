---
name: yumao-cli
title: 娱猫 CLI 操作引导
description: 指导 AI Agent 或脚本通过 yumao CLI 按需读取服务端最新业务规则、自省工具参数、自动翻页查询并安全执行大批量文件导入与读写操作。
version: 0.3.0
---

# 娱猫 CLI（`yumao`）通用调用规范

1. **先查登录态**：执行任何业务动作前，运行 `yumao auth status --json` 确认已登录。若返回退出码 `3`，提示员工执行 `yumao auth login`（桌面浏览器授权）或 `yumao auth login --claim`（无头认领码）。
2. **先读服务端最新业务规则**：娱猫所有业务操作口径由服务端实时托管，执行具体业务前必须先运行：
   - `yumao skill list --json`（查看当前员工有权限使用的规则清单）
   - `yumao skill show <name> --common`（读取目标规则与通用规则最新全文）
3. **按需自省工具参数（禁止猜测字段）**：
   - `yumao tool list --json` 查看当前可用命令与 MCP 工具名；
   - `yumao tool schema <tool_name>` 查看完整 `inputSchema` / `outputSchema`；
   - 如服务端刚刚发版上线新工具，运行 `yumao sync` 刷新本地动态命令树。
4. **机器可读输出、自动翻页与大批量文件导入**：
   - Agent / 脚本调用统一携带 `--json`（或依赖非 TTY 管道自动输出纯净 JSON 到 `stdout`，错误信息固定输出至 `stderr`）；
   - 需要字段裁剪以节省上下文时使用 `--fields <a,b,c>`；
   - 对分页只读列表接口需一次性拉取全部页面时，使用 `--all-pages`（自动复用单条 MCP 会话合并全页）；
   - 单批小体量复杂参数可写入临时 JSON 文件后使用 `-f <file.json>` 提交；**超过 200 条或需分片归组/断点续传的大批量本地结构化 JSON 文件**，优先在取得员工确认后使用高层命令：
     - `yumao ops import <file.json> --org-unit-id <id> --mode <upsert|mixed|patch|create> [--include-daily] --resume <state.json> --dry-run`（本地预览分片与控制合计；其中 `--mode mixed` 支持将 `{ updates, creates }` 或单数组 `records` 中含 `id` 的更新行与无 `id` 的新建行合并归组到同一 `mixed` 导入作业并一键整组审批）
     - 去掉 `--dry-run` 执行正式分片写入（自动复用单条 MCP 会话、自动归组导入作业并封口发送单条聚合通知）。
5. **幂等、破坏性与退出码纪律**：
   - 写操作默认自动生成 UUID `idempotency_key`；遇网络中断或退出码 `6`（`10004` 处理中）重试时，必须使用 `--idempotency-key <原键>` 沿用原键（`ops import` 使用 `--resume <state.json>` 自动沿用各分片原键）；
   - 遇退出码 `5`（`10003` 幂等键冲突或业务冲突）或 `7`（`10005` 结果过大且可能已写入）必须立刻停止，绝不换键重试；
   - 破坏性删除工具必须先向员工核对完整标识并获得明确同意，再显式传入 `--yes`；
   - 严禁打印或要求员工在对话中输入密码、认领码、访问令牌或刷新令牌。
