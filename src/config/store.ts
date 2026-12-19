import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { resolveYumaoPaths, sanitizeProfileName } from './paths.js'
import type { YumaoPaths } from './paths.js'

export type OutputFormat = 'auto' | 'table' | 'json' | 'ndjson' | 'raw'
export type AuthKind = 'oauth' | 'token' | 'device'
export type CliChannel = 'cli' | 'mcp'

export interface ProfileConfig {
  serverUrl: string
  defaultFormat: OutputFormat
  authType?: AuthKind
  channel?: CliChannel
  clientId?: string
  clientName?: string
  expiresAt?: string
  employeeId?: number
  employeeName?: string
  employeeAccount?: string
  lastServerVersion?: string
}

export interface YumaoConfigFile {
  version: 1
  activeProfile: string
  profiles: Record<string, ProfileConfig>
}

export const DEFAULT_SERVER_URL = 'https://ym.gumoon.cn'
export const DEFAULT_PROFILE = 'default'
export const OFFICIAL_CLI_CIMD_URL = 'https://ym.gumoon.cn/oauth/yumao-cli.json'

function createDefaultConfig(): YumaoConfigFile {
  return {
    version: 1,
    activeProfile: DEFAULT_PROFILE,
    profiles: {
      [DEFAULT_PROFILE]: {
        serverUrl: DEFAULT_SERVER_URL,
        defaultFormat: 'auto',
      },
    },
  }
}

export function normalizeServerUrl(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, '')
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`无效的服务端地址：${url}`)
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`服务端地址仅支持 http 或 https 协议：${url}`)
  }
  return trimmed.replace(/\/mcp$/, '')
}

export async function atomicWriteJson(
  filePath: string,
  data: unknown,
  mode?: number,
): Promise<void> {
  const dir = dirname(filePath)
  await mkdir(dir, { recursive: true })
  const tmpPath = join(dir, `.${randomUUID()}.tmp`)
  const content = `${JSON.stringify(data, null, 2)}\n`
  await writeFile(tmpPath, content, { encoding: 'utf8', mode })
  await rename(tmpPath, filePath)
}

export class ConfigStore {
  readonly paths: YumaoPaths

  constructor(paths: YumaoPaths = resolveYumaoPaths()) {
    this.paths = paths
  }

  async load(): Promise<YumaoConfigFile> {
    try {
      const raw = await readFile(this.paths.configFile, 'utf8')
      const parsed = JSON.parse(raw) as Partial<YumaoConfigFile>
      if (
        parsed &&
        parsed.version === 1 &&
        parsed.profiles &&
        typeof parsed.profiles === 'object'
      ) {
        const active =
          typeof parsed.activeProfile === 'string' && parsed.activeProfile.trim() !== ''
            ? parsed.activeProfile
            : DEFAULT_PROFILE
        return {
          version: 1,
          activeProfile: active,
          profiles: parsed.profiles,
        }
      }
      return createDefaultConfig()
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return createDefaultConfig()
      }
      throw error
    }
  }

  async save(config: YumaoConfigFile): Promise<void> {
    await atomicWriteJson(this.paths.configFile, config)
  }

  async resolveProfile(
    profileOverride?: string,
    serverOverride?: string,
  ): Promise<{ name: string; profile: ProfileConfig; config: YumaoConfigFile }> {
    const config = await this.load()
    const rawName =
      profileOverride || process.env.YUMAO_PROFILE || config.activeProfile || DEFAULT_PROFILE
    const name = sanitizeProfileName(rawName)
    const existing = config.profiles[name] ?? {
      serverUrl: DEFAULT_SERVER_URL,
      defaultFormat: 'auto' as OutputFormat,
    }
    const envServer = process.env.YUMAO_SERVER
    const serverUrl = normalizeServerUrl(
      serverOverride || envServer || existing.serverUrl || DEFAULT_SERVER_URL,
    )
    return {
      name,
      profile: {
        ...existing,
        serverUrl,
      },
      config,
    }
  }

  async updateProfile(profileName: string, patch: Partial<ProfileConfig>): Promise<ProfileConfig> {
    const name = sanitizeProfileName(profileName)
    const config = await this.load()
    const current = config.profiles[name] ?? {
      serverUrl: DEFAULT_SERVER_URL,
      defaultFormat: 'auto' as OutputFormat,
    }
    const next: ProfileConfig = {
      ...current,
      ...patch,
      serverUrl: normalizeServerUrl(patch.serverUrl ?? current.serverUrl ?? DEFAULT_SERVER_URL),
    }
    config.profiles[name] = next
    await this.save(config)
    return next
  }

  async clearProfileAuth(profileName: string): Promise<void> {
    const name = sanitizeProfileName(profileName)
    const config = await this.load()
    const current = config.profiles[name]
    if (!current) return
    const next: ProfileConfig = {
      serverUrl: current.serverUrl,
      defaultFormat: current.defaultFormat,
    }
    config.profiles[name] = next
    await this.save(config)
  }
}
