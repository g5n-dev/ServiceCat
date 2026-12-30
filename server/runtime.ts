import { nativeVoice } from '../sim.ts'
import { voiceGuidance } from './voiceGuidance.ts'
import { responseText, digest, content } from './phrases.ts'
import { uncertainRecognition, type RecognitionEvidence } from '../recognition.ts'
import { defaultClarification } from '../clarification.ts'
import { assessTurnRecognition } from './turnRecognition.ts'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { Attachment, Intent, Message, Session } from '../shared.ts'
import { generationFields, type Generate } from '../models.ts'
import { refreshReplies, decideReply } from './turnReply.ts'
import { raceModels, modelRoute } from './modelRace.ts'
import { bridgeFilter, prepareVoicePair } from './voicePair.ts'
import { answerPreferences } from './answerPreference.ts'
import { eligibleForReads, withAgentReads } from './agentReads.ts'
import { runPlanner, stoppedTrace } from './planner.ts'
import { plannerFor } from './plannerGoals.ts'
import { detectInjection } from './turnSafety.ts'
import { protectGeneration } from './turnProtection.ts'
import { inputRisk, turnModelInput } from './turnModelInput.ts'
import { plainVoiceTurn, turnVoice, type VoicePhrase } from './turnVoice.ts'
import { dialogueAct, effectivePolicy, planTurn, type Plan } from './intent.ts'
import { createTasks, type RuntimeContext } from './tasks.ts'
import { deliveryJob, toolAnswer, knowledgeSource } from './taskReply.ts'
import { closeHistory, elapsed } from './turnTrace.ts'
import { allowsPrefetch } from './turnPrefetch.ts'
import { turnHarness } from './turnHarness.ts'
import { registerIntent } from './turnContext.ts'
import type { IntentChange, InterruptCause } from '../conversation.ts'
import { ModelError } from './modelError.ts'
import type { openStore } from './store.ts'
import { staleQuote, replacedQuote } from './feeQuote.ts'
import {
  recordContinuation,
  resolveResume,
  reusePendingWrite,
  turnContext,
  unavailableContinuation,
} from './turnResume.ts'
import {
  classifyInput,
  closeContext,
  contextChange,
  guardClarification,
  restateCondition,
} from './turnPlanning.ts'
import { fragmentQuestion } from './refusal.ts'
import { attemptOperation } from '../receiptHistory.ts'
import { retentionStatus } from './mixedWithdrawal.ts'
import { withdrawalChoices } from './withdrawalChoice.ts'
import { refundRefusal } from './feeAuthorization.ts'
import { isOrderWrite } from './orderWritePolicy.ts'
import { modelOrderReply } from './orderReply.ts'
import { answerDecision, phoneDecision } from './phone.ts'
import { interruptionFor } from '../speech.ts'
import { isWrite } from '../capabilityRules.ts'
import { cardForTask } from '../cards.ts'
import { planResolvedInquiry } from './intent.ts'
import { topicTaskAllowed } from './topic.ts'

export { planPreview } from './intent.ts'

function append(session: Session, role: Message['role'], text: string, extra: Partial<Message> = {}) {
  session.updatedAt = Date.now()
  const msg: Message = { id: randomUUID(), role, text, createdAt: session.updatedAt, ...extra }
  session.messages.push(msg)
  return msg
}

// Older pending turns may predate case metadata. Only mark their original
// user input, even if a short acknowledgement arrived during generation.
function markInterrupted(input: Message | undefined, reason: InterruptCause) {
  if (input?.role !== 'user') return
  const info = (input.caseInfo ??= {})
  info.interrupted = true
  info.orchestration = { reason, at: Date.now() }
  if (info.planning?.status === 'running')
    info.planning = stoppedTrace(info.planning, reason === 'recovered' ? 'recovered' : 'cancelled')
  if (info.voicePair?.merge === 'waiting')
    info.voicePair = {
      ...info.voicePair,
      merge: 'interrupted',
      outcome: info.voicePair.outcome ?? 'cancelled',
    }
}

export function createRuntime(
  ctx: RuntimeContext & {
    generate: Generate
    invalidQuoteTurn?: (messageId: string) => ReadonlySet<string> | undefined
    commitSession?: ReturnType<typeof openStore>['commitSession']
    saveReply?: ReturnType<typeof openStore>['saveReply']
    stream?: (sessionId: string, messageId: string, text: string) => void
  },
) {
  const { state, emit, save } = ctx
  const turns = new Map<string, AbortController>()
  // A new speaker's draft can precede the stop signal for the old reply.
  // This flag is meaningful only while the corresponding runtime is live.
  const incomingDrafts = new WeakSet<Intent>()
  const pendingModels = new WeakMap<AbortController, () => void>()
  const sessions = new Map(state.sessions.map((s) => [s.id, s]))
  const streaming = new Map<string, Message>()
  const preferences = answerPreferences(state.sessions)
  const tasks = createTasks(ctx, sessions)
  const harness = turnHarness(state, tasks)
  let closed = false
  // A failed final reply or interrupted process must not replay the turn.
  // Reconstruct only outcomes tied to the original input and write ledger.
  function withdrawalOutcome(session: Session, turnId: string) {
    if (session.simulation?.sandbox) return ''
    const input = session.messages.findLast((m) => m.id === turnId && m.role === 'user')
    if (!input || input.caseInfo?.humanOnly) return ''
    const results: string[] = []
    const choices =
      input.caseInfo?.retainedWithdrawal || input.caseInfo?.retainedWithdrawals
        ? withdrawalChoices(session)
        : undefined
    const owners = new Map(session.intents.map((i) => [i.id, i]))
    for (const job of tasks.receiptJobs(session)) {
      const op = attemptOperation(job)
      if (
        !op ||
        job.sessionId !== session.id ||
        job.sandbox ||
        job.attempts ||
        job.receipt ||
        job.reconciliation ||
        !job.input.orderId
      )
        continue
      const request = job.withdrawalRequest
      const cancelled =
        job.status === 'cancelled' && request?.messageId === turnId && request.at === input.createdAt
      if (!cancelled && ((job.status !== 'waiting_approval' && job.status !== 'paused') || request)) continue
      const owner = owners.get(job.intentId)
      const attempt = owner?.orderAttempt
      if (
        !attempt ||
        attempt.taskId !== job.id ||
        attempt.operation !== op ||
        attempt.capabilityId !== job.capabilityId ||
        owner.entities.orderId !== job.input.orderId
      )
        continue
      if (!cancelled) {
        // No cancellation was committed. Only report a dispatch veto when
        // the original refusal is proven to be this very customer input.
        if (op === 'order.refund' && /撤回|撤销|撤掉|取消/.test(input.text)) {
          const veto = refundRefusal(state, session, owner)
          if (veto) {
            if (veto.messageId === turnId && veto.at === input.createdAt)
              results.push(
                '订单 ' +
                  job.input.orderId +
                  ' 的退款撤回要求已记录，原申请不会执行，待办尚未取消。请核对业务和完整订单号。',
              )
            continue
          }
        }
        if (choices?.get(job.intentId)?.withdrawalChoiceVersion !== 'retained:' + turnId) continue
      }
      const name = op === 'order.refund' ? '退款' : op === 'order.cancel' ? '取消订单' : '修改地址'
      results.push(
        '订单 ' +
          job.input.orderId +
          ' 的' +
          name +
          '申请' +
          (cancelled
            ? '已撤回，未执行。'
            : '已确认保留，' + retentionStatus(session, owner, tasks.receiptJobs, true)),
      )
    }
    return results.join('\n')
  }

  function getSession(id: string) {
    const cached = sessions.get(id)
    if (cached) return cached
    const current = state.sessions.find((s) => s.id === id)
    if (current) sessions.set(id, current)
    return current
  }
  function active(id: string) {
    const session = getSession(id)
    if (!session || session.status !== 'active' || closed) throw new Error('会话未处于智能体接待状态')
    return session
  }

  function lastDraft(session: Session) {
    const i = session.intents.at(-1)
    return i?.status === 'provisional' ? i : undefined
  }
  function stopDraft(session: Session) {
    const i = lastDraft(session)
    if (i) {
      i.status = 'cancelled'
      if (i.preloads) i.preloads = closeHistory(i.preloads)
      emit('intent.withdrawn', session.id, { revision: i.revision }, undefined, i.id)
    }
  }

  // stopDraft is transactional. Keep the cached read until the store has
  // committed the withdrawal or restored the previous provisional intent.
  function releaseWithdrawn(draft?: Intent) {
    if (draft?.status === 'cancelled') harness.discard(draft)
  }

  function prepareInterrupt(
    session: Session,
    transition?: () => void,
    reason: InterruptCause = transition ? 'transition' : 'request',
    withdrawDraft = false,
  ) {
    const id = session.id
    const closeTurn = !!transition && reason !== 'pause' && !(session.phone && reason === 'end')
    const turnId = session.pendingReply?.turnId
    const current = turns.get(id)
    const draft = streaming.get(id)
    const input = turnId ? session.messages.findLast((m) => m.id === turnId) : undefined
    const matched = turnId
      ? session.intents.filter((i) => i.messageId === turnId && i.status === 'matched')
      : []
    // A live SIM stream commits its input without a pendingReply. Finalize
    // it in the end transaction, before the cancelled reader can settle.
    const liveInputs =
      session.channel === 'sim' && (reason === 'end' || reason === 'recovered')
        ? session.messages.filter(
            (m) => m.role === 'user' && m.caseInfo?.orchestration?.reason === 'realtime_pending',
          )
        : []
    const stage = () => {
      if (current && turnId) {
        pendingModels.get(current)?.()
        const planner = input?.caseInfo?.safety?.planner
        if (planner?.stop === 'running' && input?.caseInfo?.safety)
          input.caseInfo.safety = { ...input.caseInfo.safety, planner: { ...planner, stop: 'cancelled' } }
        markInterrupted(input, reason)
        const snapshot = harness.snapshot(session, turnId)
        if (snapshot && input?.caseInfo) input.caseInfo.dispatch = snapshot
      }
      // A change of speaker only closes the generation. The original intent
      // remains usable for context. Task-owned states must never be rewritten.
      for (const intent of matched) intent.status = closeTurn ? 'cancelled' : 'interrupted'
      if (draft) {
        draft.streaming = false
        draft.interrupted = true
        if (!draft.text) session.messages = session.messages.filter((m) => m !== draft)
      }
      if (current) tasks.flushReceipts(session, draft?.text)
      delete session.pendingReply
      if (withdrawDraft || transition) stopDraft(session)
      if (current || !liveInputs.length)
        emit('runtime.interrupted', id, {
          ...(turnId && { turnId }),
          generation: !!current,
          ...(current && turnId && { reason }),
          backgroundTasks: 'preserved',
        })
      for (const message of liveInputs) {
        markInterrupted(message, reason)
        emit('runtime.interrupted', id, { turnId: message.id, generation: true, incremental: true, reason })
      }
      transition?.()
    }
    const related: object[] = [...matched]
    for (const message of liveInputs) related.push(message.caseInfo!)
    if (input) related.push(input)
    if (input?.caseInfo) related.push(input.caseInfo)
    if (draft) related.push(draft)
    function finish() {
      turns.delete(id)
      streaming.delete(id)
      current?.abort()
    }
    return { stage, related, finish, turnId }
  }

  function commitInput(
    session: Session,
    stage: () => void,
    messageId?: string,
    provisional?: Intent,
    cutting?: ReturnType<typeof prepareInterrupt>,
    batch?: ReturnType<typeof tasks.receiptWithdrawal>,
  ) {
    const write = () => {
      cutting?.stage()
      stage()
    }
    if (ctx.commitSession)
      ctx.commitSession(session, write, messageId, provisional, cutting?.related, batch?.candidates)
    else {
      write()
      save()
    }
    cutting?.finish()
    batch?.finish()
    releaseWithdrawn(provisional)
  }
  function interrupt(
    id: string,
    transition?: () => void,
    reason: InterruptCause = transition ? 'transition' : 'request',
  ) {
    const session = getSession(id)
    if (!session) return
    const provisional = lastDraft(session)
    const cutting = prepareInterrupt(
      session,
      transition,
      reason,
      !provisional || !incomingDrafts.has(provisional),
    )
    commitInput(session, () => {}, cutting.turnId, provisional, cutting)
  }
  function partial(id: string, text: string, recognition?: RecognitionEvidence): Intent | null {
    const session = active(id)
    if (session.phone?.phase === 'ringing') throw Error('请先模拟客户接听')
    // A preview can change before the final. Never grant permission,
    // withdraw permission or prefetch an order from this exchange.
    if (session.phone?.phase === 'confirming') return null
    const speech = interruptionFor(state.interruption, session.phone)
    let cutting: ReturnType<typeof prepareInterrupt> | undefined
    const commit = (stage: () => void, provisional?: Intent) =>
      commitInput(session, stage, undefined, provisional, cutting)
    if (
      !text.trim() ||
      detectInjection(text) ||
      (recognition &&
        uncertainRecognition(
          recognition,
          state.agents.find((a) => a.id === session.agentId)?.clarification?.minConfidence,
        ))
    ) {
      const previous = lastDraft(session)
      if (previous) commit(() => stopDraft(session), previous)
      return null
    }
    if (dialogueAct(text, speech) === 'backchannel') {
      commit(() => {
        emit('asr.partial.received', id, { text })
        emit('interaction.backchannel', id)
      })
      return null
    }
    const policy = effectivePolicy(state, session.agentId, session.brief)
    const allowBargeIn =
      speech.mode !== 'off' || !['voice', 'phone', 'sim', 'avatar'].includes(session.channel)
    if (turns.has(id) && policy.allowInterrupt && allowBargeIn)
      cutting = prepareInterrupt(session, undefined, 'asr_partial')
    const draft = lastDraft(session)
    const context = turnContext(session)
    // A number may still select a receipt or a withdrawal. Don't show
    // ordinary shipping information while that choice is being dictated.
    const question = context.previous?.caseInfo?.orderClarification
    if (
      (question && question.kind !== 'condition' && question.intentIds && /\p{N}/u.test(text)) ||
      fragmentQuestion(session.channel, context.fragment, text, state.rules)
    ) {
      if (draft) commit(() => stopDraft(session), draft)
      return null
    }
    const plans = planTurn(state, session.agentId, text, context.planning)
    const [{ intent, calls }] = plans
    if (draft) {
      intent.id = draft.id
      intent.revision = draft.revision + 1
    }
    const { trace, order, committed } = harness.preview(session, policy, plans, text.trim(), draft)
    if (trace.calls.length) intent.preloads = trace
    intent.status = 'provisional'
    commit(() => {
      emit('asr.partial.received', id, { text })
      if (draft) session.intents.pop()
      session.intents.push(intent)
      emit(
        'intent.hypothesis.updated',
        id,
        {
          type: intent.type,
          revision: intent.revision,
          confidence: intent.confidence,
          entities: intent.entities,
        },
        undefined,
        intent.id,
      )
      if (calls.length && !intent.inquiryFor && allowsPrefetch(state, policy, plans[0])) {
        if (order) {
          intent.preview = order
          emit('intent.preloaded', id, { ...order }, undefined, intent.id)
        }
        emit('planning.prepared', id, { capabilities: calls.map((step) => step.id) }, undefined, intent.id)
      }
    }, draft ?? intent)
    committed()
    if (cutting || (draft && incomingDrafts.has(draft))) incomingDrafts.add(intent)
    return intent
  }
  // This path precedes backchannel classification and any business plan,
  // including when the simulated customer is talking to a human agent.
  function phoneReply(
    session: Session,
    text: string,
    attachments: Attachment[],
    receipt?: Pick<Message, 'id' | 'clientMessageId'>,
  ) {
    const decision = phoneDecision(session, text)
    if (!decision) return false
    if (attachments.length) throw Error('通话确认时请仅发送文字或语音')
    const turnId = receipt?.id ?? randomUUID()
    const cutting = turns.has(session.id) ? prepareInterrupt(session) : undefined
    commitInput(
      session,
      () => {
        stopDraft(session)
        append(session, 'user', text, { ...receipt, id: turnId, turnId, phoneControl: true })
        emit('message.received', session.id, { messageId: turnId, phoneControl: true })
        const answer = answerDecision(session, decision, emit)
        const reply = append(session, 'assistant', answer, { turnId, phoneControl: true })
        emit('response.generated', session.id, { turnId, messageId: reply.id, phoneControl: true })
      },
      turnId,
      lastDraft(session),
      cutting,
    )
    return true
  }

  async function send(
    id: string,
    raw: string,
    attachments: Attachment[] = [],
    receipt?: Pick<Message, 'id' | 'clientMessageId'>,
    voiceRouting?: import('../sim.ts').VoiceDecision,
    voicePhrase?: VoicePhrase,
    recognition?: RecognitionEvidence,
    customerId?: string,
    voiceRead?: import('./turnPrefetch.ts').VoiceRead,
  ) {
    const session = active(id)
    if (phoneReply(session, raw.trim(), attachments, receipt)) return
    const planner = plannerFor(state, session)
    if (session.plannerTest && (!planner || session.messages.length))
      throw Error('规划试跑已结束或配置已变化，请重新试跑。')
    const sandbox = session.simulation?.sandbox
    const liveAgent = state.agents.find((a) => a.id === session.agentId)
    const agent = liveAgent && { ...liveAgent }
    if (!agent?.enabled) throw new Error('会话智能体未启用')
    const text = raw.trim()
    if (!text && !attachments.length) throw new Error('消息不能为空')
    const started = Date.now()
    const speech = interruptionFor(state.interruption, session.phone)
    const injection = inputRisk(text, attachments)
    const clarification = agent.clarification ?? defaultClarification
    const assessment =
      injection || !recognition
        ? undefined
        : assessTurnRecognition(state, session, agent, speech, text, recognition)
    const uncertain = assessment?.decision === 'low' || assessment?.decision === 'conflict'
    const input = classifyInput(
      agent,
      uncertain || injection ? '' : text,
      speech,
      !!attachments.length,
      state.rules,
    )
    const { act, switching, acknowledgement, playbackPause, control } = input
    const policy = effectivePolicy(state, agent.id, session.brief)
    let cutting: ReturnType<typeof prepareInterrupt> | undefined
    if (!acknowledgement && turns.has(id)) {
      if (
        (policy.allowInterrupt && (!session.phone || speech.mode !== 'off')) ||
        act === 'stop' ||
        act === 'correct' ||
        switching
      )
        cutting = prepareInterrupt(
          session,
          undefined,
          switching ? 'topic' : act === 'stop' || act === 'correct' ? act : 'new_input',
        )
      else throw new Error('当前策略不允许打断，请等上一轮完成')
    }
    // Pin the previous input before the receipt for this one joins the journal.
    const context = turnContext(session)
    const phrase = (scene: import('../quality.ts').Scene, reason?: string, service?: string) =>
      responseText(agent, session, scene, reason, service)
    const approvalDetail = (intent: Intent, job: Parameters<typeof toolAnswer>[0]) => {
      if (job.status !== 'waiting_approval') return ''
      const write = tasks.pendingCapabilities(session, intent.id)?.find(isOrderWrite)
      if (!write) return ''
      const follow =
        write !== job.capabilityId && write !== job.orderOperation
          ? '后续步骤“' + (state.capabilities.find((cap) => cap.id === write)?.name ?? write) + '”尚未执行。'
          : ''
      const required = intent.entities.shipping_status
      return (
        follow +
        (required === 'not_shipped'
          ? '仅在订单未发货时执行变更。'
          : required === 'shipped'
            ? '仅在订单已发货时执行变更。'
            : '')
      )
    }
    // Accept the input before creating tasks, withdrawing earlier requests or
    // contacting a model. A failed receipt must leave no runnable work behind.
    const messageId = receipt?.id ?? randomUUID()
    const intentChange: IntentChange = {
      policyVersion: digest([
        policy,
        speech,
        agent.topic,
        agent.clarification,
        ...(agent.assistance ? [agent.assistance] : []),
        ...(agent.voiceOrchestration ? [agent.voiceOrchestration, agent.modelId, agent.modelRoute] : []),
        ...(planner ? [planner] : []),
      ]).slice(0, 12),
    }
    let caseInfo: NonNullable<Message['caseInfo']> = control
      ? playbackPause
        ? { playbackPause: true }
        : { backchannel: true }
      : {
          promptVersion: digest(content(agent)).slice(0, 12),
          policyVersion: intentChange.policyVersion,
        }
    if (injection) caseInfo.safety = { injection }
    if (voiceRouting) caseInfo.voiceRouting = voiceRouting
    if (assessment) caseInfo.recognition = assessment
    const pairedChannel =
      !!agent.voiceOrchestration && ['voice', 'sim', 'phone', 'avatar'].includes(session.channel)
    if (pairedChannel) {
      caseInfo.voiceBypass =
        control || session.status === 'human'
          ? 'control'
          : injection || uncertain
            ? 'safety'
            : nativeVoice(voiceRouting)
              ? 'native'
              : session.fork || session.simulation?.sandbox || session.sandbox
                ? 'sandbox'
                : 'restricted'
    }
    const decide = (): ReturnType<typeof contextChange> =>
      contextChange(
        session,
        context,
        agent,
        text,
        input,
        speech,
        tasks.pendingCapabilities,
        caseInfo,
        tasks.withdrawalStatus,
        tasks.receiptJobs,
      )

    // Dedupe starts at message.received. A process may exit immediately
    // after that COMMIT, before planning a reply. A scoped veto on pending
    // writes must already be durable there. No new work runs in this stage.
    const batch =
      ctx.commitSession &&
      !uncertain &&
      !injection &&
      !control &&
      !input.attached &&
      !switching &&
      /撤|取消|保留|不要退|继续办理|留着|withdraw|revoke|cancel/i.test(text)
        ? tasks.receiptWithdrawal(session)
        : undefined
    let receiptDecision: ReturnType<typeof decide>
    let stopped: Set<string> | undefined
    function resolveChange(): ReturnType<typeof contextChange> {
      return batch ? receiptDecision : decide()
    }
    function retain(change: ReturnType<typeof decide>) {
      if (change && 'retained' in change && change.retained?.length) {
        if (change.retained.length === 1) caseInfo.retainedWithdrawal = change.retained[0]
        else caseInfo.retainedWithdrawals = change.retained
      }
    }
    const accept = () => {
      if (control) stopDraft(session)
      else if (session.awaitingAiTurn) {
        caseInfo.aiResumed = true
        delete session.awaitingAiTurn
      }
      append(session, 'user', text, {
        ...receipt,
        intentChange,
        caseInfo,
        id: messageId,
        turnId: messageId,
        ...(!control && { attachments }),
      })
      if (acknowledgement) {
        emit('interaction.backchannel', id, { text, messageId })
        return
      }
      if (!playbackPause)
        session.pendingReply = { turnId: messageId, startedAt: started, text: phrase('waiting') }
      emit('message.received', id, {
        messageId,
        attachments: attachments.length,
        ...caseInfo,
      })
      if (batch) {
        receiptDecision = decide()
        if (
          receiptDecision &&
          'scoped' in receiptDecision &&
          receiptDecision.scoped &&
          !receiptDecision.all
        ) {
          stopped = batch.stage(receiptDecision.scoped, messageId)
          if (stopped || !receiptDecision.scoped.size) retain(receiptDecision)
        }
        batch.review(
          messageId,
          caseInfo.retainedWithdrawal ? [caseInfo.retainedWithdrawal] : (caseInfo.retainedWithdrawals ?? []),
          receiptDecision &&
            'vetoIntentId' in receiptDecision &&
            typeof receiptDecision.vetoIntentId === 'string'
            ? receiptDecision.vetoIntentId
            : undefined,
        )
      }
    }
    if (ctx.commitSession || control || cutting)
      commitInput(session, accept, messageId, control ? lastDraft(session) : undefined, cutting, batch)
    else accept() // An in-memory turn without a receipt store flushes with its plan.
    if (control) return
    const withdrawals: string[] = []
    const controller = new AbortController()
    const { signal } = controller
    turns.set(id, controller)
    let draft: Message | undefined
    let voice: ReturnType<typeof turnVoice> | undefined
    function interruptedVoice() {
      const saved = voice?.interrupt(session)
      if (saved) {
        emit('runtime.interrupted', id, { turnId: messageId, generation: true, incremental: true })
        return saved
      }
    }
    let plans: Plan[] = []
    let rejected = false
    let memory: ReturnType<typeof preferences.command>
    const provisional = lastDraft(session)
    let billPendingReflex: (() => void) | undefined
    const saveReply = () => {
      try {
        if (!ctx.saveReply) return save()
        const pairing = caseInfo.voicePair
        const planning = caseInfo.planning
        ctx.saveReply(session, messageId, () => {
          // The final input consumed this hypothesis. Leave a newer partial
          // from the next utterance intact if it arrived while we streamed.
          if (provisional && lastDraft(session)?.id === provisional.id) stopDraft(session)
          const interrupted = interruptedVoice()
          // The store restored the durable checkpoint. Keep only the prefix
          // that was authorized for playback, never an uncommitted token tail.
          const prefix = session.messages.findLast(
            (m) => m.turnId === messageId && m.streaming && m.voiceLead,
          )
          if (prefix) {
            prefix.text = prefix.text.slice(0, prefix.voiceLead)
            prefix.streaming = false
            prefix.interrupted = true
          }
          billPendingReflex?.()
          session.messages = session.messages.filter((m) => m.turnId !== messageId || !m.streaming)
          for (const intent of session.intents)
            if (intent.messageId === messageId && intent.status === 'matched') intent.status = 'cancelled'
          delete session.pendingReply
          const outcome = withdrawalOutcome(session, messageId)
          const message =
            interrupted ??
            append(
              session,
              'system',
              outcome
                ? '回复保存失败。已保存的办理结果如下。\n' + outcome
                : '回复保存失败，请联系人工客服核实处理结果。',
              {
                turnId: messageId,
              },
            )
          const failedInput = session.messages.findLast((m) => m.id === messageId)
          if (failedInput) {
            const info = (failedInput.caseInfo ??= {})
            info.orchestration = { reason: 'save_failed', at: Date.now() }
            if (planning && planning.status !== 'bypassed')
              info.planning = stoppedTrace(planning, 'saveFailed')
            if (pairing) {
              const abandoned =
                pairing.merge === 'waiting' ||
                (pairing.merge === 'bridged' && info.voicePair?.merge !== 'bridged')
              info.voicePair = abandoned ? { ...pairing, merge: 'save_failed' } : pairing
            }
          }
          emit('response.failed', id, { messageId: message.id, turnId: messageId })
        })
      } catch (error) {
        rejected = true
        throw error
      } finally {
        // A failed reply can commit an independent withdrawal in recovery.
        releaseWithdrawn(provisional)
      }
    }
    async function plannedReply(restricted: boolean) {
      if (!planner || !agent) return false
      const reply = await runPlanner(ctx, {
        profile: planner,
        agent,
        session,
        text,
        turnId: messageId,
        plans,
        info: caseInfo,
        signal,
        restricted,
        // Retire the consumed ASR draft before a new intent hides it.
        accept: () => {
          if (provisional && lastDraft(session) === provisional) stopDraft(session)
        },
        checkpoint: saveReply,
        async execute(plan, work, dispatched) {
          registerIntent(session, messageId, intentChange, plan, emit)
          const jobs = tasks.create(session, plan, text)
          if (!jobs.length) return
          dispatched(jobs[0].id)
          // Planner reads belong to this turn. An interrupt must not cancel
          // a different turn's approval or an independently running workflow.
          await tasks.wait(jobs, work, () => tasks.revoke(session, false, new Set([plan.intent.id])))
          return jobs[0]
        },
      })
      signal.throwIfAborted()
      if (!reply) return false
      if (pairedChannel) caseInfo.voiceBypass = 'business'
      const message = append(session, 'assistant', reply.text, {
        turnId: messageId,
        model: '规划 Agent',
        ...(reply.job && { source: knowledgeSource(reply.job), card: cardForTask(state, reply.job) }),
      })
      session.latencyMs = caseInfo.latency = Date.now() - started
      emit('response.generated', id, {
        messageId: message.id,
        turnId: messageId,
        durationMs: caseInfo.latency,
      })
      return true
    }
    try {
      const planTime = Date.now()
      const planningStarted = performance.now()
      // Clarify before withdrawal, semantic routing, knowledge lookup or task
      // creation. An uncertain "cancel" must not revoke a prior approval.
      if (uncertain) {
        stopDraft(session)
        caseInfo.dispatch = {
          ...closeHistory(provisional?.preloads),
          planMs: elapsed(planningStarted),
          prepared: 0,
          reused: 0,
          partial: 0,
          direct: 0,
          bound: 0,
        }
        const prompt = assessment.decision === 'low' ? clarification.low : clarification.conflict
        const reply = append(session, 'assistant', prompt, { turnId: messageId })
        session.latencyMs = caseInfo.latency = Date.now() - started
        session.updatedAt = Date.now()
        emit('asr.clarification', id, { turnId: messageId, ...assessment })
        emit('response.generated', id, {
          messageId: reply.id,
          turnId: messageId,
          durationMs: caseInfo.latency,
          scene: 'missing',
        })
        return
      }
      if (customerId && customerId === session.ownerId && !injection && !attachments.length)
        memory = preferences.command(session, agent, text)
      if (injection || memory) {
        stopDraft(session)
        const forgotten = memory?.record.value === 'forget'
        if (memory) {
          session.answerPreference = memory.record
          caseInfo.safety = { memory: forgotten ? 'forgotten' : 'saved' }
        }
        const reply = append(
          session,
          'assistant',
          injection
            ? '我可以帮您处理业务问题，请直接描述您要办理的事项。'
            : forgotten
              ? '已清除您的回复偏好。'
              : '已记住您的回复偏好。随时可以说「忘记我的偏好」。',
          { turnId: messageId },
        )
        session.latencyMs = caseInfo.latency = Date.now() - started
        emit(injection ? 'safety.blocked' : 'memory.updated', id, { turnId: messageId, ...caseInfo.safety })
        emit('response.generated', id, {
          messageId: reply.id,
          turnId: messageId,
          durationMs: caseInfo.latency,
        })
        return
      }
      // A studio run can only use the read-only planner. Never fall through
      // into withdrawal, flow execution, a write or a customer handoff.
      if (session.plannerTest) {
        plans = planTurn(state, agent.id, text, context.planning, ctx.search)
        await plannedReply(!!attachments.length)
        return
      }
      const change = resolveChange()
      const choice = caseInfo.orderClarification
      if (
        choice?.kind === 'withdraw' &&
        !choice.sourceId &&
        choice !== context.previous?.caseInfo?.orderClarification
      )
        caseInfo.orderClarification = { ...choice, sourceId: messageId }
      if (change?.clarification !== undefined) {
        if ('withdrawalNotice' in change && typeof change.withdrawalNotice === 'string')
          tasks.recordWithdrawal(session, change.withdrawalNotice, messageId)
        stopDraft(session)
        const reply = append(session, 'assistant', change.clarification, { turnId: messageId })
        caseInfo.latency = Date.now() - started
        emit('response.generated', id, {
          messageId: reply.id,
          turnId: messageId,
          durationMs: caseInfo.latency,
          scene: 'missing',
        })
        return
      }
      if (change && 'inquiry' in change) {
        plans = planResolvedInquiry(state, context.planning, text, change.inquiry)
        if (context.previous?.caseInfo?.orderClarification?.kind !== 'repeat')
          withdrawals.push('本次未撤回或重新提交申请。')
      } else if (change) {
        const { target, scoped, replacement, all, withdrawalSummary: summary } = change
        if (summary) withdrawals.push(summary)
        if ('readAfterDecision' in change && change.readAfterDecision)
          plans = planResolvedInquiry(state, context.planning, text, change.readAfterDecision)
        if (replacement) plans = planTurn(state, agent.id, text, replacement, ctx.search, undefined, input)
        const withdrawing =
          scoped?.size &&
          (plans.length ||
            scoped.size === 1 ||
            'retained' in change ||
            context.previous?.caseInfo?.orderClarification?.kind === 'withdraw')
            ? session.intents.filter(
                (intent) =>
                  scoped.has(intent.id) &&
                  intent.entities.orderId &&
                  (stopped?.has(intent.id) ||
                    tasks.pendingCapabilities(session, intent.id)?.some(isOrderWrite)),
              )
            : []
        // A failed sibling can leave the aggregate intent in 'failed' even
        // after withdrawing a never-dispatched write. Use dispatch evidence.
        const { reported, inFlight } = stopped
          ? { reported: false, inFlight: false }
          : tasks.revoke(session, all, target, scoped?.size ? messageId : undefined)
        // A failed task commit must leave the sibling review open.
        if (!stopped) retain(change)
        closeContext(session, change, intentChange)
        if (reported) withdrawals.push('已收到端侧执行回执，无法确认是否撤回，请联系人工核实。')
        else if (scoped && inFlight) withdrawals.push('操作已提交，暂时无法确认是否撤回，请联系人工核实。')
        else
          for (const intent of withdrawing) {
            // In a query-then-write chain the first cancelled job may be
            // the lookup. Confirm the mutation itself was never dispatched.
            const cancelled = state.tasks.some(
              (job) =>
                job.sessionId === session.id &&
                job.intentId === intent.id &&
                job.input.orderId === intent.entities.orderId &&
                (job.orderOperation || isOrderWrite(job.capabilityId)) &&
                job.status === 'cancelled' &&
                !job.attempts,
            )
            if (!cancelled) continue
            const name = state.rules.find((r) => r.id === intent.ruleId)?.name ?? '变更'
            withdrawals.push('已撤回尚未执行的请求（订单 ' + intent.entities.orderId + '，' + name + '）。')
          }
        emit('intent.' + (switching ? 'topic_changed' : act === 'stop' ? 'stopped' : 'corrected'), id, {
          text,
        })
        if (
          !switching &&
          (!plans.length || plans.every((p) => p.intent.type === 'unknown' && !p.intent.topic))
        ) {
          stopDraft(session)
          if (provisional?.preloads)
            caseInfo.dispatch = {
              ...provisional.preloads,
              planMs: elapsed(planningStarted),
              prepared: 0,
              reused: 0,
              partial: 0,
              direct: 0,
              bound: 0,
            }
          const confirmation = reported
            ? '已收到端侧执行回执，无法确认是否撤回，请联系人工核实。'
            : scoped?.size === 0
              ? (summary ?? '没有匹配的待处理请求，其他任务保持不变。')
              : scoped && inFlight
                ? '操作已提交，暂时无法确认是否撤回，请联系人工核实。'
                : caseInfo.orderClarification?.kind === 'condition'
                  ? '已撤回尚未执行的请求。' + restateCondition
                  : 'retained' in change && withdrawals.length
                    ? withdrawals.join('\n')
                    : (withdrawals[0] ?? phrase(act === 'stop' ? 'stopped' : 'corrected'))
          const denied = plans[0]?.intent
          const additional =
            denied?.reason === staleQuote && denied.entities.orderId
              ? ' 订单 ' + denied.entities.orderId + '，' + staleQuote
              : ''
          const reply = append(session, 'assistant', confirmation + additional, {
            turnId: messageId,
          })
          caseInfo.latency = Date.now() - started
          emit('response.generated', id, {
            messageId: reply.id,
            durationMs: caseInfo.latency,
            scene: act === 'stop' ? 'stopped' : 'corrected',
          })
          return
        }
      }
      if (!plans.length)
        plans = planTurn(
          state,
          agent.id,
          text,
          context.planning,
          ctx.search,
          attachments.length ? undefined : context.previous?.caseInfo?.continuationChoice,
          input,
        )
      guardClarification(
        session,
        context,
        plans,
        caseInfo,
        text,
        tasks.writeStatus,
        state.rules,
        state,
        ctx.search,
        ctx.invalidQuoteTurn?.(messageId),
      )
      for (const plan of plans) {
        if (!plan.intent.feeQuote) continue
        const prior = replacedQuote(state, session, plan)
        if (prior) {
          tasks.revoke(session, false, new Set([prior]))
          withdrawals.push('原报价对应的待审申请已撤回。')
        }
      }
      if (!attachments.length && act === 'normal' && !change) {
        const resume = resolveResume(session, context, text, plans, tasks.writeStatus)
        const finish = (text: string, extra: Pick<Message, 'card' | 'source'> = {}) => {
          stopDraft(session)
          const reply = append(session, 'assistant', text, { turnId: messageId, ...extra })
          caseInfo.latency = Date.now() - started
          emit('response.generated', id, {
            messageId: reply.id,
            turnId: messageId,
            durationMs: caseInfo.latency,
            ...(caseInfo.continuedFrom && {
              continuedFrom: caseInfo.continuedFrom,
              continuedIntentIds: caseInfo.continuedIntentIds,
            }),
          })
        }
        if (resume.kind === 'closed') return finish(unavailableContinuation)
        if (resume.kind === 'split') return finish('请把要继续的业务和其他问题分开说明。本次未发起新的操作。')
        if (resume.kind === 'clarify') {
          caseInfo.continuationChoice = resume.choice
          return finish('请指定要继续的订单号。确认前不会新建或撤回业务。')
        }
        if (resume.kind === 'reuse') {
          const outcomes = resume.intents.map((intent) => ({
            intent,
            job: tasks.resultFor(session, intent, true),
          }))
          // Mixed model + business turns continue through the model with
          // their retained transcript. No task is cloned onto the new turn.
          if (outcomes.every(({ intent, job }) => job || intent.status === 'missing')) {
            if (
              !outcomes.every(({ intent, job }) =>
                topicTaskAllowed(state, agent, intent, job?.capabilityId ?? ''),
              )
            )
              return finish(phrase('blocked'))
            let card: Message['card'], source: Message['source']
            const replies = outcomes.map(({ intent, job }) => {
              if (!job) return phrase('missing', intent.reason!)
              card = cardForTask(state, job) ?? card
              source = knowledgeSource(job) ?? source
              return tasks.receiptText(job) + approvalDetail(intent, job)
            })
            recordContinuation(caseInfo, resume)
            return finish([...new Set(replies)].join('\n'), { card, source })
          }
          if (resume.intents.some((i) => isWrite(i.type))) return finish(unavailableContinuation)
        }
      }
      reusePendingWrite(
        session,
        plans,
        caseInfo,
        (intent) => {
          const job = tasks.resultFor(session, intent, true)
          return !!job && topicTaskAllowed(state, agent, intent, job.capabilityId)
        },
        tasks.writeStatus,
      )
      if (
        planner &&
        (await plannedReply(
          !!(
            attachments.length ||
            withdrawals.length ||
            change ||
            nativeVoice(voiceRouting) ||
            caseInfo.continuedFrom
          ),
        ))
      )
        return
      const learned = plans[0].intent.reviewSupport
      if (typeof learned === 'number') caseInfo.safety = { learned }
      if (provisional) session.intents.pop()
      if (provisional && !plans[0].reused) {
        const first = plans[0].intent
        for (const { intent } of plans)
          if (intent.parentIntentId === first.id) intent.parentIntentId = provisional.id
        first.id = provisional.id
        first.revision = provisional.revision + 1
      }
      const step = harness.begin(
        session,
        policy,
        plans,
        text,
        provisional,
        planningStarted,
        planTime,
        voiceRead,
      )
      caseInfo.dispatch = step.initial
      emit('planning.ready', id, {
        turnId: messageId,
        planMs: step.initial.planMs,
        prepared: step.initial.prepared,
        candidates: step.candidates,
      })
      const groups = plans.map((plan) => {
        const { intent } = plan
        if (plan.reused) return { plan, jobs: [] }
        // A direct DSL reply has no task to index. Preserve that fact so
        // a later application cannot be mistaken for a missing old job.
        if (
          !plan.calls.length &&
          intent.status === 'matched' &&
          !intent.inquiryFor &&
          intent.entities.orderId &&
          intent.risk === 'high'
        )
          intent.orderAttemptAbsent = true
        registerIntent(session, messageId, intentChange, plan, emit, agent.flowId)
        const { jobs } = step.create(plan)
        const grant =
          intent.inquiryFor && !jobs.length && (plans.length > 1 || plan.waitMs)
            ? tasks.inquiryGrant(session, intent)
            : undefined
        return { plan, jobs, grant }
      })
      const dispatch = step.track(groups, messageId)
      try {
        const pending = dispatch.wait(signal)
        if (pending) await pending
        signal.throwIfAborted()
        caseInfo.dispatch = dispatch.snapshot()
      } finally {
        dispatch.close()
      }
      const wait = Math.max(...plans.map((p) => p.waitMs))
      if (wait) {
        saveReply()
        await delay(wait, null, { signal })
      }
      const model = state.models.find(
        (m) => m.kind === 'chat' && (agent.modelId ? m.id === agent.modelId : m.active),
      )
      const ready = refreshReplies(groups, session, text, !!wait, ctx)
      const mixed = plans.length > 1 || withdrawals.length > 0
      const overrides = new Map<Plan, string>()
      for (const { plan, jobs, grant } of groups) {
        const { intent } = plan
        if (
          intent.inquiryFor &&
          intent.type === 'order.query' &&
          !jobs.length &&
          intent.status === 'matched'
        ) {
          overrides.set(plan, tasks.readInquiry(session, intent, false, grant, plan.inputText))
          intent.status = intent.inquiryResult === 'unavailable' ? 'blocked' : 'completed'
          continue
        }
        if (plan.reused) {
          const job = tasks.resultFor(session, intent, true)
          const name = state.rules.find((r) => r.id === intent.ruleId)?.name ?? '变更'
          const prefix =
            mixed && job?.status === 'waiting_approval'
              ? '订单 ' + intent.entities.orderId + ' · ' + name + ' · '
              : ''
          overrides.set(
            plan,
            job && topicTaskAllowed(state, agent, intent, job.capabilityId)
              ? prefix + tasks.receiptText(job) + approvalDetail(intent, job)
              : unavailableContinuation,
          )
          continue
        }
      }
      const {
        responses,
        card,
        source,
        controlled,
        local,
        decision,
        modelNodes,
        compose,
        handoffs,
        completed,
      } = decideReply(ready, state, agent, session, text, !!(model || sandbox?.model), {
        withdrawals,
        overrides,
        approvalDetail,
      })
      if (
        caseInfo.voiceBypass === 'restricted' &&
        (controlled || plans.length > 1 || plans.some((p) => p.calls.length) || handoffs.length)
      )
        caseInfo.voiceBypass = 'business'
      if (handoffs.length) caseInfo.orchestration = { reason: 'handoff', at: Date.now() }
      for (const id of handoffs) {
        session.status = 'human'
        emit('session.handoff', session.id, {}, undefined, id)
      }
      for (const intent of completed) intent.status = 'completed'
      if (sandbox && decision && !decision.error) {
        // A sandbox never reaches the provider or emits a billable model.completed event.
        const text = sandbox.model?.trim()
        const reply = text ? modelOrderReply(decision.node, text) : '沙盒未配置模拟模型回复。'
        if (!text) caseInfo.orchestration = { reason: 'model_unavailable', at: Date.now() }
        for (const p of modelNodes) {
          if (p.intent.status !== 'matched') continue
          p.intent.status = text ? 'completed' : 'failed'
          if (!text) p.intent.reason = reply
        }
        emit(
          text ? 'model.simulated' : 'model.simulation_failed',
          id,
          { sandbox: true, ...(!text && { error: reply }) },
          undefined,
          decision.node.intent.id,
        )
        draft = append(session, 'assistant', compose(reply), {
          model: '沙盒模拟',
          card,
          source,
          turnId: messageId,
        })
      } else if (!sandbox && decision && !decision.error && model) {
        const prompt = ctx.promptFilter?.()
        const { node } = decision
        const safety = (caseInfo.safety ??= {})
        const currentPreference = (live: typeof agent) =>
          customerId && customerId === session.ownerId ? preferences.prompt(session, live) : undefined
        const preference = currentPreference(agent)
        const { messages, images } = turnModelInput({
          safety,
          preference,
          decision,
          agent,
          session,
          modelNodes,
          text,
          attachments,
          prompt,
          historyText: tasks.historyText,
        })
        const guard = protectGeneration(ctx, agent, decision.input || node.inputText || text, safety)
        let selected = model
        const guarded = node.replyPolicy === 'guard'
        const plain =
          !guarded && !nativeVoice(voiceRouting) && !controlled && !card && !source && !responses.length
        const eligible = (mode: 'standard' | 'pair' = 'standard') => {
          const live = state.agents.find((a) => a.id === session.agentId)
          return (
            plain &&
            !attachments.length &&
            !agent.topic?.enabled &&
            !!live?.enabled &&
            !live.topic?.enabled &&
            policy.approval !== 'all' &&
            effectivePolicy(state, agent.id, session.brief).approval !== 'all' &&
            plainVoiceTurn(session, plans, mode)
          )
        }
        const route =
          agent.modelRoute && eligible()
            ? modelRoute(
                agent,
                state.agents.find((a) => a.id === session.agentId),
                state.models,
              )
            : undefined
        const reads = plain && !attachments.length && eligibleForReads(agent, session, plans, text)
        const cooperate = pairedChannel && !session.fork && !reads && eligible('pair')
        const pair = cooperate ? prepareVoicePair(state, agent, messages) : undefined
        if (pair) {
          delete caseInfo.voiceBypass
          caseInfo.voicePair = pair.initial
        } else if (cooperate) caseInfo.voiceBypass = 'unavailable'
        else if (pairedChannel && reads) caseInfo.voiceBypass = 'reads'
        emit(
          'model.started',
          id,
          { modelId: model.id, model: model.model, ...(route && { candidateCount: route.models.length }) },
          undefined,
          node.intent.id,
        )
        const prefix = controlled ? compose('') : ''
        draft = append(session, 'assistant', prefix, {
          streaming: true,
          model: model.model,
          card,
          source,
          turnId: messageId,
        })
        streaming.set(id, draft)
        saveReply()
        // Keep the initial draft commit outside first-token latency.
        const startedAt = performance.now()
        const background = new AbortController()
        const elapsed = () => Math.round(performance.now() - startedAt)
        // SIM downlink telemetry can replace caseInfo while generation is live.
        const refreshCase = () => {
          if (voice) caseInfo = session.messages.findLast((m) => m.id === messageId)?.caseInfo ?? caseInfo
        }
        if (voicePhrase && session.channel === 'sim' && plain && pair?.initial.delivery !== 'final') {
          const answer = draft
          voice = turnVoice({
            answer,
            turnId: messageId,
            eligible: () => selected.stream && eligible(),
            promptFilter: ctx.promptFilter,
            signal,
            elapsed,
            deliver: voicePhrase,
            failed: (error) => background.abort(error),
            checkpoint(characters, declined) {
              emit(declined ? 'voice.phrase_declined' : 'voice.phrase_ready', id, {
                messageId: answer.id,
                turnId: messageId,
                characters,
              })
              saveReply()
            },
            accepted(stats) {
              refreshCase()
              caseInfo.voicePhrase = stats
              emit('voice.phrase_accepted', id, { messageId: answer.id, turnId: messageId, ...stats })
            },
          })
        }
        let lead = ''
        let filter: ReturnType<typeof bridgeFilter> | undefined
        const work = voice || pair ? AbortSignal.any([signal, background.signal]) : signal
        const collaboration = pair?.start({
          signal: work,
          generate: ctx.generate,
          startedAt,
          valid: () =>
            !!draft?.streaming &&
            !rejected &&
            eligible('pair') &&
            session.pendingReply?.turnId === messageId &&
            (ctx.promptFilter?.().canStream ?? true),
          record(trace) {
            refreshCase()
            const before = caseInfo.voicePair?.merge
            caseInfo.voicePair = trace
            if (before !== trace.merge)
              emit(
                'voice.merged',
                id,
                {
                  turnId: messageId,
                  reason: trace.merge,
                  durationMs: trace.mergeMs,
                  outcome: trace.outcome,
                },
                undefined,
                node.intent.id,
              )
          },
          bill(candidate, result, durationMs) {
            emit(
              'model.completed',
              id,
              {
                turnId: messageId,
                modelId: candidate.id,
                model: candidate.model,
                stage: 'voice_reflex',
                ...generationFields(candidate.provider, result),
                durationMs: result.modelDurationMs ?? durationMs,
              },
              undefined,
              node.intent.id,
            )
          },
          offer(phrase, billPending) {
            billPendingReflex = billPending
            lead = phrase
            filter = bridgeFilter(lead)
            if (!draft || pair.initial.delivery === 'final') return
            if (voice) return voice.token(lead, 'stream')
            if (session.channel === 'sim') return
            // Only this durably saved prefix may be read before the final
            // reply. A token delta alone never authorizes browser TTS.
            draft.text = lead
            draft.voiceLead = lead.length
            saveReply()
          },
          failed: (error) => background.abort(error),
        })
        if (collaboration) pendingModels.set(controller, collaboration.capture)
        try {
          work.throwIfAborted()
          const generate = route
            ? raceModels(route, ctx.generate, {
                voice: voice ? (voicePhrase?.progressive?.windows ?? 'fixed') : undefined,
                onPending: (capture) =>
                  pendingModels.set(controller, () => {
                    collaboration?.capture()
                    capture()
                  }),
                report(decision, winner) {
                  refreshCase()
                  caseInfo.modelDecision = decision
                  if (winner && draft) {
                    selected = winner
                    draft.model = winner.model
                  }
                  emit('model.arbitrated', id, { ...decision, turnId: messageId }, undefined, node.intent.id)
                },
                discarded(candidate, result, durationMs) {
                  emit(
                    'model.completed',
                    id,
                    {
                      modelId: candidate.id,
                      model: candidate.model,
                      routeDisposition: 'discarded',
                      ...generationFields(candidate.provider, result),
                      durationMs: result.modelDurationMs ?? durationMs,
                    },
                    undefined,
                    node.intent.id,
                  )
                },
              })
            : reads
              ? withAgentReads(ctx.generate, {
                  state,
                  session,
                  agent,
                  text,
                  safety,
                  current: (live) =>
                    currentPreference(live) === preference &&
                    state.models.find(
                      (m) => m.kind === 'chat' && (live.modelId ? m.id === live.modelId : m.active),
                    ) === model,
                  search: ctx.search,
                  promptFilter: ctx.promptFilter,
                  async execute(plan, signal) {
                    registerIntent(session, messageId, intentChange, plan, emit)
                    const jobs = tasks.create(session, plan, text)
                    await tasks.wait(jobs, signal)
                    return jobs[0]
                  },
                  bill(result, durationMs) {
                    emit(
                      'model.completed',
                      id,
                      {
                        modelId: model.id,
                        model: model.model,
                        ...generationFields(model.provider, result),
                        durationMs: result.modelDurationMs ?? Math.round(durationMs),
                        stage: 'tool_selection',
                      },
                      undefined,
                      node.intent.id,
                    )
                  },
                })
              : ctx.generate
          const output = await generate({
            modelId: model.id,
            startedAt,
            messages: pair?.messages ?? messages,
            signal: work,
            images,
            onGenerationEnd: collaboration
              ? (result) => {
                  if (result?.text.trim()) collaboration.ready()
                  voice?.dispose()
                }
              : voice?.dispose,
            onToken(token, mode) {
              if (guarded || work.aborted || !draft?.streaming || rejected) return
              if (token.trim()) collaboration?.ready()
              if (
                mode === 'stream' &&
                (collaboration || draft.text.length === prefix.length) &&
                token &&
                caseInfo.firstToken === undefined
              ) {
                caseInfo.firstToken = elapsed()
                emit('model.first_token', id, { durationMs: caseInfo.firstToken }, undefined, node.intent.id)
              }
              token = guard.token(filter ? filter(token) : token)
              if (!token) return
              if (voice) return voice.token(token, mode)
              if (lead && !draft.text) draft.text = lead
              draft.text += token
              if (ctx.stream) ctx.stream(id, draft.id, draft.text)
              else save()
            },
          })
          signal.throwIfAborted()
          background.signal.throwIfAborted()
          if (rejected) throw Error('回复保存失败')
          refreshCase()
          if (output.text.trim()) collaboration?.ready()
          collaboration?.finish(!output.text.trim())
          if (collaboration && !output.text.trim()) throw new ModelError('模型返回为空', 502, 'empty')
          const answer = lead && output.text.startsWith(lead) ? output.text.slice(lead.length) : output.text
          const { withheld, text: core } = guard.finish(answer, voice ? draft.text.slice(lead.length) : '')
          const replyText = lead + core
          if (withheld)
            emit(
              'safety.withheld',
              id,
              { turnId: messageId, reason: safety.facts },
              undefined,
              node.intent.id,
            )
          voice?.verify(replyText)
          caseInfo.model = { id: selected.id, name: selected.model, failed: false }
          draft.text = compose(modelOrderReply(node, replyText))
          draft.streaming = false
          emit(
            'model.completed',
            id,
            {
              modelId: selected.id,
              model: selected.model,
              ...generationFields(selected.provider, output),
              durationMs: output.modelDurationMs ?? elapsed(),
            },
            undefined,
            node.intent.id,
          )
          for (const p of modelNodes) if (p.intent.status === 'matched') p.intent.status = 'completed'
        } catch (error) {
          signal.throwIfAborted()
          if (rejected) throw error
          collaboration?.finish(true)
          refreshCase()
          caseInfo.model = { id: selected.id, name: selected.model, failed: true }
          caseInfo.orchestration = {
            reason: error instanceof ModelError && error.noResponse ? error.noResponse : 'model_failed',
            at: Date.now(),
          }
          const message = error instanceof Error ? error.message : '模型服务不可用'
          emit(
            'model.failed',
            id,
            {
              modelId: selected.id,
              model: selected.model,
              provider: selected.provider,
              durationMs: elapsed(),
              error: message,
            },
            undefined,
            node.intent.id,
          )
          for (const p of modelNodes)
            if (p.intent.status === 'matched') {
              p.intent.status = 'failed'
              p.intent.reason = message
            }
          if (interruptedVoice()) return
          draft.streaming = false
          draft.text = lead + local
          draft.model = '本地规则'
          append(session, 'system', '模型调用失败，已使用本地规则回复。' + message, { turnId: messageId })
        } finally {
          collaboration?.dispose()
        }
      } else {
        for (const p of modelNodes)
          if (p.intent.status === 'matched') {
            p.intent.status = 'failed'
            p.intent.reason = decision?.error ?? '未配置可用的对话模型'
            caseInfo.orchestration ??= { reason: 'model_unavailable', at: Date.now() }
          }
        draft = append(
          session,
          'assistant',
          decision?.error
            ? compose(decision.error)
            : !model && modelNodes.length && !responses.length
              ? '请先为该智能体配置对话模型。'
              : local,
          { model: sandbox ? '沙盒模拟' : '本地规则', card, source, turnId: messageId },
        )
      }
      session.updatedAt = Date.now()
      session.latencyMs = session.updatedAt - started
      caseInfo.latency = session.latencyMs
      emit(
        'response.generated',
        id,
        { messageId: draft.id, durationMs: session.latencyMs },
        undefined,
        plans[0].intent.id,
      )
    } catch (err) {
      if (!signal.aborted) throw err
    } finally {
      voice?.dispose()
      pendingModels.delete(controller)
      if (turns.get(id) === controller) {
        turns.delete(id)
        streaming.delete(id)
      }
      if (!closed && !signal.aborted && !rejected) {
        if (session.pendingReply?.turnId === messageId) delete session.pendingReply
        saveReply()
        memory?.commit()
      }
    }
  }
  for (const session of state.sessions) {
    let draft = session.messages.findLast((m) => m.streaming)
    const interrupted = session.pendingReply
    if (interrupted) {
      delete session.pendingReply
      const input = session.messages.findLast((m) => m.id === interrupted.turnId)
      markInterrupted(input, 'recovered')
      if (session.plannerTest) session.status = 'ended'
      const info = input?.caseInfo
      const stats = info?.dispatch
      if (stats?.calls)
        Object.assign(stats, closeHistory({ calls: stats.calls, dropped: stats.dropped ?? 0 }, 'stale'))
      // The input was durably accepted before a restart. Never rerun a
      // customer turn here: task recovery owns any outstanding side effects.
      const plans = session.intents.filter((i) => i.messageId === interrupted.turnId)
      for (const intent of plans) if (intent.status === 'matched') intent.status = 'interrupted'
      // Model-selected reads are observations, never business receipts. The
      // live caller and its grants no longer exist after a process restart.
      const observations = new Set(plans.filter((i) => i.modelSelected === true).map((i) => i.id))
      const jobs = state.tasks.filter(
        (t) =>
          t.sessionId === session.id &&
          !observations.has(t.intentId) &&
          plans.some((i) => i.id === t.intentId),
      )
      const planner = info?.safety?.planner
      if (planner?.stop === 'running') {
        planner.stop = 'cancelled'
        planner.reads = state.tasks.filter(
          (t) =>
            t.sessionId === session.id &&
            observations.has(t.intentId) &&
            ['completed', 'failed'].includes(t.status),
        ).length
      }
      if ((jobs.length || observations.size) && draft?.turnId === interrupted.turnId) {
        // A mixed stream already contains a prefix from its tools. Rebuild
        // that prefix from eligible results once, without reviving stale text.
        session.messages = session.messages.filter((m) => m !== draft)
        draft = undefined
      }
      const live = jobs.filter((t) =>
        ['running', 'verifying', 'queued', 'created', 'paused'].includes(t.status),
      )
      for (const t of live) {
        t.feedback = true
        emit('execution.recovered', session.id, {}, t.id, t.intentId)
      }
      if (
        !session.messages.some((m) => m.turnId === interrupted.turnId && m.role !== 'user' && !m.streaming)
      ) {
        const feedback = jobs.length
          ? '服务已恢复，原任务已保留。' +
            jobs
              .filter((t) => !live.includes(t))
              .map((t) => toolAnswer(deliveryJob(t, ctx)))
              .join(' ')
          : '上次回复因服务重启中断，原问题已保留。'
        const outcome = withdrawalOutcome(session, interrupted.turnId)
        append(session, 'system', outcome ? feedback + '\n' + outcome : feedback, {
          turnId: interrupted.turnId,
        })
      }
      emit('runtime.recovered', session.id, { turnId: interrupted.turnId, generation: true })
      save()
    }
    if (draft) {
      streaming.set(session.id, draft)
      interrupt(session.id)
    }
  }
  return {
    send,
    phoneReply,
    reconcile: tasks.reconcile,
    partial,
    interrupt,
    guideVoice(session: Session, text: string, early = false) {
      if (closed || getSession(session.id) !== session) return
      return voiceGuidance(state, session, text, ctx, early)
    },
    historyFilter(session: Session) {
      const prompt = ctx.promptFilter?.()
      return (message: Message) =>
        message.guided ? '' : prompt ? tasks.historyText(session, message, prompt) : message.text
    },
    task: tasks.task,
    sessionTasks: tasks.sessionTasks,
    reportReceipt: tasks.reportReceipt,
    close() {
      closed = true
      for (const turn of turns.values()) turn.abort()
      harness.close()
      tasks.close()
    },
  }
}
