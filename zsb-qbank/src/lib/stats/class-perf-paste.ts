// 课堂表现分(雨课堂 / 超星 / Excel)零依赖粘贴与 CSV/TSV 解析器(Stage 5,纯函数):
// 借鉴 Hi-Homework 课堂表现分合并工作流:教师可直接从雨课堂 / 教务表复制「姓名 + 分数」
// 或上传导出的 CSV/TSV,自动识别表头与列位置、按姓名匹配班级花名册、输出未匹配清单,
// 供班级学期成绩册按自定义权重实时合算百分制总评并一键导出含课堂表现列的 Excel CSV。

export interface ParsedClassPerfRow {
  name: string
  score: number
  line: number
}

export interface ParseClassPerfResult {
  rows: ParsedClassPerfRow[]
  skipped: Array<{ line: number; text: string }>
}

export interface ClassPerfMatchResult {
  scoresByUserId: Record<string, number>
  matched: number
  totalStudents: number
  unmatched: Array<{ name: string; score: number }>
  duplicates: string[]
}

const SCORE_RE = /^-?\d+(?:\.\d+)?\s*[分%]?$/
const PURE_ID_RE = /^[0-9#\-_./]+$/
const NAME_HEADER_RE = /^(?:姓名|学生姓名|学生|名字|name|student(?:\s*name)?)$/i
const SCORE_HEADER_RE = /(?:总分|总成绩|课堂|表现|平时|得分|分数|成绩|score|grade|total|points)/i
const ANY_HEADER_RE = /^(?:序号|学号|姓名|学生|名字|班级|专业|分数|成绩|总分|总成绩|课堂|表现|平时|签到|id|no\.?|name|student|class|score|grade|total|points)/i

const round1 = (x: number) => Math.round(x * 10) / 10

function parseDelimitedLine(line: string, delim: string): string[] {
  const out: string[] = []
  let cur = ''
  let inQuotes = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"'
        i++
      } else if (ch === '"') {
        inQuotes = false
      } else {
        cur += ch
      }
    } else if (ch === '"') {
      inQuotes = true
    } else if (ch === delim) {
      out.push(cur.trim())
      cur = ''
    } else {
      cur += ch
    }
  }
  out.push(cur.trim())
  return out
}

function splitColumns(line: string): string[] {
  if (line.includes('\t')) return line.split('\t').map((s) => s.trim().replace(/^"|"$/g, ''))
  if (line.includes(',')) return parseDelimitedLine(line, ',')
  if (line.includes('，')) return line.split('，').map((s) => s.trim())
  if (line.includes(';')) return parseDelimitedLine(line, ';')
  if (line.includes('；')) return line.split('；').map((s) => s.trim())
  return line.trim().split(/\s+/)
}

function parseScoreCell(raw: string): number | null {
  const s = raw.trim()
  if (!SCORE_RE.test(s)) return null
  const n = Number(s.replace(/[分%\s]+$/g, ''))
  if (!Number.isFinite(n)) return null
  return round1(Math.min(100, Math.max(0, n)))
}

function looksLikeHeader(cols: string[]): boolean {
  if (cols.length < 2) return false
  const hasAnyScore = cols.slice(1).some((c) => parseScoreCell(c) !== null)
  if (hasAnyScore) return false
  return cols.some((c) => ANY_HEADER_RE.test(c.trim()) || NAME_HEADER_RE.test(c.trim()) || SCORE_HEADER_RE.test(c.trim()))
}

/** 解析粘贴或上传的课堂表现文本(CSV / TSV / 中文逗号 / 空格分隔),自动跳过表头。 */
export function parseClassPerfText(raw: string): ParseClassPerfResult {
  const clean = raw.replace(/^\uFEFF/, '')
  const lines = clean.split(/\r?\n/)
  const rows: ParsedClassPerfRow[] = []
  const skipped: Array<{ line: number; text: string }> = []

  let nameColIdx: number | null = null
  let scoreColIdx: number | null = null
  let seenData = false

  for (let i = 0; i < lines.length; i++) {
    const text = lines[i]!.trim()
    if (!text) continue
    const cols = splitColumns(text)

    if (!seenData && looksLikeHeader(cols)) {
      const nIdx = cols.findIndex((c) => NAME_HEADER_RE.test(c.trim()))
      if (nIdx >= 0) nameColIdx = nIdx
      let sIdx = -1
      for (let c = cols.length - 1; c >= 0; c--) {
        if (SCORE_HEADER_RE.test(cols[c]!.trim())) {
          sIdx = c
          break
        }
      }
      if (sIdx >= 0) scoreColIdx = sIdx
      continue
    }

    seenData = true
    if (cols.length < 2) {
      skipped.push({ line: i + 1, text })
      continue
    }

    // 1. 定位分数列:优先用表头识别列,否则取从右往左第一个合法数字列
    let sIdx = scoreColIdx !== null && scoreColIdx < cols.length ? scoreColIdx : -1
    let score = sIdx >= 0 ? parseScoreCell(cols[sIdx]!) : null
    if (score === null) {
      for (let c = cols.length - 1; c >= 1; c--) {
        const parsed = parseScoreCell(cols[c]!)
        if (parsed !== null) {
          sIdx = c
          score = parsed
          break
        }
      }
    }

    // 2. 定位姓名列:优先用表头识别列,否则取分数列左侧第一个非纯数字/学号列
    let nIdx = nameColIdx !== null && nameColIdx < cols.length && nameColIdx !== sIdx ? nameColIdx : -1
    if (nIdx < 0 && sIdx > 0) {
      for (let c = 0; c < sIdx; c++) {
        const cell = cols[c]!.trim()
        if (cell && !PURE_ID_RE.test(cell)) {
          nIdx = c
          break
        }
      }
      if (nIdx < 0) nIdx = 0
    }

    const name = nIdx >= 0 ? cols[nIdx]!.trim() : ''
    if (!name || score === null) {
      skipped.push({ line: i + 1, text })
      continue
    }

    rows.push({ name, score, line: i + 1 })
  }

  return { rows, skipped }
}

function normName(s: string): string {
  return s.trim().replace(/\s+/g, ' ').toLowerCase()
}

/** 按学生姓名(忽略首尾空格与英文大小写)匹配到班级花名册;同人重复行取最后一条并提示。 */
export function matchClassPerfToRoster(
  rows: ParsedClassPerfRow[],
  students: Array<{ userId: string; name: string }>,
): ClassPerfMatchResult {
  const rosterByNorm = new Map<string, { userId: string; name: string }>()
  for (const st of students) {
    const key = normName(st.name)
    if (key && !rosterByNorm.has(key)) rosterByNorm.set(key, st)
  }

  const scoresByUserId: Record<string, number> = {}
  const unmatched: Array<{ name: string; score: number }> = []
  const dupSet = new Set<string>()

  for (const r of rows) {
    const hit = rosterByNorm.get(normName(r.name))
    if (!hit) {
      unmatched.push({ name: r.name, score: r.score })
      continue
    }
    if (hit.userId in scoresByUserId) dupSet.add(hit.name)
    scoresByUserId[hit.userId] = r.score
  }

  return {
    scoresByUserId,
    matched: Object.keys(scoresByUserId).length,
    totalStudents: students.length,
    unmatched,
    duplicates: [...dupSet],
  }
}
