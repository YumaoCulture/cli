import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { hostname } from 'node:os'
import { OFFICIAL_CLI_CIMD_URL, normalizeServerUrl } from '../config/store.js'
import type { StoredCredentials } from '../config/credentials.js'
import { ExitCode, YumaoError } from '../mcp/errors.js'
import { CLI_VERSION } from '../version.js'

export interface OAuthProtectedResourceMetadata {
  resource: string
  authorization_servers: string[]
  scopes_supported?: string[]
}

export interface OAuthAuthorizationServerMetadata {
  issuer: string
  authorization_endpoint: string
  token_endpoint: string
  registration_endpoint?: string
  revocation_endpoint?: string
  code_challenge_methods_supported?: string[]
  client_id_metadata_document_supported?: boolean
  authorization_response_iss_parameter_supported?: boolean
}

export interface OAuthTokenResponse {
  access_token: string
  token_type: string
  expires_in: number
  refresh_token?: string
  scope?: string
}

export const CLI_USER_AGENT = `yumao-cli/${CLI_VERSION}`

export function generatePkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  return { verifier, challenge }
}

export function generateState(): string {
  return randomBytes(24).toString('base64url')
}

export async function discoverOAuthMetadata(
  serverUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{
  protectedResource: OAuthProtectedResourceMetadata
  authServer: OAuthAuthorizationServerMetadata
}> {
  const base = normalizeServerUrl(serverUrl)
  const prUrl = `${base}/.well-known/oauth-protected-resource/mcp`
  const prResp = await fetchImpl(prUrl, {
    headers: { Accept: 'application/json', 'User-Agent': CLI_USER_AGENT },
  })
  if (!prResp.ok) {
    throw new YumaoError(
      ExitCode.General,
      `无法获取受保护资源元数据（${prUrl}，HTTP ${prResp.status}）。`,
    )
  }
  const protectedResource = (await prResp.json()) as OAuthProtectedResourceMetadata
  const authIssuer = (protectedResource.authorization_servers?.[0] || base).replace(/\/+$/, '')

  const asUrl = `${authIssuer}/.well-known/oauth-authorization-server`
  const asResp = await fetchImpl(asUrl, {
    headers: { Accept: 'application/json', 'User-Agent': CLI_USER_AGENT },
  })
  if (!asResp.ok) {
    throw new YumaoError(
      ExitCode.General,
      `无法获取 OAuth 授权服务元数据（${asUrl}，HTTP ${asResp.status}）。`,
    )
  }
  const authServer = (await asResp.json()) as OAuthAuthorizationServerMetadata
  return { protectedResource, authServer }
}

export async function registerDynamicClient(
  registrationEndpoint: string,
  redirectUri: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const response = await fetchImpl(registrationEndpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'User-Agent': CLI_USER_AGENT,
    },
    body: JSON.stringify({
      client_name: `娱猫 CLI (${hostname()})`,
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: 'mcp:use',
    }),
  })
  if (!response.ok) {
    throw new YumaoError(
      ExitCode.AuthError,
      `动态注册 OAuth 客户端失败（HTTP ${response.status}）。`,
    )
  }
  const data = (await response.json()) as { client_id?: string }
  if (!data.client_id) {
    throw new YumaoError(ExitCode.AuthError, '动态注册响应缺少 client_id。')
  }
  return data.client_id
}

export function resolveOpenBrowserCommand(
  url: string,
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[] } {
  if (platform === 'win32') {
    // 避免使用 `cmd /c start "" <url>`：cmd.exe 会把 URL 中未转义的 `&` 当作命令分隔符截断 OAuth 参数。
    // 直接调用 rundll32.exe（shell: false）经由 CreateProcessW 完整传递 URL，不经过 cmd 解析。
    return {
      command: 'rundll32.exe',
      args: ['url.dll,FileProtocolHandler', url],
    }
  }
  if (platform === 'darwin') {
    return { command: 'open', args: [url] }
  }
  return { command: 'xdg-open', args: [url] }
}

export function openBrowser(url: string): boolean {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false
    }
    const { command, args } = resolveOpenBrowserCommand(parsed.toString(), process.platform)
    spawn(command, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    }).unref()
    return true
  } catch {
    return false
  }
}

export async function startLoopbackCallbackServer(options: {
  expectedState: string
  expectedIssuer?: string
  timeoutMs?: number
}): Promise<{
  redirectUri: string
  waitForCode: () => Promise<string>
  close: () => Promise<void>
}> {
  const timeoutMs = options.timeoutMs ?? 180_000
  let resolveCode!: (code: string) => void
  let rejectCode!: (error: Error) => void
  let settled = false

  const codePromise = new Promise<string>((resolve, reject) => {
    resolveCode = resolve
    rejectCode = reject
  })

  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (reqUrl.pathname !== '/callback') {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Not Found')
      return
    }

    const error = reqUrl.searchParams.get('error')
    const errorDesc = reqUrl.searchParams.get('error_description')
    const code = reqUrl.searchParams.get('code')
    const state = reqUrl.searchParams.get('state')
    const iss = reqUrl.searchParams.get('iss')

    if (error) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(
        '<!doctype html><meta charset="utf-8"><title>已取消授权</title><body style="font-family:sans-serif;padding:32px;text-align:center"><h2>已取消授权</h2><p>你可以关闭此页面并返回终端。</p></body>',
      )
      if (!settled) {
        settled = true
        rejectCode(new YumaoError(ExitCode.AuthError, errorDesc || `授权被拒绝：${error}`))
      }
      return
    }

    if (!code || state !== options.expectedState) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Invalid OAuth callback state or missing code.')
      if (!settled) {
        settled = true
        rejectCode(new YumaoError(ExitCode.AuthError, 'OAuth 回调 state 校验失败或缺少授权码。'))
      }
      return
    }

    if (
      options.expectedIssuer &&
      iss &&
      iss.replace(/\/+$/, '') !== options.expectedIssuer.replace(/\/+$/, '')
    ) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('OAuth issuer mismatch.')
      if (!settled) {
        settled = true
        rejectCode(new YumaoError(ExitCode.AuthError, 'OAuth 回调签发者（iss）不匹配，已中止。'))
      }
      return
    }

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(
      '<!doctype html><meta charset="utf-8"><title>授权成功</title><body style="font-family:sans-serif;padding:32px;text-align:center"><h2>娱猫 CLI 授权成功</h2><p>请返回终端继续操作，此页面可以安全关闭。</p></body>',
    )
    if (!settled) {
      settled = true
      resolveCode(code)
    }
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })

  const address = server.address() as AddressInfo
  const redirectUri = `http://127.0.0.1:${address.port}/callback`

  const close = async (): Promise<void> => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  const waitForCode = async (): Promise<string> => {
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true
        rejectCode(new YumaoError(ExitCode.AuthError, '等待浏览器授权超时（3 分钟），请重试。'))
      }
    }, timeoutMs)

    try {
      return await codePromise
    } finally {
      clearTimeout(timer)
      await close()
    }
  }

  return { redirectUri, waitForCode, close }
}

export async function loginWithOAuthBrowser(options: {
  serverUrl: string
  noBrowser?: boolean
  useDcr?: boolean
  onAuthorizeUrl?: (url: string) => void
  fetchImpl?: typeof fetch
}): Promise<StoredCredentials> {
  const fetchImpl = options.fetchImpl ?? fetch
  const serverUrl = normalizeServerUrl(options.serverUrl)
  const { protectedResource, authServer } = await discoverOAuthMetadata(serverUrl, fetchImpl)
  const pkce = generatePkcePair()
  const state = generateState()
  const loopback = await startLoopbackCallbackServer({
    expectedState: state,
    expectedIssuer: authServer.issuer,
  })

  try {
    let clientId = OFFICIAL_CLI_CIMD_URL
    if (options.useDcr || authServer.client_id_metadata_document_supported === false) {
      if (!authServer.registration_endpoint) {
        throw new YumaoError(ExitCode.AuthError, '服务端不支持动态注册客户端。')
      }
      clientId = await registerDynamicClient(
        authServer.registration_endpoint,
        loopback.redirectUri,
        fetchImpl,
      )
    }

    const authUrl = new URL(authServer.authorization_endpoint)
    authUrl.searchParams.set('response_type', 'code')
    authUrl.searchParams.set('client_id', clientId)
    authUrl.searchParams.set('redirect_uri', loopback.redirectUri)
    authUrl.searchParams.set('code_challenge', pkce.challenge)
    authUrl.searchParams.set('code_challenge_method', 'S256')
    authUrl.searchParams.set('scope', 'mcp:use')
    authUrl.searchParams.set('resource', protectedResource.resource)
    authUrl.searchParams.set('state', state)

    const urlString = authUrl.toString()
    options.onAuthorizeUrl?.(urlString)
    if (!options.noBrowser) {
      openBrowser(urlString)
    }

    const code = await loopback.waitForCode()
    const tokenResp = await fetchImpl(authServer.token_endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': CLI_USER_AGENT,
      },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code,
        redirect_uri: loopback.redirectUri,
        client_id: clientId,
        code_verifier: pkce.verifier,
        resource: protectedResource.resource,
      }),
    })

    if (!tokenResp.ok) {
      const errBody = (await tokenResp.json().catch(() => ({}))) as {
        error_description?: string
        error?: string
      }
      throw new YumaoError(
        ExitCode.AuthError,
        errBody.error_description ||
          errBody.error ||
          `OAuth 换票失败（HTTP ${tokenResp.status}）。`,
      )
    }

    const tokenData = (await tokenResp.json()) as OAuthTokenResponse
    const accessExpiresAt = new Date(
      Date.now() + Math.max(60, tokenData.expires_in) * 1000,
    ).toISOString()

    return {
      accessToken: tokenData.access_token,
      refreshToken: tokenData.refresh_token,
      tokenType: tokenData.token_type || 'Bearer',
      authType: 'oauth',
      channel: clientId === OFFICIAL_CLI_CIMD_URL ? 'cli' : 'mcp',
      clientId,
      serverUrl,
      accessExpiresAt,
    }
  } catch (error) {
    await loopback.close().catch(() => undefined)
    throw error
  }
}

export async function refreshOAuthCredentials(
  creds: StoredCredentials,
  fetchImpl: typeof fetch = fetch,
): Promise<StoredCredentials> {
  if (!creds.refreshToken) {
    throw new YumaoError(
      ExitCode.AuthError,
      '当前登录凭证不支持刷新，请重新执行 yumao auth login。',
    )
  }
  const { authServer, protectedResource } = await discoverOAuthMetadata(creds.serverUrl, fetchImpl)
  const response = await fetchImpl(authServer.token_endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'User-Agent': CLI_USER_AGENT,
    },
    body: JSON.stringify({
      grant_type: 'refresh_token',
      refresh_token: creds.refreshToken,
      ...(creds.clientId ? { client_id: creds.clientId } : {}),
      resource: protectedResource.resource,
    }),
  })

  if (!response.ok) {
    const errBody = (await response.json().catch(() => ({}))) as {
      error_description?: string
      error?: string
    }
    throw new YumaoError(
      ExitCode.AuthError,
      errBody.error_description || '登录已过期或已被撤回，请重新执行 yumao auth login。',
    )
  }

  const data = (await response.json()) as OAuthTokenResponse
  const accessExpiresAt = new Date(Date.now() + Math.max(60, data.expires_in) * 1000).toISOString()

  return {
    ...creds,
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? creds.refreshToken,
    tokenType: data.token_type || 'Bearer',
    accessExpiresAt,
  }
}

export async function revokeRemoteCredentials(
  creds: StoredCredentials,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const tokenToRevoke = creds.refreshToken || creds.accessToken
  if (!tokenToRevoke) return

  let revokeEndpoint = `${normalizeServerUrl(creds.serverUrl)}/oauth/revoke`
  try {
    const { authServer } = await discoverOAuthMetadata(creds.serverUrl, fetchImpl)
    if (authServer.revocation_endpoint) {
      revokeEndpoint = authServer.revocation_endpoint
    }
  } catch {
    // 使用默认 /oauth/revoke 地址继续尝试。
  }

  await fetchImpl(revokeEndpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'User-Agent': CLI_USER_AGENT,
    },
    body: JSON.stringify({
      token: tokenToRevoke,
      ...(creds.clientId ? { client_id: creds.clientId } : {}),
    }),
  }).catch(() => undefined)
}
