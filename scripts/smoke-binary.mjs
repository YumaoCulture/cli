import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import console from 'node:console'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { URL, URLSearchParams } from 'node:url'

const cmdParts = process.argv.slice(2)
if (cmdParts.length === 0) {
  console.error('Usage: node scripts/smoke-binary.mjs <executable> [prefixArgs...]')
  process.exit(2)
}

const [exe, ...prefixArgs] = cmdParts
const pkg = JSON.parse(await readFile(resolve('package.json'), 'utf8'))

const observedKeys = []
const revokedTokens = []
let createAttempts = 0

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const bodyText = Buffer.concat(chunks).toString('utf8')
  const contentType = req.headers['content-type'] ?? ''
  const body = bodyText && contentType.includes('application/json') ? JSON.parse(bodyText) : {}

  if (url.pathname === '/api/up') {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'X-Yumao-Version': 'v0.15.0-smoke',
      'X-Yumao-Commit': 'smoke000',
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
  if (url.pathname === '/api/core/mcp-token/login-complete' && req.method === 'POST') {
    assert.equal(body.channel, 'cli')
    assert.equal(body.claim_code, 'ymc_smoke_test_code')
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify({
        code: 0,
        message: 'ok',
        data: {
          access_token: 'ym_mcp_smoke_token_987654',
          token_type: 'Bearer',
          channel: 'cli',
          expires_at: '2027-01-02T00:00:00Z',
          rolling_ttl_seconds: 1209600,
          mcp_url: `http://${req.headers.host}/mcp`,
          employee: { id: 9, name: '虚构冒烟员工' },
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
    if (req.headers.authorization !== 'Bearer ym_mcp_smoke_token_987654') {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'unauthorized' }))
      return
    }
    const { id: rpcId, method } = body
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
            serverInfo: { name: 'yumao-backend', version: 'v0.15.0-smoke' },
            instructions: '冒烟测试规则',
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
                description: '读取 Skill',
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
      const { name, arguments: toolArgs } = body.params
      res.writeHead(200, { 'Content-Type': 'application/json' })
      if (name === 'core_session_detail') {
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpcId,
            result: {
              isError: false,
              structuredContent: {
                employee: { id: 9, name: '虚构冒烟员工', account: 'fictional.smoke' },
                session: {
                  id: '01SMOKESESSION',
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
      if (name === 'core_streamer_list') {
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpcId,
            result: {
              isError: false,
              structuredContent: {
                items: [{ id: 101, code: 'smoke-a', keyword: toolArgs?.keyword }],
                total: 1,
                page: 1,
                per_page: toolArgs?.per_page ?? 20,
              },
              content: [{ type: 'text', text: '{}' }],
            },
          }),
        )
        return
      }
      if (name === 'core_streamer_create') {
        createAttempts += 1
        observedKeys.push(String(toolArgs?.idempotency_key ?? ''))
        if (createAttempts === 1) {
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
                      request_id: 'smoke-req-10004',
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
              structuredContent: { id: 202, code: toolArgs?.code, name: toolArgs?.name },
              content: [{ type: 'text', text: '{}' }],
            },
          }),
        )
        return
      }
    }
    res.writeHead(400, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ jsonrpc: '2.0', id: rpcId, error: { code: -32601, message: 'No' } }))
    return
  }
  res.writeHead(404)
  res.end()
})

const tempRoot = await mkdtemp(join(tmpdir(), 'yumao-binary-smoke-'))
const env = {
  ...process.env,
  YUMAO_CONFIG_DIR: join(tempRoot, 'config'),
  YUMAO_CACHE_DIR: join(tempRoot, 'cache'),
  YUMAO_CREDENTIALS_STORE: 'file',
}
delete env.YUMAO_TOKEN

function runCmd(args, stdinData = null) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(exe, [...prefixArgs, ...args], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8')
    })
    child.on('error', reject)
    child.on('close', (code) => {
      resolvePromise({ code: code ?? -1, stdout, stderr })
    })
    if (stdinData !== null) {
      child.stdin.write(stdinData)
    }
    child.stdin.end()
  })
}

await new Promise((r) => server.listen(0, '127.0.0.1', r))
const address = server.address()
const baseUrl = `http://127.0.0.1:${address.port}`

try {
  // 1. --version
  const ver = await runCmd(['--version'])
  assert.equal(ver.code, 0, ver.stderr)
  assert.equal(ver.stdout.trim(), pkg.version)

  // 2. --help & completion
  const help = await runCmd(['--help'])
  assert.equal(help.code, 0, help.stderr)
  assert.match(help.stdout, /yumao/)
  const comp = await runCmd(['completion', 'powershell'])
  assert.equal(comp.code, 0, comp.stderr)
  assert.match(comp.stdout, /Register-ArgumentCompleter/)

  // 3. doctor pre-login
  const doc = await runCmd(['--server', baseUrl, '--json', 'doctor'])
  assert.equal(doc.code, 0, doc.stderr)
  const docJson = JSON.parse(doc.stdout)
  assert.equal(docJson.health.ok, true)
  assert.equal(docJson.oauth_discovery.ok, true)
  assert.equal(docJson.auth.logged_in, false)

  // 4. auth login --claim-stdin
  const login = await runCmd(
    ['--server', baseUrl, '--json', 'auth', 'login', '--claim-stdin'],
    'ymc_smoke_test_code\n',
  )
  assert.equal(login.code, 0, login.stderr)
  const loginJson = JSON.parse(login.stdout)
  assert.equal(loginJson.logged_in, true)
  assert.equal(loginJson.channel, 'cli')
  assert.equal(loginJson.tools_synced, 5)

  // 5. whoami
  const who = await runCmd(['--server', baseUrl, '--json', 'whoami'])
  assert.equal(who.code, 0, who.stderr)
  const whoJson = JSON.parse(who.stdout)
  assert.equal(whoJson.employee.account, 'fictional.smoke')
  assert.equal(whoJson.session.channel, 'cli')

  // 6. dynamic alias + typed integer coercion + Ajv validation
  const list = await runCmd([
    '--server',
    baseUrl,
    '--json',
    'streamer',
    'list',
    '--keyword',
    '小北',
    '--per-page',
    '20',
  ])
  assert.equal(list.code, 0, list.stderr)
  const listJson = JSON.parse(list.stdout)
  assert.equal(listJson.items[0].keyword, '小北')
  assert.equal(listJson.per_page, 20)

  // 7. write + Ajv validation + 10004 same idempotency_key retry
  const created = await runCmd([
    '--server',
    baseUrl,
    '--json',
    'streamer',
    'create',
    '--code',
    'smoke-01',
    '--name',
    '虚构主播',
  ])
  assert.equal(created.code, 0, created.stderr)
  assert.deepEqual(JSON.parse(created.stdout), { id: 202, code: 'smoke-01', name: '虚构主播' })
  assert.equal(observedKeys.length, 2)
  assert.ok(observedKeys[0])
  assert.equal(observedKeys[0], observedKeys[1])

  // 8. Ajv schema validation failure must exit 2
  const badCreate = await runCmd([
    '--server',
    baseUrl,
    '--json',
    'streamer',
    'create',
    '--code',
    'smoke-missing-name',
  ])
  assert.equal(badCreate.code, 2, `Expected exit 2, got ${badCreate.code}: ${badCreate.stderr}`)

  // 9. logout revokes token remotely
  const logout = await runCmd(['--server', baseUrl, '--json', 'auth', 'logout'])
  assert.equal(logout.code, 0, logout.stderr)
  assert.ok(revokedTokens.includes('ym_mcp_smoke_token_987654'))

  // 10. post-logout whoami exits 3 (AuthError)
  const afterLogout = await runCmd(['--server', baseUrl, '--json', 'whoami'])
  assert.equal(afterLogout.code, 3, `Expected exit 3, got ${afterLogout.code}`)

  console.log(`[smoke-binary] ALL 10 CHECKS PASSED for ${cmdParts.join(' ')} (v${pkg.version})`)
} finally {
  await new Promise((r) => server.close(r))
  await rm(tempRoot, { recursive: true, force: true })
}
