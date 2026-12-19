import { mkdir, open, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { sanitizeProfileName } from '../config/paths.js'

const LOCK_STALE_MS = 30_000
const LOCK_WAIT_MS = 80
const LOCK_TIMEOUT_MS = 15_000

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function isStaleLock(lockFile: string): Promise<boolean> {
  try {
    const raw = await readFile(lockFile, 'utf8')
    const parsed = JSON.parse(raw) as { createdAt?: number }
    if (typeof parsed.createdAt === 'number' && Date.now() - parsed.createdAt > LOCK_STALE_MS) {
      return true
    }
    return false
  } catch {
    return true
  }
}

/**
 * 跨进程文件锁：串行化 OAuth Refresh Token 轮换，防止多个并发 CLI 进程触发服务端重放吊销。
 */
export async function withRefreshLock<T>(
  lockDir: string,
  profile: string,
  fn: () => Promise<T>,
): Promise<T> {
  await mkdir(lockDir, { recursive: true })
  const lockFile = join(lockDir, `refresh-${sanitizeProfileName(profile)}.lock`)
  const deadline = Date.now() + LOCK_TIMEOUT_MS

  let acquired = false
  while (Date.now() < deadline) {
    try {
      const handle = await open(lockFile, 'wx', 0o600)
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: Date.now() }), 'utf8')
      } finally {
        await handle.close()
      }
      acquired = true
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') {
        throw error
      }
      if (await isStaleLock(lockFile)) {
        await unlink(lockFile).catch(() => undefined)
        continue
      }
      await sleep(LOCK_WAIT_MS)
    }
  }

  if (!acquired) {
    throw new Error('等待其他 yumao 进程刷新登录凭证超时，请稍后重试。')
  }

  try {
    return await fn()
  } finally {
    await unlink(lockFile).catch(() => undefined)
  }
}
