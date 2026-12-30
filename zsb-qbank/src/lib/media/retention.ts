import { and, eq, inArray, lt, ne, sql } from 'drizzle-orm'
import type { Db } from '@/lib/db/client'
import { aiJobs, attempts, mediaAssets } from '@/lib/db/schema'
import { deleteMediaFile } from './storage'

// 口语 / 演讲媒体留存清理(Stage 3,借鉴 Hi-Homework retention.ts):
// 默认关闭(MEDIA_RETENTION_DAYS 为空或 0 不清);开启后只清理已交卷、且无待跑 AI 任务、
// 且创建时间早于保留期的音视频实体与 media_assets 行——保留 responses 分数、AI 转写、词匹配率与评语。

export interface MediaSweepResult {
  scanned: number
  deleted: number
  skippedPending: number
  errors: number
}

export function mediaRetentionDays(env: Record<string, string | undefined> = process.env): number | null {
  const raw = env.MEDIA_RETENTION_DAYS?.trim()
  if (!raw) return null
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return null
  return Math.max(1, Math.floor(n))
}

export async function sweepExpiredMediaAssets(
  db: Db,
  opts: {
    cutoff: Date
    deleteObject?: (storageKey: string) => Promise<void>
    limit?: number
  },
): Promise<MediaSweepResult> {
  const limit = Math.min(Math.max(opts.limit ?? 200, 1), 1000)
  const del = opts.deleteObject ?? ((key: string) => deleteMediaFile(key))

  // 只扫已交卷的作答(绝不删还在考试/练习中的录音)
  const candidates = await db
    .select({
      id: mediaAssets.id,
      storageKey: mediaAssets.storageKey,
    })
    .from(mediaAssets)
    .innerJoin(attempts, eq(mediaAssets.attemptId, attempts.id))
    .where(and(lt(mediaAssets.createdAt, opts.cutoff), ne(attempts.status, 'in_progress')))
    .limit(limit)

  if (candidates.length === 0) {
    return { scanned: 0, deleted: 0, skippedPending: 0, errors: 0 }
  }

  // 保护仍在 AI 转写/评分队列中的媒体
  const ids = candidates.map((c) => c.id)
  const pendingJobs = await db
    .select({ mediaId: sql<string>`${aiJobs.payload}->>'mediaId'` })
    .from(aiJobs)
    .where(and(eq(aiJobs.kind, 'grade'), inArray(aiJobs.status, ['queued', 'running']), inArray(sql`${aiJobs.payload}->>'mediaId'`, ids)))
  const busyIds = new Set(pendingJobs.map((j) => j.mediaId).filter(Boolean))

  let deleted = 0
  let skippedPending = 0
  let errors = 0

  for (const row of candidates) {
    if (busyIds.has(row.id)) {
      skippedPending++
      continue
    }
    try {
      await del(row.storageKey)
      await db.delete(mediaAssets).where(eq(mediaAssets.id, row.id))
      deleted++
    } catch (e) {
      errors++
      console.error(`[media] retention failed asset=${row.id}:`, e instanceof Error ? e.message : e)
    }
  }

  return { scanned: candidates.length, deleted, skippedPending, errors }
}
