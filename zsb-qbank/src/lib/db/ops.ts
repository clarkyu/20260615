import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import type { Db } from './client'
import { aiGradeCache, aiJobs, mediaAssets } from './schema'
import { getAiConfig } from '@/lib/ai/client'
import { oidcConfigured } from '@/lib/auth/oidc'
import { devLoginVerdict } from '@/lib/auth/dev-login'
import { mediaStorageMode } from '@/lib/media/storage'
import { mediaRetentionDays } from '@/lib/media/retention'

// 教师端运行与 AI 队列运维状态(Stage 5):
// 聚合数据库延时、AI 队列各状态计数、近期失败/运行中任务(脱敏不暴露学生作答内容)、
// 音视频资产存储统计、缓存规模与关键配置状态,并提供失败任务重试能力。

export interface OpsJobRow {
  id: string
  kind: string
  status: string
  attempts: number
  error: string | null
  createdAt: Date
  updatedAt: Date
}

export interface OpsStatus {
  dbLatencyMs: number
  config: {
    oidcEnabled: boolean
    devLoginEnabled: boolean
    devLoginBlocked: boolean
    aiGradingConfigured: boolean
    aiGradingModel: string | null
    aiAuthoringModel: string | null
    aiPerceptionConfigured: boolean
    aiPerceptionModel: string | null
    mediaStorageMode: 's3' | 'local'
    mediaRetentionDays: number | null
  }
  jobs: {
    queued: number
    running: number
    done: number
    failed: number
    byKind: Array<{ kind: string; queued: number; running: number; done: number; failed: number }>
    recentFailed: OpsJobRow[]
  }
  media: {
    totalFiles: number
    totalBytes: number
    audioFiles: number
    audioBytes: number
    videoFiles: number
    videoBytes: number
  }
  cacheEntries: number
}

export async function loadOpsStatus(db: Db, env: Record<string, string | undefined> = process.env): Promise<OpsStatus> {
  const t0 = Date.now()
  await db.execute(sql`select 1`)
  const dbLatencyMs = Math.max(0, Date.now() - t0)

  const [jobAgg, recentFailed, mediaAgg, cacheAgg] = await Promise.all([
    db
      .select({
        kind: aiJobs.kind,
        status: aiJobs.status,
        n: sql<number>`count(*)::int`,
      })
      .from(aiJobs)
      .groupBy(aiJobs.kind, aiJobs.status),
    db
      .select({
        id: aiJobs.id,
        kind: aiJobs.kind,
        status: aiJobs.status,
        attempts: aiJobs.attempts,
        error: aiJobs.error,
        createdAt: aiJobs.createdAt,
        updatedAt: aiJobs.updatedAt,
      })
      .from(aiJobs)
      .where(eq(aiJobs.status, 'failed'))
      .orderBy(desc(aiJobs.updatedAt))
      .limit(25),
    db
      .select({
        kind: mediaAssets.kind,
        n: sql<number>`count(*)::int`,
        bytes: sql<number>`coalesce(sum(${mediaAssets.sizeBytes}), 0)::bigint`,
      })
      .from(mediaAssets)
      .groupBy(mediaAssets.kind),
    db.select({ n: sql<number>`count(*)::int` }).from(aiGradeCache),
  ])

  const totals = { queued: 0, running: 0, done: 0, failed: 0 }
  const kindMap = new Map<string, { kind: string; queued: number; running: number; done: number; failed: number }>()
  for (const r of jobAgg) {
    const cur = kindMap.get(r.kind) ?? { kind: r.kind, queued: 0, running: 0, done: 0, failed: 0 }
    if (r.status === 'queued' || r.status === 'running' || r.status === 'done' || r.status === 'failed') {
      cur[r.status] += r.n
      totals[r.status] += r.n
    }
    kindMap.set(r.kind, cur)
  }

  let audioFiles = 0
  let audioBytes = 0
  let videoFiles = 0
  let videoBytes = 0
  for (const m of mediaAgg) {
    const bytes = Number(m.bytes ?? 0)
    if (m.kind === 'video') {
      videoFiles += m.n
      videoBytes += bytes
    } else {
      audioFiles += m.n
      audioBytes += bytes
    }
  }

  const aiCfg = getAiConfig(env)
  const dev = devLoginVerdict(env)

  return {
    dbLatencyMs,
    config: {
      oidcEnabled: oidcConfigured(env),
      devLoginEnabled: dev.enabled,
      devLoginBlocked: dev.blocked,
      aiGradingConfigured: Boolean(aiCfg),
      aiGradingModel: aiCfg?.gradingModel ?? null,
      aiAuthoringModel: aiCfg?.authoringModel ?? null,
      aiPerceptionConfigured: Boolean(aiCfg?.perceptionModel),
      aiPerceptionModel: aiCfg?.perceptionModel ?? null,
      mediaStorageMode: mediaStorageMode(env),
      mediaRetentionDays: mediaRetentionDays(env),
    },
    jobs: {
      ...totals,
      byKind: [...kindMap.values()].sort((a, b) => a.kind.localeCompare(b.kind)),
      recentFailed,
    },
    media: {
      totalFiles: audioFiles + videoFiles,
      totalBytes: audioBytes + videoBytes,
      audioFiles,
      audioBytes,
      videoFiles,
      videoBytes,
    },
    cacheEntries: cacheAgg[0]?.n ?? 0,
  }
}

/** 重试失败的 AI 任务(可指定 jobIds 或重试全部 failed);attempts 清零并回到 queued。 */
export async function retryFailedAiJobs(db: Db, jobIds?: string[]): Promise<number> {
  const cond = jobIds && jobIds.length > 0 ? and(eq(aiJobs.status, 'failed'), inArray(aiJobs.id, jobIds)) : eq(aiJobs.status, 'failed')
  const updated = await db
    .update(aiJobs)
    .set({ status: 'queued', attempts: 0, error: null, updatedAt: new Date() })
    .where(cond)
    .returning({ id: aiJobs.id })
  return updated.length
}
