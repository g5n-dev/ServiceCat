import type { Generate } from '../models.ts'
import type { PreviewPlan } from '../conversation.ts'
import { previewPlan, slotTracker } from './previewHistory.ts'
import type { Session, State } from '../shared.ts'
import type { VoiceEstimate } from '../workspaceContracts.ts'
import { effectivePolicy, planTurn } from './intent.ts'
import { bindIntentModel, probeInput, probeIntent, voiceLabels, type Category } from './intentProbe.ts'
import { detectInjection } from './promptSafety.ts'
import { fragmentQuestion, parseSpeech } from './refusal.ts'
import { turnContext } from './turnResume.ts'

type Preview = {
  plan?: PreviewPlan
  fields?: Record<string, string>
  estimate?: VoiceEstimate
  accepts: (type: Category) => boolean
}
const clarify = (): Preview => ({ estimate: { labels: ['需要澄清'], source: 'rules' }, accepts: () => false })

// Observe the same rules and active conversation as the planner. No
// runtime.partial, intent journal, prefetch, credential or executor here.
function inspect(state: State, session: Session, text: string, proposal?: Category): Preview | undefined {
  if (
    !text.trim() ||
    text.length > 250 ||
    session.status !== 'active' ||
    session.phone?.phase === 'confirming' ||
    session.phone?.phase === 'ringing' ||
    !effectivePolicy(state, session.agentId, session.brief).allowPredict ||
    detectInjection(text) ||
    parseSpeech(text, state.interruption, state.rules).act !== 'normal'
  )
    return
  const agent = state.agents.find((a) => a.id === session.agentId && a.enabled)
  if (!agent) return
  const context = turnContext(session)
  if (fragmentQuestion(session.channel, context.fragment, text, state.rules)) return clarify()

  const plans = planTurn(state, agent.id, text, context.planning)
  const allowed = (type: string): type is Category =>
    Object.hasOwn(voiceLabels, type) &&
    state.rules.some(
      (r) =>
        r.type === type &&
        r.enabled &&
        agent.capabilityIds.includes(r.capabilityId) &&
        state.capabilities.some((c) => c.id === r.capabilityId && c.enabled),
    )
  const plan = plans[0]
  const fallback =
    plans.length === 1 &&
    plan.intent.type === 'unknown' &&
    plan.intent.status === 'unknown' &&
    !plan.calls.length &&
    !plan.reply &&
    !plan.handoff &&
    !plan.model &&
    !agent.flowId &&
    !agent.topic?.enabled &&
    !session.brief
  let visible = 0
  const labels = new Set<string>()
  const missing = new Set<string>()
  for (const { intent } of plans) {
    if (intent.disambiguation || (intent.status === 'missing' && !intent.missingSlot)) return clarify()
    if ((intent.status !== 'matched' && intent.status !== 'missing') || !allowed(intent.type)) continue
    visible++
    labels.add(intent.inquiryFor ? '查询进度' : voiceLabels[intent.type])
    if (intent.missingSlot) missing.add(intent.missingSlot === 'orderId' ? '订单号' : '地址')
  }
  const accepts = (type: Category) =>
    plans.length === 1 &&
    allowed(type) &&
    (fallback || (labels.size === 1 && !plan.intent.inquiryFor && plan.intent.type === type))
  const supported = proposal && accepts(proposal)
  if (!labels.size)
    return { accepts, estimate: supported ? { labels: [voiceLabels[proposal]], source: 'model' } : undefined }
  return {
    accepts,
    // Never assign the fields of a compound utterance to its first intent.
    plan: visible === plans.length ? previewPlan(plans) : undefined,
    fields: plans.length === 1 ? plan.intent.entities : undefined,
    estimate: {
      labels: [...labels],
      ...(missing.size && { missing: [...missing] }),
      source: supported ? 'both' : 'rules',
    },
  }
}

export function estimateIntent(state: State, session: Session, text: string): VoiceEstimate | undefined {
  return evaluate(state, session, text)?.estimate
}

function evaluate(state: State, session: Session, text: string, hint?: Category) {
  try {
    return inspect(state, session, text, hint)
  } catch {
    // The optional observer must never take a turn away from the formal planner.
    return undefined
  }
}

type Options = {
  state: State
  session: Session
  generate?: Generate
  onEstimate: (
    text: string,
    estimate?: VoiceEstimate,
    versions?: Record<string, number>,
    plan?: PreviewPlan,
  ) => void
}

const sameWords = (a: string, b: string) => a === b || a + '。' === b || b + '。' === a

// One observer per utterance. The caller supplies a budgeted, metered
// generator only for explicitly opted-in sessions. Never await it at VAD end.
export function voiceIntentPreview({ state, session, generate, onEstimate }: Options) {
  const model = generate && bindIntentModel(state, session)
  const versions = slotTracker()
  let draft = ''
  let proposed: { type: Category; text: string } | undefined
  let timer: NodeJS.Timeout | undefined
  let pending: AbortController | undefined
  let requested = false
  let ended = false
  let closed = false

  function cancel() {
    clearTimeout(timer)
    timer = undefined
    pending?.abort()
    pending = undefined
  }
  function revise(text: string) {
    if (text === draft) return
    // ASR may add a full stop at the endpoint. A different digit, a
    // question mark or even a previously seen revision loses all hints.
    if (!sameWords(draft, text)) {
      cancel()
      proposed = undefined
    }
    draft = text
  }
  function estimate() {
    const hint =
      proposed &&
      model?.current() &&
      sameWords(proposed.text, draft) &&
      probeInput(draft)?.type === proposed.type
        ? proposed.type
        : undefined
    return evaluate(state, session, draft, hint)
  }
  async function predict() {
    timer = undefined
    if (closed || ended || requested || !generate || !model?.current()) return
    const text = draft
    const input = probeInput(text)
    if (!input || !inspect(state, session, draft)?.accepts(input.type)) return
    pending = new AbortController()
    const signal = AbortSignal.any([pending.signal, AbortSignal.timeout(1600)])
    requested = true
    const candidate = await probeIntent(input, model.id, generate, signal)
    if (!candidate || closed || ended || signal.aborted || !model.current()) return
    proposed = { type: candidate, text }
    const result = estimate()
    if (result?.estimate && result.estimate.source !== 'rules')
      onEstimate(draft, result.estimate, versions(result.fields), result.plan)
  }
  function close() {
    closed = true
    cancel()
    proposed = undefined
    draft = ''
  }
  return {
    partial(text: string) {
      if (closed) return
      const value = text.length <= 250 ? text.trim() : ''
      if (value === draft) return
      revise(value)
      const result = estimate()
      onEstimate(draft, result?.estimate, versions(result?.fields), result?.plan)
      if (!closed && !ended && !requested && draft && model && !timer) {
        timer = setTimeout(() => void predict().catch(() => {}), 250).unref()
      }
    },
    endpoint() {
      ended = true
      cancel()
    },
    final(text: string) {
      if (closed) return
      try {
        revise(text.trim())
        return estimate()?.estimate
      } finally {
        close()
      }
    },
    close,
  }
}
