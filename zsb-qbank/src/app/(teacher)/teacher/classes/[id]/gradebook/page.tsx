import Link from 'next/link'
import { notFound } from 'next/navigation'
import { requireTeacherPage } from '@/lib/auth/teacher'
import { isUuid } from '@/lib/uuid'
import { getDb } from '@/lib/db/client'
import { loadClassGradebookData } from '@/lib/db/gradebook'
import { GradebookView } from '@/components/teacher/GradebookView'

export const dynamic = 'force-dynamic'

// 班级学期成绩册(Stage 4):横跨该班所有作业/测验/口语任务的加权总评工作台。
export default async function TeacherClassGradebook({ params }: { params: Promise<{ id: string }> }) {
  const { userId } = await requireTeacherPage()
  const { id } = await params
  if (!isUuid(id)) notFound()
  const data = await loadClassGradebookData(getDb(), userId, id)
  if (!data) notFound()
  return (
    <main>
      <p className="text-sm">
        <Link href={`/teacher/classes/${data.classId}`} className="text-blue-600 hover:underline">
          ← {data.className}
        </Link>
      </p>
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-2xl font-bold">{data.className} · 学期成绩册</h1>
          <p className="mt-1 text-sm text-neutral-500">所有任务自动折算为百分制后按权重合成总评；支持任意任务权重设为 0 排除非正式练习。</p>
        </div>
        <Link href={`/teacher/assignments?classId=${data.classId}`} className="rounded-xl border border-neutral-300 bg-white px-4 py-2 text-sm font-medium dark:border-neutral-700 dark:bg-neutral-900">
          发布新任务
        </Link>
      </div>
      <div className="mt-4">
        <GradebookView
          classId={data.classId}
          className={data.className}
          assignments={data.assignments}
          students={data.students}
          cells={data.cells}
        />
      </div>
    </main>
  )
}
