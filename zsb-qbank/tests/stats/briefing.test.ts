import { describe, it, expect } from 'vitest'
import { computeAssignmentStats, statsToCsvRows, type StatItem, type StatResponse, type StatStudent } from '@/lib/stats/assignment-stats'
import { briefingToMarkdown, buildClassBriefing } from '@/lib/stats/briefing'

const items: StatItem[] = [
  { id: 'i1', number: 1, type: 'single_choice', score: 10, sectionId: 's1', sectionTitle: '一、语音单选', knowledgeTags: ['词重音'] },
  { id: 'i2', number: 2, type: 'oral_read', score: 20, sectionId: 's2', sectionTitle: '二、口语朗读', knowledgeTags: ['英文朗读', '意群停顿'] },
  { id: 'i3', number: 3, type: 'speech', score: 40, sectionId: 's3', sectionTitle: '三、主题演讲', knowledgeTags: ['英文演讲'] },
]

const students: StatStudent[] = [
  { userId: 'u1', name: '张一', attemptId: 'a1', status: 'graded', totalScore: 60 },
  { userId: 'u2', name: '李二', attemptId: 'a2', status: 'submitted', totalScore: 30 },
  { userId: 'u3', name: '王三', attemptId: 'a3', status: 'submitted', totalScore: 26 },
  { userId: 'u4', name: '赵四', attemptId: null, status: 'not_started', totalScore: null },
]

const responses: StatResponse[] = [
  { attemptId: 'a1', itemId: 'i1', score: 10, verdict: 'correct', answerText: 'B' },
  {
    attemptId: 'a1',
    itemId: 'i2',
    score: 18,
    verdict: 'graded',
    answerText: '音频 · 00:25',
    oral: { wordAccuracy: 0.92, wpm: 130, missingWords: ['historical', 'historical'] },
  },
  {
    attemptId: 'a1',
    itemId: 'i3',
    score: 32,
    verdict: 'graded',
    answerText: '视频 · 00:50',
    oral: { wpm: 118 },
  },
  { attemptId: 'a2', itemId: 'i1', score: 0, verdict: 'wrong', answerText: 'A' },
  {
    attemptId: 'a2',
    itemId: 'i2',
    score: 12,
    verdict: 'graded',
    answerText: '音频 · 00:20',
    oral: { wordAccuracy: 0.72, wpm: 100, missingWords: ['historical', 'landmark'] },
  },
  {
    attemptId: 'a2',
    itemId: 'i3',
    score: 18,
    verdict: 'graded',
    answerText: '视频 · 00:35',
    oral: { wpm: 94 },
  },
  { attemptId: 'a3', itemId: 'i1', score: 10, verdict: 'correct', answerText: 'B' },
  {
    attemptId: 'a3',
    itemId: 'i2',
    score: 16,
    verdict: 'graded',
    answerText: '音频 · 00:22',
    oral: { wordAccuracy: 0.82, wpm: 115, missingWords: ['landmark'] },
  },
  { attemptId: 'a3', itemId: 'i3', score: null, verdict: 'pending', answerText: '视频 · 00:40' },
]

describe('口语班级学情聚合与课堂讲评摘要(Stage 3)', () => {
  const stats = computeAssignmentStats(items, students, responses)

  it('聚合口语平均词匹配率、平均语速与按人去重的高频漏读词,并同步写入 CSV', () => {
    const oral = stats.items[1]!
    expect(oral.avgWordAccuracy).toBe(0.82)
    expect(oral.avgWpm).toBe(115)
    // 张一同一词出现两次只按 1 人计 → historical=2, landmark=2
    expect(oral.topMissedWords).toEqual([
      { word: 'historical', count: 2 },
      { word: 'landmark', count: 2 },
    ])
    const speech = stats.items[2]!
    expect(speech.avgWordAccuracy).toBeNull()
    expect(speech.avgWpm).toBe(106)

    const csv = statsToCsvRows(stats, { title: 'Unit 1 口语', className: '2026 级 1 班' })
    const oralRow = csv.find((r) => r[0] === 2 && r[2] === 'oral_read')!
    expect(oralRow.join(',')).toContain('漏读 historical（2）')
  })

  it('buildClassBriefing 正确提炼重点讲评题、薄弱知识点、口语诊断与关注名单', () => {
    const b = buildClassBriefing(stats, { title: 'Unit 1 口语训练', className: '2026 级 1 班', paperTitle: '大学英语口语与演讲（Unit 1）' })
    expect(b.meta).toMatchObject({ submitted: 3, totalStudents: 4, pendingStudents: 1, fullScore: 70 })
    // 得分率:第 3 题 (25/40=0.625) < 第 1 题 (2/3=0.667) < 第 2 题 (15.33/20=0.767)
    expect(b.focusItems.map((it) => it.number)).toEqual([3, 1, 2])
    expect(b.weakTags[0]).toMatchObject({ tag: '英文演讲', itemCount: 1 })
    expect(b.oralSummary).toMatchObject({
      oralItems: 2,
      avgWordAccuracy: 0.82,
      avgWpm: 111,
      topMissedWords: [
        { word: 'historical', count: 2 },
        { word: 'landmark', count: 2 },
      ],
    })
    expect(b.attention.notSubmitted).toEqual(['赵四'])
    expect(b.attention.pendingReview).toEqual(['王三'])
    expect(b.attention.lowScore).toEqual([{ name: '李二', score: 30, rate: 0.429 }])
  })

  it('briefingToMarkdown 输出包含全部四大板块与高频漏读词', () => {
    const b = buildClassBriefing(stats, { title: 'Unit 1 口语训练', className: '2026 级 1 班', paperTitle: '大学英语口语与演讲（Unit 1）' })
    const md = briefingToMarkdown(b)
    expect(md).toContain('# Unit 1 口语训练 · 课堂讲评摘要')
    expect(md).toContain('## 一、重点讲评题')
    expect(md).toContain('## 二、薄弱知识点')
    expect(md).toContain('## 三、口语 / 演讲班级表现')
    expect(md).toContain('historical（2）')
    expect(md).toContain('## 四、重点关注名单')
    expect(md).toContain('赵四')
    expect(md).toContain('李二（30 分）')
  })
})
