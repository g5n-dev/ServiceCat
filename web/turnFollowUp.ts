import type { EventRecord, Task } from '../shared.ts'
import { interruptedTurn, manualSynthesis, type Turn } from '../turns.ts'
import { settled } from '../turnSignals.ts'

// A replay can succeed after autoplay failed. Keep both observations, even
// when the browser delivers a start late or two answers share a trace.
const playbackLabels = {
  playing: '浏览器已开始播放',
  ended: '浏览器报告播完',
  interrupted: '浏览器播放被打断',
  failed: '浏览器播放失败',
} as const
export function playbackLabel(phase: unknown) {
  return typeof phase === 'string' && Object.hasOwn(playbackLabels, phase)
    ? playbackLabels[phase as keyof typeof playbackLabels]
    : '无记录'
}
export function browserReceipts(turn: Turn, part: 'lead' | 'reply' = 'reply') {
  const answers = new Set(
    turn.responses.filter((m) => m.role === 'assistant' && m.turnId === turn.input.id).map((m) => m.id),
  )
  const attempts = new Map<
    string,
    { manual: boolean; phase: keyof typeof playbackLabels; event: EventRecord }
  >()
  for (const event of turn.events) {
    const { type, data, sessionId } = event
    if (
      type !== 'voice.playback' ||
      sessionId !== turn.session.id ||
      data.turnId !== turn.input.id ||
      data.part !== (part === 'lead' ? 'lead' : undefined)
    )
      continue
    const { messageId, phase, manual, attemptId } = data
    if (
      typeof messageId !== 'string' ||
      !answers.has(messageId) ||
      typeof manual !== 'boolean' ||
      typeof attemptId !== 'string' ||
      !attemptId ||
      typeof phase !== 'string' ||
      !Object.hasOwn(playbackLabels, phase)
    )
      continue
    const id = JSON.stringify([messageId, manual, attemptId])
    const before = attempts.get(id)
    if (!before || before.phase === 'playing')
      attempts.set(id, { manual, phase: phase as keyof typeof playbackLabels, event })
  }
  return Array.from(attempts.values(), (item) => ({ ...item, label: playbackLabels[item.phase] }))
}

function priority(task: Task) {
  if (task.status === 'uncertain') return 0
  if (task.status === 'verifying' || (task.receipt && !task.receipt.review && !task.reconciliation)) return 1
  if (task.status === 'waiting_approval') return 2
  if (task.status === 'failed' && !task.reconciliation && !task.receipt?.review) return 3
  return 4
}

export function primaryTask(jobs: Task[]) {
  return jobs.reduce<Task | undefined>(
    (best, t) => (!best || priority(t) < priority(best) ? t : best),
    undefined,
  )
}

export const followUpPanel = [
  '调优跟进',
  '按当前筛选统计已定稿的业务轮次，排除继承、附和与控制消息。各项可重叠，重听不改变自动播放结果。',
] as const

export const followUpLabels = [
  '输入待核对',
  '任务待跟进',
  '知识未见引用',
  '播放异常',
  '案例待复测',
  '路由复测通过',
] as const

export function followUp(turn: Turn) {
  const { input, jobs, responses, intents, issue } = turn
  const info = input.caseInfo
  const control =
    input.phoneControl ||
    info?.playbackPause ||
    info?.backchannel ||
    turn.events.some((e) => e.type === 'interaction.backchannel' && e.data.messageId === input.id)
  const eligible = !control && !input.inherited && settled(turn)
  const entry =
    info?.recognition?.decision === 'low' || info?.recognition?.decision === 'conflict'
      ? '转写待确认'
      : info?.safety?.injection || intents.some((i) => i.status === 'blocked')
        ? '已拦截'
        : interruptedTurn(turn)
          ? '生成被打断'
          : intents.some((i) => i.status === 'missing')
            ? '待补充'
            : intents.some((i) => i.status === 'unknown')
              ? '未匹配'
              : undefined
  const job = primaryTask(jobs)
  const tasks = jobs.filter((t) => priority(t) < 4).length
  const searched = jobs.some((j) => j.status === 'completed' && j.capabilityId === 'knowledge.query')
  const cited = responses.some((m) => m.turnId === input.id && !!m.source && !m.interrupted && !m.streaming)
  const receipts = browserReceipts(turn)
  const failure = receipts.find((r) => !r.manual && (r.phase === 'failed' || r.phase === 'interrupted'))
  const device = turn.events.find((e) => e.data.turnId === input.id && e.type === 'sim.interrupted')
  const synthesis = turn.events.find(
    (e) =>
      e.data.turnId === input.id &&
      !manualSynthesis(e) &&
      (e.type === 'tts.failed' || (e.type === 'voice.failed' && !e.data.reason)),
  )
  const audio = failure?.label ?? (device ? '终端播放被打断' : synthesis ? '语音链路失败' : undefined)
  const needs = [
    !!entry,
    !!tasks,
    searched && !cited,
    !!audio,
    !!issue && issue.passed !== true,
    issue?.passed === true,
  ]
  return { eligible, entry, job, tasks, searched, cited, receipts, audio, needs }
}

export function followUpSignals(turns: Turn[]) {
  const eligible: Turn[] = []
  const groups = followUpLabels.map((label) => ({ label, rows: [] as Turn[], value: '', range: '' }))
  for (const turn of turns) {
    const report = followUp(turn)
    if (!report.eligible) continue
    eligible.push(turn)
    report.needs.forEach((hit, i) => {
      if (hit) groups[i].rows.push(turn)
    })
  }
  for (const group of groups) group.value = String(group.rows.length)
  return { groups, eligible }
}
