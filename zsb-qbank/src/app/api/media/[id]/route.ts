import { NextResponse, type NextRequest } from 'next/server'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { getDb } from '@/lib/db/client'
import { assignments, attempts, classes, mediaAssets, users } from '@/lib/db/schema'
import { getSession } from '@/lib/auth/session'
import { readMediaBytes } from '@/lib/media/storage'

const idSchema = z.uuid()

// GET /api/media/:id(Stage 2):受权回放口语 / 演讲录音或视频。
// 权限:本人(学生)、管理员、或本班任务所属教师(以及自由练习作答对教师可见,与 grading-queue 口径一致)。
// 支持 HTTP Range(206 Partial Content),保障 iOS Safari 与微信内置浏览器的音视频拖动回放。
export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const session = await getSession()
  if (!session.user) return NextResponse.json({ error: { code: 'unauthorized', message: '请先登录' } }, { status: 401 })
  const { id } = await ctx.params
  if (!idSchema.safeParse(id).success) {
    return NextResponse.json({ error: { code: 'not_found', message: '媒体不存在' } }, { status: 404 })
  }

  const db = getDb()
  const me = await db.query.users.findFirst({ where: eq(users.casdoorSub, session.user.sub) })
  if (!me) return NextResponse.json({ error: { code: 'unauthorized', message: '请先登录' } }, { status: 401 })

  const rows = await db
    .select({
      asset: mediaAssets,
      assignmentId: attempts.assignmentId,
      teacherId: classes.teacherId,
    })
    .from(mediaAssets)
    .innerJoin(attempts, eq(mediaAssets.attemptId, attempts.id))
    .leftJoin(assignments, eq(attempts.assignmentId, assignments.id))
    .leftJoin(classes, eq(assignments.classId, classes.id))
    .where(eq(mediaAssets.id, id))
    .limit(1)

  const found = rows[0]
  if (!found) return NextResponse.json({ error: { code: 'not_found', message: '媒体不存在' } }, { status: 404 })

  const isOwner = found.asset.userId === me.id
  const isAdmin = session.user.role === 'admin'
  const isAuthorizedTeacher = session.user.role === 'teacher' && (found.assignmentId === null || found.teacherId === me.id)
  if (!isOwner && !isAdmin && !isAuthorizedTeacher) {
    return NextResponse.json({ error: { code: 'forbidden', message: '无权访问该媒体' } }, { status: 403 })
  }

  const buf = await readMediaBytes(found.asset.storageKey)
  if (!buf) return NextResponse.json({ error: { code: 'not_found', message: '媒体文件缺失' } }, { status: 404 })

  const total = buf.length
  const range = req.headers.get('range')
  const baseHeaders = {
    'content-type': found.asset.mimeType,
    'accept-ranges': 'bytes',
    'cache-control': 'private, max-age=3600',
    'x-content-type-options': 'nosniff',
  }

  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim())
    if (m) {
      const start = m[1] ? Number(m[1]) : 0
      const end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1
      if (Number.isInteger(start) && Number.isInteger(end) && start >= 0 && start <= end && end < total) {
        const chunk = buf.subarray(start, end + 1)
        return new NextResponse(new Uint8Array(chunk), {
          status: 206,
          headers: {
            ...baseHeaders,
            'content-range': `bytes ${start}-${end}/${total}`,
            'content-length': String(chunk.length),
          },
        })
      }
      return new NextResponse(null, { status: 416, headers: { 'content-range': `bytes */${total}` } })
    }
  }

  return new NextResponse(new Uint8Array(buf), {
    status: 200,
    headers: {
      ...baseHeaders,
      'content-length': String(total),
    },
  })
}
