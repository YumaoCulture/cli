import { execFile } from 'node:child_process'
import { chmod, readFile, stat } from 'node:fs/promises'
import { promisify } from 'node:util'
import { ExitCode, YumaoError } from '../mcp/errors.js'
import { resolveYumaoPaths, sanitizeProfileName } from './paths.js'
import type { YumaoPaths } from './paths.js'
import { atomicWriteJson } from './store.js'
import type { AuthKind, CliChannel } from './store.js'

const execFileAsync = promisify(execFile)
const KEYCHAIN_SERVICE = 'cn.gumoon.ym.cli'

export interface StoredCredentials {
  accessToken: string
  refreshToken?: string
  tokenType: string
  authType: AuthKind
  channel: CliChannel
  clientId?: string
  serverUrl: string
  accessExpiresAt?: string
  sessionExpiresAt?: string
}

interface CredentialsFilePayload {
  version: 1
  profiles: Record<string, StoredCredentials>
}

export interface CredentialBackend {
  get(profile: string): Promise<StoredCredentials | null>
  set(profile: string, creds: StoredCredentials): Promise<void>
  delete(profile: string): Promise<void>
}

function accountKey(profile: string): string {
  return `profile:${sanitizeProfileName(profile)}`
}

class MacOsKeychainBackend implements CredentialBackend {
  async get(profile: string): Promise<StoredCredentials | null> {
    try {
      const { stdout } = await execFileAsync('security', [
        'find-generic-password',
        '-s',
        KEYCHAIN_SERVICE,
        '-a',
        accountKey(profile),
        '-w',
      ])
      const raw = stdout.trim()
      return raw ? (JSON.parse(raw) as StoredCredentials) : null
    } catch {
      return null
    }
  }

  async set(profile: string, creds: StoredCredentials): Promise<void> {
    await execFileAsync('security', [
      'add-generic-password',
      '-U',
      '-s',
      KEYCHAIN_SERVICE,
      '-a',
      accountKey(profile),
      '-w',
      JSON.stringify(creds),
    ])
  }

  async delete(profile: string): Promise<void> {
    try {
      await execFileAsync('security', [
        'delete-generic-password',
        '-s',
        KEYCHAIN_SERVICE,
        '-a',
        accountKey(profile),
      ])
    } catch {
      // 钥匙串中不存在记录时静默忽略。
    }
  }
}

class FileCredentialBackend implements CredentialBackend {
  constructor(private readonly filePath: string) {}

  private async readAll(): Promise<CredentialsFilePayload> {
    try {
      if (process.platform !== 'win32') {
        const info = await stat(this.filePath)
        const perms = info.mode & 0o777
        if ((perms & 0o077) !== 0) {
          throw new YumaoError(
            ExitCode.AuthError,
            `凭证文件 ${this.filePath} 权限过宽（${perms.toString(8)}），请执行 chmod 600 后重试。`,
          )
        }
      }
      const raw = await readFile(this.filePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<CredentialsFilePayload>
      if (
        parsed &&
        parsed.version === 1 &&
        parsed.profiles &&
        typeof parsed.profiles === 'object'
      ) {
        return { version: 1, profiles: parsed.profiles }
      }
      return { version: 1, profiles: {} }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return { version: 1, profiles: {} }
      }
      throw error
    }
  }

  private async writeAll(payload: CredentialsFilePayload): Promise<void> {
    await atomicWriteJson(this.filePath, payload, 0o600)
    if (process.platform !== 'win32') {
      await chmod(this.filePath, 0o600)
    }
  }

  async get(profile: string): Promise<StoredCredentials | null> {
    const all = await this.readAll()
    return all.profiles[sanitizeProfileName(profile)] ?? null
  }

  async set(profile: string, creds: StoredCredentials): Promise<void> {
    const all = await this.readAll()
    all.profiles[sanitizeProfileName(profile)] = creds
    await this.writeAll(all)
  }

  async delete(profile: string): Promise<void> {
    const all = await this.readAll()
    const key = sanitizeProfileName(profile)
    if (!(key in all.profiles)) return
    delete all.profiles[key]
    await this.writeAll(all)
  }
}

export class CredentialStore {
  private readonly primary: CredentialBackend | null
  private readonly fallback: FileCredentialBackend

  constructor(paths: YumaoPaths = resolveYumaoPaths(), env: NodeJS.ProcessEnv = process.env) {
    this.fallback = new FileCredentialBackend(paths.credentialsFile)
    const forceFile = env.YUMAO_CREDENTIALS_STORE === 'file'
    this.primary = !forceFile && process.platform === 'darwin' ? new MacOsKeychainBackend() : null
  }

  async get(profile: string, serverUrl: string): Promise<StoredCredentials | null> {
    const envToken = process.env.YUMAO_TOKEN?.trim()
    if (envToken) {
      return {
        accessToken: envToken,
        tokenType: 'Bearer',
        authType: envToken.startsWith('ym_mcp_') ? 'token' : 'oauth',
        channel: 'cli',
        serverUrl,
      }
    }

    if (this.primary) {
      try {
        const fromKeychain = await this.primary.get(profile)
        if (fromKeychain) return fromKeychain
      } catch {
        // 降级到受保护文件存储。
      }
    }
    return this.fallback.get(profile)
  }

  async set(profile: string, creds: StoredCredentials): Promise<void> {
    if (this.primary) {
      try {
        await this.primary.set(profile, creds)
        await this.fallback.delete(profile).catch(() => undefined)
        return
      } catch {
        // macOS 无头会话无法访问钥匙串时降级为 0600 文件。
      }
    }
    await this.fallback.set(profile, creds)
  }

  async delete(profile: string): Promise<void> {
    if (this.primary) {
      await this.primary.delete(profile).catch(() => undefined)
    }
    await this.fallback.delete(profile)
  }
}
