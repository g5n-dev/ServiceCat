import type {
  EvidenceRow as Row,
  Metric,
  Sample,
  EvidenceRun,
  MetricResult,
  Summary,
  Match,
  RunInfo,
} from './evidence.ts'

export const info = ({ id, run, at, revision, samples }: EvidenceRun): RunInfo => ({
  id,
  run,
  at,
  revision,
  count: samples.length,
  sources: [...new Set(samples.flatMap((s) => s.sources))],
})
export const normalized = (s: string) =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/gu, '')
    .replace(/−/g, '-')
    // Strip punctuation, retaining decimal points and signs in -1.5 or -.5.
    // The plus sign is a Unicode mathematical symbol, not punctuation.
    .replace(/(-?\.\p{Nd}|-\p{Nd})|\p{P}/gu, '$1')
const sequence = (s: string) =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .split(/[,、→>|;]/)
    .map((part) => part.trim())
    .join(',')
function sameLabel(gold: keyof Row, a: Row[keyof Row], b: Row[keyof Row]) {
  if (a === b) return true
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const normalize = gold === 'reference' || gold === 'expectedReply' ? normalized : sequence
  return normalize(a) === normalize(b)
}
type Reading = { value: number; errors?: number; size?: number }
type Measure = Metric & { measure: (s: Sample) => Reading | undefined; gold?: keyof Row }
const builtins: Measure[] = []
const make = (
  key: string,
  layer: string,
  name: string,
  needs: string[],
  unit: string,
  direction: Metric['direction'],
  read: (r: Row, s: Sample) => number | undefined,
  grade: Metric['grade'] = 'observed',
) => {
  const m: Measure = {
    key,
    layer,
    name,
    needs,
    unit,
    direction,
    grade,
    measure: (s) => {
      const value = read(s.data, s)
      return value !== undefined && Number.isFinite(value) ? { value } : undefined
    },
  }
  builtins.push(m)
  return m
}
// Bit-parallel Levenshtein, measured on Unicode code points. The corpus
// rate is sum(edit counts) / sum(reference lengths), not a mean of percentages.
export function edits(ref: string, text: string) {
  if (ref === text) return 0
  // Transcripts often differ in a few words. Strip matching code points
  // before constructing a BigInt per distinct character in the pattern.
  const a = [...ref],
    b = [...text]
  let start = 0,
    endA = a.length,
    endB = b.length
  while (start < endA && a[start] === b[start]) start++
  while (start < endA && start < endB && a[endA - 1] === b[endB - 1]) {
    endA--
    endB--
  }
  const n = endA - start
  if (!n) return endB - start
  if (endB === start) return n
  const masks = new Map<string, bigint>()
  let bit = 1n
  for (let i = start; i < endA; i++) {
    const c = a[i]
    masks.set(c, (masks.get(c) ?? 0n) | bit)
    bit <<= 1n
  }
  const last = bit >> 1n
  let plus = -1n,
    minus = 0n,
    score = n
  for (let i = start; i < endB; i++) {
    const equal = masks.get(b[i]) ?? 0n
    const v = equal | minus
    const h = (((equal & plus) + plus) ^ plus) | equal
    let hp = minus | ~(h | plus),
      hn = plus & h
    if (hp & last) score++
    if (hn & last) score--
    hp = (hp << 1n) | 1n
    hn <<= 1n
    plus = hn | ~(v | hp)
    minus = hp & v
  }
  return score
}
const tagged = (layer: string, name: string, key: keyof Row, gold: keyof Row, metricKey: string = key) => {
  const m = make(
    metricKey,
    layer,
    name,
    [key, gold],
    '%',
    'higher',
    (r) => {
      const a = r[key],
        b = r[gold]
      if (a == null || b == null) return
      return sameLabel(gold, a, b) ? 100 : 0
    },
    'label',
  )
  m.gold = gold
}
const time = (layer: string, name: string, from: keyof Row, to: keyof Row, direct?: keyof Row) => {
  make(
    direct || (from === 'ttsStartMs' ? 'synthesisDelay' : to),
    layer,
    name,
    direct ? [direct, '|', from, to] : [from, to],
    'ms',
    'lower',
    (r) => {
      if (direct && typeof r[direct] === 'number') return r[direct] as number
      const x = r[from],
        y = r[to]
      if (
        typeof x === 'number' &&
        typeof y === 'number' &&
        (y >= x || (to === 'playStartMs' && from === 'userEndMs'))
      )
        return y - x
    },
  )
}
const ratio = (layer: string, name: string, key: keyof Row, dir: Metric['direction']) =>
  make(key, layer, name, [key], '%', dir, (r) =>
    typeof r[key] === 'boolean' ? (r[key] ? 100 : 0) : undefined,
  )
for (const [k, name, unit] of [
  ['durationMs', '录音时长', 'ms'],
  ['rmsDbfs', '平均电平', 'dBFS'],
  ['peakDbfs', '峰值电平', 'dBFS'],
  ['clippingPct', '削波占比', '%'],
  ['silencePct', '静音占比', '%'],
  ['segments', '活动片段数', '段'],
  ['overlapMs', '双轨重叠时长', 'ms'],
] as const)
  make(
    'voice.' + k,
    '声学',
    name,
    [k === 'overlapMs' ? '双轨录音' : '录音'],
    unit,
    k === 'clippingPct' ? 'lower' : 'neutral',
    (_, s) => s.voice?.[k],
    'acoustic',
  )
make(
  'gap',
  '端到端',
  '双轨应答间隔（估算）',
  ['双轨应答片段'],
  'ms',
  'neutral',
  (_, s) => {
    const gaps = s.voice?.gapsMs
    return gaps?.length ? gaps.reduce((a, b) => a + b, 0) / gaps.length : undefined
  },
  'acoustic',
)
time('端到端', '用户停说至实际起播', 'userEndMs', 'playStartMs')
ratio('端到端', '业务成功率', 'success', 'higher')
tagged('IVR', '路径完全匹配率', 'ivrPath', 'expectedIvrPath')
time('IVR', '导航耗时', 'ivrStartMs', 'ivrEndMs')
ratio('IVR', '放弃率', 'ivrAbandoned', 'lower')
ratio('IVR', '转人工率', 'transferred', 'neutral')
time('语音识别', 'ASR 耗时', 'userEndMs', 'asrFinalMs', 'asrLatencyMs')
tagged('语音识别', '整句匹配率', 'transcript', 'reference')
const cer = make(
  'cer',
  '语音识别',
  '字错误率 CER',
  ['transcript', 'reference'],
  '%',
  'lower',
  () => undefined,
  'label',
)
cer.gold = 'reference'
cer.measure = ({ data: r }) => {
  if (!r.reference || r.transcript === undefined) return
  const ref = normalized(r.reference),
    size = [...ref].length
  if (!size) return
  const errors = edits(ref, normalized(r.transcript))
  return { value: (100 * errors) / size, errors, size }
}
time('意图识别', '识别完成至意图判定', 'asrFinalMs', 'intentMs')
tagged('意图识别', '意图序列匹配率', 'intent', 'expectedIntent')
const first = make(
  'primary',
  '意图识别',
  '首意图准确率',
  ['intent', 'expectedIntent'],
  '%',
  'higher',
  (r) =>
    r.intent && r.expectedIntent
      ? sequence(r.intent).split(',')[0] === sequence(r.expectedIntent).split(',')[0]
        ? 100
        : 0
      : undefined,
  'label',
)
first.gold = 'expectedIntent'
ratio('打断', '实际打断率', 'interrupted', 'neutral')
tagged('打断', '打断判定准确率', 'interrupted', 'expectedInterrupt', 'interruptAccuracy')
tagged('打断', '打断类型匹配率', 'interruptType', 'expectedInterruptType')
time('打断', '插话至停播', 'bargeInMs', 'stopMs', 'interruptLatencyMs')
for (const [expected, name] of [
  [true, '漏打断率'],
  [false, '误打断率'],
] as const) {
  const m = make(
    expected ? 'miss' : 'falseAlarm',
    '打断',
    name,
    ['interrupted', 'expectedInterrupt'],
    '%',
    'lower',
    (r) =>
      r.expectedInterrupt === expected && r.interrupted != null
        ? r.interrupted !== expected
          ? 100
          : 0
        : undefined,
    'label',
  )
  m.gold = 'expectedInterrupt'
}
tagged('执行', '工具序列匹配率', 'tool', 'expectedTool')
ratio('执行', '任务成功率', 'taskSuccess', 'higher')
make('modelLatencyMs', '生成', '模型调用耗时', ['modelLatencyMs'], 'ms', 'lower', (r) => r.modelLatencyMs)
ratio('生成', '模型调用成功率', 'modelSuccess', 'higher')
make('inputTokens', '生成', '平均输入 Token', ['inputTokens'], 'Token', 'neutral', (r) => r.inputTokens)
make('outputTokens', '生成', '平均输出 Token', ['outputTokens'], 'Token', 'neutral', (r) => r.outputTokens)
time('生成', '意图判定至模型首字', 'intentMs', 'firstTokenMs')
make('responseMs', '生成', '回复生成耗时', ['responseMs'], 'ms', 'lower', (r) => r.responseMs)
tagged('回复质检', '回复文本匹配率', 'reply', 'expectedReply')
time('合成与播放', '开始合成至起播', 'ttsStartMs', 'playStartMs')
time('合成与播放', '播放时长', 'playStartMs', 'playEndMs')

make('asrChars', '语音识别', '转写字数', ['transcript'], '字', 'neutral', (r) =>
  r.transcript == null ? undefined : [...normalized(r.transcript)].length,
)
make('intentCount', '意图识别', '每轮意图数', ['intent'], '个', 'neutral', (r) =>
  r.intent ? sequence(r.intent).split(',').length : undefined,
)
make('ivrDepth', 'IVR', '导航层数', ['ivrPath'], '层', 'neutral', (r) =>
  r.ivrPath ? sequence(r.ivrPath).split(',').length : undefined,
)
make('toolCount', '执行', '每轮工具数', ['tool'], '个', 'neutral', (r) =>
  r.tool ? sequence(r.tool).split(',').length : undefined,
)
make('replyChars', '回复质检', '回复字数', ['reply'], '字', 'neutral', (r) =>
  r.reply == null ? undefined : [...normalized(r.reply)].length,
)
time('语音活动', '用户发声时长', 'userStartMs', 'userEndMs')
function summarize(data: Reading[], unit: string): Summary {
  const n = data.length
  if (!n) return { n }
  const value = data[0].size
    ? (100 * data.reduce((s, a) => s + a.errors!, 0)) / data.reduce((s, a) => s + a.size!, 0)
    : data.reduce((s, a) => s + a.value, 0) / n
  const p95 =
    unit === 'ms' ? data.map((a) => a.value).sort((x, y) => x - y)[Math.ceil(n * 0.95) - 1] : undefined
  return { n, value, p95 }
}
export function measures(a: EvidenceRun, b?: EvidenceRun): Measure[] {
  const custom = [...a.custom, ...(b?.custom ?? [])]
  const defs = new Map<string, Measure>()
  for (const m of custom) {
    const key = 'custom.' + m.key
    if (defs.has(key)) continue
    const incompatible = custom.some(
      (x) => x.key === m.key && (x.unit !== m.unit || x.layer !== m.layer || x.direction !== m.direction),
    )
    if (incompatible) throw new Error('同名自定义指标的层级、单位或方向不一致 · ' + m.key)
    defs.set(key, {
      ...m,
      key,
      grade: 'observed',
      name: m.key,
      needs: [m.key],
      measure: (s) => {
        const value = s.data.custom?.[m.key]
        return typeof value === 'number' ? { value } : undefined
      },
    })
  }
  return [...builtins, ...defs.values()]
}
export function measureRuns(a: EvidenceRun, b?: EvidenceRun, matches: Match[] = []): MetricResult[] {
  const indexed = (t?: EvidenceRun) => new Map(t?.samples.map((s) => [s.id, s]))
  const baseline = indexed(a),
    candidate = indexed(b)
  return measures(a, b).map(({ measure, gold, ...metric }) => {
    const values = (run?: EvidenceRun) => new Map(run?.samples.map((s) => [s.id, measure(s)]))
    const x = values(a),
      y = values(b)
    const summarizeAll = (vals: typeof x) =>
      summarize(
        [...vals.values()].flatMap((v) => (v ? [v] : [])),
        metric.unit,
      )
    const l: Reading[] = [],
      r: Reading[] = []
    let conflicts = 0
    for (const pair of matches) {
      const u = baseline.get(pair.a)!,
        v = candidate.get(pair.b)!
      if (
        gold &&
        u.data[gold] != null &&
        v.data[gold] != null &&
        !sameLabel(gold, u.data[gold], v.data[gold])
      ) {
        conflicts++
        continue
      }
      const xv = x.get(pair.a),
        yv = y.get(pair.b)
      if (xv && yv) {
        l.push(xv)
        r.push(yv)
      }
    }
    return {
      ...metric,
      a: summarizeAll(x),
      b: summarizeAll(y),
      pairedA: summarize(l, metric.unit),
      pairedB: summarize(r, metric.unit),
      conflicts,
    }
  })
}
