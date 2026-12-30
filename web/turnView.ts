import { downlink } from '../turnSignals.ts'
import { discardedModel, auxiliaryReceipt } from '../modelEvents.ts'
import { manualSynthesis, type Turn } from '../turns.ts'
import type { Intent, State } from '../shared'
import { navigateHash } from './navigation.ts'
export const unreviewed = (t: Turn) => !t.input.inherited && !t.issue && !t.review
export const duration = (n?: number) => (n === undefined ? '—' : n + ' ms')
export const messageText = (m: Turn['input']) => m.text || m.attachments?.map((a) => a.name).join('、') || '—'
export const phases = ['识别', '意图', '策略', '工具', '模型', '回复', '合成']
export const stage = (type: string): number =>
  type.startsWith('asr.') || type.startsWith('audio.')
    ? 0
    : type.startsWith('intent.') || type.startsWith('planning.')
      ? 1
      : type.startsWith('policy.')
        ? 2
        : /^(execution|capability|task)\./.test(type)
          ? 3
          : type.startsWith('model.')
            ? 4
            : type.startsWith('tts.') || type.startsWith('sim.') || type === 'voice.playback'
              ? 6
              : 5

// Rank is the planned order, independent of task dispatch time. A later edit to the rule priority must
// never reorder historical turns, or imply a priority that wasn't recorded.
export function ordered(t: Turn) {
  return t.intents.every((i) => typeof i.rank === 'number')
    ? t.intents.toSorted((a, b) => a.rank! - b.rank!)
    : t.intents
}

export function intentName(state: State, i: Intent) {
  return state.rules.find((r) => (i.ruleId ? r.id === i.ruleId : r.type === i.type))?.name || i.type
}

export function jump(target: Turn) {
  // Keep the same visit so closing a chain of related turns restores the list.
  navigateHash('quality/' + encodeURIComponent(target.input.id) + '?tab=metrics', true)
}

export function turnTimings(t: Turn) {
  const asr = t.events.find((e) => e.type === 'asr.completed')
  const total = (type: string, field: string) => {
    const events = t.events.filter(
      (e) =>
        e.type === type &&
        !discardedModel(e) &&
        !auxiliaryReceipt(e) &&
        !manualSynthesis(e) &&
        typeof e.data[field] === 'number',
    )
    return events.length ? events.reduce((n, e) => n + Number(e.data[field]), 0) : undefined
  }
  return [
    ['回复耗时', t.latency],
    ['Tvoice', downlink(t)],
    ['规划耗时', t.input.caseInfo?.dispatch?.planMs],
    ['识别耗时', asr?.data.latencyMs],
    ['识别排队', asr?.data.queueMs],
    ['模型首片', t.firstToken],
    ['模型耗时', total('model.completed', 'durationMs')],
    ['合成耗时', total('tts.completed', 'latencyMs')],
    [
      '下行窗口等待',
      t.events.some(
        (e) =>
          typeof e.data.waitMs === 'number' && (e.type === 'sim.delivery' || e.type === 'sim.interrupted'),
      )
        ? (total('sim.delivery', 'waitMs') ?? 0) + (total('sim.interrupted', 'waitMs') ?? 0)
        : undefined,
    ],
    [
      '终端停播',
      t.events.find(
        (e) =>
          (e.type === 'sim.interrupted' || e.type === 'sim.local_stop') && typeof e.data.stopMs === 'number',
      )?.data.stopMs,
    ],
  ] as const
}
