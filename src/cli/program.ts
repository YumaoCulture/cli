import { Command } from 'commander'
import { loginWithClaimCode } from '../auth/claim.js'
import { loginWithDeviceCode } from '../auth/device.js'
import {
  CLI_USER_AGENT,
  discoverOAuthMetadata,
  loginWithOAuthBrowser,
  refreshOAuthCredentials,
  revokeRemoteCredentials,
} from '../auth/oauth.js'
import { withRefreshLock } from '../auth/refresh-lock.js'
import { CredentialStore } from '../config/credentials.js'
import { resolveYumaoPaths } from '../config/paths.js'
import type { YumaoPaths } from '../config/paths.js'
import { ConfigStore, DEFAULT_SERVER_URL, normalizeServerUrl } from '../config/store.js'
import type { OutputFormat } from '../config/store.js'
import { CatalogCache } from '../mcp/catalog.js'
import type { CatalogTool, ToolCatalogSnapshot } from '../mcp/catalog.js'
import { YumaoMcpClient } from '../mcp/client.js'
import { ExitCode, YumaoError } from '../mcp/errors.js'
import { CLI_VERSION } from '../version.js'
import { attachDynamicCommands } from './dynamic-tree.js'
import { loadAndValidateToolInput } from './input-loader.js'
import { runOpsBulkImport } from './ops-import.js'
import type { BulkImportMode } from './ops-import.js'
import { formatErrorOutput, formatSuccessOutput } from './output.js'
import { enforceToolSafety, promptHiddenInput } from './safety.js'

export { CLI_VERSION }

export interface CliRuntimeDeps {
  paths?: YumaoPaths
  fetchImpl?: typeof fetch
  stdout?: (text: string) => void
  stderr?: (text: string) => void
  isTty?: boolean
  readSecret?: (promptText: string) => Promise<string>
}

interface GlobalCliOptions {
  profile?: string
  server?: string
  json?: boolean
  format?: OutputFormat
  fields?: string
  yes?: boolean
  dryRun?: boolean
  idempotencyKey?: string
  retry?: boolean
  allPages?: boolean
  verbose?: boolean
}

function parseGlobalBootstrapArgs(argv: readonly string[]): {
  profile?: string
  server?: string
} {
  let profile: string | undefined
  let server: string | undefined
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if ((arg === '--profile' || arg === '-p') && argv[i + 1]) {
      profile = argv[i + 1]
      i += 1
    } else if (arg?.startsWith('--profile=')) {
      profile = arg.slice('--profile='.length)
    } else if (arg === '--server' && argv[i + 1]) {
      server = argv[i + 1]
      i += 1
    } else if (arg?.startsWith('--server=')) {
      server = arg.slice('--server='.length)
    }
  }
  return { profile, server }
}

function resolveOutputOptions(
  globalOpts: GlobalCliOptions,
  defaultFormat: OutputFormat,
): {
  format: OutputFormat
  fields?: string[]
} {
  const format: OutputFormat = globalOpts.json
    ? 'json'
    : globalOpts.format || defaultFormat || 'auto'
  const fields = globalOpts.fields
    ? globalOpts.fields
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
    : undefined
  return { format, fields }
}

function generateCompletionScript(shell: string, commandNames: readonly string[]): string {
  const topList = commandNames.join(' ')
  switch (shell.toLowerCase()) {
    case 'bash':
      return `_yumao_completions() {\n  local cur="\${COMP_WORDS[COMP_CWORD]}"\n  if [[ \${COMP_CWORD} -eq 1 ]]; then\n    COMPREPLY=( $(compgen -W "${topList}" -- "\${cur}") )\n  fi\n}\ncomplete -F _yumao_completions yumao\n`
    case 'zsh':
      return `#compdef yumao\n_yumao() {\n  local -a commands\n  commands=(${topList})\n  _describe 'command' commands\n}\ncompdef _yumao yumao\n`
    case 'fish':
      return (
        commandNames
          .map((name) => `complete -c yumao -f -n "__fish_use_subcommand" -a "${name}"`)
          .join('\n') + '\n'
      )
    case 'powershell':
    case 'pwsh':
      return `Register-ArgumentCompleter -Native -CommandName yumao -ScriptBlock {\n  param($wordToComplete)\n  @(${commandNames.map((n) => `'${n}'`).join(', ')}) | Where-Object { $_ -like "$wordToComplete*" } | ForEach-Object {\n    [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterValue', $_)\n  }\n}\n`
    default:
      throw new YumaoError(
        ExitCode.Validation,
        `不支持的 Shell 类型：${shell}（支持 bash、zsh、fish、powershell）。`,
      )
  }
}

export async function runCli(argv: readonly string[], deps: CliRuntimeDeps = {}): Promise<number> {
  const paths = deps.paths ?? resolveYumaoPaths()
  const configStore = new ConfigStore(paths)
  const credStore = new CredentialStore(paths)
  const catalogCache = new CatalogCache(paths.cacheDir)
  const writeOut = deps.stdout ?? ((text: string) => process.stdout.write(text))
  const writeErr = deps.stderr ?? ((text: string) => process.stderr.write(text))
  const isTty = deps.isTty ?? Boolean(process.stdout.isTTY)
  const fetchImpl = deps.fetchImpl ?? fetch
  const readSecret = deps.readSecret ?? promptHiddenInput

  const bootstrap = parseGlobalBootstrapArgs(argv)
  const resolvedBootstrap = await configStore.resolveProfile(bootstrap.profile, bootstrap.server)
  const cachedCatalog = await catalogCache.load(
    resolvedBootstrap.name,
    resolvedBootstrap.profile.serverUrl,
  )

  const program = new Command()
  program
    .name('yumao')
    .description('娱猫业务工具官方命令行（基于 MCP Streamable HTTP + OAuth 2.1）')
    .version(CLI_VERSION, '-v, --version', '显示 CLI 版本号')
    .option('-p, --profile <name>', '指定配置档案名（默认读取 activeProfile）')
    .option('--server <url>', `指定服务端地址（默认 ${DEFAULT_SERVER_URL}）`)
    .option('--json', '强制以纯净 JSON 输出到 stdout')
    .option('-o, --format <fmt>', '输出格式：auto | table | json | ndjson | raw')
    .option('--fields <list>', '逗号分隔的字段裁剪列表（如 id,name,status）')
    .option('-y, --yes', '跳过破坏性操作的交互确认（非交互模式必填）')
    .option('--dry-run', '仅本地校验参数并预览脱敏后的调用内容，不发送写请求')
    .option('--idempotency-key <key>', '为写操作显式指定幂等键（重试同一次操作时沿用原值）')
    .option('--no-retry', '禁用 10004 并发处理中时的自动沿用原键重试')
    .option('--all-pages', '对分页只读列表工具自动翻页合并全部结果（复用单条 MCP 会话）')
    .option('--verbose', '向 stderr 输出脱敏调试信息')
    .exitOverride()
    .configureOutput({
      writeOut: (str) => writeOut(str),
      writeErr: (str) => writeErr(str),
    })

  const getContext = async () => {
    const globalOpts = program.opts<GlobalCliOptions>()
    const resolved = await configStore.resolveProfile(globalOpts.profile, globalOpts.server)
    const outOpts = resolveOutputOptions(globalOpts, resolved.profile.defaultFormat)
    const mcpClient = new YumaoMcpClient({
      profile: resolved.name,
      serverUrl: resolved.profile.serverUrl,
      paths,
      credentials: credStore,
      fetchImpl,
    })
    return { globalOpts, resolved, outOpts, mcpClient }
  }

  const emitResult = (
    data: unknown,
    raw: unknown,
    outOpts: { format: OutputFormat; fields?: string[] },
  ) => {
    const rendered = formatSuccessOutput(data, raw, { ...outOpts, isTty })
    writeOut(rendered.stdout)
    if (rendered.stderrNote) {
      writeErr(`${rendered.stderrNote}\n`)
    }
  }

  const ensureCatalog = async (
    profileName: string,
    serverUrl: string,
    mcpClient: YumaoMcpClient,
    forceSync = false,
  ): Promise<ToolCatalogSnapshot> => {
    if (!forceSync) {
      const cached = await catalogCache.load(profileName, serverUrl)
      if (cached) return cached
    }
    const fresh = await mcpClient.syncCatalog()
    await catalogCache.save(profileName, fresh)
    await configStore.updateProfile(profileName, { lastServerVersion: fresh.serverVersion })
    return fresh
  }

  const executeTool = async (
    tool: CatalogTool,
    args: Record<string, unknown>,
    globalOpts: GlobalCliOptions,
    outOpts: { format: OutputFormat; fields?: string[] },
    mcpClient: YumaoMcpClient,
  ): Promise<void> => {
    await enforceToolSafety(tool, args, { yes: globalOpts.yes, isTty })

    if (globalOpts.dryRun) {
      const preview = {
        dry_run: true,
        tool: tool.name,
        path: tool.yumao.path,
        write: !tool.readOnly,
        destructive: tool.destructive,
        arguments: args,
      }
      emitResult(preview, preview, outOpts)
      return
    }

    if (globalOpts.allPages) {
      if (!tool.readOnly) {
        throw new YumaoError(ExitCode.Validation, '--all-pages 仅支持只读分页列表工具。')
      }
      const schemaProps =
        tool.inputSchema.properties && typeof tool.inputSchema.properties === 'object'
          ? (tool.inputSchema.properties as Record<string, unknown>)
          : {}
      if (!('page' in schemaProps)) {
        throw new YumaoError(
          ExitCode.Validation,
          `工具 ${tool.name} 不支持 page 分页参数，无法使用 --all-pages。`,
        )
      }

      const startPage =
        typeof args.page === 'number' && Number.isInteger(args.page) && args.page >= 1
          ? args.page
          : 1
      const maxPages = 500
      let mergedData: Record<string, unknown> | null = null
      let activeListKey: 'items' | 'items_compact' | 'items_index' = 'items'
      const mergedItems: unknown[] = []
      let pagesFetched = 0

      await mcpClient.withSession(async (session) => {
        for (let currentPage = startPage; pagesFetched < maxPages; currentPage += 1) {
          const res = await session.callTool(
            tool.name,
            { ...args, page: currentPage },
            {
              isWrite: false,
              retry: globalOpts.retry !== false,
              verbose: globalOpts.verbose,
              onDebug: (msg) => writeErr(`[yumao] ${msg}\n`),
            },
          )
          pagesFetched += 1
          if (mergedData === null) {
            mergedData = { ...res.data }
            if (Array.isArray(res.data.items_index) && res.data.items_index.length > 0) {
              activeListKey = 'items_index'
            } else if (Array.isArray(res.data.items_compact) && res.data.items_compact.length > 0) {
              activeListKey = 'items_compact'
            } else {
              activeListKey = 'items'
            }
          }

          const pageSlice = Array.isArray(res.data[activeListKey])
            ? (res.data[activeListKey] as unknown[])
            : []
          mergedItems.push(...pageSlice)

          const total = typeof res.data.total === 'number' ? res.data.total : null
          const perPage = typeof res.data.per_page === 'number' ? res.data.per_page : null
          if (pageSlice.length === 0) break
          if (
            total !== null &&
            (startPage - 1) * (perPage ?? pageSlice.length) + mergedItems.length >= total
          ) {
            break
          }
          if (perPage !== null && pageSlice.length < perPage) break
        }
      })

      const finalData: Record<string, unknown> = {
        ...(mergedData ?? {}),
        [activeListKey]: mergedItems,
        page: startPage,
        per_page: mergedItems.length,
        pages_fetched: pagesFetched,
      }
      emitResult(finalData, finalData, outOpts)
      return
    }

    const result = await mcpClient.callTool(tool.name, args, {
      isWrite: !tool.readOnly,
      idempotencyKey: globalOpts.idempotencyKey,
      retry: globalOpts.retry !== false,
      verbose: globalOpts.verbose,
      onDebug: (msg) => writeErr(`[yumao] ${msg}\n`),
    })
    emitResult(result.data, result.raw, outOpts)
  }

  // ==================== auth ====================
  const authCmd = program.command('auth').description('登录认证与会话管理')

  authCmd
    .command('login')
    .description('登录娱猫账号（默认浏览器 OAuth 2.1 PKCE；支持 --claim 认领码与 --device 设备码）')
    .option('--claim', '使用网页「AI 助手接入」生成的一次性认领码登录（交互式隐藏输入）')
    .option('--claim-stdin', '从标准输入读取一次性认领码（适合无头脚本）')
    .option('--device', '使用设备码在任意浏览器完成登录（无头回退）')
    .option('--client-name <name>', '自定义设备显示名称（用于直连认领码模式）')
    .option('--no-browser', 'OAuth 模式仅打印授权链接，不自动拉起浏览器')
    .option('--dcr', '强制使用 OAuth 动态客户端注册（DCR）替代预置 CIMD')
    .action(
      async (opts: {
        claim?: boolean
        claimStdin?: boolean
        device?: boolean
        clientName?: string
        browser?: boolean
        dcr?: boolean
      }) => {
        const { resolved, outOpts, mcpClient } = await getContext()
        const modeCount = (opts.claim || opts.claimStdin ? 1 : 0) + (opts.device ? 1 : 0)
        if (modeCount > 1) {
          throw new YumaoError(ExitCode.Validation, '--claim 与 --device 不能同时使用。')
        }

        if (opts.claim || opts.claimStdin) {
          const claimCode = opts.claimStdin
            ? await readSecret('')
            : await readSecret('请输入一次性认领码（不会回显）：')
          const result = await loginWithClaimCode({
            serverUrl: resolved.profile.serverUrl,
            claimCode,
            clientName: opts.clientName,
            fetchImpl,
          })
          await credStore.set(resolved.name, result.credentials)
          const catalog = await ensureCatalog(
            resolved.name,
            resolved.profile.serverUrl,
            mcpClient,
            true,
          )
          await configStore.updateProfile(resolved.name, {
            serverUrl: resolved.profile.serverUrl,
            authType: 'token',
            channel: result.credentials.channel,
            expiresAt: result.expiresAt,
            employeeId: result.employee.id,
            employeeName: result.employee.name,
            lastServerVersion: catalog.serverVersion,
          })
          emitResult(
            {
              logged_in: true,
              profile: resolved.name,
              server_url: resolved.profile.serverUrl,
              auth_type: 'token',
              channel: result.credentials.channel,
              employee: result.employee,
              expires_at: result.expiresAt,
              server_version: catalog.serverVersion,
              tools_synced: catalog.tools.length,
            },
            null,
            outOpts,
          )
          return
        }

        if (opts.device) {
          const result = await loginWithDeviceCode({
            serverUrl: resolved.profile.serverUrl,
            fetchImpl,
            onUserPrompt: ({ verificationUrl, userCode, expiresAt }) => {
              writeErr(`请在浏览器中打开：${verificationUrl}\n`)
              writeErr(`核对短码：${userCode}（有效期至 ${expiresAt}）\n`)
              writeErr('等待你在网页端确认登录…\n')
            },
          })
          await credStore.set(resolved.name, result.credentials)
          const catalog = await ensureCatalog(
            resolved.name,
            resolved.profile.serverUrl,
            mcpClient,
            true,
          )
          await configStore.updateProfile(resolved.name, {
            serverUrl: resolved.profile.serverUrl,
            authType: 'device',
            channel: result.credentials.channel,
            expiresAt: result.expiresAt,
            employeeId: result.employee.id,
            employeeName: result.employee.name,
            lastServerVersion: catalog.serverVersion,
          })
          emitResult(
            {
              logged_in: true,
              profile: resolved.name,
              server_url: resolved.profile.serverUrl,
              auth_type: 'device',
              channel: result.credentials.channel,
              employee: result.employee,
              expires_at: result.expiresAt,
              server_version: catalog.serverVersion,
              tools_synced: catalog.tools.length,
            },
            null,
            outOpts,
          )
          return
        }

        const creds = await loginWithOAuthBrowser({
          serverUrl: resolved.profile.serverUrl,
          noBrowser: opts.browser === false,
          useDcr: opts.dcr,
          fetchImpl,
          onAuthorizeUrl: (url) => {
            writeErr(`正在打开浏览器完成 OAuth 2.1 授权，如未自动跳转请手动访问：\n${url}\n`)
          },
        })
        await credStore.set(resolved.name, creds)
        const catalog = await ensureCatalog(
          resolved.name,
          resolved.profile.serverUrl,
          mcpClient,
          true,
        )

        let sessionInfo: Record<string, unknown> | null = null
        try {
          const res = await mcpClient.callTool('core_session_detail', {}, { isWrite: false })
          sessionInfo = res.data
        } catch {
          // 兼容尚未开放 core_session_detail 的旧版服务端。
        }

        const emp = (sessionInfo?.employee ?? null) as {
          id?: number
          name?: string
          account?: string
        } | null
        const sess = (sessionInfo?.session ?? null) as {
          channel?: 'cli' | 'mcp'
          expires_at?: string
        } | null
        await configStore.updateProfile(resolved.name, {
          serverUrl: resolved.profile.serverUrl,
          authType: 'oauth',
          channel: sess?.channel ?? creds.channel,
          clientId: creds.clientId,
          expiresAt: sess?.expires_at ?? creds.accessExpiresAt,
          employeeId: emp?.id,
          employeeName: emp?.name,
          employeeAccount: emp?.account,
          lastServerVersion: catalog.serverVersion,
        })

        emitResult(
          {
            logged_in: true,
            profile: resolved.name,
            server_url: resolved.profile.serverUrl,
            auth_type: 'oauth',
            channel: sess?.channel ?? creds.channel,
            ...(emp ? { employee: emp } : {}),
            ...(sess?.expires_at ? { expires_at: sess.expires_at } : {}),
            server_version: catalog.serverVersion,
            tools_synced: catalog.tools.length,
          },
          sessionInfo,
          outOpts,
        )
      },
    )

  const runAuthStatus = async () => {
    const { resolved, outOpts, mcpClient } = await getContext()
    const creds = await credStore.get(resolved.name, resolved.profile.serverUrl)
    if (!creds) {
      throw new YumaoError(ExitCode.AuthError, '当前未登录，请先执行 yumao auth login。')
    }

    const res = await mcpClient.callTool('core_session_detail', {}, { isWrite: false })
    const data = {
      profile: resolved.name,
      server_url: resolved.profile.serverUrl,
      auth_type: creds.authType,
      ...res.data,
    }
    emitResult(data, res.raw, outOpts)
  }

  authCmd.command('status').description('查看当前登录员工、渠道与会话有效期').action(runAuthStatus)
  program
    .command('whoami')
    .description('查看当前登录状态（auth status 别名）')
    .action(runAuthStatus)

  authCmd
    .command('refresh')
    .description('手动刷新 OAuth 访问令牌')
    .action(async () => {
      const { resolved, outOpts } = await getContext()
      const current = await credStore.get(resolved.name, resolved.profile.serverUrl)
      if (!current) {
        throw new YumaoError(ExitCode.AuthError, '当前未登录。')
      }
      if (current.authType !== 'oauth' || !current.refreshToken) {
        throw new YumaoError(
          ExitCode.Validation,
          '仅 OAuth 2.1 会话支持手动刷新；直连令牌使用即自动滚动续期。',
        )
      }
      const next = await withRefreshLock(paths.lockDir, resolved.name, async () => {
        const latest = await credStore.get(resolved.name, resolved.profile.serverUrl)
        if (!latest) throw new YumaoError(ExitCode.AuthError, '登录凭证已失效。')
        const refreshed = await refreshOAuthCredentials(latest, fetchImpl)
        await credStore.set(resolved.name, refreshed)
        return refreshed
      })
      emitResult(
        { refreshed: true, profile: resolved.name, access_expires_at: next.accessExpiresAt },
        null,
        outOpts,
      )
    })

  authCmd
    .command('logout')
    .description('吊销远端会话并清除本地凭证')
    .action(async () => {
      const { resolved, outOpts } = await getContext()
      const creds = await credStore.get(resolved.name, resolved.profile.serverUrl)
      if (creds && !process.env.YUMAO_TOKEN) {
        await revokeRemoteCredentials(creds, fetchImpl)
      }
      await credStore.delete(resolved.name)
      await configStore.clearProfileAuth(resolved.name)
      emitResult({ logged_out: true, profile: resolved.name }, null, outOpts)
    })

  // ==================== skill ====================
  const skillCmd = program.command('skill').description('读取服务端实时托管的业务操作规则（Skill）')

  skillCmd
    .command('list')
    .description('列出当前员工有权使用的业务规则清单')
    .option('--all', '同时列出当前无权限的规则以辨别权限状态')
    .action(async (opts: { all?: boolean }) => {
      const { outOpts, mcpClient } = await getContext()
      const res = await mcpClient.callTool(
        'core_skill_list',
        opts.all ? { include_unavailable: true } : {},
        { isWrite: false },
      )
      emitResult(res.data, res.raw, outOpts)
    })

  skillCmd
    .command('show <name>')
    .description('读取指定业务规则的服务端最新全文')
    .option('--common', '同时附带通用规则（core-common）')
    .action(async (name: string, opts: { common?: boolean }) => {
      const { outOpts, mcpClient } = await getContext()
      const res = await mcpClient.callTool(
        'core_skill_detail',
        { name, ...(opts.common ? { include_common: true } : {}) },
        { isWrite: false },
      )
      if (outOpts.format === 'json' || outOpts.format === 'raw' || outOpts.format === 'ndjson') {
        emitResult(res.data, res.raw, outOpts)
        return
      }
      const content = typeof res.data.content === 'string' ? res.data.content : ''
      const common = typeof res.data.common_content === 'string' ? res.data.common_content : ''
      writeOut(`${content}\n`)
      if (common) {
        writeOut(`\n---\n\n${common}\n`)
      }
    })

  // ==================== tool ====================
  const toolCmd = program.command('tool').description('自省服务端开放的 MCP/CLI 工具清单与 Schema')

  toolCmd
    .command('list')
    .description('列出服务端全部开放工具')
    .option('--module <name>', '按模块过滤（如 core、ops、script-center）')
    .option('--read-only', '仅显示只读工具')
    .option('--refresh', '跳过本地缓存，实时从服务端拉取')
    .action(async (opts: { module?: string; readOnly?: boolean; refresh?: boolean }) => {
      const { resolved, outOpts, mcpClient } = await getContext()
      const catalog = await ensureCatalog(
        resolved.name,
        resolved.profile.serverUrl,
        mcpClient,
        Boolean(opts.refresh),
      )
      let items = catalog.tools
      if (opts.module) {
        items = items.filter((item) => item.yumao.module === opts.module)
      }
      if (opts.readOnly) {
        items = items.filter((item) => item.readOnly)
      }
      const rows = items.map((item) => ({
        name: item.name,
        command: `${item.yumao.module} ${item.yumao.resource} ${item.yumao.action}`,
        title: item.title,
        write: !item.readOnly,
        destructive: item.destructive,
        access: item.yumao.access,
      }))
      emitResult(
        { server_version: catalog.serverVersion, total: rows.length, items: rows },
        catalog,
        outOpts,
      )
    })

  toolCmd
    .command('schema <toolName>')
    .description('查看指定工具的完整 inputSchema、outputSchema 与说明')
    .option('--refresh', '跳过本地缓存，实时从服务端拉取')
    .action(async (toolName: string, opts: { refresh?: boolean }) => {
      const { resolved, outOpts, mcpClient } = await getContext()
      const catalog = await ensureCatalog(
        resolved.name,
        resolved.profile.serverUrl,
        mcpClient,
        Boolean(opts.refresh),
      )
      const tool = catalog.tools.find(
        (item) => item.name === toolName || item.yumao.path === toolName,
      )
      if (!tool) {
        throw new YumaoError(ExitCode.Validation, `未找到工具：${toolName}`)
      }
      emitResult(tool, tool, {
        ...outOpts,
        format: outOpts.format === 'auto' ? 'json' : outOpts.format,
      })
    })

  // ==================== call ====================
  program
    .command('call <toolName>')
    .description('按原始 MCP 工具名直调业务方法（新工具零等待逃生舱）')
    .option('--input <json>', '行内 JSON 参数对象')
    .option('-f, --input-file <path>', '从 JSON 文件读取参数（传 - 表示标准输入）')
    .option('--stdin', '从标准输入读取 JSON 参数')
    .action(
      async (toolName: string, opts: { input?: string; inputFile?: string; stdin?: boolean }) => {
        const { globalOpts, resolved, outOpts, mcpClient } = await getContext()
        const catalog = await ensureCatalog(resolved.name, resolved.profile.serverUrl, mcpClient)
        const tool = catalog.tools.find(
          (item) => item.name === toolName || item.yumao.path === toolName,
        )
        if (!tool) {
          throw new YumaoError(
            ExitCode.Validation,
            `未找到工具 ${toolName}，可运行 yumao sync 刷新服务端工具清单后重试。`,
          )
        }
        const args = await loadAndValidateToolInput(
          tool.inputSchema,
          {
            inlineJson: opts.input,
            inputFile: opts.inputFile,
            useStdin: opts.stdin,
            flagValues: {},
          },
          { excludeIdempotencyKey: !tool.readOnly },
        )
        await executeTool(tool, args, globalOpts, outOpts, mcpClient)
      },
    )

  // ==================== sync ====================
  program
    .command('sync')
    .description('从服务端同步最新工具清单与 Schema 缓存')
    .action(async () => {
      const { resolved, outOpts, mcpClient } = await getContext()
      const catalog = await ensureCatalog(
        resolved.name,
        resolved.profile.serverUrl,
        mcpClient,
        true,
      )
      emitResult(
        {
          synced: true,
          profile: resolved.name,
          server_url: resolved.profile.serverUrl,
          server_version: catalog.serverVersion,
          tools_count: catalog.tools.length,
          synced_at: catalog.syncedAt,
        },
        catalog,
        outOpts,
      )
    })

  // ==================== doctor ====================
  program
    .command('doctor')
    .description('诊断服务端连通性、OAuth 发现端点与当前认证状态')
    .action(async () => {
      const { resolved, outOpts, mcpClient } = await getContext()
      const serverUrl = resolved.profile.serverUrl
      const checks: Record<string, unknown> = {
        cli_version: CLI_VERSION,
        node_version: process.version,
        profile: resolved.name,
        server_url: serverUrl,
      }

      try {
        const upResp = await fetchImpl(`${serverUrl}/api/up`, {
          headers: { 'User-Agent': CLI_USER_AGENT },
        })
        checks.health = {
          ok: upResp.ok,
          status: upResp.status,
          server_version: upResp.headers.get('x-yumao-version'),
          server_commit: upResp.headers.get('x-yumao-commit'),
        }
      } catch (error) {
        checks.health = { ok: false, error: error instanceof Error ? error.message : String(error) }
      }

      try {
        const meta = await discoverOAuthMetadata(serverUrl, fetchImpl)
        checks.oauth_discovery = {
          ok: true,
          issuer: meta.authServer.issuer,
          cimd_supported: Boolean(meta.authServer.client_id_metadata_document_supported),
        }
      } catch (error) {
        checks.oauth_discovery = {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        }
      }

      const creds = await credStore.get(resolved.name, serverUrl)
      if (!creds) {
        checks.auth = { logged_in: false }
      } else {
        try {
          const detail = await mcpClient.callTool('core_session_detail', {}, { isWrite: false })
          checks.auth = { logged_in: true, auth_type: creds.authType, ...detail.data }
        } catch (error) {
          checks.auth = {
            logged_in: false,
            auth_type: creds.authType,
            error: error instanceof Error ? error.message : String(error),
          }
        }
      }

      emitResult(checks, checks, outOpts)
    })

  // ==================== config ====================
  const configCmd = program.command('config').description('管理本地配置与多 Profile')

  configCmd
    .command('show')
    .description('查看当前非敏感配置')
    .action(async () => {
      const { resolved, outOpts } = await getContext()
      emitResult(
        {
          active_profile: resolved.config.activeProfile,
          current_profile: resolved.name,
          config_file: paths.configFile,
          profile: resolved.profile,
        },
        resolved.config,
        outOpts,
      )
    })

  configCmd
    .command('set-server <url>')
    .description('设置当前 Profile 的服务端地址')
    .action(async (url: string) => {
      const { resolved, outOpts } = await getContext()
      const normalized = normalizeServerUrl(url)
      const updated = await configStore.updateProfile(resolved.name, { serverUrl: normalized })
      emitResult({ profile: resolved.name, server_url: updated.serverUrl }, updated, outOpts)
    })

  configCmd
    .command('use <profile>')
    .description('切换默认 Profile')
    .action(async (profileName: string) => {
      const { outOpts } = await getContext()
      const cfg = await configStore.load()
      cfg.activeProfile = profileName
      if (!cfg.profiles[profileName]) {
        cfg.profiles[profileName] = { serverUrl: DEFAULT_SERVER_URL, defaultFormat: 'auto' }
      }
      await configStore.save(cfg)
      emitResult({ active_profile: cfg.activeProfile }, cfg, outOpts)
    })

  // ==================== completion ====================
  program
    .command('completion <shell>')
    .description('生成 Shell 自动补全脚本（bash | zsh | fish | powershell）')
    .action((shell: string) => {
      const topNames = program.commands.map((c) => c.name())
      writeOut(generateCompletionScript(shell, topNames))
    })

  // ==================== ops import（大批量结构化导入数据面，ADR-039） ====================
  const opsBuiltinCmd = program.command('ops').description('模块 ops 业务命令')
  opsBuiltinCmd
    .command('import <file>')
    .description(
      '大批量流式分片导入本地 JSON 文件（自动复用单条 MCP 会话、自动归组导入作业、自动计算控制合计并支持断点续传）',
    )
    .option('--org-unit-id <id>', '目标录入组织节点 ID（整数）')
    .option('--mode <mode>', '写入模式：create | patch | upsert | mixed（默认 upsert）', 'upsert')
    .option('--chunk-size <n>', '每片最大记录数（1–500，默认 300）', '300')
    .option('--title <text>', '导入作业标题（默认取文件名与日期）')
    .option('--match-by <strategy>', 'upsert 匹配策略：room_id | room_id_or_started_at')
    .option('--on-pending <policy>', 'upsert 遇在途待确认记录策略：fail | skip')
    .option('--include-daily', '若文件包含 daily_snapshots，一并自动分片提交自然日快照')
    .option('--no-job', '不创建导入作业容器，直接逐片提交')
    .option('--resume <stateFile>', '断点续传状态文件路径（失败重试沿用原幂等键并跳过已完成分片）')
    .action(
      async (
        filePath: string,
        opts: {
          orgUnitId?: string
          mode?: string
          chunkSize?: string
          title?: string
          matchBy?: string
          onPending?: string
          includeDaily?: boolean
          job?: boolean
          resume?: string
        },
      ) => {
        const { globalOpts, outOpts, mcpClient } = await getContext()
        const rawMode = (opts.mode ?? 'upsert').trim()
        if (
          rawMode !== 'create' &&
          rawMode !== 'patch' &&
          rawMode !== 'upsert' &&
          rawMode !== 'mixed'
        ) {
          throw new YumaoError(
            ExitCode.Validation,
            `不支持的 --mode：${rawMode}（仅支持 create、patch、upsert、mixed）。`,
          )
        }
        const orgUnitId =
          opts.orgUnitId !== undefined && /^\d+$/.test(opts.orgUnitId.trim())
            ? Number(opts.orgUnitId.trim())
            : undefined
        if (opts.orgUnitId !== undefined && orgUnitId === undefined) {
          throw new YumaoError(ExitCode.Validation, '--org-unit-id 必须为正整数。')
        }
        const chunkSize = Number(opts.chunkSize ?? '300')
        const matchBy = opts.matchBy?.trim()
        if (matchBy !== undefined && matchBy !== 'room_id' && matchBy !== 'room_id_or_started_at') {
          throw new YumaoError(
            ExitCode.Validation,
            '--match-by 仅支持 room_id 或 room_id_or_started_at。',
          )
        }
        const onPending = opts.onPending?.trim()
        if (onPending !== undefined && onPending !== 'fail' && onPending !== 'skip') {
          throw new YumaoError(ExitCode.Validation, '--on-pending 仅支持 fail 或 skip。')
        }

        const summary = await runOpsBulkImport(mcpClient, {
          filePath,
          orgUnitId,
          mode: rawMode as BulkImportMode,
          chunkSize,
          title: opts.title,
          matchBy,
          onPending,
          includeDaily: Boolean(opts.includeDaily),
          useJob: opts.job !== false,
          dryRun: Boolean(globalOpts.dryRun),
          resumeFile: opts.resume,
          retry: globalOpts.retry !== false,
          verbose: globalOpts.verbose,
          onProgress: (line) => writeErr(`[yumao ops import] ${line}\n`),
        })
        emitResult(summary, summary, outOpts)
      },
    )

  // ==================== 动态业务命令树 ====================
  if (cachedCatalog && cachedCatalog.tools.length > 0) {
    attachDynamicCommands(program, cachedCatalog.tools, async (ctx) => {
      const { globalOpts, outOpts, mcpClient } = await getContext()
      const args = await loadAndValidateToolInput(
        ctx.tool.inputSchema,
        {
          inlineJson: ctx.inlineJson,
          inputFile: ctx.inputFile,
          useStdin: ctx.useStdin,
          flagValues: ctx.flagValues,
        },
        { excludeIdempotencyKey: !ctx.tool.readOnly },
      )
      await executeTool(ctx.tool, args, globalOpts, outOpts, mcpClient)
    })
  }

  try {
    await program.parseAsync(['node', 'yumao', ...argv])
    return ExitCode.Ok
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error) {
      const commanderCode = (error as { code?: string; exitCode?: number }).code
      if (commanderCode === 'commander.helpDisplayed' || commanderCode === 'commander.version') {
        return ExitCode.Ok
      }
      if (typeof commanderCode === 'string' && commanderCode.startsWith('commander.')) {
        return ExitCode.Validation
      }
    }

    const globalOpts = program.opts<GlobalCliOptions>()
    const format: OutputFormat = globalOpts.json ? 'json' : globalOpts.format || 'auto'
    const rendered = formatErrorOutput(error, format, isTty)
    writeErr(rendered.stderr)
    return rendered.exitCode
  }
}
