import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { eq, inArray } from 'drizzle-orm'
import { getS3Config, s3DeleteObject, s3GetObject, s3HeadObject, s3ObjectUrl, s3PutObject, signS3Request, type S3Config } from '@/lib/media/s3'
import { buildStorageKey, mediaStorageMode, readMediaRange, resolveMediaPath, saveMediaBytes, sha256Hex } from '@/lib/media/storage'
import { mediaRetentionDays, sweepExpiredMediaAssets } from '@/lib/media/retention'
import { getDb, type Db } from '@/lib/db/client'
import { aiJobs, attempts, items, mediaAssets, responses, users } from '@/lib/db/schema'

const SAMPLE_CFG: S3Config = {
  endpoint: 'https://r2.example.com/',
  bucket: 'zsb-media',
  region: 'auto',
  accessKeyId: 'AKIA_TEST_KEY',
  secretAccessKey: 'SECRET_TEST_KEY',
}

describe('S3v4 零依赖对象存储客户端', () => {
  it('getS3Config / mediaStorageMode:四项齐全切换 s3,缺任一项回落 local', () => {
    expect(mediaStorageMode({})).toBe('local')
    expect(getS3Config({ MEDIA_S3_ENDPOINT: 'https://r2.example.com', MEDIA_S3_BUCKET: 'b' })).toBeNull()
    const cfg = getS3Config({
      MEDIA_S3_ENDPOINT: 'https://r2.example.com/',
      MEDIA_S3_BUCKET: 'zsb-media',
      MEDIA_S3_ACCESS_KEY_ID: 'k',
      MEDIA_S3_SECRET_ACCESS_KEY: 's',
    })
    expect(cfg).toEqual({
      endpoint: 'https://r2.example.com',
      bucket: 'zsb-media',
      region: 'auto',
      accessKeyId: 'k',
      secretAccessKey: 's',
    })
    expect(
      mediaStorageMode({
        MEDIA_S3_ENDPOINT: 'https://r2.example.com',
        MEDIA_S3_BUCKET: 'zsb-media',
        MEDIA_S3_ACCESS_KEY_ID: 'k',
        MEDIA_S3_SECRET_ACCESS_KEY: 's',
      }),
    ).toBe('s3')
  })

  it('s3ObjectUrl 与 signS3Request 生成规范 AWS4-HMAC-SHA256 签名且确定性可复现', () => {
    const cleanCfg = { ...SAMPLE_CFG, endpoint: 'https://r2.example.com' }
    const url = s3ObjectUrl(cleanCfg, 'att-1/med-2.webm')
    expect(url.toString()).toBe('https://r2.example.com/zsb-media/att-1/med-2.webm')
    const now = new Date('2026-12-30T10:00:00.000Z')
    const h1 = signS3Request({
      method: 'PUT',
      url,
      region: 'auto',
      accessKeyId: cleanCfg.accessKeyId,
      secretAccessKey: cleanCfg.secretAccessKey,
      payloadHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      headers: { 'content-type': 'audio/webm' },
      now,
    })
    const h2 = signS3Request({
      method: 'PUT',
      url,
      region: 'auto',
      accessKeyId: cleanCfg.accessKeyId,
      secretAccessKey: cleanCfg.secretAccessKey,
      payloadHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      headers: { 'content-type': 'audio/webm' },
      now,
    })
    expect(h1.authorization).toBe(h2.authorization)
    expect(h1['x-amz-date']).toBe('20261230T100000Z')
    expect(h1.authorization).toContain('AWS4-HMAC-SHA256 Credential=AKIA_TEST_KEY/20261230/auto/s3/aws4_request')
    expect(h1.authorization).toContain('SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date')
  })

  it('s3PutObject / s3GetObject(含 Range 206 与 404) / s3HeadObject / s3DeleteObject 走签名的 fetch', async () => {
    const cleanCfg = { ...SAMPLE_CFG, endpoint: 'https://r2.example.com' }
    const seen: Array<{ method: string; url: string; headers: Record<string, string> }> = []
    const fakeFetch: typeof fetch = (async (input, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>
      seen.push({ method: init?.method ?? 'GET', url: String(input), headers })
      if (init?.method === 'PUT') return new Response(null, { status: 200 })
      if (init?.method === 'HEAD') return new Response(null, { status: 200, headers: { 'content-length': '12' } })
      if (init?.method === 'DELETE') return new Response(null, { status: 204 })
      if (headers.range === 'bytes=0-3') {
        return new Response(new Uint8Array([1, 2, 3, 4]), { status: 206, headers: { 'content-range': 'bytes 0-3/12' } })
      }
      return new Response(null, { status: 404 })
    }) as typeof fetch

    await s3PutObject(cleanCfg, 'a/b.webm', new Uint8Array([1, 2, 3, 4]), 'audio/webm', fakeFetch)
    const ranged = await s3GetObject(cleanCfg, 'a/b.webm', { range: 'bytes=0-3' }, fakeFetch)
    expect(ranged).toMatchObject({ status: 206, contentRange: 'bytes 0-3/12' })
    expect(Array.from(ranged!.bytes)).toEqual([1, 2, 3, 4])
    expect(await s3GetObject(cleanCfg, 'a/missing.webm', {}, fakeFetch)).toBeNull()
    expect(await s3HeadObject(cleanCfg, 'a/b.webm', fakeFetch)).toEqual({ size: 12 })
    await s3DeleteObject(cleanCfg, 'a/b.webm', fakeFetch)
    expect(seen.map((s) => s.method)).toEqual(['PUT', 'GET', 'GET', 'HEAD', 'DELETE'])
    expect(seen.every((s) => s.headers.authorization?.startsWith('AWS4-HMAC-SHA256 '))).toBe(true)
  })

  it('本地卷 readMediaRange 正确切分 206 分片并拦截 416 越界', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'zsb-range-test-'))
    try {
      const env = { MEDIA_DIR: dir }
      await saveMediaBytes('att-1/sample.webm', new Uint8Array([10, 20, 30, 40, 50]), env)
      const slice = await readMediaRange('att-1/sample.webm', 'bytes=1-3', env)
      expect(slice?.status).toBe(206)
      expect(slice?.contentRange).toBe('bytes 1-3/5')
      expect(Array.from(slice!.bytes)).toEqual([20, 30, 40])
      const bad = await readMediaRange('att-1/sample.webm', 'bytes=10-20', env)
      expect(bad?.status).toBe(416)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('mediaRetentionDays 解析:留空/0/负数返回 null,正整数向下取整', () => {
    expect(mediaRetentionDays({})).toBeNull()
    expect(mediaRetentionDays({ MEDIA_RETENTION_DAYS: '' })).toBeNull()
    expect(mediaRetentionDays({ MEDIA_RETENTION_DAYS: '0' })).toBeNull()
    expect(mediaRetentionDays({ MEDIA_RETENTION_DAYS: '-7' })).toBeNull()
    expect(mediaRetentionDays({ MEDIA_RETENTION_DAYS: '90' })).toBe(90)
  })
})

const url = process.env.DATABASE_URL
const RUN = `${Date.now()}`

describe.skipIf(!url)('sweepExpiredMediaAssets 媒体留存清理(真库 + 临时 MEDIA_DIR)', () => {
  let db: Db
  let userId: string
  let itemId: string
  let tempDir: string
  let prevDir: string | undefined
  const attemptIds: string[] = []
  const mediaIds: string[] = []
  const jobIds: string[] = []

  beforeAll(async () => {
    prevDir = process.env.MEDIA_DIR
    tempDir = mkdtempSync(join(tmpdir(), 'zsb-retention-test-'))
    process.env.MEDIA_DIR = tempDir
    db = getDb()
    const it = await db.query.items.findFirst({ where: eq(items.paperId, 'english-oral-speech-unit-1') })
    expect(it).toBeTruthy()
    itemId = it!.id
    const [u] = await db.insert(users).values({ casdoorSub: `test-ret-${RUN}`, name: '留存测试学生', role: 'student' }).returning({ id: users.id })
    userId = u!.id
  })

  afterAll(async () => {
    if (prevDir === undefined) delete process.env.MEDIA_DIR
    else process.env.MEDIA_DIR = prevDir
    if (tempDir) rmSync(tempDir, { recursive: true, force: true })
    if (!db) return
    if (jobIds.length) await db.delete(aiJobs).where(inArray(aiJobs.id, jobIds))
    if (mediaIds.length) await db.delete(mediaAssets).where(inArray(mediaAssets.id, mediaIds))
    if (attemptIds.length) await db.delete(attempts).where(inArray(attempts.id, attemptIds))
    if (userId) await db.delete(users).where(eq(users.id, userId))
  })

  it('只删已交卷且无待跑 AI 任务的过期音视频,并完整保留成绩与转写;进行中与待评分媒体不被误删', async () => {
    const oldDate = new Date('2025-01-01T00:00:00.000Z')
    const cutoff = new Date('2025-06-01T00:00:00.000Z')

    async function seedCase(status: 'submitted' | 'in_progress', tag: string, withPendingJob = false) {
      const [att] = await db
        .insert(attempts)
        .values({ userId, paperId: 'english-oral-speech-unit-1', mode: 'practice', status, totalScore: 18 })
        .returning({ id: attempts.id })
      attemptIds.push(att!.id)
      const mediaId = randomUUID()
      const key = buildStorageKey(att!.id, mediaId, 'webm')
      const bytes = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, ...Buffer.from(`${RUN}-${tag}`)])
      await saveMediaBytes(key, bytes)
      await db.insert(mediaAssets).values({
        id: mediaId,
        userId,
        attemptId: att!.id,
        itemId,
        kind: 'audio',
        mimeType: 'audio/webm',
        sizeBytes: bytes.length,
        durationSec: 15,
        sha256: sha256Hex(bytes),
        storageKey: key,
        createdAt: oldDate,
      })
      mediaIds.push(mediaId)
      const [resp] = await db
        .insert(responses)
        .values({
          attemptId: att!.id,
          itemId,
          answer: { type: 'media', mediaId, mediaKind: 'audio', mimeType: 'audio/webm', durationSec: 15, sizeBytes: bytes.length },
          score: 18,
          gradeSource: 'ai',
          gradeDetail: { verdict: 'graded', ai: { score: 18, transcript: 'retained transcript' } },
          clientUpdatedAt: oldDate,
        })
        .returning({ id: responses.id })
      if (withPendingJob) {
        const [job] = await db
          .insert(aiJobs)
          .values({ kind: 'grade', status: 'queued', payload: { kind: 'grade', mediaId, responseId: resp!.id } })
          .returning({ id: aiJobs.id })
        jobIds.push(job!.id)
      }
      return { attemptId: att!.id, responseId: resp!.id, mediaId, key }
    }

    const deletable = await seedCase('submitted', 'old-done', false)
    const activeExam = await seedCase('in_progress', 'in-prog', false)
    const pendingAi = await seedCase('submitted', 'pending-ai', true)

    const res = await sweepExpiredMediaAssets(db, { cutoff })
    expect(res.deleted).toBeGreaterThanOrEqual(1)
    expect(res.skippedPending).toBeGreaterThanOrEqual(1)
    expect(res.errors).toBe(0)

    // 1. 已交卷且无待跑任务 → 文件和 media_assets 行已清理,但作答分数与转写文本完整保留!
    expect(existsSync(resolveMediaPath(deletable.key))).toBe(false)
    expect(await db.query.mediaAssets.findFirst({ where: eq(mediaAssets.id, deletable.mediaId) })).toBeUndefined()
    const keptResp = await db.query.responses.findFirst({ where: eq(responses.id, deletable.responseId) })
    expect(keptResp?.score).toBe(18)
    expect((keptResp?.gradeDetail as { ai?: { transcript?: string } })?.ai?.transcript).toBe('retained transcript')

    // 2. 进行中作答 → 绝不被删
    expect(existsSync(resolveMediaPath(activeExam.key))).toBe(true)
    expect(await db.query.mediaAssets.findFirst({ where: eq(mediaAssets.id, activeExam.mediaId) })).toBeTruthy()

    // 3. 仍有待跑 AI 任务 → 跳过保护
    expect(existsSync(resolveMediaPath(pendingAi.key))).toBe(true)
    expect(await db.query.mediaAssets.findFirst({ where: eq(mediaAssets.id, pendingAi.mediaId) })).toBeTruthy()
  })
})
