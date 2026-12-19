import { readFile } from 'node:fs/promises'
import { Ajv } from 'ajv'
import { ExitCode, YumaoError } from '../mcp/errors.js'

const ajv = new Ajv({
  allErrors: true,
  strict: false,
  validateFormats: false,
})

export interface RawInputSources {
  inlineJson?: string
  inputFile?: string
  useStdin?: boolean
  flagValues: Record<string, unknown>
}

async function readStdinAll(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer))
  }
  return Buffer.concat(chunks).toString('utf8')
}

function parseJsonObject(raw: string, sourceLabel: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new YumaoError(
      ExitCode.Validation,
      `${sourceLabel} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new YumaoError(ExitCode.Validation, `${sourceLabel} 必须是 JSON 对象（{ ... }）。`)
  }
  return parsed as Record<string, unknown>
}

export function coerceFlagValue(
  rawValue: unknown,
  propSchema: Record<string, unknown> | undefined,
): unknown {
  if (rawValue === undefined || propSchema === undefined) return rawValue
  const rawType = propSchema.type
  const types = Array.isArray(rawType) ? rawType : typeof rawType === 'string' ? [rawType] : []

  if (rawValue === 'null' && types.includes('null')) {
    return null
  }
  if (typeof rawValue === 'string') {
    if (types.includes('integer') && /^-?\d+$/.test(rawValue.trim())) {
      const num = Number(rawValue.trim())
      if (Number.isSafeInteger(num)) return num
    }
    if (
      types.includes('number') &&
      rawValue.trim() !== '' &&
      Number.isFinite(Number(rawValue.trim()))
    ) {
      return Number(rawValue.trim())
    }
    if (types.includes('boolean')) {
      const lower = rawValue.trim().toLowerCase()
      if (lower === 'true' || lower === '1') return true
      if (lower === 'false' || lower === '0') return false
    }
    if (types.includes('array') || types.includes('object')) {
      try {
        return JSON.parse(rawValue)
      } catch {
        // 交由后续 JSON Schema 校验报具体错。
      }
    }
  }
  return rawValue
}

export async function loadAndValidateToolInput(
  inputSchema: Record<string, unknown>,
  sources: RawInputSources,
  options: { excludeIdempotencyKey?: boolean } = {},
): Promise<Record<string, unknown>> {
  const sourceCount =
    (sources.inlineJson ? 1 : 0) +
    (sources.inputFile && sources.inputFile !== '-' ? 1 : 0) +
    (sources.useStdin || sources.inputFile === '-' ? 1 : 0)

  if (sourceCount > 1) {
    throw new YumaoError(
      ExitCode.Validation,
      '--input、--input-file 与 --stdin 不能同时使用，请只选一种 JSON 输入方式。',
    )
  }

  let baseObj: Record<string, unknown> = {}
  if (sources.inlineJson !== undefined) {
    baseObj = parseJsonObject(sources.inlineJson, '--input')
  } else if (sources.inputFile && sources.inputFile !== '-') {
    let raw: string
    try {
      raw = await readFile(sources.inputFile, 'utf8')
    } catch (error) {
      throw new YumaoError(
        ExitCode.Validation,
        `无法读取输入文件 ${sources.inputFile}：${error instanceof Error ? error.message : String(error)}`,
      )
    }
    baseObj = parseJsonObject(raw, `文件 ${sources.inputFile}`)
  } else if (sources.useStdin || sources.inputFile === '-') {
    const raw = await readStdinAll()
    if (raw.trim() === '') {
      throw new YumaoError(ExitCode.Validation, '标准输入为空，无法解析 JSON 参数。')
    }
    baseObj = parseJsonObject(raw, '标准输入')
  }

  const properties =
    inputSchema.properties && typeof inputSchema.properties === 'object'
      ? (inputSchema.properties as Record<string, Record<string, unknown>>)
      : {}

  const merged: Record<string, unknown> = { ...baseObj }
  for (const [key, value] of Object.entries(sources.flagValues)) {
    if (value === undefined) continue
    merged[key] = coerceFlagValue(value, properties[key])
  }

  // idempotency_key 由传输层自动注入或 --idempotency-key 指定，本地校验业务入参前临时剥离。
  const schemaForValidation: Record<string, unknown> = { ...inputSchema }
  if (options.excludeIdempotencyKey && Array.isArray(inputSchema.required)) {
    schemaForValidation.required = inputSchema.required.filter((item) => item !== 'idempotency_key')
  }
  delete merged.idempotency_key

  const validate = ajv.compile(schemaForValidation)
  const valid = validate(merged)
  if (!valid && validate.errors) {
    const details = validate.errors
      .slice(0, 6)
      .map((err) => `${err.instancePath || '(根对象)'} ${err.message ?? '格式无效'}`)
      .join('；')
    throw new YumaoError(ExitCode.Validation, `本地参数校验失败：${details}`, {
      data: { errors: validate.errors },
    })
  }

  return merged
}
