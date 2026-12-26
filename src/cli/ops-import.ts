import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import type { YumaoMcpClient, YumaoMcpSession } from '../mcp/client.js'
import { ExitCode, YumaoError } from '../mcp/errors.js'

export type BulkImportMode = 'create' | 'patch' | 'upsert' | 'mixed'

type ShardActionKind = 'create' | 'patch' | 'upsert'

interface PlannedRecordShard {
  kind: ShardActionKind
  rows: Record<string, unknown>[]
}

export interface OpsImportOptions {
  filePath: string
  orgUnitId?: number
  mode: BulkImportMode
  chunkSize: number
  title?: string
  matchBy?: 'room_id' | 'room_id_or_started_at'
  onPending?: 'fail' | 'skip'
  includeDaily?: boolean
  useJob?: boolean
  dryRun?: boolean
  resumeFile?: string
  retry?: boolean
  verbose?: boolean
  onProgress?: (line: string) => void
}

interface ShardCheckpoint {
  index: number
  kind?: ShardActionKind
  count: number
  idempotency_key: string
  status: 'pending' | 'done'
  result?: Record<string, unknown>
}

interface ResumeState {
  version: 1
  file: string
  mode: BulkImportMode
  org_unit_id?: number
  chunk_size: number
  title: string
  job_create_key?: string
  job_id?: number
  job_group_key?: string
  job_seal_key?: string
  job_sealed?: boolean
  record_shards: ShardCheckpoint[]
  daily_shards: ShardCheckpoint[]
}

interface RecordControlTotals {
  record_count: number
  duration_minutes?: number
  by_platform?: Array<{
    platform: string
    record_count: number
    duration_minutes?: number
    gift_points?: number
  }>
}

interface DailyControlTotals {
  item_count: number
  valid_days_count: number
  by_platform: Array<{
    platform: string
    item_count: number
    valid_days_count: number
    platform_gift_points: number
    platform_effective_minutes: number
  }>
}

export interface OpsImportSummary {
  dry_run: boolean
  file: string
  mode: BulkImportMode
  org_unit_id?: number
  chunk_size: number
  records_total: number
  record_shards_total: number
  update_records_total?: number
  create_records_total?: number
  update_shards_total?: number
  create_shards_total?: number
  daily_snapshots_total: number
  daily_shards_total: number
  expected_record_totals: RecordControlTotals | null
  expected_daily_totals: DailyControlTotals | null
  import_job?: {
    id: number
    group_key?: string
    status?: string
    group_digest?: string | null
    shard_count?: number
    total_records?: number
  }
  record_batches: Array<Record<string, unknown>>
  daily_batches: Array<Record<string, unknown>>
  resume_file?: string
}

const MAX_CHUNK_SIZE = 500
const DEFAULT_CHUNK_SIZE = 300

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toFiniteInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value)) return value
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    const parsed = Number(value.trim())
    if (Number.isSafeInteger(parsed)) return parsed
  }
  return null
}

function computeRowDurationMinutes(row: Record<string, unknown>): number | null {
  const direct = toFiniteInt(row.duration_minutes)
  if (direct !== null && direct >= 0) return direct

  if (typeof row.started_at === 'string' && typeof row.ended_at === 'string') {
    const startMs = Date.parse(row.started_at)
    const endMs = Date.parse(row.ended_at)
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
      return Math.floor((endMs - startMs) / 60_000)
    }
  }
  return null
}

export function computeRecordControlTotals(
  rows: readonly Record<string, unknown>[],
): RecordControlTotals | null {
  if (rows.length === 0) return null

  let allHaveDuration = true
  let totalDuration = 0
  let allHavePlatform = true

  const platformBuckets = new Map<
    string,
    {
      record_count: number
      duration_minutes: number
      allDuration: boolean
      gift_points: number
      allGift: boolean
    }
  >()

  for (const row of rows) {
    const dur = computeRowDurationMinutes(row)
    if (dur === null) {
      allHaveDuration = false
    } else {
      totalDuration += dur
    }

    const platform =
      typeof row.platform === 'string' && row.platform.trim() !== '' ? row.platform.trim() : null
    if (platform === null) {
      allHavePlatform = false
      continue
    }

    let bucket = platformBuckets.get(platform)
    if (!bucket) {
      bucket = {
        record_count: 0,
        duration_minutes: 0,
        allDuration: true,
        gift_points: 0,
        allGift: true,
      }
      platformBuckets.set(platform, bucket)
    }
    bucket.record_count += 1
    if (dur === null) {
      bucket.allDuration = false
    } else {
      bucket.duration_minutes += dur
    }
    const gift = toFiniteInt(row.gift_points)
    if (gift === null || gift < 0) {
      bucket.allGift = false
    } else {
      bucket.gift_points += gift
    }
  }

  const result: RecordControlTotals = { record_count: rows.length }
  if (allHaveDuration) {
    result.duration_minutes = totalDuration
  }
  if (allHavePlatform && platformBuckets.size > 0) {
    result.by_platform = Array.from(platformBuckets.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([platform, bucket]) => ({
        platform,
        record_count: bucket.record_count,
        ...(bucket.allDuration ? { duration_minutes: bucket.duration_minutes } : {}),
        ...(bucket.allGift ? { gift_points: bucket.gift_points } : {}),
      }))
  }
  return result
}

export function computeDailyControlTotals(
  items: readonly Record<string, unknown>[],
): DailyControlTotals | null {
  if (items.length === 0) return null

  let validDays = 0
  const byPlatform = new Map<
    string,
    {
      item_count: number
      valid_days_count: number
      platform_gift_points: number
      platform_effective_minutes: number
    }
  >()

  for (const item of items) {
    const platform =
      typeof item.platform === 'string' && item.platform.trim() !== ''
        ? item.platform.trim()
        : 'unknown'
    let bucket = byPlatform.get(platform)
    if (!bucket) {
      bucket = {
        item_count: 0,
        valid_days_count: 0,
        platform_gift_points: 0,
        platform_effective_minutes: 0,
      }
      byPlatform.set(platform, bucket)
    }
    bucket.item_count += 1
    if (item.platform_is_valid_day === true) {
      validDays += 1
      bucket.valid_days_count += 1
    }
    const gift = toFiniteInt(item.platform_gift_points)
    if (gift !== null && gift > 0) {
      bucket.platform_gift_points += gift
    }
    const mins = toFiniteInt(item.platform_effective_minutes)
    if (mins !== null && mins > 0) {
      bucket.platform_effective_minutes += mins
    }
  }

  return {
    item_count: items.length,
    valid_days_count: validDays,
    by_platform: Array.from(byPlatform.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([platform, bucket]) => ({ platform, ...bucket })),
  }
}

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size))
  }
  return chunks
}

function parsePositiveIntId(value: unknown): number | null {
  const parsed = toFiniteInt(value)
  return parsed !== null && parsed > 0 ? parsed : null
}

function stripNullId(row: Record<string, unknown>): Record<string, unknown> {
  if (!('id' in row)) return row
  const rest: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(row)) {
    if (key !== 'id') rest[key] = value
  }
  return rest
}

function validateUpdateRows(rows: readonly Record<string, unknown>[], fieldName: string): void {
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!
    if (parsePositiveIntId(row.id) === null) {
      throw new YumaoError(
        ExitCode.Validation,
        `${fieldName}[${i}] 缺少有效的正整数 id（更新行必须提供目标记录 id）。`,
      )
    }
  }
}

function normalizeCreateRows(
  rows: readonly Record<string, unknown>[],
  fieldName: string,
): Record<string, unknown>[] {
  return rows.map((row, index) => {
    if (row.id !== undefined && row.id !== null) {
      throw new YumaoError(
        ExitCode.Validation,
        `${fieldName}[${index}] 不应包含 id 字段（新建行禁止携带 id，请放入 updates）。`,
      )
    }
    return stripNullId(row)
  })
}

function partitionMixedRecords(rows: readonly Record<string, unknown>[]): {
  updates: Record<string, unknown>[]
  creates: Record<string, unknown>[]
} {
  const updates: Record<string, unknown>[] = []
  const creates: Record<string, unknown>[] = []
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!
    if (row.id === undefined || row.id === null) {
      creates.push(stripNullId(row))
    } else if (parsePositiveIntId(row.id) !== null) {
      updates.push(row)
    } else {
      throw new YumaoError(
        ExitCode.Validation,
        `records[${i}].id 必须为正整数（或省略以表示新建行）。`,
      )
    }
  }
  return { updates, creates }
}

function parseImportFilePayload(
  rawText: string,
  filePath: string,
  mode: BulkImportMode,
): {
  records: Record<string, unknown>[]
  updates: Record<string, unknown>[]
  creates: Record<string, unknown>[]
  dailySnapshots: Record<string, unknown>[]
} {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new YumaoError(ExitCode.Validation, `无法解析 JSON 文件 ${filePath}：${message}`)
  }

  if (Array.isArray(parsed)) {
    const records = parsed.filter(isPlainObject)
    if (records.length !== parsed.length) {
      throw new YumaoError(ExitCode.Validation, 'JSON 数组中每一项都必须是对象。')
    }
    if (mode === 'mixed') {
      const { updates, creates } = partitionMixedRecords(records)
      return { records: [], updates, creates, dailySnapshots: [] }
    }
    return { records, updates: [], creates: [], dailySnapshots: [] }
  }

  if (!isPlainObject(parsed)) {
    throw new YumaoError(
      ExitCode.Validation,
      '导入文件必须是 JSON 数组，或包含 records / updates / creates / daily_snapshots 数组的对象。',
    )
  }

  const hasExplicitMixed = parsed.updates !== undefined || parsed.creates !== undefined
  if (hasExplicitMixed && mode !== 'mixed') {
    throw new YumaoError(
      ExitCode.Validation,
      '导入文件包含 updates / creates 分区，请显式指定 --mode mixed。',
    )
  }

  const rawRecords = Array.isArray(parsed.records) ? parsed.records : []
  if (parsed.records !== undefined && !Array.isArray(parsed.records)) {
    throw new YumaoError(ExitCode.Validation, 'records 字段必须是数组。')
  }
  const rawUpdates = parsed.updates === undefined ? [] : parsed.updates
  const rawCreates = parsed.creates === undefined ? [] : parsed.creates
  if (!Array.isArray(rawUpdates) || !Array.isArray(rawCreates)) {
    throw new YumaoError(ExitCode.Validation, 'updates 与 creates 字段必须是数组。')
  }

  if (hasExplicitMixed && rawRecords.length > 0) {
    throw new YumaoError(
      ExitCode.Validation,
      '--mode mixed 文件不能同时包含非空 records 与 updates/creates，请二选一。',
    )
  }

  const records = rawRecords.filter(isPlainObject)
  const updatesRaw = rawUpdates.filter(isPlainObject)
  const createsRaw = rawCreates.filter(isPlainObject)
  if (
    records.length !== rawRecords.length ||
    updatesRaw.length !== rawUpdates.length ||
    createsRaw.length !== rawCreates.length
  ) {
    throw new YumaoError(
      ExitCode.Validation,
      'records、updates 与 creates 数组中每项都必须是对象。',
    )
  }

  const hasAnyRecordInput = records.length > 0 || updatesRaw.length > 0 || createsRaw.length > 0
  const rawDaily = Array.isArray(parsed.daily_snapshots)
    ? parsed.daily_snapshots
    : Array.isArray(parsed.items) && !hasAnyRecordInput
      ? parsed.items
      : []

  const dailySnapshots = rawDaily.filter(isPlainObject)
  if (dailySnapshots.length !== rawDaily.length) {
    throw new YumaoError(ExitCode.Validation, 'daily_snapshots 数组中每项都必须是对象。')
  }

  if (mode === 'mixed') {
    if (hasExplicitMixed) {
      validateUpdateRows(updatesRaw, 'updates')
      const creates = normalizeCreateRows(createsRaw, 'creates')
      return { records: [], updates: updatesRaw, creates, dailySnapshots }
    }
    const { updates, creates } = partitionMixedRecords(records)
    return { records: [], updates, creates, dailySnapshots }
  }

  return { records, updates: [], creates: [], dailySnapshots }
}

async function loadResumeState(filePath: string): Promise<ResumeState | null> {
  try {
    const text = await readFile(filePath, 'utf8')
    const parsed = JSON.parse(text) as unknown
    if (isPlainObject(parsed) && parsed.version === 1) {
      return parsed as unknown as ResumeState
    }
    return null
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return null
    }
    const message = error instanceof Error ? error.message : String(error)
    throw new YumaoError(ExitCode.Validation, `读取断点文件失败：${message}`)
  }
}

async function saveResumeState(filePath: string | undefined, state: ResumeState): Promise<void> {
  if (!filePath) return
  await mkdir(dirname(filePath), { recursive: true })
  await writeFile(filePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
}

export async function runOpsBulkImport(
  mcpClient: YumaoMcpClient,
  options: OpsImportOptions,
): Promise<OpsImportSummary> {
  const chunkSize = options.chunkSize || DEFAULT_CHUNK_SIZE
  if (!Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > MAX_CHUNK_SIZE) {
    throw new YumaoError(
      ExitCode.Validation,
      `--chunk-size 必须为 1–${MAX_CHUNK_SIZE} 之间的整数。`,
    )
  }

  let rawText: string
  try {
    rawText = await readFile(options.filePath, 'utf8')
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new YumaoError(ExitCode.Validation, `读取导入文件失败（${options.filePath}）：${message}`)
  }

  const { records, updates, creates, dailySnapshots } = parseImportFilePayload(
    rawText,
    options.filePath,
    options.mode,
  )
  const dailyToSubmit = options.includeDaily ? dailySnapshots : []

  let plannedShards: PlannedRecordShard[]
  let allRecordRows: Record<string, unknown>[]
  let updateShardsTotal = 0
  let createShardsTotal = 0

  if (options.mode === 'mixed') {
    const updateChunks = chunkArray(updates, chunkSize)
    const createChunks = chunkArray(creates, chunkSize)
    updateShardsTotal = updateChunks.length
    createShardsTotal = createChunks.length
    plannedShards = [
      ...updateChunks.map((rows): PlannedRecordShard => ({ kind: 'patch', rows })),
      ...createChunks.map((rows): PlannedRecordShard => ({ kind: 'create', rows })),
    ]
    allRecordRows = [...updates, ...creates]
  } else {
    const modeKind: ShardActionKind = options.mode
    plannedShards = chunkArray(records, chunkSize).map((rows): PlannedRecordShard => ({
      kind: modeKind,
      rows,
    }))
    allRecordRows = records
  }

  if (allRecordRows.length === 0 && dailyToSubmit.length === 0) {
    throw new YumaoError(
      ExitCode.Validation,
      options.includeDaily
        ? '文件中未找到可导入的记录或 daily_snapshots 数据。'
        : options.mode === 'mixed'
          ? '文件中 updates、creates 与 records 均为空（若仅需导入自然日快照，请追加 --include-daily）。'
          : '文件中 records 数组为空（若仅需导入自然日快照，请追加 --include-daily）。',
    )
  }

  const hasCreateShards = plannedShards.some((shard) => shard.kind === 'create')
  const needsOrgUnit =
    hasCreateShards ||
    (allRecordRows.length > 0 && options.mode === 'upsert') ||
    dailyToSubmit.length > 0 ||
    (allRecordRows.length > 0 && options.useJob !== false)

  if (needsOrgUnit && (!options.orgUnitId || !Number.isInteger(options.orgUnitId))) {
    throw new YumaoError(ExitCode.Validation, '请提供有效的整数 --org-unit-id。')
  }

  const dailyChunks = chunkArray(dailyToSubmit, chunkSize)
  const expectedRecordTotals = computeRecordControlTotals(allRecordRows)
  const expectedDailyTotals = computeDailyControlTotals(dailyToSubmit)
  const title =
    options.title?.trim() ||
    `${basename(options.filePath)} (${new Date().toISOString().slice(0, 10)})`

  const mixedMetrics =
    options.mode === 'mixed'
      ? {
          update_records_total: updates.length,
          create_records_total: creates.length,
          update_shards_total: updateShardsTotal,
          create_shards_total: createShardsTotal,
        }
      : {}

  if (options.dryRun) {
    return {
      dry_run: true,
      file: options.filePath,
      mode: options.mode,
      org_unit_id: options.orgUnitId,
      chunk_size: chunkSize,
      records_total: allRecordRows.length,
      record_shards_total: plannedShards.length,
      ...mixedMetrics,
      daily_snapshots_total: dailyToSubmit.length,
      daily_shards_total: dailyChunks.length,
      expected_record_totals: expectedRecordTotals,
      expected_daily_totals: expectedDailyTotals,
      record_batches: [],
      daily_batches: [],
      ...(options.resumeFile ? { resume_file: options.resumeFile } : {}),
    }
  }

  // 读取或初始化断点状态（每个分片的 idempotency_key 提前落盘，失败重试严格沿用原键）
  let state: ResumeState | null = options.resumeFile
    ? await loadResumeState(options.resumeFile)
    : null
  if (
    state &&
    (state.record_shards.length !== plannedShards.length ||
      state.daily_shards.length !== dailyChunks.length ||
      state.mode !== options.mode ||
      state.record_shards.some(
        (shard, index) => shard.kind !== undefined && shard.kind !== plannedShards[index]?.kind,
      ))
  ) {
    throw new YumaoError(
      ExitCode.Validation,
      '断点文件与当前导入文件的分片数量、分片类型或导入模式不一致，请更换 --resume 文件路径。',
    )
  }

  if (!state) {
    state = {
      version: 1,
      file: options.filePath,
      mode: options.mode,
      org_unit_id: options.orgUnitId,
      chunk_size: chunkSize,
      title,
      job_create_key:
        allRecordRows.length > 0 && options.useJob !== false
          ? `cli-job-create-${randomUUID()}`
          : undefined,
      job_seal_key:
        allRecordRows.length > 0 && options.useJob !== false
          ? `cli-job-seal-${randomUUID()}`
          : undefined,
      record_shards: plannedShards.map((shard, index) => ({
        index,
        kind: shard.kind,
        count: shard.rows.length,
        idempotency_key: `cli-rec-${shard.kind}-${index + 1}-${randomUUID()}`,
        status: 'pending',
      })),
      daily_shards: dailyChunks.map((chunk, index) => ({
        index,
        count: chunk.length,
        idempotency_key: `cli-daily-${index + 1}-${randomUUID()}`,
        status: 'pending',
      })),
    }
    await saveResumeState(options.resumeFile, state)
  }

  const shouldUseJob = allRecordRows.length > 0 && options.useJob !== false
  const recordBatches: Array<Record<string, unknown>> = []
  const dailyBatches: Array<Record<string, unknown>> = []
  let importJobSummary: OpsImportSummary['import_job']

  await mcpClient.withSession(async (session: YumaoMcpSession) => {
    const callWrite = (toolName: string, args: Record<string, unknown>, idempotencyKey: string) =>
      session.callTool(toolName, args, {
        isWrite: true,
        idempotencyKey,
        retry: options.retry !== false,
        verbose: options.verbose,
        onDebug: options.onProgress,
      })

    // 1. 创建导入作业容器（如需归组）
    if (shouldUseJob && state.job_id === undefined) {
      options.onProgress?.(`正在创建导入作业「${state.title}」…`)
      const jobAction =
        options.mode === 'create'
          ? 'create'
          : options.mode === 'patch'
            ? 'update'
            : options.mode === 'mixed'
              ? 'mixed'
              : 'upsert'
      const jobArgs: Record<string, unknown> = {
        org_unit_id: options.orgUnitId,
        action: jobAction,
        title: state.title,
      }
      // 仅在非 upsert 跳过在途记录且具备整作业合计信息时附加 expected_totals
      if (expectedRecordTotals && !(options.mode === 'upsert' && options.onPending === 'skip')) {
        jobArgs.expected_totals = expectedRecordTotals
      }
      const res = await callWrite(
        'ops_import_job_create',
        jobArgs,
        state.job_create_key ?? `cli-job-create-${randomUUID()}`,
      )
      state.job_id = Number(res.data.id)
      state.job_group_key = typeof res.data.group_key === 'string' ? res.data.group_key : undefined
      await saveResumeState(options.resumeFile, state)
      options.onProgress?.(`已创建导入作业 #${state.job_id}（${state.job_group_key ?? ''}）`)
    }

    // 2. 分片提交单场直播记录（轨道 A）
    for (let i = 0; i < plannedShards.length; i += 1) {
      const shardState = state.record_shards[i]!
      const shard = plannedShards[i]!
      if (shardState.status === 'done') {
        options.onProgress?.(
          `[跳过已完成] 记录分片 ${i + 1}/${plannedShards.length}（${shardState.count} 条，action=${shard.kind}）`,
        )
        if (shardState.result) recordBatches.push(shardState.result)
        continue
      }

      const chunk = shard.rows
      const shardTotals = computeRecordControlTotals(chunk)
      options.onProgress?.(
        `正在提交记录分片 ${i + 1}/${plannedShards.length}（${chunk.length} 条，action=${shard.kind}）…`,
      )

      let resData: Record<string, unknown>
      if (shard.kind === 'create') {
        const args: Record<string, unknown> = {
          org_unit_id: options.orgUnitId,
          records: chunk,
          field_profile: 'summary',
          ...(state.job_id !== undefined ? { import_job_id: state.job_id } : {}),
          ...(shardTotals ? { control_totals: shardTotals } : {}),
        }
        const res = await callWrite('ops_record_submit', args, shardState.idempotency_key)
        resData = res.data
      } else if (shard.kind === 'patch') {
        const args: Record<string, unknown> = {
          update_mode: 'patch',
          records: chunk,
          field_profile: 'summary',
          ...(state.job_id !== undefined ? { import_job_id: state.job_id } : {}),
          ...(shardTotals ? { control_totals: shardTotals } : {}),
        }
        const res = await callWrite('ops_record_update', args, shardState.idempotency_key)
        resData = res.data
      } else {
        const args: Record<string, unknown> = {
          org_unit_id: options.orgUnitId,
          records: chunk,
          match_by: options.matchBy ?? 'room_id_or_started_at',
          update_mode: 'patch',
          on_pending: options.onPending ?? 'fail',
          ...(state.job_id !== undefined ? { import_job_id: state.job_id } : {}),
          ...(shardTotals && options.onPending !== 'skip' ? { control_totals: shardTotals } : {}),
        }
        const res = await callWrite('ops_record_sync_submit', args, shardState.idempotency_key)
        resData = res.data
      }

      shardState.status = 'done'
      shardState.result = resData
      recordBatches.push(resData)
      await saveResumeState(options.resumeFile, state)
    }

    // 3. 封口导入作业（校验整作业控制合计并发送单条聚合通知）
    if (shouldUseJob && state.job_id !== undefined) {
      if (!state.job_sealed) {
        options.onProgress?.(`正在封口导入作业 #${state.job_id} 并校验整作业合计…`)
        const sealed = await callWrite(
          'ops_import_job_submit',
          { id: state.job_id },
          state.job_seal_key ?? `cli-job-seal-${randomUUID()}`,
        )
        state.job_sealed = true
        await saveResumeState(options.resumeFile, state)
        importJobSummary = {
          id: state.job_id,
          group_key:
            typeof sealed.data.group_key === 'string' ? sealed.data.group_key : state.job_group_key,
          status: typeof sealed.data.status === 'string' ? sealed.data.status : 'sealed',
          group_digest:
            typeof sealed.data.group_digest === 'string' ? sealed.data.group_digest : null,
          shard_count:
            typeof sealed.data.shard_count === 'number' ? sealed.data.shard_count : undefined,
          total_records:
            typeof sealed.data.total_records === 'number' ? sealed.data.total_records : undefined,
        }
      } else {
        importJobSummary = {
          id: state.job_id,
          group_key: state.job_group_key,
          status: 'sealed',
        }
      }
    }

    // 4. 分片提交平台自然日快照（轨道 B）
    for (let i = 0; i < dailyChunks.length; i += 1) {
      const shardState = state.daily_shards[i]!
      if (shardState.status === 'done') {
        options.onProgress?.(
          `[跳过已完成] 自然日快照分片 ${i + 1}/${dailyChunks.length}（${shardState.count} 条）`,
        )
        if (shardState.result) dailyBatches.push(shardState.result)
        continue
      }

      const chunk = dailyChunks[i]!
      const shardTotals = computeDailyControlTotals(chunk)
      options.onProgress?.(
        `正在提交自然日快照分片 ${i + 1}/${dailyChunks.length}（${chunk.length} 条）…`,
      )
      const res = await callWrite(
        'ops_platform_daily_submit',
        {
          org_unit_id: options.orgUnitId,
          items: chunk,
          response_mode: 'summary',
          ...(shardTotals ? { control_totals: shardTotals } : {}),
        },
        shardState.idempotency_key,
      )
      shardState.status = 'done'
      shardState.result = res.data
      dailyBatches.push(res.data)
      await saveResumeState(options.resumeFile, state)
    }
  })

  return {
    dry_run: false,
    file: options.filePath,
    mode: options.mode,
    org_unit_id: options.orgUnitId,
    chunk_size: chunkSize,
    records_total: allRecordRows.length,
    record_shards_total: plannedShards.length,
    ...mixedMetrics,
    daily_snapshots_total: dailyToSubmit.length,
    daily_shards_total: dailyChunks.length,
    expected_record_totals: expectedRecordTotals,
    expected_daily_totals: expectedDailyTotals,
    ...(importJobSummary ? { import_job: importJobSummary } : {}),
    record_batches: recordBatches,
    daily_batches: dailyBatches,
    ...(options.resumeFile ? { resume_file: options.resumeFile } : {}),
  }
}
