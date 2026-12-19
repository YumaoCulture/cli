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

interface DeviceStartData {
  verification_url: string
  user_code: string
  device_code: string
  expires_at: string
  interval: number
}

interface DeviceCompleteData {
  access_token: string
  token_type: string
  channel?: 'mcp' | 'cli'
  expires_at: string
  employee: { id: number; name: string }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function loginWithDeviceCode(options: {
  serverUrl: string
  onUserPrompt: (info: { verificationUrl: string; userCode: string; expiresAt: string }) => void
  fetchImpl?: typeof fetch
}): Promise<{
  credentials: StoredCredentials
  employee: { id: number; name: string }
  expiresAt: string
}> {
  const fetchImpl = options.fetchImpl ?? fetch
  const serverUrl = normalizeServerUrl(options.serverUrl)

  const startResp = await fetchImpl(`${serverUrl}/api/core/auth/login-start`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'User-Agent': CLI_USER_AGENT,
    },
    body: JSON.stringify({ channel: 'cli' }),
  })
  const startBody = (await startResp
    .json()
    .catch(() => null)) as ApiEnvelope<DeviceStartData> | null
  if (!startBody || startBody.code !== 0) {
    throw new YumaoError(
      startBody ? mapServerCodeToExitCode(startBody.code) : ExitCode.ServerError,
      startBody?.message || `发起设备码登录失败（HTTP ${startResp.status}）。`,
      { code: startBody?.code, requestId: startBody?.request_id },
    )
  }

  options.onUserPrompt({
    verificationUrl: startBody.data.verification_url,
    userCode: startBody.data.user_code,
    expiresAt: startBody.data.expires_at,
  })

  const deadline = Date.parse(startBody.data.expires_at)
  const intervalMs = Math.max(2, startBody.data.interval || 5) * 1000

  while (!Number.isFinite(deadline) || Date.now() < deadline) {
    await sleep(intervalMs)
    const pollResp = await fetchImpl(`${serverUrl}/api/core/auth/login-complete`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': CLI_USER_AGENT,
      },
      body: JSON.stringify({ device_code: startBody.data.device_code }),
    })
    const pollBody = (await pollResp
      .json()
      .catch(() => null)) as ApiEnvelope<DeviceCompleteData> | null
    if (!pollBody) {
      throw new YumaoError(ExitCode.ServerError, `轮询设备码状态失败（HTTP ${pollResp.status}）。`)
    }
    if (pollBody.code === 11005) {
      continue
    }
    if (pollBody.code !== 0) {
      throw new YumaoError(mapServerCodeToExitCode(pollBody.code), pollBody.message, {
        code: pollBody.code,
        requestId: pollBody.request_id,
      })
    }

    return {
      credentials: {
        accessToken: pollBody.data.access_token,
        tokenType: pollBody.data.token_type || 'Bearer',
        authType: 'device',
        channel: pollBody.data.channel ?? 'cli',
        serverUrl,
        accessExpiresAt: pollBody.data.expires_at,
        sessionExpiresAt: pollBody.data.expires_at,
      },
      employee: pollBody.data.employee,
      expiresAt: pollBody.data.expires_at,
    }
  }

  throw new YumaoError(ExitCode.AuthError, '设备码已过期，请重新执行 yumao auth login --device。')
}
