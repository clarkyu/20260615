import { getDb } from '@/lib/db/client'
import { mediaRetentionDays, sweepExpiredMediaAssets } from '@/lib/media/retention'
import { mediaStorageMode } from '@/lib/media/storage'

// 清理过期口语 / 演讲音视频(保留成绩、转写与评语):
//   MEDIA_RETENTION_DAYS=90 pnpm media:cleanup
//   pnpm media:cleanup --days=90

async function main() {
  const arg = process.argv.find((a) => a.startsWith('--days='))
  const days = arg ? Number(arg.slice('--days='.length)) : mediaRetentionDays()
  if (!days || !Number.isFinite(days) || days <= 0) {
    console.log('[media:cleanup] MEDIA_RETENTION_DAYS 未启用(≤ 0 或未配置),跳过清理。')
    return
  }
  const cutoff = new Date(Date.now() - Math.floor(days) * 24 * 60 * 60 * 1000)
  const db = getDb()
  const res = await sweepExpiredMediaAssets(db, { cutoff })
  console.log(
    `[media:cleanup] mode=${mediaStorageMode()} days=${Math.floor(days)} scanned=${res.scanned} deleted=${res.deleted} skippedPending=${res.skippedPending} errors=${res.errors}`,
  )
  if (res.errors > 0) process.exitCode = 1
}

main()
  .then(() => process.exit(process.exitCode ?? 0))
  .catch((e) => {
    console.error('[media:cleanup] 失败:', e)
    process.exit(1)
  })
