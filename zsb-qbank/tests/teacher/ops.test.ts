import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { eq } from 'drizzle-orm'
import { getDb, type Db } from '@/lib/db/client'
import { aiJobs } from '@/lib/db/schema'
import { loadOpsStatus, retryFailedAiJobs } from '@/lib/db/ops'

const url = process.env.DATABASE_URL

describe.skipIf(!url)('loadOpsStatus & retryFailedAiJobs 教师运维看板(Stage 5)', () => {
  let db: Db
  let insertedJobId: string | null = null

  beforeAll(async () => {
    db = getDb()
    const [job] = await db
      .insert(aiJobs)
      .values({
        kind: 'grade',
        payload: { responseId: '00000000-0000-0000-0000-000000000000' },
        status: 'failed',
        attempts: 3,
        error: 'test_timeout_stage5',
      })
      .returning({ id: aiJobs.id })
    insertedJobId = job!.id
  })

  afterAll(async () => {
    if (db && insertedJobId) {
      await db.delete(aiJobs).where(eq(aiJobs.id, insertedJobId))
    }
  })

  it('读取数据库延时、AI 队列聚合、媒体占用与运行配置开关', async () => {
    const status = await loadOpsStatus(db, {
      NODE_ENV: 'production',
      APP_ORIGIN: 'https://zsb.example.com',
      AUTH_DEV_LOGIN: 'true',
      AI_BASE_URL: 'https://api.example.com/v1',
      AI_API_KEY: 'sk-test-only',
      AI_MODEL_GRADING: 'qwen-plus',
      AI_MODEL_PERCEPTION: 'qwen-omni-turbo',
      MEDIA_S3_ENDPOINT: 'https://r2.example.com',
      MEDIA_S3_BUCKET: 'zsb-media',
      MEDIA_S3_ACCESS_KEY_ID: 'ak',
      MEDIA_S3_SECRET_ACCESS_KEY: 'sk',
      MEDIA_RETENTION_DAYS: '180',
    })

    expect(status.dbLatencyMs).toBeGreaterThanOrEqual(0)
    expect(status.jobs.failed).toBeGreaterThanOrEqual(1)
    expect(status.jobs.recentFailed.some((j) => j.id === insertedJobId && j.error === 'test_timeout_stage5')).toBe(true)
    expect(status.media.totalFiles).toBe(status.media.audioFiles + status.media.videoFiles)
    expect(status.media.totalBytes).toBe(status.media.audioBytes + status.media.videoBytes)

    // 运行配置快照:HTTPS 自动阻断 dev login、识别 S3 后端、识别 Perception 与清理天数
    expect(status.config).toMatchObject({
      oidcEnabled: false,
      devLoginEnabled: false,
      devLoginBlocked: true,
      aiGradingConfigured: true,
      aiGradingModel: 'qwen-plus',
      aiPerceptionConfigured: true,
      aiPerceptionModel: 'qwen-omni-turbo',
      mediaStorageMode: 's3',
      mediaRetentionDays: 180,
    })
  })

  it('retryFailedAiJobs 仅将指定失败任务复位为 queued 并清零 attempts 与 error', async () => {
    expect(insertedJobId).toBeTruthy()
    const retried = await retryFailedAiJobs(db, [insertedJobId!])
    expect(retried).toBe(1)

    const [row] = await db.select().from(aiJobs).where(eq(aiJobs.id, insertedJobId!)).limit(1)
    expect(row).toMatchObject({
      id: insertedJobId,
      status: 'queued',
      attempts: 0,
      error: null,
    })

    // 已经不是 failed 的任务再次调用返回 0
    expect(await retryFailedAiJobs(db, [insertedJobId!])).toBe(0)
  })
})
