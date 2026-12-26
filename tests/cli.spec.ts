import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { loginWithClaimCode } from '../src/auth/claim.js'
import {
  discoverOAuthMetadata,
  generatePkcePair,
  resolveOpenBrowserCommand,
  startLoopbackCallbackServer,
} from '../src/auth/oauth.js'
import { withRefreshLock } from '../src/auth/refresh-lock.js'
import { loadAndValidateToolInput } from '../src/cli/input-loader.js'
import { formatErrorOutput, formatSuccessOutput } from '../src/cli/output.js'
import { runCli } from '../src/cli/program.js'
import { enforceToolSafety } from '../src/cli/safety.js'
import { resolveYumaoPaths } from '../src/config/paths.js'
import type { YumaoPaths } from '../src/config/paths.js'
import { CatalogCache, deriveToolMeta } from '../src/mcp/catalog.js'
import type { CatalogTool } from '../src/mcp/catalog.js'
import { ExitCode, YumaoError, mapServerCodeToExitCode, redactSecrets } from '../src/mcp/errors.js'

let tempRoot = ''
let paths: YumaoPaths

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), 'yumao-cli-test-'))
  paths = resolveYumaoPaths({
    YUMAO_CONFIG_DIR: join(tempRoot, 'config'),
    YUMAO_CACHE_DIR: join(tempRoot, 'cache'),
  })
  process.env.YUMAO_CREDENTIALS_STORE = 'file'
  delete process.env.YUMAO_TOKEN
})

afterEach(async () => {
  delete process.env.YUMAO_CREDENTIALS_STORE
  delete process.env.YUMAO_TOKEN
  await rm(tempRoot, { recursive: true, force: true })
})

describe('metadata derivation and exit codes', () => {
  it('prefers _meta.yumao and cleanly falls back on hyphenated modules', () => {
    const withMeta = deriveToolMeta({
      name: 'script_center_catalog_list',
      _meta: {
        yumao: {
          module: 'script-center',
          resource: 'catalog',
          action: 'list',
          path: 'script-center/catalog/list',
          write: false,
          access: 'login',
        },
      },
    })
    expect(withMeta).toEqual({
      module: 'script-center',
      resource: 'catalog',
      action: 'list',
      path: 'script-center/catalog/list',
      write: false,
      access: 'login',
    })

    const fallback = deriveToolMeta({
      name: 'script_center_catalog_detail',
      annotations: { readOnlyHint: true },
    })
    expect(fallback.module).toBe('script-center')
    expect(fallback.resource).toBe('catalog')
    expect(fallback.action).toBe('detail')
    expect(fallback.path).toBe('script-center/catalog/detail')
  })

  it('maps Yumao server error codes to semantic exit codes and redacts secrets', () => {
    expect(mapServerCodeToExitCode(0)).toBe(ExitCode.Ok)
    expect(mapServerCodeToExitCode(10001)).toBe(ExitCode.Validation)
    expect(mapServerCodeToExitCode(10401)).toBe(ExitCode.AuthError)
    expect(mapServerCodeToExitCode(10006)).toBe(ExitCode.AuthError)
    expect(mapServerCodeToExitCode(10403)).toBe(ExitCode.Forbidden)
    expect(mapServerCodeToExitCode(11306)).toBe(ExitCode.Forbidden)
    expect(mapServerCodeToExitCode(10003)).toBe(ExitCode.BusinessConflict)
    expect(mapServerCodeToExitCode(20006)).toBe(ExitCode.BusinessConflict)
    expect(mapServerCodeToExitCode(10004)).toBe(ExitCode.Retryable)
    expect(mapServerCodeToExitCode(10005)).toBe(ExitCode.ResultTooLarge)
    expect(mapServerCodeToExitCode(10000)).toBe(ExitCode.ServerError)

    const scrubbed = redactSecrets(
      'Authorization: Bearer secret-jwt-value {"claim_code":"ymc_1234567890","access_token":"ym_mcp_abcdefghij"}',
      ['secret-jwt-value'],
    )
    expect(scrubbed).not.toContain('secret-jwt-value')
    expect(scrubbed).not.toContain('ymc_1234567890')
    expect(scrubbed).not.toContain('ym_mcp_abcdefghij')
  })
})

describe('input loader, safety guards, output formatting, and refresh lock', () => {
  it('merges file input with typed CLI flags and validates via JSON Schema', async () => {
    const file = join(tempRoot, 'payload.json')
    await writeFile(
      file,
      JSON.stringify({ org_unit_id: 10, records: [{ platform: 'douyin' }] }),
      'utf8',
    )

    const schema = {
      type: 'object',
      required: ['org_unit_id', 'records', 'idempotency_key'],
      properties: {
        org_unit_id: { type: 'integer' },
        dry: { type: 'boolean' },
        records: { type: 'array' },
        idempotency_key: { type: 'string' },
      },
    }

    const result = await loadAndValidateToolInput(
      schema,
      {
        inputFile: file,
        flagValues: { org_unit_id: '12', dry: 'true' },
      },
      { excludeIdempotencyKey: true },
    )
    expect(result).toEqual({
      org_unit_id: 12,
      dry: true,
      records: [{ platform: 'douyin' }],
    })
  })

  it('blocks destructive tools in non-TTY without --yes and enforces pending digest', async () => {
    const deleteTool: CatalogTool = {
      name: 'core_streamer_delete',
      title: '删除主播',
      description: '删除误建主播',
      inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'integer' } } },
      readOnly: false,
      destructive: true,
      yumao: {
        module: 'core',
        resource: 'streamer',
        action: 'delete',
        path: 'core/streamer/delete',
        write: true,
        access: 'permission',
      },
    }

    await expect(enforceToolSafety(deleteTool, { id: 1 }, { isTty: false })).rejects.toMatchObject({
      exitCode: ExitCode.Validation,
    })
    await expect(
      enforceToolSafety(deleteTool, { id: 1 }, { isTty: false, yes: true }),
    ).resolves.toBeUndefined()

    const confirmTool: CatalogTool = {
      ...deleteTool,
      name: 'core_pending_item_confirm',
      destructive: false,
    }
    await expect(
      enforceToolSafety(confirmTool, { id: 1, digest: 'short' }, { isTty: false }),
    ).rejects.toMatchObject({ exitCode: ExitCode.Validation })
  })

  it('formats table, json, ndjson, field projection, and structured errors cleanly', () => {
    const listData = {
      items: [
        { id: 1, name: '测试甲', status: 'active' },
        { id: 2, name: '测试乙', status: 'inactive' },
      ],
      total: 2,
      page: 1,
      per_page: 20,
    }

    const jsonOut = formatSuccessOutput(listData, listData, {
      format: 'json',
      fields: ['id', 'name'],
      isTty: true,
    })
    expect(JSON.parse(jsonOut.stdout)).toEqual({
      items: [
        { id: 1, name: '测试甲' },
        { id: 2, name: '测试乙' },
      ],
      total: 2,
      page: 1,
      per_page: 20,
    })

    const ndjsonOut = formatSuccessOutput(listData, listData, {
      format: 'ndjson',
      fields: ['id'],
      isTty: false,
    })
    expect(ndjsonOut.stdout.trim().split('\n')).toEqual(['{"id":1}', '{"id":2}'])

    const tableOut = formatSuccessOutput(listData, listData, { format: 'table', isTty: true })
    expect(tableOut.stdout).toContain('测试甲')
    expect(tableOut.stderrNote).toContain('共 2 条')

    const errOut = formatErrorOutput(
      new YumaoError(ExitCode.Forbidden, '没有权限', { code: 10403, requestId: 'req-123' }),
      'json',
      false,
    )
    expect(errOut.exitCode).toBe(ExitCode.Forbidden)
    expect(JSON.parse(errOut.stderr)).toEqual({
      ok: false,
      code: 10403,
      message: '没有权限',
      request_id: 'req-123',
    })
  })

  it('serializes concurrent refresh calls with file lock', async () => {
    const order: string[] = []
    await Promise.all([
      withRefreshLock(paths.lockDir, 'default', async () => {
        order.push('a-start')
        await new Promise((r) => setTimeout(r, 40))
        order.push('a-end')
      }),
      withRefreshLock(paths.lockDir, 'default', async () => {
        order.push('b-start')
        await new Promise((r) => setTimeout(r, 10))
        order.push('b-end')
      }),
    ])
    expect(
      (order[0] === 'a-start' && order[1] === 'a-end') ||
        (order[0] === 'b-start' && order[1] === 'b-end'),
    ).toBe(true)
  })
})

describe('OAuth loopback, claim flow, and full dynamic CLI execution against mock MCP server', () => {
  it('resolves browser launch commands without cmd.exe shell truncation on Windows', async () => {
    const oauthUrl =
      'https://ym.gumoon.cn/oauth/authorize?response_type=code&client_id=https%3A%2F%2Fym.gumoon.cn%2Foauth%2Fyumao-cli.json&redirect_uri=http%3A%2F%2F127.0.0.1%3A54321%2Fcallback&state=abc123&code_challenge=xyz&code_challenge_method=S256'

    const winCmd = resolveOpenBrowserCommand(oauthUrl, 'win32')
    expect(winCmd.command).toBe('rundll32.exe')
    expect(winCmd.args).toEqual(['url.dll,FileProtocolHandler', oauthUrl])
    expect(winCmd.command.toLowerCase()).not.toBe('cmd')

    expect(resolveOpenBrowserCommand(oauthUrl, 'darwin')).toEqual({
      command: 'open',
      args: [oauthUrl],
    })
    expect(resolveOpenBrowserCommand(oauthUrl, 'linux')).toEqual({
      command: 'xdg-open',
      args: [oauthUrl],
    })

    // Ensure scripts/install.ps1 stays compatible with `irm ... | iex` (no top-level [CmdletBinding()])
    const ps1Text = await readFile(new URL('../scripts/install.ps1', import.meta.url), 'utf8')
    expect(ps1Text).not.toMatch(/^\s*\[CmdletBinding\(/m)
  })

  it('verifies PKCE generation and loopback callback state + iss validation', async () => {
    const pkce = generatePkcePair()
    expect(pkce.verifier.length).toBeGreaterThanOrEqual(43)
    expect(pkce.challenge.length).toBeGreaterThanOrEqual(43)

    const loopback = await startLoopbackCallbackServer({
      expectedState: 'state-xyz',
      expectedIssuer: 'https://ym.gumoon.cn',
      timeoutMs: 5000,
    })
    const waitPromise = loopback.waitForCode()
    const resp = await fetch(
      `${loopback.redirectUri}?code=test-auth-code&state=state-xyz&iss=${encodeURIComponent('https://ym.gumoon.cn')}`,
    )
    expect(resp.status).toBe(200)
    await expect(waitPromise).resolves.toBe('test-auth-code')
  })

  it('completes claim login, syncs dynamic commands, executes aliases, and retries 10004 with same idempotency key', async () => {
    const observedKeys: string[] = []
    const revokedTokens: string[] = []
    let submitAttempts = 0
    const mockServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(c as Buffer)
      const bodyText = Buffer.concat(chunks).toString('utf8')
      const contentType = req.headers['content-type'] ?? ''
      const body =
        bodyText && contentType.includes('application/json')
          ? (JSON.parse(bodyText) as Record<string, unknown>)
          : {}

      if (url.pathname === '/api/up') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'X-Yumao-Version': 'v0.15.0-test',
        })
        res.end(JSON.stringify({ status: 'ok' }))
        return
      }
      if (url.pathname === '/.well-known/oauth-protected-resource/mcp') {
        const origin = `http://${req.headers.host}`
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ resource: `${origin}/mcp`, authorization_servers: [origin] }))
        return
      }
      if (url.pathname === '/.well-known/oauth-authorization-server') {
        const origin = `http://${req.headers.host}`
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            issuer: origin,
            authorization_endpoint: `${origin}/oauth/authorize`,
            token_endpoint: `${origin}/oauth/token`,
            revocation_endpoint: `${origin}/oauth/revoke`,
            client_id_metadata_document_supported: true,
          }),
        )
        return
      }
      if (url.pathname === '/oauth/revoke' && req.method === 'POST') {
        const token =
          typeof body.token === 'string' ? body.token : new URLSearchParams(bodyText).get('token')
        if (token) revokedTokens.push(token)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      if (url.pathname === '/api/core/mcp-token/login-complete') {
        expect(body.channel).toBe('cli')
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            code: 0,
            message: 'ok',
            data: {
              access_token: 'ym_mcp_mock_token_123456',
              token_type: 'Bearer',
              channel: 'cli',
              expires_at: '2027-01-02T00:00:00Z',
              rolling_ttl_seconds: 1209600,
              mcp_url: `http://${req.headers.host}/mcp`,
              employee: { id: 7, name: '虚构测试员工' },
            },
          }),
        )
        return
      }
      if (url.pathname === '/mcp') {
        if (req.method !== 'POST') {
          res.writeHead(405, { Allow: 'POST' })
          res.end()
          return
        }
        if (req.headers.authorization !== 'Bearer ym_mcp_mock_token_123456') {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'unauthorized' }))
          return
        }
        const rpcId = body.id
        const method = body.method
        if (method === 'notifications/initialized') {
          res.writeHead(202)
          res.end()
          return
        }
        if (method === 'initialize') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpcId,
              result: {
                protocolVersion: '2025-03-26',
                capabilities: { tools: {} },
                serverInfo: { name: 'yumao-backend', version: 'v0.15.0-test' },
                instructions: '测试规则',
              },
            }),
          )
          return
        }
        if (method === 'tools/list') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpcId,
              result: {
                tools: [
                  {
                    name: 'core_session_detail',
                    title: '查看当前登录状态',
                    description: '查询当前员工与会话',
                    inputSchema: { type: 'object', properties: {} },
                    annotations: { readOnlyHint: true, destructiveHint: false },
                    _meta: {
                      yumao: {
                        module: 'core',
                        resource: 'session',
                        action: 'detail',
                        path: 'core/session/detail',
                        write: false,
                        access: 'login',
                      },
                    },
                  },
                  {
                    name: 'core_skill_list',
                    title: '查询服务端操作指南列表',
                    description: '查询可用 Skill 清单',
                    inputSchema: { type: 'object', properties: {} },
                    annotations: { readOnlyHint: true, destructiveHint: false },
                    _meta: {
                      yumao: {
                        module: 'core',
                        resource: 'skill',
                        action: 'list',
                        path: 'core/skill/list',
                        write: false,
                        access: 'login',
                      },
                    },
                  },
                  {
                    name: 'core_skill_detail',
                    title: '读取服务端操作指南详情',
                    description: '按名称读取 Skill',
                    inputSchema: {
                      type: 'object',
                      required: ['name'],
                      properties: { name: { type: 'string' } },
                    },
                    annotations: { readOnlyHint: true, destructiveHint: false },
                    _meta: {
                      yumao: {
                        module: 'core',
                        resource: 'skill',
                        action: 'detail',
                        path: 'core/skill/detail',
                        write: false,
                        access: 'login',
                      },
                    },
                  },
                  {
                    name: 'core_streamer_list',
                    title: '查询主播列表',
                    description: '分页查询主播',
                    inputSchema: {
                      type: 'object',
                      properties: {
                        keyword: { type: 'string' },
                        per_page: { type: 'integer' },
                      },
                    },
                    annotations: { readOnlyHint: true, destructiveHint: false },
                    _meta: {
                      yumao: {
                        module: 'core',
                        resource: 'streamer',
                        action: 'list',
                        path: 'core/streamer/list',
                        write: false,
                        access: 'permission',
                      },
                    },
                  },
                  {
                    name: 'core_streamer_create',
                    title: '创建主播',
                    description: '创建主播档案',
                    inputSchema: {
                      type: 'object',
                      required: ['code', 'name', 'idempotency_key'],
                      properties: {
                        code: { type: 'string' },
                        name: { type: 'string' },
                        idempotency_key: { type: 'string' },
                      },
                    },
                    annotations: { readOnlyHint: false, destructiveHint: false },
                    _meta: {
                      yumao: {
                        module: 'core',
                        resource: 'streamer',
                        action: 'create',
                        path: 'core/streamer/create',
                        write: true,
                        access: 'permission',
                      },
                    },
                  },
                ],
              },
            }),
          )
          return
        }
        if (method === 'tools/call') {
          const params = body.params as { name: string; arguments?: Record<string, unknown> }
          if (params.name === 'core_session_detail') {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: rpcId,
                result: {
                  isError: false,
                  structuredContent: {
                    employee: { id: 7, name: '虚构测试员工', account: 'fictional.cli' },
                    session: {
                      id: '01TESTSESSION',
                      channel: 'cli',
                      expires_at: '2027-01-02T00:00:00Z',
                    },
                  },
                  content: [{ type: 'text', text: '{}' }],
                },
              }),
            )
            return
          }
          if (params.name === 'core_skill_list') {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: rpcId,
                result: {
                  isError: false,
                  structuredContent: {
                    items: [{ name: 'core-common', version: '2.3.0', title: '通用操作规范' }],
                  },
                  content: [{ type: 'text', text: '{}' }],
                },
              }),
            )
            return
          }
          if (params.name === 'core_skill_detail') {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: rpcId,
                result: {
                  isError: false,
                  structuredContent: {
                    name: params.arguments?.name,
                    version: '2.3.0',
                    content: '# 通用规范\n\n测试正文',
                  },
                  content: [{ type: 'text', text: '{}' }],
                },
              }),
            )
            return
          }
          if (params.name === 'core_streamer_list') {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: rpcId,
                result: {
                  isError: false,
                  structuredContent: {
                    items: [
                      {
                        id: 101,
                        code: 'test-alpha',
                        name: '虚构主播甲',
                        keyword: params.arguments?.keyword,
                      },
                    ],
                    total: 1,
                    page: 1,
                    per_page: params.arguments?.per_page ?? 20,
                  },
                  content: [{ type: 'text', text: '{}' }],
                },
              }),
            )
            return
          }
          if (params.name === 'core_streamer_create') {
            submitAttempts += 1
            observedKeys.push(String(params.arguments?.idempotency_key ?? ''))
            res.writeHead(200, { 'Content-Type': 'application/json' })
            if (submitAttempts === 1) {
              res.end(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: rpcId,
                  result: {
                    isError: true,
                    content: [
                      {
                        type: 'text',
                        text: JSON.stringify({
                          code: 10004,
                          message: '相同 Idempotency-Key 的请求正在处理',
                          data: {},
                          request_id: 'req-processing',
                        }),
                      },
                    ],
                  },
                }),
              )
              return
            }
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: rpcId,
                result: {
                  isError: false,
                  structuredContent: {
                    id: 202,
                    code: params.arguments?.code,
                    name: params.arguments?.name,
                  },
                  content: [{ type: 'text', text: '{}' }],
                },
              }),
            )
            return
          }
        }
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpcId,
            error: { code: -32601, message: 'Method not found' },
          }),
        )
        return
      }
      res.writeHead(404)
      res.end()
    })

    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()))
    const baseUrl = `http://127.0.0.1:${(mockServer.address() as AddressInfo).port}`

    try {
      const meta = await discoverOAuthMetadata(baseUrl)
      expect(meta.authServer.issuer).toBe(baseUrl)

      // Claim login via CLI command (persists credentials & syncs catalog)
      let out = ''
      let err = ''
      const loginCode = await runCli(
        ['--server', baseUrl, '--json', 'auth', 'login', '--claim-stdin'],
        {
          paths,
          stdout: (t) => (out += t),
          stderr: (t) => (err += t),
          isTty: false,
          readSecret: async () => 'ymc_fictional_code',
        },
      )
      expect(err).toBe('')
      expect(loginCode).toBe(0)
      const loginJson = JSON.parse(out)
      expect(loginJson.channel).toBe('cli')
      expect(loginJson.tools_synced).toBe(5)

      // Also verify direct loginWithClaimCode helper
      const claimRes = await loginWithClaimCode({
        serverUrl: baseUrl,
        claimCode: 'ymc_fictional_code',
      })
      expect(claimRes.credentials.channel).toBe('cli')
      expect(claimRes.credentials.accessToken).toBe('ym_mcp_mock_token_123456')

      // Check cached tools
      const cached = await new CatalogCache(paths.cacheDir).load('default', baseUrl)
      expect(cached?.tools).toHaveLength(5)

      // auth status & doctor
      out = ''
      const statusCode = await runCli(['--server', baseUrl, '--json', 'auth', 'status'], {
        paths,
        stdout: (t) => (out += t),
        stderr: (t) => (err += t),
        isTty: false,
      })
      expect(statusCode).toBe(0)
      expect(JSON.parse(out).employee.account).toBe('fictional.cli')

      out = ''
      const doctorCode = await runCli(['--server', baseUrl, '--json', 'doctor'], {
        paths,
        stdout: (t) => (out += t),
        stderr: (t) => (err += t),
        isTty: false,
      })
      expect(doctorCode).toBe(0)
      const doctorJson = JSON.parse(out)
      expect(doctorJson.health.ok).toBe(true)
      expect(doctorJson.oauth_discovery.ok).toBe(true)
      expect(doctorJson.auth.logged_in).toBe(true)

      // skill list & show & tool schema
      out = ''
      const skillListCode = await runCli(['--server', baseUrl, '--json', 'skill', 'list'], {
        paths,
        stdout: (t) => (out += t),
        stderr: (t) => (err += t),
        isTty: false,
      })
      expect(skillListCode).toBe(0)
      expect(JSON.parse(out).items[0].name).toBe('core-common')

      out = ''
      const skillShowCode = await runCli(['--server', baseUrl, 'skill', 'show', 'core-common'], {
        paths,
        stdout: (t) => (out += t),
        stderr: (t) => (err += t),
        isTty: false,
      })
      expect(skillShowCode).toBe(0)
      expect(out).toContain('# 通用规范')

      out = ''
      const schemaCode = await runCli(
        ['--server', baseUrl, 'tool', 'schema', 'core_streamer_list'],
        {
          paths,
          stdout: (t) => (out += t),
          stderr: (t) => (err += t),
          isTty: false,
        },
      )
      expect(schemaCode).toBe(0)
      expect(JSON.parse(out).inputSchema.properties.keyword.type).toBe('string')

      // Execute dynamically generated alias command: `yumao streamer list --keyword 小北 --per-page 50`
      out = ''
      const listCode = await runCli(
        [
          '--server',
          baseUrl,
          '--json',
          'streamer',
          'list',
          '--keyword',
          '小北',
          '--per-page',
          '50',
        ],
        {
          paths,
          stdout: (t) => (out += t),
          stderr: (t) => (err += t),
          isTty: false,
        },
      )
      expect(listCode).toBe(0)
      const listJson = JSON.parse(out)
      expect(listJson.items[0].keyword).toBe('小北')
      expect(listJson.per_page).toBe(50)

      // Execute write command with 10004 retry verifying SAME idempotency_key is reused
      out = ''
      const createCode = await runCli(
        [
          '--server',
          baseUrl,
          '--json',
          'streamer',
          'create',
          '--code',
          'test-new',
          '--name',
          '新主播',
        ],
        {
          paths,
          stdout: (t) => (out += t),
          stderr: () => undefined,
          isTty: false,
        },
      )
      expect(createCode).toBe(0)
      expect(JSON.parse(out)).toEqual({ id: 202, code: 'test-new', name: '新主播' })
      expect(observedKeys).toHaveLength(2)
      expect(observedKeys[0]).toBeTruthy()
      expect(observedKeys[0]).toBe(observedKeys[1])

      // Logout revokes token remotely and clears local credentials
      out = ''
      const logoutCode = await runCli(['--server', baseUrl, '--json', 'auth', 'logout'], {
        paths,
        stdout: (t) => (out += t),
        stderr: (t) => (err += t),
        isTty: false,
      })
      expect(logoutCode).toBe(0)
      expect(revokedTokens).toContain('ym_mcp_mock_token_123456')
    } finally {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()))
    }
  })
})
