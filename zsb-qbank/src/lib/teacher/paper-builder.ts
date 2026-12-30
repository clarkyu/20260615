import { paperSchema, type Item, type Paper, type Section } from '@/lib/schema/paper'

// 教师端可视化作业包 / 口语与演讲新建器(Stage 4):纯函数组装与模板。
// 零 DB / 网络依赖;输出严格过 paperSchema,可直接交 PUT /api/teacher/papers/:id 落库。

export type BuilderItemKind =
  | 'oral_read_aloud'
  | 'oral_recite'
  | 'speech'
  | 'single_choice'
  | 'multi_choice'
  | 'true_false'
  | 'short_answer'
  | 'writing'

export const BUILDER_KIND_META: Record<BuilderItemKind, { label: string; groupTitle: string; defaultScore: number }> = {
  oral_read_aloud: { label: '口语朗读', groupTitle: '口语朗读', defaultScore: 20 },
  oral_recite: { label: '脱稿背诵', groupTitle: '脱稿背诵', defaultScore: 20 },
  speech: { label: '主题演讲', groupTitle: '英文主题演讲', defaultScore: 40 },
  single_choice: { label: '单选题', groupTitle: '单项选择题', defaultScore: 10 },
  multi_choice: { label: '多选题', groupTitle: '多项选择题', defaultScore: 10 },
  true_false: { label: '判断题', groupTitle: '判断题', defaultScore: 5 },
  short_answer: { label: '简答题', groupTitle: '阅读与简答', defaultScore: 10 },
  writing: { label: '书面表达', groupTitle: '书面表达', defaultScore: 30 },
}

export interface BuilderItem {
  uid: string
  kind: BuilderItemKind
  score: number
  difficulty: 1 | 2 | 3
  tagsText: string
  explanation: string
  prompt: string
  passage: string
  reference: string
  topic: string
  requirementsText: string
  keyPointsText: string
  mediaKind: 'audio' | 'video'
  prepSeconds: number
  minDurationSec: number
  maxDurationSec: number
  stem: string
  options: Array<{ key: string; text: string }>
  correctKeys: string[]
  genre: string
  minWords: number
  sample: string
}

export interface BuilderPaperDraft {
  id: string
  title: string
  year: number
  region: string
  durationMinutes: number
  status: 'draft' | 'published'
  items: BuilderItem[]
}

const CN_NUM = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一', '十二']

const splitList = (raw: string): string[] =>
  raw
    .split(/[\n,，、；;]+/)
    .map((s) => s.trim())
    .filter(Boolean)

const splitLines = (raw: string): string[] =>
  raw
    .split(/\n+/)
    .map((s) => s.trim())
    .filter(Boolean)

/** 生成合法的试卷 id slug(仅含小写字母、数字、连字符)。 */
export function slugifyPaperId(title: string, year: number, suffix?: string): string {
  const ascii = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
  const base = ascii || 'custom-pack'
  const extra = suffix ? `-${suffix.toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 8)}` : ''
  return `${base}-${year}${extra}`
}

/** 按比例把默认评分维度缩放到指定满分(步进 0.5,保每维 > 0 且总和精确等于 totalScore)。 */
export function scaleRubric(
  dims: Array<{ name: string; weight: number; desc: string }>,
  totalScore: number,
): Array<{ name: string; maxScore: number; desc: string }> {
  const safeTotal = Math.max(0.5, Math.round(totalScore * 2) / 2)
  if (dims.length === 0) return [{ name: '综合表现', maxScore: safeTotal, desc: '按完成质量综合评分' }]
  // 如果总分太小不够每维至少 0.5 分,合并为单维度保证通过 schema (> 0)
  if (safeTotal < dims.length * 0.5) {
    return [{ name: dims[0]!.name, maxScore: safeTotal, desc: dims.map((d) => `${d.name}：${d.desc}`).join('；') }]
  }
  const sumW = dims.reduce((s, d) => s + d.weight, 0) || dims.length
  const scores = dims.map((d) => Math.max(0.5, Math.round(((safeTotal * d.weight) / sumW) * 2) / 2))
  let diff = Math.round((safeTotal - scores.reduce((a, b) => a + b, 0)) * 2) / 2
  let idx = 0
  while (Math.abs(diff) >= 0.5 && idx < 100) {
    const pos = idx % scores.length
    if (diff > 0) {
      scores[pos] = Math.round((scores[pos]! + 0.5) * 2) / 2
      diff = Math.round((diff - 0.5) * 2) / 2
    } else if (scores[pos]! > 0.5) {
      scores[pos] = Math.round((scores[pos]! - 0.5) * 2) / 2
      diff = Math.round((diff + 0.5) * 2) / 2
    }
    idx++
  }
  return dims.map((d, i) => ({ name: d.name, maxScore: scores[i]!, desc: d.desc }))
}

export function createEmptyItem(kind: BuilderItemKind, uid = `item-${Math.random().toString(36).slice(2, 8)}`): BuilderItem {
  const base: BuilderItem = {
    uid,
    kind,
    score: BUILDER_KIND_META[kind].defaultScore,
    difficulty: 2,
    tagsText: '',
    explanation: '',
    prompt: '',
    passage: '',
    reference: '',
    topic: '',
    requirementsText: '',
    keyPointsText: '',
    mediaKind: kind === 'speech' ? 'video' : 'audio',
    prepSeconds: kind === 'speech' ? 30 : 0,
    minDurationSec: kind === 'speech' ? 30 : 10,
    maxDurationSec: kind === 'speech' ? 120 : 60,
    stem: '',
    options: [
      { key: 'A', text: '' },
      { key: 'B', text: '' },
      { key: 'C', text: '' },
      { key: 'D', text: '' },
    ],
    correctKeys: kind === 'true_false' ? ['T'] : ['A'],
    genre: '应用文',
    minWords: 60,
    sample: '',
  }
  if (kind === 'oral_read_aloud') {
    base.prompt = '请大声清晰朗读以下英文片段，注意重音与停顿。'
    base.tagsText = '英文朗读'
  } else if (kind === 'oral_recite') {
    base.prompt = '请脱稿背诵本周重点英文段落，录音提交。'
    base.tagsText = '英文背诵'
  } else if (kind === 'speech') {
    base.prompt = '请围绕题目录制一段英文主题演讲，做到结构完整、表达自然。'
    base.requirementsText = '礼貌开场并点明主题\n结合具体事例展开说明\n简短总结并致谢收尾'
    base.tagsText = '英文演讲'
  } else if (kind === 'true_false') {
    base.options = [
      { key: 'T', text: 'True' },
      { key: 'F', text: 'False' },
    ]
  }
  return base
}

export interface PaperTemplate {
  key: string
  name: string
  desc: string
  build: (year: number) => BuilderPaperDraft
}

export const PAPER_TEMPLATES: PaperTemplate[] = [
  {
    key: 'oral-pack',
    name: '口语朗读与背诵作业',
    desc: '2 道看文朗读 + 1 道脱稿背诵（原文保密不下发），满分 100 分',
    build: (year) => ({
      id: `oral-practice-${year}`,
      title: '大学英语口语朗读与背诵训练',
      year,
      region: '校本',
      durationMinutes: 30,
      status: 'draft',
      items: [
        {
          ...createEmptyItem('oral_read_aloud', 'tpl-read-1'),
          score: 30,
          prompt: '请朗读这段关于早起学习的短文，注意连读与句末语调（建议 15–45 秒）。',
          passage: 'Reading aloud for ten minutes every morning wakes up your brain and builds confidence in English speaking.',
          keyPointsText: 'Reading aloud\nwakes up your brain\nbuilds confidence',
          minDurationSec: 8,
          maxDurationSec: 60,
          tagsText: '英文朗读, 语音语调',
          explanation: '注意 aloud 与 builds 的尾音清晰度。',
        },
        {
          ...createEmptyItem('oral_read_aloud', 'tpl-read-2'),
          score: 30,
          prompt: '请朗读下面关于团队合作的句子，注意意群停顿。',
          passage: 'Good teamwork starts with careful listening. When every member shares ideas openly, difficult problems become much easier to solve.',
          keyPointsText: 'careful listening\nshares ideas openly\neasier to solve',
          minDurationSec: 10,
          maxDurationSec: 60,
          tagsText: '英文朗读, 意群停顿',
          explanation: '在逗号后自然停顿半拍，突出 openly 与 easier。',
        },
        {
          ...createEmptyItem('oral_recite', 'tpl-recite-1'),
          score: 40,
          prompt: '脱稿背诵任务：请背诵本周精读核心句（关于坚持与进步）。',
          reference: 'Success does not come overnight. It is the result of small efforts repeated day after day.',
          keyPointsText: 'does not come overnight\nsmall efforts\nrepeated day after day',
          minDurationSec: 8,
          maxDurationSec: 60,
          tagsText: '英文背诵, 常用表达',
          explanation: '背诵原文：Success does not come overnight. It is the result of small efforts repeated day after day.',
        },
      ],
    }),
  },
  {
    key: 'speech-exam',
    name: '英文主题演讲考核',
    desc: '2 道语音/演讲结构单选 + 1 道视频主题演讲，满分 100 分',
    build: (year) => ({
      id: `speech-assessment-${year}`,
      title: '大学英语短视频主题演讲考核',
      year,
      region: '校本',
      durationMinutes: 40,
      status: 'draft',
      items: [
        {
          ...createEmptyItem('single_choice', 'tpl-sc-1'),
          score: 15,
          stem: 'Which sentence works best to conclude a short persuasive speech?',
          options: [
            { key: 'A', text: 'Okay, I have nothing more to say, bye.' },
            { key: 'B', text: 'Let us take a small step today and build a greener campus together. Thank you!' },
            { key: 'C', text: 'Now my speech is finished already.' },
            { key: 'D', text: 'Please give me a high score.' },
          ],
          correctKeys: ['B'],
          tagsText: '演讲结尾, 语用得体性',
          explanation: 'B 选项既有行动号召又礼貌致谢，符合英文公开演讲结尾规范。',
        },
        {
          ...createEmptyItem('single_choice', 'tpl-sc-2'),
          score: 15,
          stem: 'Which transition phrase is most natural when giving a personal example?',
          options: [
            { key: 'A', text: 'For instance, last semester I joined the English club...' },
            { key: 'B', text: 'Because of example, I do it...' },
            { key: 'C', text: 'In opposite, I tell you a story...' },
            { key: 'D', text: 'However example is here...' },
          ],
          correctKeys: ['A'],
          tagsText: '衔接过渡, 演讲表达',
          explanation: 'For instance 是最自然的举例过渡表达。',
        },
        {
          ...createEmptyItem('speech', 'tpl-sp-1'),
          score: 70,
          topic: 'Technology and My College Life',
          prompt: '请以 "Technology and My College Life" 为题，录制 30–120 秒英文短视频演讲。',
          requirementsText: '礼貌问候并引出你想分享的一项学习工具或数字习惯\n举例说明它如何提升你的学习效率或带来挑战\n总结你的观点并致谢收尾',
          keyPointsText: '点明科技工具\n具体学习场景例子\n平衡思考或收获\n规范开场与致谢',
          sample:
            'Good morning, everyone. Today I want to talk about how technology supports my college life. Using voice notes and flashcard apps helps me review new English words on the bus every day. Of course, I also set screen-time limits so my phone stays a tool rather than a distraction. Used wisely, technology makes learning smarter and easier. Thank you for listening!',
          mediaKind: 'video',
          prepSeconds: 30,
          minDurationSec: 30,
          maxDurationSec: 120,
          tagsText: '英文演讲, 三段式结构',
          explanation: '建议先用 30 秒备稿列出 3 个关键词，再自然脱稿表达。',
        },
      ],
    }),
  },
  {
    key: 'mixed-quiz',
    name: '随堂综合小测（选择 + 问答 + 写作）',
    desc: '2 道单选 + 1 道判断 + 1 道简答 + 1 道短文写作，满分 100 分',
    build: (year) => ({
      id: `class-quiz-${year}`,
      title: '大学英语随堂综合小测',
      year,
      region: '校本',
      durationMinutes: 45,
      status: 'draft',
      items: [
        {
          ...createEmptyItem('single_choice', 'tpl-mq-1'),
          score: 15,
          stem: 'By the time we arrived at the station, the train ____ already left.',
          options: [
            { key: 'A', text: 'has' },
            { key: 'B', text: 'had' },
            { key: 'C', text: 'was' },
            { key: 'D', text: 'would' },
          ],
          correctKeys: ['B'],
          tagsText: '过去完成时',
          explanation: 'By the time + 过去时从句，主句表示“过去的过去”，用过去完成时 had left。',
        },
        {
          ...createEmptyItem('single_choice', 'tpl-mq-2'),
          score: 15,
          stem: 'She suggested ____ an English corner every Friday afternoon.',
          options: [
            { key: 'A', text: 'hold' },
            { key: 'B', text: 'to hold' },
            { key: 'C', text: 'holding' },
            { key: 'D', text: 'held' },
          ],
          correctKeys: ['C'],
          tagsText: '非谓语动词',
          explanation: 'suggest doing sth. 后接动名词作宾语。',
        },
        {
          ...createEmptyItem('true_false', 'tpl-mq-3'),
          score: 10,
          stem: 'In formal English emails, "Dear Professor Li," is a more appropriate greeting than "Hey Li,".',
          correctKeys: ['T'],
          tagsText: '应用文格式',
          explanation: '正式邮件称呼师长应使用 Dear Professor/Mr./Ms. + 姓氏。',
        },
        {
          ...createEmptyItem('short_answer', 'tpl-mq-4'),
          score: 20,
          stem: 'Why is keeping a daily study log helpful for college students? Answer in 1–2 English sentences.',
          reference: 'Keeping a daily study log helps students track their progress and notice weak areas in time.',
          keyPointsText: 'track progress\nidentify weak areas',
          tagsText: '英文简答',
          explanation: '围绕记录进度与发现薄弱环节两个要点作答即可。',
        },
        {
          ...createEmptyItem('writing', 'tpl-mq-5'),
          score: 40,
          genre: '通知 / 邮件',
          prompt: '请以学生会名义写一则不少于 60 词的英文通知，邀请同学们参加本周五下午的英语口语角活动。',
          requirementsText: '说明活动时间与地点\n介绍至少两项活动内容\n表达欢迎参加',
          minWords: 60,
          sample:
            'Notice\n\nAll students are warmly invited to our English Corner at 3:00 p.m. this Friday in the Student Center. We will hold short group discussions on campus life and play a fun vocabulary game. It is a great chance to practice speaking English and make new friends. We look forward to seeing you there!\n\nStudent Union',
          tagsText: '应用文写作, 通知',
          explanation: '包含标题、时间地点、活动内容与落款即可拿齐要点分。',
        },
      ],
    }),
  },
]

function toSchemaItem(raw: BuilderItem, number: number, errors: string[]): Item | null {
  const prefix = `第 ${number} 题（${BUILDER_KIND_META[raw.kind].label}）`
  const score = Number(raw.score)
  if (!Number.isFinite(score) || score <= 0) {
    errors.push(`${prefix}分值必须大于 0`)
    return null
  }
  const knowledgeTags = splitList(raw.tagsText)
  const explanation = raw.explanation.trim() || undefined
  const base = {
    number,
    score,
    difficulty: raw.difficulty,
    knowledgeTags,
    ...(explanation ? { explanation } : {}),
    origin: 'teacher' as const,
    status: 'approved' as const,
  }

  if (raw.kind === 'oral_read_aloud' || raw.kind === 'oral_recite') {
    const isRecite = raw.kind === 'oral_recite'
    const ref = (isRecite ? raw.reference : raw.passage || raw.reference).trim()
    if (!ref) {
      errors.push(`${prefix}缺少${isRecite ? '背诵参考原文' : '朗读原文'}`)
      return null
    }
    const prompt = raw.prompt.trim() || (isRecite ? '请脱稿背诵指定英文段落。' : '请清晰朗读以下英文内容。')
    const minDurationSec = Math.max(3, Math.round(raw.minDurationSec || 10))
    const maxDurationSec = Math.max(minDurationSec + 5, Math.round(raw.maxDurationSec || 60))
    return {
      ...base,
      type: 'oral_read',
      content: {
        prompt,
        // 硬约束 1:脱稿背诵模式绝不把原文写进 content.passage,仅存 answer.reference
        ...(isRecite ? {} : { passage: ref }),
        mode: isRecite ? 'recite' : 'read_aloud',
        mediaKind: raw.mediaKind,
        minDurationSec,
        maxDurationSec,
      },
      answer: {
        reference: ref,
        keyPoints: splitLines(raw.keyPointsText),
        rubric: scaleRubric(
          [
            { name: isRecite ? '背诵完整度' : '完整准确', weight: 45, desc: '准确读出/背出原文，无明显漏词或错词' },
            { name: '语音语调', weight: 35, desc: '发音清晰、重音准确、语调自然' },
            { name: '流利与时长', weight: 20, desc: '节奏连贯、停顿合理且达到建议时长' },
          ],
          score,
        ),
      },
    }
  }

  if (raw.kind === 'speech') {
    const topic = raw.topic.trim()
    const prompt = raw.prompt.trim()
    if (!topic) {
      errors.push(`${prefix}缺少演讲题目`)
      return null
    }
    const minDurationSec = Math.max(10, Math.round(raw.minDurationSec || 30))
    const maxDurationSec = Math.max(minDurationSec + 10, Math.round(raw.maxDurationSec || 120))
    return {
      ...base,
      type: 'speech',
      content: {
        topic,
        prompt: prompt || `请围绕 "${topic}" 完成一段英文主题演讲。`,
        requirements: splitLines(raw.requirementsText),
        mediaKind: raw.mediaKind,
        prepSeconds: Math.max(0, Math.round(raw.prepSeconds || 0)),
        minDurationSec,
        maxDurationSec,
      },
      answer: {
        sample: raw.sample.trim() || `Hello everyone. Today I would like to share my thoughts on ${topic}. Thank you for listening.`,
        keyPoints: splitLines(raw.keyPointsText),
        rubric: scaleRubric(
          [
            { name: '内容切题', weight: 35, desc: '紧扣主题、要点完整、举例具体' },
            { name: '语言表达', weight: 30, desc: '用词恰当、语法准确、衔接自然' },
            { name: '语音流利', weight: 20, desc: '发音清晰、语速适中、表达自信' },
            { name: '结构与时长', weight: 15, desc: '有开场与结尾致谢且满足建议时长' },
          ],
          score,
        ),
      },
    }
  }

  if (raw.kind === 'single_choice' || raw.kind === 'multi_choice' || raw.kind === 'true_false') {
    const stem = raw.stem.trim()
    if (!stem) {
      errors.push(`${prefix}缺少题干`)
      return null
    }
    const options =
      raw.kind === 'true_false'
        ? [
            { key: 'T', text: 'True' },
            { key: 'F', text: 'False' },
          ]
        : raw.options.map((o) => ({ key: o.key.trim().toUpperCase(), text: o.text.trim() })).filter((o) => o.key && o.text)
    if (options.length < 2) {
      errors.push(`${prefix}至少需要 2 个非空选项`)
      return null
    }
    const validKeys = new Set(options.map((o) => o.key))
    const correct = raw.correctKeys.map((k) => k.trim().toUpperCase()).filter((k) => validKeys.has(k))
    if (correct.length === 0) {
      errors.push(`${prefix}请至少勾选一个正确答案`)
      return null
    }
    if (raw.kind !== 'multi_choice' && correct.length > 1) {
      errors.push(`${prefix}只能有一个正确答案`)
      return null
    }
    return {
      ...base,
      type: raw.kind,
      content: { stem, options },
      answer: { correct },
    }
  }

  if (raw.kind === 'short_answer') {
    const question = raw.stem.trim()
    const reference = raw.reference.trim()
    if (!question) {
      errors.push(`${prefix}缺少问题题干`)
      return null
    }
    if (!reference) {
      errors.push(`${prefix}缺少参考答案`)
      return null
    }
    return {
      ...base,
      type: 'short_answer',
      content: { question },
      answer: {
        reference,
        keyPoints: splitLines(raw.keyPointsText),
        rubric: '语义正确且涵盖核心要点得满分，表达有小错酌情扣分。',
      },
    }
  }

  // writing
  const prompt = raw.prompt.trim()
  if (!prompt) {
    errors.push(`${prefix}缺少写作题目要求`)
    return null
  }
  return {
    ...base,
    type: 'writing',
    content: {
      genre: raw.genre.trim() || '应用文',
      prompt,
      requirements: splitLines(raw.requirementsText),
      minWords: Math.max(20, Math.round(raw.minWords || 60)),
    },
    answer: {
      sample: raw.sample.trim() || '（教师暂未填写范文，按评分细则评阅）',
      rubric: scaleRubric(
        [
          { name: '内容要点', weight: 40, desc: '覆盖全部写作要求、切题充实' },
          { name: '语言表达', weight: 40, desc: '语法准确、用词得体、句式通顺' },
          { name: '结构与字数', weight: 20, desc: '格式规范、衔接清晰且达到字数要求' },
        ],
        score,
      ),
    },
  }
}

/** 把教师可视化表单草稿组装为严格过 paperSchema 校验的 Paper 对象。 */
export function buildPaperFromDraft(draft: BuilderPaperDraft): { ok: true; paper: Paper } | { ok: false; errors: string[] } {
  const errors: string[] = []
  const id = draft.id.trim().toLowerCase()
  const title = draft.title.trim()
  if (!id || !/^[a-z0-9][a-z0-9-]{1,60}$/.test(id)) {
    errors.push('试卷编号只能包含小写字母、数字和连字符（例如 oral-unit-2-2026）')
  }
  if (!title) errors.push('请填写试卷 / 作业包名称')
  if (!Number.isInteger(draft.year) || draft.year < 2000 || draft.year > 2100) errors.push('年份不正确')
  if (!Number.isInteger(draft.durationMinutes) || draft.durationMinutes < 1 || draft.durationMinutes > 360) {
    errors.push('建议时长需在 1–360 分钟之间')
  }
  if (draft.items.length === 0) errors.push('请至少添加 1 道题目')

  const builtItems: Array<{ item: Item; kind: BuilderItemKind }> = []
  draft.items.forEach((raw, idx) => {
    const it = toSchemaItem(raw, idx + 1, errors)
    if (it) builtItems.push({ item: it, kind: raw.kind })
  })

  if (errors.length > 0) return { ok: false, errors }

  // 连续同题型自动归为一个大题
  const sectionBuckets: Array<{ type: Item['type']; kind: BuilderItemKind; items: Item[] }> = []
  for (const entry of builtItems) {
    const last = sectionBuckets[sectionBuckets.length - 1]
    if (last && last.type === entry.item.type) {
      last.items.push(entry.item)
    } else {
      sectionBuckets.push({ type: entry.item.type, kind: entry.kind, items: [entry.item] })
    }
  }

  const sections: Section[] = sectionBuckets.map((b, idx) => {
    const cn = CN_NUM[idx] ?? String(idx + 1)
    const sectionTotal = b.items.reduce((s, it) => s + it.score, 0)
    const firstScore = b.items[0]!.score
    const titleLabel =
      b.type === 'oral_read'
        ? '口语朗读与背诵'
        : b.type === 'speech'
          ? '英文主题演讲'
          : BUILDER_KIND_META[b.kind].groupTitle
    return {
      order: idx + 1,
      code: `${b.type}_${idx + 1}`,
      title: `${cn}、${titleLabel}`,
      instructions: `共 ${b.items.length} 题，合计 ${sectionTotal} 分。`,
      itemType: b.type,
      scorePerItem: firstScore,
      groups: [
        {
          order: 1,
          kind: 'standalone',
          items: b.items,
        },
      ],
    }
  })

  const totalScore = builtItems.reduce((s, x) => s + x.item.score, 0)
  const rawPaper: Paper = {
    schemaVersion: 1,
    id,
    title,
    year: draft.year,
    region: draft.region.trim() || '校本',
    source: '教师在线新建作业包',
    totalScore,
    durationMinutes: draft.durationMinutes,
    status: draft.status,
    sections,
  }

  const parsed = paperSchema.safeParse(rawPaper)
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
    }
  }
  return { ok: true, paper: parsed.data }
}
