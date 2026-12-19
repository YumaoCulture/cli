import { createInterface } from 'node:readline/promises'
import type { CatalogTool } from '../mcp/catalog.js'
import { ExitCode, YumaoError } from '../mcp/errors.js'

export async function promptConfirm(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr })
  try {
    const answer = (await rl.question(`${question} [y/N]: `)).trim().toLowerCase()
    return answer === 'y' || answer === 'yes'
  } finally {
    rl.close()
  }
}

export async function promptHiddenInput(question: string): Promise<string> {
  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = []
    for await (const chunk of process.stdin) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer))
    }
    return Buffer.concat(chunks).toString('utf8').trim()
  }

  process.stderr.write(question)
  return new Promise<string>((resolve, reject) => {
    const stdin = process.stdin
    const wasRaw = stdin.isRaw
    stdin.setRawMode(true)
    stdin.resume()
    stdin.setEncoding('utf8')

    let buffer = ''
    const cleanup = (): void => {
      stdin.off('data', onData)
      stdin.setRawMode(wasRaw ?? false)
      stdin.pause()
      process.stderr.write('\n')
    }

    const onData = (chunk: string): void => {
      for (const ch of chunk) {
        if (ch === '\u0003') {
          cleanup()
          reject(new YumaoError(ExitCode.General, '已取消输入。'))
          return
        }
        if (ch === '\r' || ch === '\n') {
          cleanup()
          resolve(buffer.trim())
          return
        }
        if (ch === '\u007f' || ch === '\b') {
          buffer = buffer.slice(0, -1)
        } else {
          buffer += ch
        }
      }
    }

    stdin.on('data', onData)
  })
}

export async function enforceToolSafety(
  tool: CatalogTool,
  validatedArgs: Record<string, unknown>,
  options: { yes?: boolean; isTty?: boolean },
): Promise<void> {
  // 待确认事项确认/驳回防盲审：非交互模式必须显式携带 64 位摘要校验值（由 schema 校验及此处二次强化）。
  if (
    (tool.name === 'core_pending_item_confirm' || tool.name === 'core_pending_item_reject') &&
    (typeof validatedArgs.digest !== 'string' || !/^[a-f0-9]{64}$/.test(validatedArgs.digest))
  ) {
    throw new YumaoError(
      ExitCode.Validation,
      '确认或驳回待确认事项必须先通过 `yumao pending detail --id <id>` 核对内容并传入最新 64 位 --digest。',
    )
  }

  if (!tool.destructive) return
  if (options.yes) return

  const isTty = options.isTty ?? Boolean(process.stdin.isTTY && process.stderr.isTTY)
  if (!isTty) {
    throw new YumaoError(
      ExitCode.Validation,
      `「${tool.title}」（${tool.name}）属于不可恢复的破坏性操作；非交互环境执行必须显式传入 --yes。`,
    )
  }

  const confirmed = await promptConfirm(
    `警告：即将执行不可恢复的「${tool.title}」（${tool.name}），参数 ${JSON.stringify(validatedArgs)}。是否确认继续？`,
  )
  if (!confirmed) {
    throw new YumaoError(ExitCode.Validation, '已取消破坏性操作。')
  }
}
