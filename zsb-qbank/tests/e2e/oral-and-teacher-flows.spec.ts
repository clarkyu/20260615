import { test, expect } from '@playwright/test'

// Stage 2–5 核心全链路端到端验证:
//   1. 学生作答英语口语与演讲综合卷(english-oral-speech-unit-1):
//      - 校验硬约束 1:闭卷背诵原文(Q4)与演讲范文(Q5)不下发到 GET /api/attempts/:id
//      - 客观单选题(ChoiceItem)作答 + 对答案即时反馈
//      - 口语朗读(OralItem)上传合法 WAV 音频 → /api/media/:id 200 与 Range 206 分段播放
//      - 完成练习 → 成绩页显示客观题得分与录音播放器
//   2. 教师端新建作业包(/teacher/papers/new)保存草稿 + 运维看板(/teacher/ops) + /api/health 数据库心跳。
test.skip(!process.env.E2E_BASE_URL, '设 E2E_BASE_URL 后运行')

/** 构造一段合法的 8 kHz 单声道 16-bit 静音 WAV(44 字节 RIFF/WAVE 头 + 1600 字节 PCM = 0.1 秒)。 */
function buildSilentWavBuffer(): Buffer {
  const dataBytes = 1600
  const buf = Buffer.alloc(44 + dataBytes)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(36 + dataBytes, 4)
  buf.write('WAVE', 8, 'ascii')
  buf.write('fmt ', 12, 'ascii')
  buf.writeUInt32LE(16, 16) // PCM fmt chunk size
  buf.writeUInt16LE(1, 20) // PCM format
  buf.writeUInt16LE(1, 22) // mono
  buf.writeUInt32LE(8000, 24) // 8000 Hz
  buf.writeUInt32LE(16000, 28) // byte rate
  buf.writeUInt16LE(2, 32) // block align
  buf.writeUInt16LE(16, 34) // bits per sample
  buf.write('data', 36, 'ascii')
  buf.writeUInt32LE(dataBytes, 40)
  return buf
}

test('学生口语与演讲全链路:防泄题 + 单选 + 音频上传与 Range 206 播放 + 成绩页回放', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: '以学生身份登录' }).click()
  await expect(page.getByRole('button', { name: '模拟考试' }).first()).toBeVisible()

  // 启动「大学英语口语与演讲综合训练（Unit 1）」练习作答
  const started = await page.evaluate(async () => {
    const res = await fetch('/api/attempts', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ paperId: 'english-oral-speech-unit-1', mode: 'practice' }),
    })
    return { status: res.status, json: (await res.json()) as { attemptId?: string } }
  })
  expect(started.status).toBe(200)
  const attemptId = started.json.attemptId!
  expect(attemptId).toBeTruthy()

  // 硬约束 1:校验闭卷背诵原文(Q4)与演讲范文(Q5)均未泄漏到学生作答拉取接口
  const attemptText = await page.evaluate(async (id) => {
    const res = await fetch(`/api/attempts/${id}`)
    return { status: res.status, text: await res.text() }
  }, attemptId)
  expect(attemptText.status).toBe(200)
  expect(attemptText.text).not.toContain('never give up our dreams')
  expect(attemptText.text).not.toContain('reading English aloud for fifteen minutes')
  expect(attemptText.text).not.toContain('"rubric"')

  await page.goto(`/play/${attemptId}`)
  await expect(page.getByText('一、语音与重音辨析')).toBeVisible()

  // 第一组:2 道客观单选全选正确项(B)并验证即时「对答案」反馈
  await page.getByRole('button', { name: /develop/ }).click()
  await page.getByRole('button', { name: /Good morning, everyone/ }).click()
  await expect(page.getByText('已答 2/5')).toBeVisible()
  await expect(page.getByText('已保存')).toBeVisible({ timeout: 10_000 })
  await page.getByRole('button', { name: '对答案', exact: true }).click()
  await expect(page.getByText('答对了').first()).toBeVisible()

  // 第二组:口语朗读(Q3)通过文件选择器上传合法 WAV 音频
  await page.getByRole('button', { name: '下一组', exact: true }).click()
  await expect(page.getByText('二、口语朗读与背诵')).toBeVisible()
  await expect(page.getByText('背诵模式不显示原文')).toBeVisible()

  const wav = buildSilentWavBuffer()
  const fileInput = page.locator('input[type="file"]').first()
  await fileInput.setInputFiles({
    name: 'oral-q3.wav',
    mimeType: 'audio/wav',
    buffer: wav,
  })

  await expect(page.getByText(/已上传录音/)).toBeVisible({ timeout: 15_000 })
  await expect(page.getByText('已答 3/5')).toBeVisible()
  await expect(page.getByText('已保存')).toBeVisible({ timeout: 10_000 })
  const audioSrc = await page.locator('audio').first().getAttribute('src')
  expect(audioSrc).toMatch(/^\/api\/media\/[0-9a-f-]+$/i)

  // 验证媒体回放接口:200 全量 + 206 Range 分段(Safari / 微信拖动进度条必需)
  const mediaCheck = await page.evaluate(async (src) => {
    const full = await fetch(src)
    const partial = await fetch(src, { headers: { Range: 'bytes=0-31' } })
    const partialBuf = await partial.arrayBuffer()
    return {
      fullStatus: full.status,
      acceptRanges: full.headers.get('accept-ranges'),
      partialStatus: partial.status,
      contentRange: partial.headers.get('content-range'),
      partialLen: partialBuf.byteLength,
    }
  }, audioSrc!)
  expect(mediaCheck.fullStatus).toBe(200)
  expect(mediaCheck.acceptRanges).toBe('bytes')
  expect(mediaCheck.partialStatus).toBe(206)
  expect(mediaCheck.contentRange).toMatch(/^bytes 0-31\/\d+$/)
  expect(mediaCheck.partialLen).toBe(32)

  // 第三组:进入演讲题并完成练习
  await page.getByRole('button', { name: '下一组', exact: true }).click()
  await expect(page.getByText('三、英文主题演讲')).toBeVisible()
  await page.getByRole('button', { name: '完成', exact: true }).click()
  await expect(page.getByText('完成这次练习？')).toBeVisible()
  await page.getByRole('button', { name: '完成', exact: true }).last().click()
  await page.waitForURL(new RegExp(`/result/${attemptId}`))

  // 成绩页:第一大题 20 / 20 分,展开第 3 题可见已上传录音播放器
  await expect(page.getByText('20 / 20 分')).toBeVisible()
  await page.getByRole('button', { name: '3', exact: true }).click()
  await expect(page.locator('audio')).toBeVisible()
})

test('教师新建作业包保存草稿 + 运维看板与健康检查', async ({ page }) => {
  await page.goto('/teacher/login')
  await page.getByRole('button', { name: '以教师身份登录（开发）' }).click()
  await page.waitForURL(/\/teacher$/)

  // 1. 可视化新建作业包:套用默认模板并保存为草稿
  await page.goto('/teacher/papers/new')
  await expect(page.getByRole('heading', { name: '新建口语 / 作业包' })).toBeVisible()
  const uniqueId = `e2e-oral-pack-${Date.now()}`
  await page.getByPlaceholder('例如：oral-unit-2-2026').fill(uniqueId)
  await page.getByRole('button', { name: '保存为草稿' }).click()
  await expect(page.getByText(/已保存为草稿/)).toBeVisible({ timeout: 15_000 })
  await page.getByRole('link', { name: '查看整卷' }).click()
  await page.waitForURL(new RegExp(`/teacher/papers/${uniqueId}`))

  // 2. 运维看板与 /api/health 数据库连通性检查
  await page.goto('/teacher/ops')
  await expect(page.getByRole('heading', { name: '系统与队列运维' })).toBeVisible()
  await expect(page.getByText('数据库延时')).toBeVisible()
  await expect(page.getByText('运行环境与能力开关')).toBeVisible()

  const health = await page.evaluate(async () => {
    const res = await fetch('/api/health')
    return { status: res.status, json: (await res.json()) as { ok?: boolean; db?: string } }
  })
  expect(health.status).toBe(200)
  expect(health.json.ok).toBe(true)
  expect(health.json.db).toBe('ok')
})
