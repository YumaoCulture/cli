import { randomUUID } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { CLI_USER_AGENT, refreshOAuthCredentials } from '../auth/oauth.js'
import { withRefreshLock } from '../auth/refresh-lock.js'
import type { CredentialStore, StoredCredentials } from '../config/credentials.js'
import type { YumaoPaths } from '../config/paths.js'
import { normalizeServerUrl } from '../config/store.js'
import { deriveToolMeta } from './catalog.js'
import type { CatalogTool, ToolCatalogSnapshot } from './catalog.js'
import { ExitCode, YumaoError, mapServerCodeToExitCode } from './errors.js'
import { CLI_VERSION } from '../version.js'

const EXPIRY_BUFFER_MS = 120_000
const MAX_RETRYABLE_ATTEMPTS = 3

export interface CallToolOptions {
  isWrite: boolean
  idempotencyKey?: string
  retry?: boolean
  verbose?: boolean
  onDebug?: (line: string) => void
}

export interface CallToolResult {
  data: Record<string, unknown>
  raw: unknown
  idempotencyKey?: string
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function isTokenExpiringSoon(creds: StoredCredentials): boolean {
  if (creds.authType !== 'oauth' || !creds.refreshToken) return false
  if (!creds.accessExpiresAt) return false
  const expMs = Date.parse(creds.accessExpiresAt)
  if (!Number.isFinite(expMs)) return false
  return expMs - Date.now() <= EXPIRY_BUFFER_MS
}

function isUnauthorizedError(error: unknown): boolean {
  if (error instanceof StreamableHTTPError) {
    return error.code === 401
  }
  if (
    error &&
    typeof error === 'object' &&
    'code' in error &&
    (error as { code?: unknown }).code === 401
  ) {
    return true
  }
  const msg = error instanceof Error ? error.message : String(error)
  return /\b401\b|Unauthorized/i.test(msg)
}

function parseToolErrorText(text: string): {
  code?: number
  message: string
  data?: Record<string, unknown>
  requestId?: string
} {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>
    if (parsed && typeof parsed === 'object' && typeof parsed.code === 'number') {
      return {
        code: parsed.code,
        message: typeof parsed.message === 'string' ? parsed.message : '服务端返回错误。',
        data:
          parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data)
            ? (parsed.data as Record<string, unknown>)
            : undefined,
        requestId: typeof parsed.request_id === 'string' ? parsed.request_id : undefined,
      }
    }
  } catch {
    // 非 JSON 文本回退为原始消息。
  }
  return { message: text || '工具调用失败。' }
}

export interface YumaoMcpSession {
  callTool(
    toolName: string,
    args: Record<string, unknown>,
    options: CallToolOptions,
  ): Promise<CallToolResult>
}

export class YumaoMcpClient {
  private readonly serverUrl: string

  constructor(
    private readonly options: {
      profile: string
      serverUrl: string
      paths: YumaoPaths
      credentials: CredentialStore
      fetchImpl?: typeof fetch
    },
  ) {
    this.serverUrl = normalizeServerUrl(options.serverUrl)
  }

  private async ensureValidCredentials(forceRefresh = false): Promise<StoredCredentials> {
    const current = await this.options.credentials.get(this.options.profile, this.serverUrl)
    if (!current) {
      throw new YumaoError(ExitCode.AuthError, '当前未登录，请先执行 yumao auth login。')
    }

    const needsRefresh =
      current.authType === 'oauth' &&
      Boolean(current.refreshToken) &&
      (forceRefresh || isTokenExpiringSoon(current))

    if (!needsRefresh) {
      return current
    }

    return withRefreshLock(this.options.paths.lockDir, this.options.profile, async () => {
      // 加锁后二次读取，若前序并发进程已刷新则直接复用，防止触发服务端重放吊销。
      const latest = await this.options.credentials.get(this.options.profile, this.serverUrl)
      if (!latest) {
        throw new YumaoError(ExitCode.AuthError, '登录凭证已失效，请重新执行 yumao auth login。')
      }
      if (!forceRefresh && !isTokenExpiringSoon(latest)) {
        return latest
      }
      if (forceRefresh && latest.accessToken !== current.accessToken) {
        return latest
      }

      const refreshed = await refreshOAuthCredentials(latest, this.options.fetchImpl ?? fetch)
      await this.options.credentials.set(this.options.profile, refreshed)
      return refreshed
    })
  }

  private async openConnection(forceRefresh: boolean): Promise<{
    client: Client
    transport: StreamableHTTPClientTransport
  }> {
    const creds = await this.ensureValidCredentials(forceRefresh)
    const mcpEndpoint = new URL(`${this.serverUrl}/mcp`)
    const transport = new StreamableHTTPClientTransport(mcpEndpoint, {
      requestInit: {
        headers: {
          Authorization: `${creds.tokenType || 'Bearer'} ${creds.accessToken}`,
          'User-Agent': CLI_USER_AGENT,
        },
      },
      ...(this.options.fetchImpl ? { fetch: this.options.fetchImpl } : {}),
    })
    const client = new Client({ name: 'yumao-cli', version: CLI_VERSION }, { capabilities: {} })
    try {
      await client.connect(transport)
      return { client, transport }
    } catch (error) {
      await client.close().catch(() => undefined)
      await transport.close().catch(() => undefined)
      throw error
    }
  }

  private async closeConnection(
    conn: { client: Client; transport: StreamableHTTPClientTransport } | null,
  ): Promise<void> {
    if (!conn) return
    await conn.client.close().catch(() => undefined)
    await conn.transport.close().catch(() => undefined)
  }

  private async withConnectedClient<T>(run: (client: Client) => Promise<T>): Promise<T> {
    const attempt = async (forceRefresh: boolean): Promise<T> => {
      const conn = await this.openConnection(forceRefresh)
      try {
        return await run(conn.client)
      } finally {
        await this.closeConnection(conn)
      }
    }

    try {
      return await attempt(false)
    } catch (error) {
      if (isUnauthorizedError(error)) {
        const current = await this.options.credentials.get(this.options.profile, this.serverUrl)
        if (current?.authType === 'oauth' && current.refreshToken) {
          return attempt(true)
        }
        throw new YumaoError(
          ExitCode.AuthError,
          '登录已过期或已被撤回，请重新执行 yumao auth login。',
          {
            cause: error,
          },
        )
      }
      if (error instanceof YumaoError) {
        throw error
      }
      const message = error instanceof Error ? error.message : String(error)
      throw new YumaoError(ExitCode.General, `连接娱猫服务失败：${message}`, { cause: error })
    }
  }

  /**
   * 复用单条 MCP Streamable HTTP 会话连续执行多次工具调用（避免每次 tools/call 重复 initialize 握手）；
   * 若长批任务中途 OAuth 访问令牌过期（401），自动刷新凭证并无感重连。
   */
  async withSession<T>(run: (session: YumaoMcpSession) => Promise<T>): Promise<T> {
    let conn: { client: Client; transport: StreamableHTTPClientTransport } | null = null

    const getConn = async (forceRefresh = false): Promise<Client> => {
      if (conn && !forceRefresh) {
        return conn.client
      }
      await this.closeConnection(conn)
      conn = null
      conn = await this.openConnection(forceRefresh)
      return conn.client
    }

    const invokeOnSession = async (
      toolName: string,
      payloadArgs: Record<string, unknown>,
    ): Promise<unknown> => {
      try {
        const client = await getConn(false)
        return await client.callTool({ name: toolName, arguments: payloadArgs })
      } catch (error) {
        if (isUnauthorizedError(error)) {
          const current = await this.options.credentials.get(this.options.profile, this.serverUrl)
          if (current?.authType === 'oauth' && current.refreshToken) {
            const client = await getConn(true)
            return await client.callTool({ name: toolName, arguments: payloadArgs })
          }
          throw new YumaoError(
            ExitCode.AuthError,
            '登录已过期或已被撤回，请重新执行 yumao auth login。',
            { cause: error },
          )
        }
        if (error instanceof YumaoError) {
          throw error
        }
        const message = error instanceof Error ? error.message : String(error)
        throw new YumaoError(ExitCode.General, `连接娱猫服务失败：${message}`, { cause: error })
      }
    }

    const session: YumaoMcpSession = {
      callTool: (toolName, args, options) =>
        this.executeToolCall(toolName, args, options, invokeOnSession),
    }

    try {
      return await run(session)
    } finally {
      await this.closeConnection(conn)
      conn = null
    }
  }

  async syncCatalog(): Promise<ToolCatalogSnapshot> {
    return this.withConnectedClient(async (client) => {
      const serverVersion = client.getServerVersion()?.version ?? 'unknown'
      const instructions = client.getInstructions() ?? ''
      const tools: CatalogTool[] = []
      let cursor: string | undefined

      do {
        const page = await client.listTools(cursor ? { cursor } : undefined)
        for (const tool of page.tools) {
          const raw = tool as unknown as {
            name: string
            title?: string
            description?: string
            inputSchema?: Record<string, unknown>
            outputSchema?: Record<string, unknown>
            annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean }
            _meta?: Record<string, unknown>
          }
          const yumao = deriveToolMeta(raw)
          tools.push({
            name: raw.name,
            title: raw.title || raw.name,
            description: raw.description || '',
            inputSchema: raw.inputSchema ?? { type: 'object', properties: {} },
            outputSchema: raw.outputSchema,
            readOnly: raw.annotations?.readOnlyHint ?? !yumao.write,
            destructive: raw.annotations?.destructiveHint ?? yumao.action === 'delete',
            yumao,
          })
        }
        cursor = page.nextCursor
      } while (cursor)

      tools.sort((a, b) => a.name.localeCompare(b.name))

      return {
        version: 1,
        serverUrl: this.serverUrl,
        serverVersion,
        instructions,
        syncedAt: new Date().toISOString(),
        tools,
      }
    })
  }

  async callTool(
    toolName: string,
    args: Record<string, unknown>,
    options: CallToolOptions,
  ): Promise<CallToolResult> {
    return this.withSession((session) => session.callTool(toolName, args, options))
  }

  private async executeToolCall(
    toolName: string,
    args: Record<string, unknown>,
    options: CallToolOptions,
    invoke: (name: string, payloadArgs: Record<string, unknown>) => Promise<unknown>,
  ): Promise<CallToolResult> {
    const idempotencyKey = options.isWrite
      ? options.idempotencyKey?.trim() || randomUUID()
      : undefined
    const payloadArgs: Record<string, unknown> = idempotencyKey
      ? { ...args, idempotency_key: idempotencyKey }
      : { ...args }

    const maxAttempts = options.retry === false ? 1 : MAX_RETRYABLE_ATTEMPTS

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const rawResult = await invoke(toolName, payloadArgs)

      const resultObj = rawResult as {
        isError?: boolean
        structuredContent?: unknown
        content?: Array<{ type: string; text?: string }>
      }

      if (resultObj.isError) {
        const firstText = resultObj.content?.find((item) => item.type === 'text')?.text ?? ''
        const parsedErr = parseToolErrorText(firstText)
        const serverCode = parsedErr.code

        // 10004（相同幂等键正在处理）：严格沿用原幂等键退避重试。
        if (serverCode === 10004 && attempt < maxAttempts) {
          options.onDebug?.(`服务端正在处理相同幂等键（10004），${attempt * 500}ms 后沿用原键重试…`)
          await sleep(attempt * 500)
          continue
        }

        // 10003（幂等键冲突）或 10005（写操作已完成但结果未返回）：绝不换键重试。
        const exitCode =
          serverCode !== undefined ? mapServerCodeToExitCode(serverCode) : ExitCode.General
        throw new YumaoError(exitCode, parsedErr.message, {
          code: serverCode,
          data: parsedErr.data,
          requestId: parsedErr.requestId,
        })
      }

      let data: Record<string, unknown> = {}
      if (
        resultObj.structuredContent &&
        typeof resultObj.structuredContent === 'object' &&
        !Array.isArray(resultObj.structuredContent)
      ) {
        data = resultObj.structuredContent as Record<string, unknown>
      } else {
        const firstText = resultObj.content?.find((item) => item.type === 'text')?.text
        if (firstText) {
          try {
            const parsed = JSON.parse(firstText) as unknown
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              data = parsed as Record<string, unknown>
            }
          } catch {
            data = { text: firstText }
          }
        }
      }

      return {
        data,
        raw: rawResult,
        idempotencyKey,
      }
    }

    throw new YumaoError(ExitCode.Retryable, '原请求仍在处理中，请稍后沿用相同幂等键重试。', {
      code: 10004,
    })
  }
}
