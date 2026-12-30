import { NextResponse, type NextRequest } from 'next/server'
import { z } from 'zod'
import { requireTeacherApi } from '@/lib/auth/teacher'
import { getDb } from '@/lib/db/client'
import { retryFailedAiJobs } from '@/lib/db/ops'
import { rateLimit } from '@/lib/rate-limit'

const bodySchema = z.object({
  jobIds: z.array(z.uuid()).max(100).optional(),
})

// POST /api/teacher/ops/retry(Stage 5):重试失败的 AI 队列任务(单条或全部 failed)。
export async function POST(req: NextRequest) {
  const auth = await requireTeacherApi(req)
  if (!auth.ok) return auth.res
  if (!rateLimit(`ops-retry:${auth.ctx.user.sub}`, 20)) {
    return NextResponse.json({ error: { code: 'rate_limited', message: '操作太频繁，稍后再试' } }, { status: 429 })
  }
  let raw: unknown = {}
  try {
    const text = await req.text()
    if (text.trim()) raw = JSON.parse(text)
  } catch {
    return NextResponse.json({ error: { code: 'bad_request', message: '请求体不是 JSON' } }, { status: 400 })
  }
  const parsed = bodySchema.safeParse(raw)
  if (!parsed.success) {
    return NextResponse.json({ error: { code: 'bad_request', message: '参数不正确' } }, { status: 400 })
  }
  const retried = await retryFailedAiJobs(getDb(), parsed.data.jobIds)
  return NextResponse.json({ ok: true, retried })
}
