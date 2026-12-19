export const ExitCode = {
  Ok: 0,
  General: 1,
  Validation: 2,
  AuthError: 3,
  Forbidden: 4,
  BusinessConflict: 5,
  Retryable: 6,
  ResultTooLarge: 7,
  ServerError: 10,
} as const

export type ExitCodeValue = (typeof ExitCode)[keyof typeof ExitCode]

export interface StructuredErrorPayload {
  code?: number
  message: string
  data?: Record<string, unknown>
  request_id?: string
}

export class YumaoError extends Error {
  readonly exitCode: ExitCodeValue
  readonly code?: number
  readonly data?: Record<string, unknown>
  readonly requestId?: string

  constructor(
    exitCode: ExitCodeValue,
    message: string,
    options: {
      code?: number
      data?: Record<string, unknown>
      requestId?: string
      cause?: unknown
    } = {},
  ) {
    super(message, { cause: options.cause })
    this.name = 'YumaoError'
    this.exitCode = exitCode
    this.code = options.code
    this.data = options.data
    this.requestId = options.requestId
  }

  toPayload(): StructuredErrorPayload {
    return {
      ...(this.code !== undefined ? { code: this.code } : {}),
      message: this.message,
      ...(this.data && Object.keys(this.data).length > 0 ? { data: this.data } : {}),
      ...(this.requestId ? { request_id: this.requestId } : {}),
    }
  }
}

export function mapServerCodeToExitCode(code: number): ExitCodeValue {
  if (code === 0) return ExitCode.Ok
  if (code === 10000) return ExitCode.ServerError
  if (code === 10001 || code === 10002) return ExitCode.Validation
  if (code === 10003) return ExitCode.BusinessConflict
  if (code === 10004 || code === 11003) return ExitCode.Retryable
  if (code === 10005) return ExitCode.ResultTooLarge
  if (code === 10006 || code === 10401) return ExitCode.AuthError
  if (code === 10403 || code === 10410 || code === 11306) return ExitCode.Forbidden
  if (code === 10404 || code === 10411) return ExitCode.Validation
  if (code >= 11000) return ExitCode.BusinessConflict
  return ExitCode.General
}

const SECRET_PATTERNS: RegExp[] = [
  /Bearer\s+[A-Za-z0-9._~+/-]+=*/gi,
  /\bym_mcp_[A-Za-z0-9_-]{8,}\b/g,
  /\bymc_[A-Za-z0-9_-]{8,}\b/g,
  /("(?:access_token|refresh_token|claim_code|code_verifier|idempotency_key|device_code|password|token)"\s*:\s*")([^"]+)(")/gi,
]

export function redactSecrets(input: string, extraSecrets: readonly string[] = []): string {
  let result = input
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 6) {
      result = result.split(secret).join('[REDACTED]')
    }
  }
  result = result.replace(SECRET_PATTERNS[0]!, 'Bearer [REDACTED]')
  result = result.replace(SECRET_PATTERNS[1]!, 'ym_mcp_[REDACTED]')
  result = result.replace(SECRET_PATTERNS[2]!, 'ymc_[REDACTED]')
  result = result.replace(SECRET_PATTERNS[3]!, '$1[REDACTED]$3')
  return result
}
