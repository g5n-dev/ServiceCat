import { isDeepStrictEqual } from 'node:util'
import type { Generate, Generation, ModelConfig } from '../models.ts'
import type { Agent, State } from '../shared.ts'
import {
  bridgePhrase,
  cueGroups,
  detectVoiceCues,
  orchestrationIssue,
  type MergeReason,
  type ReflexOutcome,
  type VoicePairTrace,
  type VoiceTone,
} from '../voiceOrchestration.ts'
import { ModelError } from './modelError.ts'

type Messages = Parameters<Generate>[0]['messages']
type Hooks = {
  generate: Generate
  signal: AbortSignal
  startedAt: number
  valid: () => boolean
  record: (trace: VoicePairTrace) => void
  bill: (model: ModelConfig, result: Generation, durationMs: number) => void
  offer: (phrase: string, billPending: () => void) => void
  failed: (error: unknown) => void
}

// Never expand the approved history. The extra model only receives the current,
// already masked user message. A stale snapshot grants no new provider access.
export function prepareVoicePair(state: Pick<State, 'models' | 'agents'>, agent: Agent, messages: Messages) {
  if (!agent.voiceOrchestration) return
  const config = agent.voiceOrchestration
  const current = messages.at(-1)
  if (current?.role !== 'user' || messages[0]?.role !== 'system') return
  const chats = new Map(state.models.filter((m) => m.kind === 'chat').map((m) => [m.id, m]))
  if (orchestrationIssue(agent, chats)) return
  const planner = chats.get(agent.modelId)!
  const fast = chats.get(config.reflexModelId)
  function unchanged() {
    const live = state.agents.find((a) => a.id === agent.id)
    return (
      !!live?.enabled &&
      live.modelId === agent.modelId &&
      isDeepStrictEqual(live.voiceOrchestration, config) &&
      isDeepStrictEqual(live.modelRoute, agent.modelRoute) &&
      state.models.includes(planner) &&
      (!fast || state.models.includes(fast))
    )
  }
  if (!unchanged()) return
  const recent = messages.slice(Math.max(1, messages.length - config.historyLimit - 1))
  const sample = current.content.slice(0, 512)
  const { hits, tone } = detectVoiceCues(sample, config.signals)
  const skip = !hits.length && config.trigger === 'matched'
  const initial: VoicePairTrace = {
    historyLimit: config.historyLimit,
    historyMessages: recent.length - 1,
    signals: hits,
    enabledCount: config.signals.length,
    trigger: config.trigger,
    style: config.style,
    ...(fast && { reflexModel: fast.model }),
    plannerModel: planner.model,
    delayMs: config.delayMs,
    timeoutMs: config.timeoutMs,
    fallback: config.fallback,
    delivery: config.delivery,
    merge: skip ? 'no_signal' : 'waiting',
    ...(skip && { mergeMs: 0 }),
  }

  function start(hooks: Hooks) {
    const { signal, startedAt, record } = hooks
    const elapsed = () => Math.max(0, Math.round(performance.now() - startedAt))
    const controller = new AbortController()
    let trace = initial
    let deadline: NodeJS.Timeout | undefined
    let release: NodeJS.Timeout | undefined
    let settled = skip
    let complete = false
    let receipt: { model: ModelConfig; result: Generation; ms: number } | undefined

    function bill(metered?: Generation) {
      if (!receipt) return
      const { model, result, ms } = receipt
      receipt = undefined
      hooks.bill(model, metered ?? result, ms)
    }

    function stop() {
      settled = true
      clearTimeout(deadline)
      clearTimeout(release)
      // A completed provider call can still be counting local tokens.
      // Keep it alive until the reply closes, never past a cancellation.
      if (!receipt || complete || signal.aborted) controller.abort()
    }
    signal.addEventListener('abort', stop, { once: true })
    function save(patch: Partial<VoicePairTrace>) {
      trace = { ...trace, ...patch }
      record(trace)
    }
    function decision(merge: MergeReason): Partial<VoicePairTrace> {
      const at = elapsed()
      return { merge, mergeMs: at, ...(!trace.outcome && { outcome: 'cancelled', reflexMs: at }) }
    }
    function close(merge: MergeReason) {
      if (settled || signal.aborted) return
      stop()
      save(decision(merge))
    }
    function offer(selected: VoiceTone) {
      if (settled || signal.aborted) return
      try {
        if (!unchanged() || !hooks.valid()) return close('changed')
        close('bridged')
        hooks.offer(bridgePhrase(config.style, selected), bill)
      } catch (error) {
        hooks.failed(error)
      }
    }
    function resolve(outcome: ReflexOutcome, selected?: VoiceTone) {
      if (settled || signal.aborted || trace.outcome) return
      clearTimeout(deadline)
      if (outcome === 'timeout') controller.abort()
      const chosen = selected ?? (config.fallback === 'local' ? tone : undefined)
      save({ outcome, reflexMs: elapsed(), ...(chosen && { tone: chosen }) })
      if (!chosen) return close('skipped')
      // A zero delay never waits for a slow classifier or for the planner.
      const wait = Math.ceil(startedAt + config.delayMs - performance.now())
      if (wait > 0) release = setTimeout(() => offer(chosen), wait)
      else offer(chosen)
    }
    async function classify(model: ModelConfig) {
      const labels = Object.keys(cueGroups).join(', ')
      function received(result?: Generation) {
        if (!result || settled || signal.aborted || trace.outcome) return
        receipt = { model, result, ms: elapsed() }
        if (performance.now() - startedAt >= config.timeoutMs) return resolve('timeout')
        const label = result.text.trim().toLowerCase()
        if (!result.toolCalls?.length && Object.hasOwn(cueGroups, label))
          resolve('classified', label as VoiceTone)
        else resolve('invalid')
      }
      try {
        const result = await hooks.generate({
          modelId: model.id,
          messages: [
            {
              role: 'system',
              content:
                '只对下面一句话分类。仅返回一个英文标签 ' +
                labels +
                '。empathy 表示需要安抚，urgent 表示催促，clarify 表示需要解释，其余用 listen。',
            },
            { role: 'user', content: sample },
          ],
          outputLimit: 12,
          startedAt,
          signal: controller.signal,
          onToken() {},
          onGenerationEnd: received,
        })
        // Adapters without a transport callback report the result here.
        received(result)
        if (!signal.aborted && !complete) bill(result)
      } catch (error) {
        if (!signal.aborted && !complete) bill()
        resolve(error instanceof ModelError && error.noResponse === 'timeout' ? 'timeout' : 'failed')
      }
    }
    if (!skip && !signal.aborted) {
      if (!unchanged() || !hooks.valid()) close('changed')
      else if (fast) {
        deadline = setTimeout(() => resolve('timeout'), config.timeoutMs)
        void classify(fast)
      } else resolve('local', tone)
    }
    return {
      ready() {
        if (complete || signal.aborted || trace.plannerReadyMs !== undefined) return
        close('planner_first')
        save({ plannerReadyMs: elapsed() })
      },
      finish(failed = false) {
        if (complete || signal.aborted) return
        // Never delay the main response for local accounting. If necessary,
        // commit only provider-reported usage and leave missing counts unknown.
        bill()
        complete = true
        close(failed ? 'planner_failed' : 'planner_first')
        save({ plannerMs: elapsed() })
        signal.removeEventListener('abort', stop)
      },
      // Snapshot inside the interrupt transaction without cancelling a live
      // request until the caller has durably committed the interruption.
      capture() {
        if (!complete && !signal.aborted) {
          if (receipt) hooks.bill(receipt.model, receipt.result, receipt.ms)
          record({ ...trace, ...(!settled && decision('interrupted')), plannerMs: elapsed() })
        }
      },
      dispose() {
        stop()
        controller.abort()
        signal.removeEventListener('abort', stop)
      },
    }
  }
  return { initial, messages: [messages[0], ...recent], start }
}

// A planner can begin with the exact same acknowledgement. Hold only that
// small prefix across deltas. Never join the raw output of two providers.
export function bridgeFilter(lead: string) {
  let checking = true
  let buffered = ''
  return (delta: string) => {
    if (!checking) return delta
    buffered += delta
    if (buffered.length < lead.length && lead.startsWith(buffered)) return ''
    checking = false
    return buffered.startsWith(lead) ? buffered.slice(lead.length) : buffered
  }
}
