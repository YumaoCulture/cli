import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { computeDailyControlTotals, computeRecordControlTotals } from '../src/cli/ops-import.js'
import { runCli } from '../src/cli/program.js'
import { CredentialStore } from '../src/config/credentials.js'
import { resolveYumaoPaths } from '../src/config/paths.js'
import type { YumaoPaths } from '../src/config/paths.js'
import { CatalogCache } from '../src/mcp/catalog.js'
import { ExitCode } from '../src/mcp/errors.js'

let tempRoot = ''
let paths: YumaoPaths

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), 'yumao-cli-v03-'))
  paths = resolveYumaoPaths({
    YUMAO_CONFIG_DIR: join(tempRoot, 'config'),
    YUMAO_CACHE_DIR: join(tempRoot, 'cache'),
  })
  process.env.YUMAO_CREDENTIALS_STORE = 'file'
  delete process.env.YUMAO_TOKEN
})

afterEach(async () => {
  delete process.env.YUMAO_CREDENTIALS_STORE
  delete process.env.YUMAO_TOKEN
  await rm(tempRoot, { recursive: true, force: true })
})

async function setupAuthAndCatalog(serverUrl: string): Promise<void> {
  const creds = new CredentialStore(paths)
  await creds.set('default', {
    authType: 'token',
    serverUrl,
    channel: 'cli',
    accessToken: 'ym_mcp_test_token_v03',
    tokenType: 'Bearer',
  })
  const cache = new CatalogCache(paths.cacheDir)
  await cache.save('default', {
    version: 1,
    serverUrl,
    serverVersion: 'v0.20.0-test',
    instructions: '',
    syncedAt: new Date().toISOString(),
    tools: [
      {
        name: 'core_streamer_list',
        title: '查询主播列表',
        description: '分页查询主播',
        inputSchema: {
          type: 'object',
          properties: {
            page: { type: 'integer' },
            per_page: { type: 'integer' },
          },
        },
        readOnly: true,
        destructive: false,
        yumao: {
          module: 'core',
          resource: 'streamer',
          action: 'list',
          path: 'core/streamer/list',
          write: false,
          access: 'permission',
        },
      },
    ],
  })
}

describe('control totals helpers', () => {
  it('computes record and daily control totals accurately', () => {
    const recTotals = computeRecordControlTotals([
      {
        platform: 'douyin',
        started_at: '2026-12-01T10:00:00+08:00',
        ended_at: '2026-12-01T12:00:00+08:00',
        gift_points: 5000,
      },
      {
        platform: 'douyin',
        duration_minutes: 90,
        gift_points: 3000,
      },
      {
        platform: 'kuaishou',
        duration_minutes: 60,
        gift_points: 1000,
      },
    ])
    expect(recTotals).toEqual({
      record_count: 3,
      duration_minutes: 270,
      by_platform: [
        { platform: 'douyin', record_count: 2, duration_minutes: 210, gift_points: 8000 },
        { platform: 'kuaishou', record_count: 1, duration_minutes: 60, gift_points: 1000 },
      ],
    })

    const dailyTotals = computeDailyControlTotals([
      {
        platform: 'douyin',
        platform_is_valid_day: true,
        platform_gift_points: 1000,
        platform_effective_minutes: 120,
      },
      {
        platform: 'douyin',
        platform_is_valid_day: false,
        platform_gift_points: 200,
        platform_effective_minutes: 30,
      },
    ])
    expect(dailyTotals).toEqual({
      item_count: 2,
      valid_days_count: 1,
      by_platform: [
        {
          platform: 'douyin',
          item_count: 2,
          valid_days_count: 1,
          platform_gift_points: 1200,
          platform_effective_minutes: 150,
        },
      ],
    })
  })
})

describe('--all-pages and persistent MCP session reuse', () => {
  it('fetches all pages over a single MCP initialize handshake', async () => {
    let initCount = 0
    const requestedPages: number[] = []

    const server = createServer(async (req, res) => {
      if (req.method !== 'POST') {
        res.writeHead(405, { Allow: 'POST' })
        res.end()
        return
      }
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const raw = Buffer.concat(chunks).toString('utf8')
      const body = (raw ? JSON.parse(raw) : {}) as {
        id?: number
        method?: string
        params?: { name?: string; arguments?: Record<string, unknown> }
      }
      if (body.method === 'notifications/initialized') {
        res.writeHead(202)
        res.end()
        return
      }
      if (body.method === 'initialize') {
        initCount += 1
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: 'yumao-backend', version: 'v0.20.0-test' },
            },
          }),
        )
        return
      }
      if (body.method === 'tools/call') {
        const page = Number(body.params?.arguments?.page ?? 1)
        requestedPages.push(page)
        const items =
          page === 1 ? [{ id: 1 }, { id: 2 }] : page === 2 ? [{ id: 3 }, { id: 4 }] : [{ id: 5 }]
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              isError: false,
              structuredContent: { items, total: 5, page, per_page: 2 },
              content: [{ type: 'text', text: '{}' }],
            },
          }),
        )
        return
      }
      res.writeHead(404)
      res.end()
    })

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const { port } = server.address() as AddressInfo
    const baseUrl = `http://127.0.0.1:${port}`

    try {
      await setupAuthAndCatalog(baseUrl)
      let stdout = ''
      let stderr = ''
      const exitCode = await runCli(
        ['--server', baseUrl, '--json', '--all-pages', 'streamer', 'list', '--per-page', '2'],
        { paths, stdout: (s) => (stdout += s), stderr: (s) => (stderr += s), isTty: false },
      )
      expect(exitCode, stderr).toBe(ExitCode.Ok)
      const parsed = JSON.parse(stdout) as { items: Array<{ id: number }>; pages_fetched: number }
      expect(initCount).toBe(1)
      expect(requestedPages).toEqual([1, 2, 3])
      expect(parsed.items.map((x) => x.id)).toEqual([1, 2, 3, 4, 5])
      expect(parsed.pages_fetched).toBe(3)
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  })
})

describe('yumao ops import', () => {
  it('supports dry-run, multi-shard upsert + daily snapshots over 1 MCP session, and deterministic resume', async () => {
    let initCount = 0
    let failSecondShardOnce = true
    const calls: Array<{ name: string; args: Record<string, unknown> }> = []

    const server = createServer(async (req, res) => {
      if (req.method !== 'POST') {
        res.writeHead(405, { Allow: 'POST' })
        res.end()
        return
      }
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const raw = Buffer.concat(chunks).toString('utf8')
      const body = (raw ? JSON.parse(raw) : {}) as {
        id?: number
        method?: string
        params?: { name: string; arguments: Record<string, unknown> }
      }
      if (body.method === 'notifications/initialized') {
        res.writeHead(202)
        res.end()
        return
      }
      if (body.method === 'initialize') {
        initCount += 1
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: 'yumao-backend', version: 'v0.20.0-test' },
            },
          }),
        )
        return
      }
      if (body.method === 'tools/call' && body.params) {
        const { name, arguments: toolArgs } = body.params
        calls.push({ name, args: toolArgs })

        if (name === 'ops_import_job_create') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                isError: false,
                structuredContent: { id: 88, group_key: 'ops:import-job:88', status: 'open' },
                content: [{ type: 'text', text: '{}' }],
              },
            }),
          )
          return
        }
        if (name === 'ops_record_sync_submit') {
          const syncCalls = calls.filter((c) => c.name === 'ops_record_sync_submit').length
          if (syncCalls === 2 && failSecondShardOnce) {
            failSecondShardOnce = false
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: {
                  isError: true,
                  content: [
                    {
                      type: 'text',
                      text: JSON.stringify({
                        code: 10000,
                        message: '模拟网络抖动失败',
                        data: {},
                        request_id: 'req-fail-shard2',
                      }),
                    },
                  ],
                },
              }),
            )
            return
          }
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                isError: false,
                structuredContent: {
                  created_count: (toolArgs.records as unknown[]).length,
                  updated_count: 0,
                  skipped_pending_count: 0,
                  create_batch_id: 500 + syncCalls,
                },
                content: [{ type: 'text', text: '{}' }],
              },
            }),
          )
          return
        }
        if (name === 'ops_import_job_submit') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                isError: false,
                structuredContent: {
                  id: 88,
                  group_key: 'ops:import-job:88',
                  status: 'sealed',
                  group_digest: 'a'.repeat(64),
                  shard_count: 2,
                  total_records: 3,
                },
                content: [{ type: 'text', text: '{}' }],
              },
            }),
          )
          return
        }
        if (name === 'ops_platform_daily_submit') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                isError: false,
                structuredContent: {
                  created_count: (toolArgs.items as unknown[]).length,
                  updated_count: 0,
                  total_count: (toolArgs.items as unknown[]).length,
                  snapshot_ids: [],
                },
                content: [{ type: 'text', text: '{}' }],
              },
            }),
          )
          return
        }
      }
      res.writeHead(404)
      res.end()
    })

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const { port } = server.address() as AddressInfo
    const baseUrl = `http://127.0.0.1:${port}`

    try {
      await setupAuthAndCatalog(baseUrl)
      const dataFile = join(tempRoot, 'backfill-v3.json')
      const resumeFile = join(tempRoot, 'resume-state.json')
      await writeFile(
        dataFile,
        JSON.stringify({
          version: 3,
          records: [
            {
              platform: 'douyin',
              streamer_id: 1,
              started_at: '2026-12-01T10:00:00+08:00',
              ended_at: '2026-12-01T12:00:00+08:00',
              acu: 100,
              gift_points: 1000,
            },
            {
              platform: 'douyin',
              streamer_id: 2,
              started_at: '2026-12-02T10:00:00+08:00',
              ended_at: '2026-12-02T12:00:00+08:00',
              acu: 120,
              gift_points: 2000,
            },
            {
              platform: 'douyin',
              streamer_id: 3,
              started_at: '2026-12-03T10:00:00+08:00',
              ended_at: '2026-12-03T12:00:00+08:00',
              acu: 140,
              gift_points: 3000,
            },
          ],
          daily_snapshots: [
            {
              platform: 'douyin',
              streamer_id: 1,
              stat_date: '2026-12-01',
              platform_gift_points: 1000,
              platform_effective_minutes: 120,
              platform_is_valid_day: true,
            },
          ],
        }),
        'utf8',
      )

      // 1. --dry-run makes zero network calls
      let dryOut = ''
      const dryCode = await runCli(
        [
          '--server',
          baseUrl,
          '--json',
          '--dry-run',
          'ops',
          'import',
          dataFile,
          '--org-unit-id',
          '12',
          '--chunk-size',
          '2',
          '--include-daily',
        ],
        { paths, stdout: (s) => (dryOut += s), stderr: () => {}, isTty: false },
      )
      expect(dryCode).toBe(ExitCode.Ok)
      expect(initCount).toBe(0)
      const drySummary = JSON.parse(dryOut) as {
        dry_run: boolean
        record_shards_total: number
        daily_shards_total: number
      }
      expect(drySummary.dry_run).toBe(true)
      expect(drySummary.record_shards_total).toBe(2)
      expect(drySummary.daily_shards_total).toBe(1)

      // 2. First real run fails on shard 2 and saves checkpoint
      let err1 = ''
      const code1 = await runCli(
        [
          '--server',
          baseUrl,
          '--json',
          'ops',
          'import',
          dataFile,
          '--org-unit-id',
          '12',
          '--chunk-size',
          '2',
          '--include-daily',
          '--resume',
          resumeFile,
          '--title',
          '12月全量补录',
        ],
        { paths, stdout: () => {}, stderr: (s) => (err1 += s), isTty: false },
      )
      expect(code1, err1).toBe(ExitCode.ServerError)
      expect(initCount).toBe(1)

      const savedState = JSON.parse(await readFile(resumeFile, 'utf8')) as {
        job_id: number
        record_shards: Array<{ status: string; idempotency_key: string }>
      }
      expect(savedState.job_id).toBe(88)
      expect(savedState.record_shards[0]?.status).toBe('done')
      expect(savedState.record_shards[1]?.status).toBe('pending')
      const shard2KeyBefore = savedState.record_shards[1]?.idempotency_key

      // 3. Resume skips job creation + shard 1, retries shard 2 with IDENTICAL idempotency_key, seals job & submits daily
      let out2 = ''
      let err2 = ''
      const code2 = await runCli(
        [
          '--server',
          baseUrl,
          '--json',
          'ops',
          'import',
          dataFile,
          '--org-unit-id',
          '12',
          '--chunk-size',
          '2',
          '--include-daily',
          '--resume',
          resumeFile,
          '--title',
          '12月全量补录',
        ],
        { paths, stdout: (s) => (out2 += s), stderr: (s) => (err2 += s), isTty: false },
      )
      expect(code2, err2).toBe(ExitCode.Ok)
      // Total 2 runs => 2 initialize handshakes total (1 per run, NOT per call!)
      expect(initCount).toBe(2)

      const summary = JSON.parse(out2) as {
        import_job: { id: number; status: string }
        record_batches: unknown[]
        daily_batches: unknown[]
      }
      expect(summary.import_job.id).toBe(88)
      expect(summary.import_job.status).toBe('sealed')
      expect(summary.record_batches).toHaveLength(2)
      expect(summary.daily_batches).toHaveLength(1)

      const syncCalls = calls.filter((c) => c.name === 'ops_record_sync_submit')
      expect(syncCalls).toHaveLength(3) // shard 1 (run1), shard 2 fail (run1), shard 2 retry (run2)
      expect(syncCalls[1]?.args.idempotency_key).toBe(shard2KeyBefore)
      expect(syncCalls[2]?.args.idempotency_key).toBe(shard2KeyBefore)

      const dailyCall = calls.find((c) => c.name === 'ops_platform_daily_submit')
      expect(dailyCall?.args.response_mode).toBe('summary')
      expect(dailyCall?.args.control_totals).toBeTruthy()
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  })
})
