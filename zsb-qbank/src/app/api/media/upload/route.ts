import { NextResponse, type NextRequest } from 'next/server'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { getDb } from '@/lib/db/client'
import { attempts, items, mediaAssets, users } from '@/lib/db/schema'
import { getSession } from '@/lib/auth/session'
import { rateLimit } from '@/lib/rate-limit'
import { isSaveRejected } from '@/lib/grading/deadline'
import { validateMediaUpload, type MediaKind } from '@/lib/media/sniff'
import { buildStorageKey, saveMediaBytes, sha256Hex } from '@/lib/media/storage'
import { randomUUID } from 'node:crypto'

const metaSchema = z.object({
  attemptId: z.uuid(),
  itemId: z.uuid(),
  kind: z.enum(['audio', 'video']),
  durationSec: z.coerce.number().min(0).max(3600).default(0),
})

// POST /api/media/upload(Stage 2):上传口语朗读 / 演讲音视频。
// 魔数校验 + 大小限制 + 归属与截止校验;落 MEDIA_DIR 与 media_assets,返回可写进 responses.answer 的元数据。
export async function POST(req: NextRequest) {
  const session = await getSession()
  if (!session.user) return NextResponse.json({ error: { code: 'unauthorized', message: '请先登录' } }, { status: 401 })
  if (!rateLimit(`media:${session.user.sub}`, 30)) {
    return NextResponse.json({ error: { code: 'rate_limited', message: '上传太频繁，歇一会儿再试' } }, { status: 429 })
  }

  let form: FormData
  try {
    form = await req.formData()
  } catch {
    return NextResponse.json({ error: { code: 'bad_request', message: '请求必须是表单上传' } }, { status: 400 })
  }

  const file = form.get('file')
  if (!(file instanceof File)) {
    return NextResponse.json({ error: { code: 'bad_request', message: '缺少音视频文件' } }, { status: 400 })
  }
  const metaParsed = metaSchema.safeParse({
    attemptId: form.get('attemptId'),
    itemId: form.get('itemId'),
    kind: form.get('kind'),
    durationSec: form.get('durationSec') ?? 0,
  })
  if (!metaParsed.success) {
    return NextResponse.json({ error: { code: 'bad_request', message: '上传参数不正确' } }, { status: 400 })
  }
  const { attemptId, itemId, kind, durationSec } = metaParsed.data

  const db = getDb()
  const me = await db.query.users.findFirst({ where: eq(users.casdoorSub, session.user.sub) })
  const attempt = me ? await db.query.attempts.findFirst({ where: and(eq(attempts.id, attemptId), eq(attempts.userId, me.id)) }) : null
  if (!attempt || !me) return NextResponse.json({ error: { code: 'not_found', message: '作答不存在' } }, { status: 404 })
  if (attempt.status !== 'in_progress') {
    return NextResponse.json({ error: { code: 'conflict', message: '已交卷，不能再上传录音或视频' } }, { status: 409 })
  }
  if (attempt.mode === 'exam' && attempt.deadlineAt && isSaveRejected(attempt.deadlineAt, new Date())) {
    return NextResponse.json({ error: { code: 'deadline_passed', message: '考试已结束，不能再上传' } }, { status: 409 })
  }

  const item = await db.query.items.findFirst({ where: and(eq(items.id, itemId), eq(items.paperId, attempt.paperId ?? '')) })
  if (!item || (item.type !== 'oral_read' && item.type !== 'speech')) {
    return NextResponse.json({ error: { code: 'bad_request', message: '该题不支持音视频上传' } }, { status: 400 })
  }

  const bytes = new Uint8Array(await file.arrayBuffer())
  const checked = validateMediaUpload(bytes, kind as MediaKind)
  if (!checked.ok) {
    return NextResponse.json({ error: { code: checked.code, message: checked.message } }, { status: 400 })
  }

  const mediaId = randomUUID()
  const storageKey = buildStorageKey(attempt.id, mediaId, checked.media.ext)
  const sha256 = sha256Hex(bytes)
  await saveMediaBytes(storageKey, bytes, undefined, checked.media.mimeType)

  await db.insert(mediaAssets).values({
    id: mediaId,
    userId: me.id,
    attemptId: attempt.id,
    itemId: item.id,
    kind,
    mimeType: checked.media.mimeType,
    sizeBytes: bytes.length,
    durationSec,
    sha256,
    storageKey,
  })

  return NextResponse.json({
    mediaId,
    mediaKind: kind,
    mimeType: checked.media.mimeType,
    durationSec,
    sizeBytes: bytes.length,
    url: `/api/media/${mediaId}`,
  })
}
