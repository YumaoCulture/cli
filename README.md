# `@yumao/cli` (`yumao`)

娱猫业务工具官方命令行客户端（基于标准 **MCP Streamable HTTP** + **OAuth 2.1 PKCE** + **服务端动态工具与 Skill 发现**）。

- 与远程 MCP（`https://ym.gumoon.cn/mcp`）完全同源：共享员工身份认证、功能权限、数据范围、幂等键与审计体系，业务渠道独立标识为 `cli`。
- 公开仓库零内部业务 Schema 硬编码：认证登录后自动从服务端拉取 `tools/list`（含 `_meta.yumao`）动态构建全部业务子命令，服务端新增工具无需升级 CLI。
- 同时提供**免装 Node.js 的跨平台独立可执行文件**（Windows `.exe` / macOS / Linux，基于 Bun 编译并附带 SHA-256 校验）与 **Node.js 预构建 `.tgz` 包**。

## 安装

### 方式一：一键安装独立可执行文件（推荐，免装 Node.js、免管理员权限）

**Windows（PowerShell）**：

```powershell
irm https://ym.gumoon.cn/cli/install.ps1 | iex
```

**macOS / Linux**：

```bash
curl -fsSL https://ym.gumoon.cn/cli/install.sh | sh
```

> 安装脚本会自动校验 `SHA256SUMS.txt` 完整性并将 `yumao` 写入当前用户目录（Windows 为 `%LOCALAPPDATA%\Yumao\bin\yumao.exe`，macOS/Linux 为 `~/.local/bin/yumao`）。如需指定自定义下载镜像源，可设置环境变量 `YUMAO_DOWNLOAD_BASE` 后再执行安装脚本。

### 方式二：直接下载单文件或 Node.js `.tgz` 预构建包

前往 [GitHub Releases](https://github.com/YumaoCulture/cli/releases) 直接下载对应平台单文件（如 `yumao-windows-x64.exe`、`yumao-darwin-arm64`、`yumao-linux-x64`），或在已安装 Node.js `>= 22` 的环境中直接通过直链安装预构建包：

```bash
npm install -g https://github.com/YumaoCulture/cli/releases/latest/download/yumao-cli-0.3.1.tgz
```

## 快速开始

### 1. 登录认证

```bash
# 桌面端（默认：浏览器 OAuth 2.1 PKCE 授权，14 天滚动续期）
yumao auth login

# 无头服务器 / SSH / CI（使用网页「AI 助手接入 → 命令行 (CLI)」签发的一次性认领码）
yumao auth login --claim

# 设备码回退登录
yumao auth login --device

# 检查当前登录员工、渠道与会话有效期
yumao auth status
```

### 2. 读取业务规则与发现工具

```bash
# 查看当前员工有权使用的服务端最新业务规则（Skill）
yumao skill list
yumao skill show core-common

# 查看服务端开放的全部工具及 CLI 命令映射
yumao tool list
yumao tool schema core_session_detail

# 服务端发版后主动刷新动态命令缓存
yumao sync
```

### 3. 调用业务命令（规范路径 + 高频短别名 + 直调逃生舱）

```bash
# 动态映射的规范路径：yumao <module> <resource> <action>
yumao core streamer list --keyword 小北 --per-page 20 --json
yumao ops record-batch list --channel cli --json

# 便捷别名
yumao streamer list --status active
yumao pending list --box to-confirm
yumao ops fields --json

# 大批量 JSON 文件提交（自动分片、复用单条 MCP 会话、自动归组作业与计算控制合计，支持断点续传）
yumao ops import backfill.json --org-unit-id 12 --mode upsert --include-daily --dry-run
yumao ops import backfill.json --org-unit-id 12 --mode upsert --include-daily --resume .import-state.json --json
# 已知更新行 + 新建行合一作业（支持 { updates, creates } 或按 records[*].id 自动分流，归组为单次整组审批）
yumao ops import mixed-backfill.json --org-unit-id 12 --mode mixed --resume .mixed-state.json --json

# 分页列表自动翻页拉取全部结果
yumao streamer list --status active --per-page 100 --all-pages --json

# 任意 MCP 工具名底层直调逃生舱
yumao call core_session_detail --json
```

### 4. 退出码约定（便于脚本与 AI Agent 分支处理）

| 退出码 | 含义                                                                                            |
| :----: | :---------------------------------------------------------------------------------------------- |
|  `0`   | 成功                                                                                            |
|  `1`   | 通用/网络错误                                                                                   |
|  `2`   | 参数校验失败或缺少 `--yes` 确认                                                                 |
|  `3`   | 未登录、令牌失效或须先修改初始密码（`401` / `10401` / `10006`）                                 |
|  `4`   | 权限不足或数据范围/维护部门受限（`403` / `10403` / `11306`）                                    |
|  `5`   | 业务规则冲突或幂等键冲突（`10003` / `11307` / `11308` / `11401` / `11403` / `20005` / `20006`） |
|  `6`   | 并发处理中或触发限频（`10004` / `11003`）— 应沿用原幂等键重试                                   |
|  `7`   | 响应体超出大小上限（`10005`）                                                                   |
|  `10`  | 服务端内部错误（`10000` / `5xx`，附 `request_id`）                                              |

## 安全说明

- 凭证默认优先存入系统钥匙串（macOS Keychain），其余平台保存于用户私密目录并强制校验 `0600` 权限；支持 `YUMAO_TOKEN` 环境变量供无状态 CI 使用。
- 多进程并发调用自动通过跨进程文件锁串行化 OAuth Refresh Token 轮换，防止触发服务端重放吊销。
- `yumao auth logout` 调用 `/oauth/revoke` 同步吊销远端 OAuth 与直连 `ym_mcp_` 会话。

## 许可证

MIT
