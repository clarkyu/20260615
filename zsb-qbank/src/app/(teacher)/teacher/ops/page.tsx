import { requireTeacherPage } from '@/lib/auth/teacher'
import { getDb } from '@/lib/db/client'
import { loadOpsStatus } from '@/lib/db/ops'
import { RetryJobsButton } from '@/components/teacher/OpsActions'
import { fmtTime } from '@/lib/teacher/item-preview'

export const dynamic = 'force-dynamic'

const KIND_LABEL: Record<string, string> = {
  grade: '主观 / 口语评分',
  explain: '解析生成',
  generate: '变式 / 干扰项',
  parse: 'Word 试卷解析',
}

function fmtBytes(n: number): string {
  if (n <= 0) return '0 B'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

// 教师端系统运维看板(Stage 5):配置核对、AI 队列状态、音视频存储统计、失败任务一键重试。
export default async function TeacherOpsPage() {
  await requireTeacherPage()
  const status = await loadOpsStatus(getDb())
  const cfg = status.config

  return (
    <main className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-2xl font-bold">系统与队列运维</h1>
          <p className="mt-1 text-sm text-neutral-500">检查数据库连接、AI 评分与转写配置、音视频存储规模，并一键重试失败任务。</p>
        </div>
        {status.jobs.failed > 0 ? <RetryJobsButton label={`重试全部失败任务（${status.jobs.failed}）`} /> : null}
      </div>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        {[
          ['数据库延时', `${status.dbLatencyMs} ms`],
          ['AI 队列（排队 / 执行）', `${status.jobs.queued} / ${status.jobs.running}`],
          ['AI 队列（完成 / 失败）', `${status.jobs.done} / ${status.jobs.failed}`],
          ['口语音视频占用', `${fmtBytes(status.media.totalBytes)}（${status.media.totalFiles} 份）`],
        ].map(([k, v]) => (
          <div key={String(k)} className="rounded-2xl border border-neutral-200 bg-white p-4 dark:border-neutral-800 dark:bg-neutral-900">
            <p className="text-xs text-neutral-500">{k}</p>
            <p className="mt-1 text-lg font-bold">{v}</p>
          </div>
        ))}
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <section className="rounded-2xl border border-neutral-200 bg-white p-4 text-sm dark:border-neutral-800 dark:bg-neutral-900">
          <h2 className="font-semibold">运行环境与能力开关</h2>
          <dl className="mt-3 space-y-2">
            <div className="flex items-center justify-between border-t border-neutral-100 pt-2 dark:border-neutral-800">
              <dt className="text-neutral-500">统一身份登录（Casdoor OIDC）</dt>
              <dd className={cfg.oidcEnabled ? 'font-medium text-emerald-700 dark:text-emerald-300' : 'text-neutral-500'}>
                {cfg.oidcEnabled ? '已启用' : '未配置（回落开发登录开关）'}
              </dd>
            </div>
            <div className="flex items-center justify-between border-t border-neutral-100 pt-2 dark:border-neutral-800">
              <dt className="text-neutral-500">开发快捷登录</dt>
              <dd className={cfg.devLoginEnabled ? 'font-medium text-amber-700 dark:text-amber-300' : 'text-emerald-700 dark:text-emerald-300'}>
                {cfg.devLoginBlocked ? '已强制关闭（HTTPS 保护）' : cfg.devLoginEnabled ? '已开启（仅限内网/开发）' : '已关闭'}
              </dd>
            </div>
            <div className="flex items-center justify-between border-t border-neutral-100 pt-2 dark:border-neutral-800">
              <dt className="text-neutral-500">AI 评判模型</dt>
              <dd className={cfg.aiGradingConfigured ? 'font-mono text-xs text-emerald-700 dark:text-emerald-300' : 'text-amber-700 dark:text-amber-300'}>
                {cfg.aiGradingConfigured ? cfg.aiGradingModel : '未配置（主观题转教师批改）'}
              </dd>
            </div>
            <div className="flex items-center justify-between border-t border-neutral-100 pt-2 dark:border-neutral-800">
              <dt className="text-neutral-500">口语语音转写（Perception）</dt>
              <dd className={cfg.aiPerceptionConfigured ? 'font-mono text-xs text-emerald-700 dark:text-emerald-300' : 'text-amber-700 dark:text-amber-300'}>
                {cfg.aiPerceptionConfigured ? cfg.aiPerceptionModel : '未配置（口语题转教师听评）'}
              </dd>
            </div>
            <div className="flex items-center justify-between border-t border-neutral-100 pt-2 dark:border-neutral-800">
              <dt className="text-neutral-500">媒体存储后端</dt>
              <dd className="font-medium">{cfg.mediaStorageMode === 's3' ? 'S3 / R2 / OSS 对象存储' : '本地持久卷（MEDIA_DIR）'}</dd>
            </div>
            <div className="flex items-center justify-between border-t border-neutral-100 pt-2 dark:border-neutral-800">
              <dt className="text-neutral-500">过期媒体自动清理</dt>
              <dd className="text-neutral-600 dark:text-neutral-300">
                {cfg.mediaRetentionDays ? `保留 ${cfg.mediaRetentionDays} 天（已启用）` : '未启用（永久保留）'}
              </dd>
            </div>
            <div className="flex items-center justify-between border-t border-neutral-100 pt-2 dark:border-neutral-800">
              <dt className="text-neutral-500">AI 评分缓存命中池</dt>
              <dd>{status.cacheEntries} 条</dd>
            </div>
          </dl>
        </section>

        <section className="rounded-2xl border border-neutral-200 bg-white p-4 text-sm dark:border-neutral-800 dark:bg-neutral-900">
          <h2 className="font-semibold">任务类型与媒体资产明细</h2>
          <table className="mt-3 w-full text-sm">
            <thead className="text-left text-xs text-neutral-500">
              <tr>
                <th className="py-1">队列类型</th>
                <th className="py-1 text-right">排队</th>
                <th className="py-1 text-right">执行中</th>
                <th className="py-1 text-right">已完成</th>
                <th className="py-1 text-right">失败</th>
              </tr>
            </thead>
            <tbody>
              {status.jobs.byKind.map((k) => (
                <tr key={k.kind} className="border-t border-neutral-100 dark:border-neutral-800">
                  <td className="py-2">{KIND_LABEL[k.kind] ?? k.kind}</td>
                  <td className="py-2 text-right">{k.queued}</td>
                  <td className="py-2 text-right">{k.running}</td>
                  <td className="py-2 text-right text-emerald-700 dark:text-emerald-300">{k.done}</td>
                  <td className={`py-2 text-right ${k.failed > 0 ? 'font-semibold text-red-600' : ''}`}>{k.failed}</td>
                </tr>
              ))}
              {status.jobs.byKind.length === 0 ? (
                <tr>
                  <td className="py-3 text-neutral-400" colSpan={5}>
                    还没有后台 AI 任务记录。
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>

          <div className="mt-4 grid grid-cols-2 gap-2 border-t border-neutral-100 pt-3 text-xs dark:border-neutral-800">
            <div className="rounded-xl bg-neutral-50 p-3 dark:bg-neutral-800">
              <p className="text-neutral-500">口语音频</p>
              <p className="mt-1 text-sm font-semibold">
                {status.media.audioFiles} 份 · {fmtBytes(status.media.audioBytes)}
              </p>
            </div>
            <div className="rounded-xl bg-neutral-50 p-3 dark:bg-neutral-800">
              <p className="text-neutral-500">演讲视频</p>
              <p className="mt-1 text-sm font-semibold">
                {status.media.videoFiles} 份 · {fmtBytes(status.media.videoBytes)}
              </p>
            </div>
          </div>
        </section>
      </div>

      <section className="rounded-2xl border border-neutral-200 bg-white p-4 text-sm dark:border-neutral-800 dark:bg-neutral-900">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-semibold">近期失败任务（最多显示 25 条）</h2>
          {status.jobs.recentFailed.length > 0 ? (
            <RetryJobsButton jobIds={status.jobs.recentFailed.map((j) => j.id)} label="重试当前列表" small />
          ) : null}
        </div>
        {status.jobs.recentFailed.length === 0 ? (
          <p className="mt-2 text-neutral-400">当前没有失败任务，队列运行正常。</p>
        ) : (
          <div className="mt-3 overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-neutral-500">
                <tr>
                  <th className="py-1 pr-3">类型</th>
                  <th className="py-1 pr-3">重试次数</th>
                  <th className="py-1 pr-3">原因</th>
                  <th className="py-1 pr-3">更新时间</th>
                  <th className="py-1">操作</th>
                </tr>
              </thead>
              <tbody>
                {status.jobs.recentFailed.map((j) => (
                  <tr key={j.id} className="border-t border-neutral-100 dark:border-neutral-800">
                    <td className="py-2 pr-3 whitespace-nowrap">{KIND_LABEL[j.kind] ?? j.kind}</td>
                    <td className="py-2 pr-3 font-mono">{j.attempts}</td>
                    <td className="py-2 pr-3 font-mono text-xs text-red-600">{j.error ?? '未知错误'}</td>
                    <td className="py-2 pr-3 whitespace-nowrap text-neutral-500">{fmtTime(j.updatedAt)}</td>
                    <td className="py-2">
                      <RetryJobsButton jobIds={[j.id]} label="重试" small />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </main>
  )
}
