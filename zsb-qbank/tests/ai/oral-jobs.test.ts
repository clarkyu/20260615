import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { and, eq, inArray } from 'drizzle-orm'
import { getDb, type Db } from '@/lib/db/client'
import { aiGradeCache, aiJobs, attempts, items, mediaAssets, responses, users } from '@/lib/db/schema'
import { enqueueGradeJob, processAiJobs, type AiModels } from '@/lib/db/ai-jobs'
import type { AiCaller, AiChatRequest, TranscribeRequest, AudioTranscriber } from '@/lib/ai/client'
import { answerHash } from '@/lib/ai/hash'
import { PROMPT_VERSION } from '@/lib/ai/prompts'
import { buildStorageKey, saveMediaBytes, sha256Hex } from '@/lib/media/storage'
import { randomUUID } from 'node:crypto'

// 口语 / 演讲两阶段 AI 评分集成用例(Stage 2):真库 + 临时 MEDIA_DIR + 假感知转写器 + 假裁判 LLM。
// 覆盖:
//   · oral_read 朗读两阶段:转写 → 纯函数词匹配率 + WPM → 裁判评分 + 持久化 transcript/wordAccuracy/wpm + 重算总分
//   · speech 演讲视频:时长不足最低要求一半触发硬性封顶
//   · 同一音频 sha256 命中缓存(media:${sha256}),第二次不调转写器也不调裁判
//   · 学生重录换了新 mediaId 后,旧任务结果作废(superseded),不覆写新录音
//   · 未配置感知模型(transcriber=null)时安全分流 needs_review(perception_not_configured)

const url = process.env.DATABASE_URL
const PAPER = 'english-oral-speech-unit-1'
const MODELS: AiModels = { gradingModel: 'fake-judge', authoringModel: 'fake-author', perceptionModel: 'fake-whisper' }
const RUN = `${Date.now()}`

describe.skipIf(!url)('oral/speech 两阶段 AI 评分队列(真库 + 假转写/裁判)', () => {
  let db: Db
  let userId: string
  let tempMediaDir: string
  let prevMediaDir: string | undefined
  const attemptIds: string[] = []
  const mediaIds: string[] = []
  const jobIds: string[] = []
  const cacheKeys: Array<{ itemId: string; hash: string }> = []
  const itemByNumber = new Map<number, { id: string; score: number }>()

  const fakeAi = (reply: (req: AiChatRequest) => string): AiCaller & { calls: AiChatRequest[] } => {
    const calls: AiChatRequest[] = []
    const fn = (async (req: AiChatRequest) => {
      calls.push(req)
      return { text: reply(req), model: 'fake-judge', usage: { promptTokens: 120, completionTokens: 60 }, latencyMs: 8 }
    }) as AiCaller & { calls: AiChatRequest[] }
    fn.calls = calls
    return fn
  }

  const fakeTranscriber = (reply: (req: TranscribeRequest) => { text: string; durationSec?: number }): AudioTranscriber & { calls: TranscribeRequest[] } => {
    const calls: TranscribeRequest[] = []
    const fn = (async (req: TranscribeRequest) => {
      calls.push(req)
      const out = reply(req)
      return { text: out.text, durationSec: out.durationSec, model: req.model, latencyMs: 12 }
    }) as AudioTranscriber & { calls: TranscribeRequest[] }
    fn.calls = calls
    return fn
  }

  const makeWebm = (tag: string): Uint8Array => {
    const payload = Buffer.from(`webm-test-${RUN}-${tag}`)
    const out = new Uint8Array(4 + payload.length)
    out.set([0x1a, 0x45, 0xdf, 0xa3], 0)
    out.set(payload, 4)
    return out
  }

  async function newAttempt(): Promise<string> {
    const [a] = await db.insert(attempts).values({ userId, paperId: PAPER, mode: 'practice' }).returning({ id: attempts.id })
    attemptIds.push(a!.id)
    return a!.id
  }

  async function attachMediaResponse(args: { attemptId: string; number: number; kind: 'audio' | 'video'; bytes: Uint8Array; durationSec: number }) {
    const it = itemByNumber.get(args.number)!
    const mediaId = randomUUID()
    const storageKey = buildStorageKey(args.attemptId, mediaId, 'webm')
    const sha256 = sha256Hex(args.bytes)
    await saveMediaBytes(storageKey, args.bytes)
    await db.insert(mediaAssets).values({
      id: mediaId,
      userId,
      attemptId: args.attemptId,
      itemId: it.id,
      kind: args.kind,
      mimeType: args.kind === 'video' ? 'video/webm' : 'audio/webm',
      sizeBytes: args.bytes.byteLength,
      durationSec: args.durationSec,
      sha256,
      storageKey,
    })
    mediaIds.push(mediaId)
    cacheKeys.push({ itemId: it.id, hash: answerHash(it.id, `media:${sha256}`, PROMPT_VERSION) })

    const answer = {
      type: 'media' as const,
      mediaId,
      mediaKind: args.kind,
      mimeType: args.kind === 'video' ? 'video/webm' : 'audio/webm',
      durationSec: args.durationSec,
      sizeBytes: args.bytes.byteLength,
    }
    const [r] = await db
      .insert(responses)
      .values({ attemptId: args.attemptId, itemId: it.id, answer, clientUpdatedAt: new Date() })
      .returning({ id: responses.id })
    return { responseId: r!.id, mediaId, sha256, itemId: it.id }
  }

  beforeAll(async () => {
    prevMediaDir = process.env.MEDIA_DIR
    tempMediaDir = mkdtempSync(join(tmpdir(), 'zsb-oral-test-'))
    process.env.MEDIA_DIR = tempMediaDir
    db = getDb()
    const rows = await db.select({ id: items.id, number: items.number, score: items.score }).from(items).where(eq(items.paperId, PAPER))
    for (const r of rows) itemByNumber.set(r.number, { id: r.id, score: r.score })
    expect(itemByNumber.size).toBe(5)
    const [u] = await db
      .insert(users)
      .values({ casdoorSub: `test-oral-${RUN}`, name: '口语测试学生', role: 'student' })
      .returning({ id: users.id })
    userId = u!.id
  })

  afterAll(async () => {
    if (prevMediaDir === undefined) delete process.env.MEDIA_DIR
    else process.env.MEDIA_DIR = prevMediaDir
    if (tempMediaDir) rmSync(tempMediaDir, { recursive: true, force: true })
    if (!db) return
    if (jobIds.length) await db.delete(aiJobs).where(inArray(aiJobs.id, jobIds))
    for (const k of cacheKeys) await db.delete(aiGradeCache).where(and(eq(aiGradeCache.itemId, k.itemId), eq(aiGradeCache.answerHash, k.hash)))
    if (mediaIds.length) await db.delete(mediaAssets).where(inArray(mediaAssets.id, mediaIds))
    if (attemptIds.length) await db.delete(attempts).where(inArray(attempts.id, attemptIds))
    if (userId) await db.delete(users).where(eq(users.id, userId))
  })

  it('oral_read 两阶段评分:感知转写 + LCS 词匹配率 + 裁判打分 + 写入缓存', async () => {
    const attemptId = await newAttempt()
    const audio = makeWebm('read-1')
    const { responseId, itemId } = await attachMediaResponse({ attemptId, number: 4, kind: 'audio', bytes: audio, durationSec: 12 })

    const out = await enqueueGradeJob(db, { attemptId, responseId, itemId, mode: 'subjective' })
    expect(out.jobId).toBeTruthy()
    jobIds.push(out.jobId!)

    const tr = fakeTranscriber(() => ({
      text: 'No matter how old we are, we should never give up our dreams. It is never too late to start taking small steps and make our dreams come true.',
      durationSec: 12,
    }))
    const ai = fakeAi(() =>
      JSON.stringify({
        score: 18.5,
        keyPointsHit: ['No matter how old we are', 'never give up our dreams'],
        issues: [],
        feedback: '背诵完整流畅，重音清晰。',
        confidence: 0.92,
      }),
    )

    const stat = await processAiJobs(db, ai, MODELS, { transcriber: tr })
    expect(stat).toEqual({ done: 1, failed: 0, retry: 0 })
    expect(tr.calls).toHaveLength(1)
    expect(ai.calls).toHaveLength(1)
    expect(ai.calls[0]!.user).toContain('词匹配率(LCS):100%')

    const r = await db.query.responses.findFirst({ where: eq(responses.id, responseId) })
    expect(r).toMatchObject({ score: 18.5, gradeSource: 'ai', needsReview: false })
    const detail = r?.gradeDetail as { ai?: { transcript?: string; wordAccuracy?: number; wpm?: number } }
    expect(detail.ai?.transcript).toContain('never give up our dreams')
    expect(detail.ai?.wordAccuracy).toBe(1)
    expect(detail.ai?.wpm).toBeGreaterThan(100)
    expect((await db.query.attempts.findFirst({ where: eq(attempts.id, attemptId) }))?.totalScore).toBe(18.5)

    // 同一份音频字节再次提交 → 直接命中 media:${sha256} 缓存,不入队、不调用转写或裁判
    const attempt2 = await newAttempt()
    const { responseId: rid2, itemId: iid2 } = await attachMediaResponse({ attemptId: attempt2, number: 4, kind: 'audio', bytes: audio, durationSec: 12 })
    const cachedOut = await enqueueGradeJob(db, { attemptId: attempt2, responseId: rid2, itemId: iid2, mode: 'subjective' })
    expect(cachedOut).toEqual({ jobId: null, cached: true, empty: false })
    const r2 = await db.query.responses.findFirst({ where: eq(responses.id, rid2) })
    expect(r2?.score).toBe(18.5)
    expect((r2?.gradeDetail as { ai?: { source?: string; wordAccuracy?: number; transcript?: string } })?.ai).toMatchObject({
      source: 'cache',
      wordAccuracy: 1,
    })
  })

  it('speech 视频演讲:实测时长不足最低要求一半触发封顶,且重录换 mediaId 时旧任务作废', async () => {
    const attemptId = await newAttempt()
    const video1 = makeWebm('speech-short')
    const { responseId, itemId } = await attachMediaResponse({ attemptId, number: 5, kind: 'video', bytes: video1, durationSec: 10 })
    const out = await enqueueGradeJob(db, { attemptId, responseId, itemId, mode: 'subjective' })
    jobIds.push(out.jobId!)

    const tr = fakeTranscriber(() => ({
      text: 'Hello everyone, I read English every morning and it helps me grow. Thank you for listening.',
      durationSec: 10,
    }))
    // 演讲满分 40,最低时长 30 秒,实测 10 秒 < 15 秒 → 命中「语音流利」(maxScore 8)封顶至 32 分
    const ai = fakeAi(() =>
      JSON.stringify({
        score: 38,
        keyPointsHit: ['明确点出习惯', '礼貌开场与致谢收尾'],
        issues: [],
        feedback: '内容切题。',
        confidence: 0.88,
      }),
    )

    const stat = await processAiJobs(db, ai, MODELS, { transcriber: tr })
    expect(stat).toEqual({ done: 1, failed: 0, retry: 0 })
    const r = await db.query.responses.findFirst({ where: eq(responses.id, responseId) })
    expect(r?.score).toBe(32)
    expect((r?.gradeDetail as { ai?: { issues?: string[] } })?.ai?.issues?.some((x) => x.includes('时长明显不足'))).toBe(true)

    // 重录防串改:入队后把 responses.answer 换成新 mediaId,旧任务跑完不得覆写新录音
    const attempt2 = await newAttempt()
    const oldMedia = await attachMediaResponse({ attemptId: attempt2, number: 4, kind: 'audio', bytes: makeWebm('stale-old'), durationSec: 14 })
    const staleJob = await enqueueGradeJob(db, { attemptId: attempt2, responseId: oldMedia.responseId, itemId: oldMedia.itemId, mode: 'subjective' })
    jobIds.push(staleJob.jobId!)
    await db
      .update(responses)
      .set({
        answer: {
          type: 'media',
          mediaId: randomUUID(),
          mediaKind: 'audio',
          mimeType: 'audio/webm',
          durationSec: 16,
          sizeBytes: 123,
        },
      })
      .where(eq(responses.id, oldMedia.responseId))

    await processAiJobs(db, ai, MODELS, { transcriber: tr })
    const j = await db.query.aiJobs.findFirst({ where: eq(aiJobs.id, staleJob.jobId!) })
    expect((j?.result as { applied?: boolean })?.applied).toBe(false)
    const afterResp = await db.query.responses.findFirst({ where: eq(responses.id, oldMedia.responseId) })
    expect(afterResp?.score).toBeNull()
  })

  it('未配置感知模型(transcriber=null)时安全分流至教师批改队列(needs_review)', async () => {
    const attemptId = await newAttempt()
    const { responseId, itemId } = await attachMediaResponse({ attemptId, number: 3, kind: 'audio', bytes: makeWebm('no-asr'), durationSec: 22 })
    const out = await enqueueGradeJob(db, { attemptId, responseId, itemId, mode: 'subjective' })
    jobIds.push(out.jobId!)

    const ai = fakeAi(() => '{}')
    const stat = await processAiJobs(db, ai, { gradingModel: 'fake-judge', authoringModel: 'fake-author' }, { transcriber: null })
    expect(stat).toEqual({ done: 0, failed: 1, retry: 0 })
    expect(ai.calls).toHaveLength(0)

    const r = await db.query.responses.findFirst({ where: eq(responses.id, responseId) })
    expect(r?.needsReview).toBe(true)
    expect(r?.score).toBeNull()
    expect((r?.gradeDetail as { ai?: { error?: string } })?.ai?.error).toBe('perception_not_configured')
  })
})
