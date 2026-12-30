import { NextResponse, type NextRequest } from 'next/server'
import { getDb } from '@/lib/db/client'
import { loadClassGradebookData } from '@/lib/db/gradebook'
import { computeClassGradebook, gradebookToCsvRows, parseWeightParam } from '@/lib/stats/gradebook'
import { contentDisposition, toCsvWithBom } from '@/lib/stats/csv'
import { requireTeacherApi } from '@/lib/auth/teacher'
import { isUuid } from '@/lib/uuid'

// GET /api/teacher/classes/:id/gradebook.csv?weights=id1:40,id2:60&missingZero=1
// 班级学期成绩册 CSV 导出(UTF-8 BOM + CRLF,Excel 直接打开)。
export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const auth = await requireTeacherApi()
  if (!auth.ok) return auth.res
  const { id } = await ctx.params
  if (!isUuid(id)) return NextResponse.json({ error: { code: 'not_found', message: '班级不存在' } }, { status: 404 })
  const data = await loadClassGradebookData(getDb(), auth.ctx.userId, id)
  if (!data) return NextResponse.json({ error: { code: 'not_found', message: '班级不存在' } }, { status: 404 })

  const weights = parseWeightParam(req.nextUrl.searchParams.get('weights'), data.assignments.map((a) => a.id))
  const missingZero = req.nextUrl.searchParams.get('missingZero') !== '0'
  const gb = computeClassGradebook(data.className, data.assignments, data.students, data.cells, { weights, missingZero })
  const csv = toCsvWithBom(gradebookToCsvRows(gb))
  const name = `${data.className}-学期成绩册.csv`.replace(/[\\/:*?"<>|]/g, '_')
  return new NextResponse(csv, {
    status: 200,
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': contentDisposition(name),
      'cache-control': 'no-store',
    },
  })
}
