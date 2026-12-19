import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { sanitizeProfileName } from '../config/paths.js'
import { atomicWriteJson } from '../config/store.js'

export interface YumaoToolMeta {
  module: string
  resource: string
  action: string
  path: string
  write: boolean
  access: 'public' | 'login' | 'permission'
}

export interface CatalogTool {
  name: string
  title: string
  description: string
  inputSchema: Record<string, unknown>
  outputSchema?: Record<string, unknown>
  readOnly: boolean
  destructive: boolean
  yumao: YumaoToolMeta
}

export interface ToolCatalogSnapshot {
  version: 1
  serverUrl: string
  serverVersion: string
  instructions: string
  syncedAt: string
  tools: CatalogTool[]
}

const KNOWN_MODULES = ['script-center', 'core', 'ops'] as const
const KNOWN_ACTIONS = [
  'login-complete',
  'login-start',
  'list',
  'detail',
  'create',
  'update',
  'delete',
  'submit',
  'confirm',
  'reject',
  'withdraw',
  'link',
] as const

/**
 * 优先采用服务端 _meta.yumao 精确结构；对接老版本服务端时按已知模块与动作词安全兜底推导。
 */
export function deriveToolMeta(rawTool: {
  name: string
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean }
  _meta?: Record<string, unknown>
}): YumaoToolMeta {
  const yumaoMeta = rawTool._meta?.yumao
  if (yumaoMeta && typeof yumaoMeta === 'object' && !Array.isArray(yumaoMeta)) {
    const record = yumaoMeta as Record<string, unknown>
    if (
      typeof record.module === 'string' &&
      typeof record.resource === 'string' &&
      typeof record.action === 'string' &&
      typeof record.path === 'string'
    ) {
      return {
        module: record.module,
        resource: record.resource,
        action: record.action,
        path: record.path,
        write:
          typeof record.write === 'boolean'
            ? record.write
            : rawTool.annotations?.readOnlyHint === false,
        access:
          record.access === 'public' || record.access === 'login' || record.access === 'permission'
            ? record.access
            : 'permission',
      }
    }
  }

  let matchedModule = 'core'
  let remainder = rawTool.name
  for (const mod of KNOWN_MODULES) {
    const prefix = `${mod.replaceAll('-', '_')}_`
    if (rawTool.name.startsWith(prefix)) {
      matchedModule = mod
      remainder = rawTool.name.slice(prefix.length)
      break
    }
  }

  let matchedAction = 'call'
  let resourceRaw = remainder
  for (const act of KNOWN_ACTIONS) {
    const suffix = `_${act.replaceAll('-', '_')}`
    if (remainder.endsWith(suffix)) {
      matchedAction = act
      resourceRaw = remainder.slice(0, -suffix.length)
      break
    }
  }

  const resource = resourceRaw.replaceAll('_', '-') || 'tool'
  return {
    module: matchedModule,
    resource,
    action: matchedAction,
    path: `${matchedModule}/${resource}/${matchedAction}`,
    write: rawTool.annotations?.readOnlyHint === false,
    access: 'permission',
  }
}

export class CatalogCache {
  constructor(private readonly cacheDir: string) {}

  filePath(profile: string): string {
    return join(this.cacheDir, `catalog-${sanitizeProfileName(profile)}.json`)
  }

  async load(profile: string, serverUrl: string): Promise<ToolCatalogSnapshot | null> {
    try {
      const raw = await readFile(this.filePath(profile), 'utf8')
      const parsed = JSON.parse(raw) as Partial<ToolCatalogSnapshot>
      if (
        parsed &&
        parsed.version === 1 &&
        parsed.serverUrl === serverUrl &&
        Array.isArray(parsed.tools)
      ) {
        return parsed as ToolCatalogSnapshot
      }
      return null
    } catch {
      return null
    }
  }

  async save(profile: string, snapshot: ToolCatalogSnapshot): Promise<void> {
    await mkdir(this.cacheDir, { recursive: true })
    await atomicWriteJson(this.filePath(profile), snapshot)
  }
}
