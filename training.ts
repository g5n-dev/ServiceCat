// A human label and the training format derived from it are different contracts.
export type DialogueStep = { role: 'user' | 'assistant' | 'operator' | 'system'; text: string }
export const trajectoryIssues = [
  'intent',
  'context',
  'knowledge',
  'tool',
  'resolution',
  'tone',
  'compliance',
  'other',
] as const
const outcomes = ['resolved', 'partial', 'unresolved', 'unknown'] as const
export type TrajectoryIssue = (typeof trajectoryIssues)[number]
export type TrajectoryMark = {
  turn: number
  verdict: 'pass' | 'issue' | 'unsure'
  key?: boolean
  issue?: TrajectoryIssue
  correction?: string
  note?: string
}
export type TrajectoryLabel = {
  kind: 'trajectory'
  steps: DialogueStep[]
  score: number
  endMessageId?: string
  marks?: TrajectoryMark[]
  outcome?: (typeof outcomes)[number]
}
export type TrainingLabel =
  | { kind: 'sft'; response: string }
  | { kind: 'pointwise'; response: string; score: number }
  | { kind: 'pairwise'; a: string; b: string; choice: 'a' | 'b' | 'tie' | 'neither' }
  | { kind: 'listwise'; responses: string[] }
  | { kind: 'dimensions'; response: string; dimensions: { name: string; score: number }[] }
  | TrajectoryLabel
  | { kind: 'ppo'; policy: string; rolloutId: string; response: string; reward: number }
  | { kind: 'grpo'; policy: string; rolloutId: string; responses: { response: string; reward: number }[] }
export type TrainingKind = TrainingLabel['kind']
export type TrainingSource = { sessionId: string; messageId: string }
export type TrainingScope = 'manual' | 'live' | 'demo' | 'sandbox'
export type TrainingTask = {
  goal: string
  expectedTools: string[]
  expectedState: string
  observedState: string
}
export type TaskVerdict = 'pass' | 'fail' | 'unknown'
export type TaskEvidence = {
  turns: {
    messageId: string
    ordinal: number
    tvoiceMs: number | null
    tools: { id: string; capabilityId: string; status: string }[]
  }[]
  tools: TaskVerdict
  state: TaskVerdict
  verdict: TaskVerdict
}
export type TrainingInput = {
  tts?: TtsLabel
  source?: TrainingSource
  task?: TrainingTask
  prompt: string
  label: TrainingLabel
  note: string
}
export type TrainingMeta = {
  id: string
  revision: number
  reviewer: string
  author: string
  updatedAt: number
  kind: TrainingKind
  preview: string
  scope: TrainingScope
  source?: TrainingSource
}
export type TrainingRecord = TrainingInput & TrainingMeta & { readonly taskEvidence?: TaskEvidence }
export type TrainingBoard = { rows: TrainingMeta[]; limit: number }
export type TrainingRef = { id: string; revision: number }
export type TrainingFormat =
  | 'sft'
  | 'rm'
  | 'dpo'
  | 'ppo'
  | 'grpo'
  | 'pointwise'
  | 'listwise'
  | 'dimensions'
  | 'trajectory'
  | 'task'
  | 'tts'
  | 'raw'
export type TrainingExport = { jsonl: string; count: number; skipped: number; used: number }

import { z } from 'zod'
import { presetKey, ttsLabelSchema, type TtsLabel } from './trainingTts.ts'
import type { Session } from './conversation.ts'

// A turn starts at a customer message. System events stay in their original
// position for review but never satisfy the requirement for an actual reply.
export function trainingTurns(steps: DialogueStep[]) {
  const turns: { turn: number; prompt: string; replies: DialogueStep[] }[] = []
  for (const step of steps) {
    if (step.role === 'user') turns.push({ turn: turns.length + 1, prompt: step.text, replies: [] })
    else turns.at(-1)?.replies.push(step)
  }
  return turns
}

// Every later answer depends on the preceding conversation. Preserve only
// reviews whose complete context is unchanged, including role and turn order.
export function changeTrajectorySteps(label: TrajectoryLabel, steps: DialogueStep[]): TrajectoryLabel {
  if (
    label.steps.length === steps.length &&
    label.steps.every((s, i) => s.role === steps[i].role && s.text === steps[i].text)
  )
    return label
  const before = trainingTurns(label.steps)
  const after = trainingTurns(steps)
  let prefix = 0
  while (prefix < Math.min(before.length, after.length)) {
    const a = before[prefix],
      b = after[prefix]
    if (
      a.prompt !== b.prompt ||
      a.replies.length !== b.replies.length ||
      a.replies.some((s, i) => s.role !== b.replies[i].role || s.text !== b.replies[i].text)
    )
      break
    prefix++
  }
  const marks = label.marks?.filter((m) => m.turn <= prefix)
  const { outcome: _outcome, marks: _marks, ...origin } = label
  return { ...origin, steps, score: NaN, ...(marks?.length ? { marks } : {}) }
}

export const trainingFormats: TrainingFormat[] = [
  'sft',
  'rm',
  'dpo',
  'ppo',
  'grpo',
  'pointwise',
  'listwise',
  'dimensions',
  'trajectory',
  'task',
  'tts',
  'raw',
]
const text = z.string().trim().min(1).max(12000)
const id = z.string().trim().min(1).max(120)
const score = z.number().int().min(0).max(100)
const reward = z.number().min(-10000).max(10000)
// Used by both the editor and the durable sample identity. No listening
// dimensions means no extra identity fields for historical text-only labels.
export function listeningCondition(tts?: TtsLabel) {
  if (!tts) return []
  const fields = [
    'tts',
    tts.clipId.trim(),
    tts.voice.trim(),
    tts.mix?.scene ?? 'dry',
    String(tts.mix?.gainDb ?? 0),
  ]
  // Preserve the original key for legacy and hand-entered voices.
  if (tts.preset) fields.push(presetKey(tts.preset))
  return fields
}
export const normalizeAnswer = (x: string) => x.normalize('NFKC').replace(/\s+/gu, ' ').trim()
export function isOriginalReply(replies: DialogueStep[], text: string) {
  const answers = replies.filter((r) => r.role !== 'system').map((r) => r.text)
  const candidate = normalizeAnswer(text)
  return [...answers, answers.join(' ')].some((answer) => normalizeAnswer(answer) === candidate)
}
const unique = (rows: string[]) => new Set(rows.map(normalizeAnswer)).size === rows.length
const generated = { policy: id, rolloutId: id }
const ordered = z.array(text).min(2).max(8).refine(unique, '回答不能重复')
const labelSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('sft'), response: text }),
  z.strictObject({ kind: z.literal('pointwise'), response: text, score }),
  z.strictObject({
    kind: z.literal('pairwise'),
    a: text,
    b: text,
    choice: z.enum(['a', 'b', 'tie', 'neither']),
  }),
  z.strictObject({ kind: z.literal('listwise'), responses: ordered }),
  z.strictObject({
    kind: z.literal('dimensions'),
    response: text,
    dimensions: z
      .array(
        z.strictObject({ name: z.string().trim().min(1).max(40), score: z.number().int().min(1).max(5) }),
      )
      .min(2)
      .max(12)
      .refine(
        (items) => unique(items.map((x) => x.name.normalize('NFKC').toLowerCase().replace(/\s+/gu, ''))),
        '维度名称不能重复',
      ),
  }),
  z.strictObject({
    kind: z.literal('trajectory'),
    endMessageId: id.optional(),
    outcome: z.enum(outcomes).optional(),
    marks: z
      .array(
        z.strictObject({
          turn: z.number().int().min(1).max(30),
          verdict: z.enum(['pass', 'issue', 'unsure']),
          key: z.boolean().optional(),
          issue: z.enum(trajectoryIssues).optional(),
          correction: text.optional(),
          note: z.string().trim().max(500).optional(),
        }),
      )
      .max(30)
      .optional(),
    steps: z
      .array(
        z.strictObject({
          role: z.enum(['user', 'assistant', 'operator', 'system']),
          text,
        }),
      )
      .min(4)
      .max(60),
    score,
  }),
  z.strictObject({ kind: z.literal('ppo'), ...generated, response: text, reward }),
  z.strictObject({
    kind: z.literal('grpo'),
    ...generated,
    responses: z
      .array(z.strictObject({ response: text, reward }))
      .min(2)
      .max(8),
  }),
])
export const trainingInputSchema = z
  .strictObject({
    prompt: text,
    source: z.strictObject({ sessionId: id, messageId: id }).optional(),
    tts: ttsLabelSchema.optional(),
    task: z
      .strictObject({
        goal: z.string().trim().min(1).max(2000),
        expectedTools: z.array(id).max(100),
        expectedState: z.string().trim().min(1).max(2000),
        observedState: z.string().trim().max(2000),
      })
      .optional(),
    label: labelSchema,
    note: z.string().trim().max(1000),
  })
  .superRefine(({ prompt, label, source, task }, ctx) => {
    if (task && !source) ctx.addIssue({ code: 'custom', path: ['task'], message: '任务评测需要原始轮次' })
    const invalid = (message: string) => ctx.addIssue({ code: 'custom', path: ['label'], message })
    if (label.kind === 'pairwise' && !unique([label.a, label.b])) invalid('回答不能重复')
    if (label.kind === 'trajectory') {
      if (label.endMessageId && !source) return invalid('手动轨迹不能指定会话轮次')
      if (label.steps[0]?.role !== 'user' || label.steps[0].text !== prompt)
        return invalid('轨迹必须从当前原话开始')
      const turns = trainingTurns(label.steps)
      if (turns.length < 2 || !turns.at(-1)?.replies.some((s) => s.role !== 'system'))
        return invalid('请至少提供两轮完整对话')
      if (turns.some((t) => !t.replies.some((s) => s.role !== 'system'))) return invalid('每轮都需要客服回复')
      const marked = new Set<number>()
      for (const mark of label.marks ?? []) {
        if (!turns[mark.turn - 1] || marked.has(mark.turn)) return invalid('轮次不存在或有重复判断')
        marked.add(mark.turn)
        if (mark.verdict === 'issue') {
          if (!mark.issue) return invalid('请为需改进的轮次选择问题类别')
          if (mark.correction && isOriginalReply(turns[mark.turn - 1].replies, mark.correction))
            return invalid('建议回复需要与原回复不同')
        } else if (mark.issue || mark.correction) return invalid('仅需改进的轮次可填写问题和建议回复')
      }
    }
  })

// Preserve the actual order at the client, but never attach a late receipt
// from a turn preceding the selected start. Keep attachments and secrets out.
export function trainingSteps(session: Session, messageId: string, endMessageId?: string): DialogueStep[] {
  const first = session.messages.findIndex((m) => m.id === messageId && m.role === 'user')
  if (first < 0) return []
  const steps: DialogueStep[] = []
  const seen = new Set<string>()
  let current = messageId
  for (let i = first; i < session.messages.length; i++) {
    const m = session.messages[i]
    if (m.role === 'user') {
      if (seen.has(current) && current === endMessageId) break
      current = m.id
      seen.add(current)
    } else if (m.turnId && !seen.has(m.turnId)) continue
    // A late response inside the selection cannot be represented faithfully
    // by a flat message sequence. Never count it as the next turn's answer.
    else if (m.turnId && m.turnId !== current && m.role !== 'system') return []
    if (m.role === 'system' && !m.turnId) continue
    if (m.streaming || !m.text.trim() || steps.length >= 60) return []
    steps.push({ role: m.role, text: m.text.trim() })
  }
  return endMessageId && current !== endMessageId ? [] : steps
}

export function relativeRewards(rewards: number[]) {
  if (!rewards.length) return []
  const mean = rewards.reduce((n, v) => n + v, 0) / rewards.length
  const std = Math.sqrt(rewards.reduce((n, v) => n + (v - mean) ** 2, 0) / rewards.length)
  // Preserve equal rewards. Do not invent an ordering or divide by zero.
  return rewards.map((r) => (std < 1e-8 ? 0 : Number(((r - mean) / std).toFixed(8)) || 0))
}

type Row = Record<string, unknown>
export function trainingRows(
  record: TrainingInput & { taskEvidence?: TaskEvidence },
  format: TrainingFormat,
): Row[] {
  const { label: l, prompt } = record
  // Metadata and reviewer notes are deliberately opt-in. Keep wire formats
  // compatible with trainers expecting only the named data columns.
  if (format === 'raw') return [record as Row]
  if (format === 'tts')
    return record.tts ? [{ ...(record.source && { source: record.source }), tts: record.tts }] : []
  if (format === 'task') {
    const { source, task, taskEvidence } = record
    return source && task && taskEvidence ? [{ source, task, taskEvidence }] : []
  }
  if (format === 'dpo' || format === 'rm') {
    if (l.kind === 'pairwise') {
      if (l.choice === 'tie' || l.choice === 'neither') return []
      return [{ prompt, chosen: l[l.choice], rejected: l[l.choice === 'a' ? 'b' : 'a'] }]
    }
    if (l.kind === 'listwise')
      return l.responses.flatMap((chosen, i) =>
        l.responses.slice(i + 1).map((rejected) => ({ prompt, chosen, rejected })),
      )
    return []
  }
  if (l.kind !== format) return []
  switch (l.kind) {
    case 'sft':
      return [{ prompt, response: l.response }]
    case 'pointwise':
      return [{ prompt, response: l.response, score: l.score }]
    case 'listwise':
      return [{ prompt, responses: l.responses }]
    case 'dimensions':
      return [
        {
          prompt,
          response: l.response,
          dimensions: Object.fromEntries(l.dimensions.map((x) => [x.name, x.score])),
        },
      ]
    case 'trajectory':
      return [
        {
          messages: l.steps.map((s) => ({ role: s.role, content: s.text })),
          score: l.score,
          ...(l.outcome && { outcome: l.outcome }),
          ...(l.marks?.length && {
            turn_reviews: l.marks.map(({ note: _note, ...mark }) => mark).sort((a, b) => a.turn - b.turn),
          }),
        },
      ]
    case 'ppo':
      return [{ prompt, response: l.response, reward: l.reward, policy: l.policy, rollout_id: l.rolloutId }]
    case 'grpo': {
      const rewards = l.responses.map((x) => x.reward)
      return [
        {
          prompt,
          responses: l.responses.map((x) => x.response),
          rewards,
          relative_rewards: relativeRewards(rewards),
          policy: l.policy,
          rollout_id: l.rolloutId,
        },
      ]
    }
  }
}
export function trainingExport(records: TrainingRecord[], format: TrainingFormat): TrainingExport {
  const lines: string[] = []
  let used = 0
  for (const record of records) {
    const rows = trainingRows(record, format)
    if (rows.length) used++
    for (const row of rows) lines.push(JSON.stringify(row))
  }
  return {
    jsonl: lines.length ? lines.join('\n') + '\n' : '',
    count: lines.length,
    used,
    skipped: records.length - used,
  }
}
