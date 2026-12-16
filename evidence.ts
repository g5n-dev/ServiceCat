// v1. Missing evidence stays absent. Time points are milliseconds on one clock per sample.
export type EvidenceRow = {
  sampleId?: string
  sessionId?: string
  turnId?: string
  traceId?: string
  audioId?: string
  ontologyTags?: string
  userText?: string
  reference?: string
  transcript?: string
  intent?: string
  expectedIntent?: string
  reply?: string
  expectedReply?: string
  interrupted?: boolean
  expectedInterrupt?: boolean
  success?: boolean
  userStartMs?: number
  userEndMs?: number
  asrFinalMs?: number
  intentMs?: number
  modelCallId?: string
  modelName?: string
  modelLatencyMs?: number
  modelSuccess?: boolean
  inputTokens?: number
  outputTokens?: number
  firstTokenMs?: number
  ttsStartMs?: number
  playStartMs?: number
  playEndMs?: number
  bargeInMs?: number
  stopMs?: number
  responseMs?: number
  asrLatencyMs?: number
  interruptLatencyMs?: number
  event?: string
  timestamp?: number
  ivrPath?: string
  expectedIvrPath?: string
  ivrStartMs?: number
  ivrEndMs?: number
  ivrAbandoned?: boolean
  transferred?: boolean
  interruptType?: string
  expectedInterruptType?: string
  tool?: string
  expectedTool?: string
  taskSuccess?: boolean
  custom?: Record<string, number>
}
export type Field = Exclude<keyof EvidenceRow, 'custom'>
export const fields: Record<Field, string> = {
  sampleId: '样本 ID',
  sessionId: '会话 ID',
  turnId: '轮次 ID',
  traceId: '链路 ID',
  audioId: '录音 ID',
  ontologyTags: '本体标签',
  userText: '用户原话',
  reference: '人工转写',
  transcript: 'ASR 识别文本',
  intent: '意图序列',
  expectedIntent: '预期意图',
  reply: '实际回复',
  expectedReply: '预期回复',
  interrupted: '是否打断',
  expectedInterrupt: '预期打断',
  success: '业务是否成功',
  userStartMs: '用户起音',
  userEndMs: '用户结束说话',
  asrFinalMs: '识别完成',
  intentMs: '意图识别完成',
  modelCallId: '模型调用 ID',
  modelName: '模型名称',
  modelLatencyMs: '模型调用耗时',
  modelSuccess: '模型调用成功',
  inputTokens: '输入 Token',
  outputTokens: '输出 Token',
  firstTokenMs: '模型首字',
  ttsStartMs: '开始合成',
  playStartMs: '实际起播',
  playEndMs: '播放结束',
  bargeInMs: '插话起音',
  stopMs: '实际停播',
  responseMs: '回复生成耗时',
  asrLatencyMs: 'ASR 耗时',
  interruptLatencyMs: '打断耗时',
  event: '事件名',
  timestamp: '事件时间',
  ivrPath: 'IVR 路径',
  expectedIvrPath: '预期 IVR 路径',
  ivrStartMs: '进入 IVR',
  ivrEndMs: '离开 IVR',
  ivrAbandoned: 'IVR 放弃',
  transferred: '转人工',
  interruptType: '打断类型',
  expectedInterruptType: '预期打断类型',
  tool: '执行能力',
  expectedTool: '预期能力',
  taskSuccess: '任务是否成功',
}
export const fieldGroups: Record<string, Field[]> = {
  关联标识: ['sampleId', 'sessionId', 'turnId', 'traceId', 'audioId', 'ontologyTags'],
  事件: ['event', 'timestamp'],
  IVR: ['ivrPath', 'expectedIvrPath', 'ivrStartMs', 'ivrEndMs', 'ivrAbandoned', 'transferred'],
  语音识别: ['userStartMs', 'userEndMs', 'reference', 'transcript', 'asrFinalMs', 'asrLatencyMs'],
  意图识别: ['intent', 'expectedIntent', 'intentMs'],
  打断: [
    'interrupted',
    'expectedInterrupt',
    'interruptType',
    'expectedInterruptType',
    'bargeInMs',
    'stopMs',
    'interruptLatencyMs',
  ],
  模型调用: ['modelCallId', 'modelName', 'modelLatencyMs', 'modelSuccess', 'inputTokens', 'outputTokens'],
  回复与播放: [
    'userText',
    'reply',
    'expectedReply',
    'firstTokenMs',
    'responseMs',
    'ttsStartMs',
    'playStartMs',
    'playEndMs',
  ],
  任务与结果: ['tool', 'expectedTool', 'taskSuccess', 'success'],
}
export type CustomMetric = {
  key: string
  column: string
  layer: string
  unit: string
  direction: 'higher' | 'lower' | 'neutral'
}
export type EvidenceProfile = {
  format: 'auto' | 'csv' | 'tsv' | 'json' | 'jsonl'
  delimiter?: string
  path?: string
  mapping?: Partial<Record<Field, string>>
  unit?: 'ms' | 's'
  events?: Record<string, Field>
  custom?: CustomMetric[]
}
export type SavedProfile = { id: string; name: string; profile: EvidenceProfile }
export type EvidenceInput = {
  previewRevision?: string
  run: string
  content?: string
  profile?: EvidenceProfile
  audio?: {
    data: string
    channels: 'mixed' | 'user-left' | 'user-right'
    sampleId: string
    audioId?: string
    sessionId?: string
    turnId?: string
    traceId?: string
  }
}
export type SuggestedField = { field: Field; column: string; reason: string }
export type EvaluationPlan = {
  samples: number
  metrics: (Pick<Metric, 'key' | 'layer' | 'name' | 'grade'> & { n: number })[]
  missing: { layer: string; field: Field; n: number }[]
}
export type EvidencePreview = {
  plan?: EvaluationPlan
  previewRevision?: string
  reviewImpact?: { samples: number; labels: number; overrides: number }
  columnTypes?: Record<string, string>
  columns: string[]
  mapping: Partial<Record<Field, string>>
  ignored: string[]
  format: string
  rows: EvidenceRow[]
  total: number
  added: number
  updated: number
  unchanged: number
  errors: string[]
  layers: string[]
  suggestions?: SuggestedField[]
}
export type Acoustic = {
  durationMs: number
  rmsDbfs: number
  peakDbfs: number
  clippingPct: number
  silencePct: number
  segments: number
  channels: 'mixed' | 'user-left' | 'user-right'
  gapsMs?: number[]
  overlapMs?: number
}
export type Sample = {
  id: string
  data: EvidenceRow
  sources: string[]
  voice?: Acoustic
  fileHash?: string
  local?: string
}
export type EvidenceRun = {
  id: string
  run: string
  revision: string
  at: number
  samples: Sample[]
  custom: Omit<CustomMetric, 'column'>[]
}
export type RunInfo = Omit<EvidenceRun, 'samples' | 'custom'> & { count: number; sources: string[] }
export type Match = { a: string; b: string; reason: string }
export type MappingAdvice = Match & { similarity: number; ai?: string }
export type EvidenceIndex = {
  runs: RunInfo[]
  profiles: SavedProfile[]
  enabled?: boolean
  used: number
  url?: string
  limit: number
}
export type Metric = {
  key: string
  name: string
  layer: string
  unit: string
  direction: CustomMetric['direction']
  needs: string[]
  grade: 'acoustic' | 'observed' | 'label'
}
export type Summary = { n: number; value?: number; p95?: number }
export type MetricResult = Metric & {
  a: Summary
  b: Summary
  pairedA: Summary
  pairedB: Summary
  conflicts: number
}
export type EvidenceReport = {
  run: RunInfo
  other?: RunInfo
  metrics: MetricResult[]
  matches: Match[]
  advice: MappingAdvice[]
  a: Sample[]
  b: Sample[]
}

// UI and gateway use identical selection and masking for the consent preview.
export function unpaired(report: EvidenceReport, side: 'a' | 'b') {
  const used = new Set(report.matches.map((m) => m[side]))
  return report[side].filter((s) => !used.has(s.id))
}
export function snippetText({ data: r }: Sample) {
  return r.reference || r.transcript || r.userText || r.reply || ''
}
export function scannable(report: EvidenceReport, side: 'a' | 'b') {
  return unpaired(report, side).filter((s) => snippetText(s) || s.data.intent)
}
export function snippets(samples: Sample[]) {
  const mask = (text: string) =>
    text.replace(/[\w.+-]+@[\w.-]+|(?:sk-|Bearer\s+)\S+|\d{4,}/gi, '***').slice(0, 90)
  return samples.map((s, index) => ({ index, text: mask(snippetText(s)), intent: mask(s.data.intent || '') }))
}
