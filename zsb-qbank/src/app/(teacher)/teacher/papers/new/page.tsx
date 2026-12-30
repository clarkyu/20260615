import Link from 'next/link'
import { requireTeacherPage } from '@/lib/auth/teacher'
import { PaperBuilder } from '@/components/teacher/PaperBuilder'

export const dynamic = 'force-dynamic'

// 教师端新建作业包(Stage 4):可视化新建口语朗读 / 背诵 / 主题演讲 / 选择 / 简答 / 写作包。
export default async function TeacherNewPaperPage() {
  await requireTeacherPage()
  return (
    <main>
      <p className="text-sm">
        <Link href="/teacher/papers" className="text-blue-600 hover:underline">
          ← 试卷
        </Link>
      </p>
      <div className="mt-2">
        <h1 className="text-2xl font-bold">新建口语 / 作业包</h1>
        <p className="mt-1 text-sm text-neutral-500">支持口语朗读、脱稿背诵、英文主题演讲与主客观混合出题；保存后可直接布置给班级。</p>
      </div>
      <div className="mt-4">
        <PaperBuilder />
      </div>
    </main>
  )
}
