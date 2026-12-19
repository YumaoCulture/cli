import { hostname } from 'node:os'
import { normalizeServerUrl } from '../config/store.js'
import type { StoredCredentials } from '../config/credentials.js'
import { ExitCode, YumaoError, mapServerCodeToExitCode } from '../mcp/errors.js'
import { CLI_USER_AGENT } from './oauth.js'

interface ApiEnvelope<T> {
  code: number
  message: string
  data: T
  request_id?: string
}

interface ClaimTokenData {
  access_token: string
  token_type: string
  channel?: 'mcp' | 'cli'
  expires_at: string
  rolling_ttl_seconds: number
  mcp_url: string
  employee: { id: number; name: string }
}

export async function loginWithClaimCode(options: {
  serverUrl: string
  claimCode: string
  clientName?: string
  fetchImpl?: typeof fetch
}): Promise<{
  credentials: StoredCredentials
  employee: { id: number; name: string }
  expiresAt: string
}> {
  const fetchImpl = options.fetchImpl ?? fetch
  const serverUrl = normalizeServerUrl(options.serverUrl)
  const trimmedCode = options.claimCode.trim()
  if (!trimmedCode) {
    throw new YumaoError(ExitCode.Validation, '认领码不能为空。')
  }

  const clientName = options.clientName?.trim() || `娱猫 CLI (${hostname()})`
  const response = await fetchImpl(`${serverUrl}/api/core/mcp-token/login-complete`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'User-Agent': CLI_USER_AGENT,
    },
    body: JSON.stringify({
      claim_code: trimmedCode,
      client_name: clientName,
      channel: 'cli',
    }),
  })

  const payload = (await response.json().catch(() => null)) as ApiEnvelope<ClaimTokenData> | null
  if (!payload || typeof payload.code !== 'number') {
    throw new YumaoError(ExitCode.ServerError, `认领直连凭证失败（HTTP ${response.status}）。`)
  }
  if (payload.code !== 0) {
    throw new YumaoError(
      mapServerCodeToExitCode(payload.code),
      payload.message || '认领码无效或已过期。',
      {
        code: payload.code,
        data: payload.data as unknown as Record<string, unknown>,
        requestId: payload.request_id,
      },
    )
  }

  return {
    credentials: {
      accessToken: payload.data.access_token,
      tokenType: payload.data.token_type || 'Bearer',
      authType: 'token',
      channel: payload.data.channel ?? 'cli',
      serverUrl,
      sessionExpiresAt: payload.data.expires_at,
    },
    employee: payload.data.employee,
    expiresAt: payload.data.expires_at,
  }
}
