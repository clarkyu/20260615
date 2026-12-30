import { NextResponse } from 'next/server'
import { sql } from 'drizzle-orm'
import { getDb } from '@/lib/db/client'

export const dynamic = 'force-dynamic'

// GET /api/health:服务与数据库存活探测(配了 DATABASE_URL 时做轻量 select 1 探活)。
export async function GET() {
  const time = new Date().toISOString()
  if (!process.env.DATABASE_URL) {
    return NextResponse.json({ ok: true, db: 'skipped', time })
  }
  try {
    const t0 = Date.now()
    await getDb().execute(sql`select 1`)
    return NextResponse.json({ ok: true, db: 'ok', latencyMs: Math.max(0, Date.now() - t0), time })
  } catch (e) {
    console.error('[health] db check failed:', e instanceof Error ? e.message : e)
    return NextResponse.json({ ok: false, db: 'error', time }, { status: 503 })
  }
}
