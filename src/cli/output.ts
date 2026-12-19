import type { OutputFormat } from '../config/store.js'
import { YumaoError, redactSecrets } from '../mcp/errors.js'

export interface RenderOptions {
  format: OutputFormat
  fields?: string[]
  isTty?: boolean
}

export function resolveEffectiveFormat(
  format: OutputFormat,
  isTty: boolean,
): Exclude<OutputFormat, 'auto'> {
  if (format !== 'auto') return format
  return isTty ? 'table' : 'json'
}

function pickFields(
  record: Record<string, unknown>,
  fields: readonly string[],
): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const field of fields) {
    if (field in record) {
      result[field] = record[field]
    }
  }
  return result
}

export function applyFieldProjection(data: unknown, fields?: readonly string[]): unknown {
  if (!fields || fields.length === 0) return data
  if (Array.isArray(data)) {
    return data.map((item) =>
      item && typeof item === 'object' && !Array.isArray(item)
        ? pickFields(item as Record<string, unknown>, fields)
        : item,
    )
  }
  if (data && typeof data === 'object') {
    const obj = data as Record<string, unknown>
    if (Array.isArray(obj.items)) {
      return {
        ...obj,
        items: obj.items.map((item) =>
          item && typeof item === 'object' && !Array.isArray(item)
            ? pickFields(item as Record<string, unknown>, fields)
            : item,
        ),
      }
    }
    return pickFields(obj, fields)
  }
  return data
}

function stringifyCell(value: unknown): string {
  if (value === null || value === undefined) return '-'
  if (typeof value === 'boolean') return value ? '是' : '否'
  if (typeof value === 'number') return String(value)
  if (typeof value === 'string') {
    const singleLine = value.replace(/\s+/g, ' ').trim()
    return singleLine.length > 48 ? `${singleLine.slice(0, 47)}…` : singleLine
  }
  if (Array.isArray(value)) {
    return value.length === 0 ? '-' : `[${value.length} 项]`
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>
    if (typeof obj.name === 'string') return obj.name
    if (typeof obj.title === 'string') return obj.title
    if (typeof obj.id === 'number' || typeof obj.id === 'string') return `#${obj.id}`
    const compact = JSON.stringify(obj)
    return compact.length > 40 ? `${compact.slice(0, 39)}…` : compact
  }
  return String(value)
}

function renderRowsTable(rows: readonly Record<string, unknown>[]): string {
  if (rows.length === 0) return '（无数据）'
  const columns: string[] = []
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (!columns.includes(key)) columns.push(key)
    }
  }
  const visibleColumns = columns.slice(0, 8)
  const matrix = [
    visibleColumns,
    ...rows.map((row) => visibleColumns.map((col) => stringifyCell(row[col]))),
  ]
  const widths = visibleColumns.map((_, colIdx) =>
    Math.max(...matrix.map((line) => line[colIdx]?.length ?? 0)),
  )
  const header = visibleColumns.map((col, idx) => col.padEnd(widths[idx] ?? 0)).join('  ')
  const divider = widths.map((w) => '-'.repeat(Math.max(2, w))).join('  ')
  const body = matrix
    .slice(1)
    .map((line) => line.map((cell, idx) => cell.padEnd(widths[idx] ?? 0)).join('  '))
    .join('\n')
  return `${header}\n${divider}\n${body}`
}

function renderKeyValueCard(obj: Record<string, unknown>): string {
  const entries = Object.entries(obj)
  if (entries.length === 0) return '操作成功。'
  const keyWidth = Math.max(...entries.map(([k]) => k.length))
  return entries
    .map(([k, v]) => {
      if (Array.isArray(v) && v.length > 0 && typeof v[0] === 'object' && v[0] !== null) {
        return `${k}:\n${renderRowsTable(v as Record<string, unknown>[])}`
      }
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        return `${k.padEnd(keyWidth)}  ${JSON.stringify(v)}`
      }
      return `${k.padEnd(keyWidth)}  ${stringifyCell(v)}`
    })
    .join('\n')
}

export function formatSuccessOutput(
  data: unknown,
  raw: unknown,
  options: RenderOptions,
): {
  stdout: string
  stderrNote?: string
} {
  const effective = resolveEffectiveFormat(
    options.format,
    options.isTty ?? Boolean(process.stdout.isTTY),
  )
  if (effective === 'raw') {
    return { stdout: `${JSON.stringify(raw, null, 2)}\n` }
  }

  const projected = applyFieldProjection(data, options.fields)

  if (effective === 'json') {
    return { stdout: `${JSON.stringify(projected, null, 2)}\n` }
  }

  if (effective === 'ndjson') {
    if (
      projected &&
      typeof projected === 'object' &&
      !Array.isArray(projected) &&
      Array.isArray((projected as Record<string, unknown>).items)
    ) {
      const items = (projected as { items: unknown[] }).items
      return {
        stdout: items.map((item) => JSON.stringify(item)).join('\n') + (items.length ? '\n' : ''),
      }
    }
    if (Array.isArray(projected)) {
      return {
        stdout:
          projected.map((item) => JSON.stringify(item)).join('\n') + (projected.length ? '\n' : ''),
      }
    }
    return { stdout: `${JSON.stringify(projected)}\n` }
  }

  // table 模式
  if (projected && typeof projected === 'object' && !Array.isArray(projected)) {
    const obj = projected as Record<string, unknown>
    if (Array.isArray(obj.items)) {
      const table = renderRowsTable(obj.items as Record<string, unknown>[])
      const metaParts: string[] = []
      if (typeof obj.total === 'number') metaParts.push(`共 ${obj.total} 条`)
      if (typeof obj.page === 'number' && typeof obj.per_page === 'number') {
        metaParts.push(`第 ${obj.page} 页 / 每页 ${obj.per_page} 条`)
      }
      return {
        stdout: `${table}\n`,
        stderrNote: metaParts.length > 0 ? metaParts.join(' · ') : undefined,
      }
    }
    return { stdout: `${renderKeyValueCard(obj)}\n` }
  }

  return { stdout: `${JSON.stringify(projected, null, 2)}\n` }
}

export function formatErrorOutput(
  error: unknown,
  format: OutputFormat,
  isTty: boolean = Boolean(process.stdout.isTTY),
): { exitCode: number; stderr: string } {
  const yumaoErr =
    error instanceof YumaoError
      ? error
      : new YumaoError(1, error instanceof Error ? error.message : String(error))

  const effective = resolveEffectiveFormat(format, isTty)
  if (effective === 'json' || effective === 'ndjson' || effective === 'raw') {
    const payload = { ok: false, ...yumaoErr.toPayload() }
    return {
      exitCode: yumaoErr.exitCode,
      stderr: `${redactSecrets(JSON.stringify(payload))}\n`,
    }
  }

  const lines = [
    `错误${yumaoErr.code !== undefined ? ` [${yumaoErr.code}]` : ''}：${yumaoErr.message}`,
  ]
  if (yumaoErr.requestId) {
    lines.push(`请求 ID：${yumaoErr.requestId}`)
  }
  if (yumaoErr.data && Object.keys(yumaoErr.data).length > 0) {
    lines.push(`详情：${JSON.stringify(yumaoErr.data)}`)
  }
  return {
    exitCode: yumaoErr.exitCode,
    stderr: `${redactSecrets(lines.join('\n'))}\n`,
  }
}
