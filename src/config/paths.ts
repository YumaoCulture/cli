import { homedir } from 'node:os'
import { join } from 'node:path'

export interface YumaoPaths {
  configDir: string
  cacheDir: string
  configFile: string
  credentialsFile: string
  lockDir: string
}

export function resolveYumaoPaths(env: NodeJS.ProcessEnv = process.env): YumaoPaths {
  const home = homedir()
  let configDir: string
  let cacheDir: string

  if (env.YUMAO_CONFIG_DIR && env.YUMAO_CONFIG_DIR.trim() !== '') {
    configDir = env.YUMAO_CONFIG_DIR.trim()
  } else if (process.platform === 'win32') {
    const appData = env.APPDATA || join(home, 'AppData', 'Roaming')
    configDir = join(appData, 'yumao')
  } else {
    const xdgConfig = env.XDG_CONFIG_HOME || join(home, '.config')
    configDir = join(xdgConfig, 'yumao')
  }

  if (env.YUMAO_CACHE_DIR && env.YUMAO_CACHE_DIR.trim() !== '') {
    cacheDir = env.YUMAO_CACHE_DIR.trim()
  } else if (process.platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || join(home, 'AppData', 'Local')
    cacheDir = join(localAppData, 'yumao', 'cache')
  } else {
    const xdgCache = env.XDG_CACHE_HOME || join(home, '.cache')
    cacheDir = join(xdgCache, 'yumao')
  }

  return {
    configDir,
    cacheDir,
    configFile: join(configDir, 'config.json'),
    credentialsFile: join(configDir, 'credentials.json'),
    lockDir: join(cacheDir, 'locks'),
  }
}

export function sanitizeProfileName(profile: string): string {
  const trimmed = profile.trim().toLowerCase()
  if (!/^[a-z0-9][a-z0-9._-]{0,31}$/.test(trimmed)) {
    throw new Error('Profile 名称仅支持 1–32 位小写字母、数字、点、下划线或短横线。')
  }
  return trimmed
}
