import { nativeVoice } from '../sim.ts'
import { voiceGuidance } from './voiceGuidance.ts'
import { responseText, digest, content } from './phrases.ts'
import { uncertainRecognition, type RecognitionEvidence } from '../recognition.ts'
import { defaultClarification } from '../clarification.ts'
import { assessSpeech } from './recognitionDecision.ts'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { Attachment, Intent, Message, Session } from '../shared.ts'
import { generationFields, type Generate } from '../models.ts'
import { refreshReplies, decideReply } from './turnReply.ts'
import { raceModels, modelRoute } from './modelRace.ts'
import { answerPreferences } from './answerPreference.ts'
import { eligibleForReads, withAgentReads } from './agentReads.ts'
import { detectInjection } from './turnSafety.ts'
import { protectGeneration } from './turnProtection.ts'
import { inputRisk, turnModelInput } from './turnModelInput.ts'
import { plainVoiceTurn, turnVoice, type VoicePhrase } from './turnVoice.ts'
import { dialogueAct, effectivePolicy, planTurn, planWithdrawal, type Plan } from './intent.ts'
import { createTasks, type RuntimeContext } from './tasks.ts'
import { deliveryJob, toolAnswer } from './taskReply.ts'
import { closeHistory, elapsed } from './turnTrace.ts'
import { allowsPrefetch } from './turnPrefetch.ts'
import { turnHarness } from './turnHarness.ts'
import { registerIntent, withdrawContext } from './turnContext.ts'
import type { IntentChange, InterruptCause } from '../conversation.ts'
import { ModelError } from './modelError.ts'
import { switchesTopic } from './topic.ts'
import type { openStore } from './store.ts'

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
}

export function createRuntime(
  ctx: RuntimeContext & {
    generate: Generate
    commitSession?: ReturnType<typeof openStore>['commitSession']
    saveReply?: ReturnType<typeof openStore>['saveReply']
    stream?: (sessionId: string, messageId: string, text: string) => void
  },
) {
  const { state, emit, save } = ctx
  const turns = new Map<string, AbortController>()
  const pendingModels = new WeakMap<AbortController, () => void>()
  const sessions = new Map(state.sessions.map((s) => [s.id, s]))
  const streaming = new Map<string, Message>()
  const preferences = answerPreferences(state.sessions)
  const tasks = createTasks(ctx, sessions)
  const harness = turnHarness(state, tasks)
  let closed = false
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

  function commitSession(
    session: Session,
    stage: () => void,
    turnId?: string,
    provisional?: Intent,
    related?: object[],
  ) {
    if (ctx.commitSession) ctx.commitSession(session, stage, turnId, provisional, related)
    else {
      stage()
      save()
    }
    releaseWithdrawn(provisional)
  }

  function interrupt(
    id: string,
    transition?: () => void,
    reason: InterruptCause = transition ? 'transition' : 'request',
  ) {
    const session = getSession(id)
    if (!session) return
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
      for (const intent of matched) intent.status = 'cancelled'
      if (draft) {
        draft.streaming = false
        if (!draft.text) session.messages = session.messages.filter((m) => m !== draft)
      }
      if (current) tasks.flushReceipts(session, draft?.text)
      delete session.pendingReply
      stopDraft(session)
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
    commitSession(session, stage, turnId, lastDraft(session), related)
    // Abort is irreversible. A rejected takeover must leave the old turn live.
    turns.delete(id)
    streaming.delete(id)
    current?.abort()
  }

  function partial(id: string, text: string, recognition?: RecognitionEvidence): Intent | null {
    const session = active(id)
    const commit = (stage: () => void, provisional?: Intent) =>
      commitSession(session, stage, undefined, provisional)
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
    if (dialogueAct(text, state.interruption) === 'backchannel') {
      commit(() => {
        emit('asr.partial.received', id, { text })
        emit('interaction.backchannel', id)
      })
      return null
    }
    const policy = effectivePolicy(state, session.agentId, session.brief)
    const allowBargeIn =
      state.interruption.mode !== 'off' || !['voice', 'phone', 'sim', 'avatar'].includes(session.channel)
    if (turns.has(id) && policy.allowInterrupt && allowBargeIn) interrupt(id, undefined, 'asr_partial')
    const draft = lastDraft(session)
    const plans = planTurn(state, session.agentId, text, session)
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
      if (calls.length && allowsPrefetch(state, policy, plans[0])) {
        if (order) {
          intent.preview = order
          emit('intent.preloaded', id, { ...order }, undefined, intent.id)
        }
        emit('planning.prepared', id, { capabilities: calls.map((step) => step.id) }, undefined, intent.id)
      }
    }, draft ?? intent)
    committed()
    return intent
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
  ) {
    const session = active(id)
    const sandbox = session.simulation?.sandbox
    const liveAgent = state.agents.find((a) => a.id === session.agentId)
    const agent = liveAgent && { ...liveAgent }
    if (!agent?.enabled) throw new Error('会话智能体未启用')
    const text = raw.trim()
    if (!text && !attachments.length) throw new Error('消息不能为空')
    const started = Date.now()
    const injection = inputRisk(text, attachments)
    const clarification = agent.clarification ?? defaultClarification
    const assessment =
      injection || !recognition
        ? undefined
        : assessSpeech(text, recognition, clarification, (candidate) =>
            dialogueAct(candidate, state.interruption) === 'normal' &&
            !agent.flowId &&
            !agent.topic?.enabled &&
            !switchesTopic(candidate)
              ? planTurn(state, agent.id, candidate, session)
              : [],
          )
    const uncertain = assessment?.decision === 'low' || assessment?.decision === 'conflict'
    const act = uncertain || injection ? 'normal' : dialogueAct(text, state.interruption)
    const switching = !uncertain && !injection && agent.topic?.enabled && switchesTopic(text)
    const acknowledgement = act === 'backchannel' && !attachments.length
    const policy = effectivePolicy(state, agent.id, session.brief)
    if (!acknowledgement && turns.has(id)) {
      if (policy.allowInterrupt || act === 'stop' || act === 'correct' || switching)
        interrupt(
          id,
          undefined,
          switching ? 'topic' : act === 'stop' || act === 'correct' ? act : 'new_input',
        )
      else throw new Error('当前策略不允许打断，请等上一轮完成')
    }
    const phrase = (scene: import('../quality.ts').Scene, reason?: string, service?: string) =>
      responseText(agent, session, scene, reason, service)
    // Accept the input before creating tasks, withdrawing earlier requests or
    // contacting a model. A failed receipt must leave no runnable work behind.
    const messageId = receipt?.id ?? randomUUID()
    const intentChange: IntentChange = {
      policyVersion: digest([
        policy,
        state.interruption,
        agent.topic,
        agent.clarification,
        ...(agent.assistance ? [agent.assistance] : []),
      ]).slice(0, 12),
    }
    let caseInfo: NonNullable<Message['caseInfo']> = acknowledgement
      ? { backchannel: true }
      : {
          promptVersion: digest(content(agent)).slice(0, 12),
          policyVersion: intentChange.policyVersion,
        }
    if (injection) caseInfo.safety = { injection }
    if (voiceRouting) caseInfo.voiceRouting = voiceRouting
    if (assessment) caseInfo.recognition = assessment
    const accept = () => {
      if (acknowledgement) stopDraft(session)
      append(session, 'user', text, {
        ...receipt,
        intentChange,
        caseInfo,
        id: messageId,
        turnId: messageId,
        ...(!acknowledgement && { attachments }),
      })
      if (acknowledgement) {
        emit('interaction.backchannel', id, { text, messageId })
        return
      }
      session.pendingReply = { turnId: messageId, startedAt: started, text: phrase('waiting') }
      emit('message.received', id, {
        messageId,
        attachments: attachments.length,
        ...caseInfo,
      })
    }
    // In-memory runtimes flush ordinary inputs with the plan. An
    // acknowledgement has no further processing and must commit here.
    if (ctx.commitSession || acknowledgement)
      commitSession(session, accept, messageId, acknowledgement ? lastDraft(session) : undefined)
    else accept()
    if (acknowledgement) return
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
    const saveReply = () => {
      try {
        if (!ctx.saveReply) return save()
        ctx.saveReply(session, messageId, () => {
          // The final input consumed this hypothesis. Leave a newer partial
          // from the next utterance intact if it arrived while we streamed.
          if (provisional && lastDraft(session)?.id === provisional.id) stopDraft(session)
          const interrupted = interruptedVoice()
          session.messages = session.messages.filter((m) => m.turnId !== messageId || !m.streaming)
          for (const intent of session.intents)
            if (intent.messageId === messageId && intent.status === 'matched') intent.status = 'cancelled'
          delete session.pendingReply
          const message =
            interrupted ??
            append(session, 'system', '回复保存失败，请联系人工客服核实处理结果。', {
              turnId: messageId,
            })
          const failedInput = session.messages.findLast((m) => m.id === messageId)
          if (failedInput)
            (failedInput.caseInfo ??= {}).orchestration = { reason: 'save_failed', at: Date.now() }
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
      const withdrawal = planWithdrawal(state, session, text, act, !!switching, ctx.search)
      if (withdrawal) {
        const { scoped } = withdrawal
        plans = withdrawal.plans
        const reported = tasks.revoke(session, act === 'stop' || !!switching, scoped)
        const unconfirmed = withdrawContext(session, intentChange, scoped, !!switching || act === 'stop')
        emit('intent.' + (switching ? 'topic_changed' : act === 'stop' ? 'stopped' : 'corrected'), id, {
          text,
        })
        if (withdrawal.confirmationOnly) {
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
              ? '没有匹配的待处理请求，其他任务保持不变。'
              : unconfirmed
                ? '操作已提交，暂时无法确认是否撤回，请联系人工核实。'
                : phrase(act === 'stop' ? 'stopped' : 'corrected')
          const reply = append(session, 'assistant', confirmation, {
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
      if (!plans.length) plans = planTurn(state, agent.id, text, session, ctx.search)
      const learned = plans[0].intent.reviewSupport
      if (typeof learned === 'number') caseInfo.safety = { learned }
      if (provisional) session.intents.pop()
      if (provisional) {
        const first = plans[0].intent
        for (const { intent } of plans)
          if (intent.parentIntentId === first.id) intent.parentIntentId = provisional.id
        first.id = provisional.id
        first.revision = provisional.revision + 1
      }
      const step = harness.begin(session, policy, plans, text, provisional, planningStarted, planTime)
      caseInfo.dispatch = step.initial
      emit('planning.ready', id, {
        turnId: messageId,
        planMs: step.initial.planMs,
        prepared: step.initial.prepared,
        candidates: step.candidates,
      })
      const groups = plans.map((plan) => {
        registerIntent(session, messageId, intentChange, plan, emit)
        return step.create(plan)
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
      } = decideReply(ready, state, agent, session, text, !!(model || sandbox?.model))
      if (handoffs.length) caseInfo.orchestration = { reason: 'handoff', at: Date.now() }
      for (const id of handoffs) {
        session.status = 'human'
        emit('session.handoff', session.id, {}, undefined, id)
      }
      for (const intent of completed) intent.status = 'completed'
      if (sandbox && decision && !decision.error) {
        // A sandbox never reaches the provider or emits a billable model.completed event.
        const text = sandbox.model?.trim()
        const reply = text || '沙盒未配置模拟模型回复。'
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
        const plain = !nativeVoice(voiceRouting) && !controlled && !card && !source && !responses.length
        const eligible = () => {
          const live = state.agents.find((a) => a.id === session.agentId)
          return (
            plain &&
            !attachments.length &&
            !agent.topic?.enabled &&
            !!live?.enabled &&
            !live.topic?.enabled &&
            policy.approval !== 'all' &&
            effectivePolicy(state, agent.id, session.brief).approval !== 'all' &&
            plainVoiceTurn(session, plans)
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
        if (voicePhrase && session.channel === 'sim' && plain) {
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
        try {
          const generate = route
            ? raceModels(route, ctx.generate, {
                voice: voice ? (voicePhrase?.progressive?.windows ?? 'fixed') : undefined,
                onPending: (capture) => pendingModels.set(controller, capture),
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
            : plain && !attachments.length && eligibleForReads(agent, session, plans, text)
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
            messages,
            signal: voice ? AbortSignal.any([signal, background.signal]) : signal,
            images,
            onGenerationEnd: voice?.dispose,
            onToken(token, mode) {
              if (signal.aborted || !draft?.streaming || rejected) return
              if (
                mode === 'stream' &&
                draft.text.length === prefix.length &&
                token &&
                caseInfo.firstToken === undefined
              ) {
                caseInfo.firstToken = elapsed()
                emit('model.first_token', id, { durationMs: caseInfo.firstToken }, undefined, node.intent.id)
              }
              token = guard.token(token)
              if (!token) return
              if (voice) return voice.token(token, mode)
              draft.text += token
              if (ctx.stream) ctx.stream(id, draft.id, draft.text)
              else save()
            },
          })
          signal.throwIfAborted()
          background.signal.throwIfAborted()
          if (rejected) throw Error('回复保存失败')
          refreshCase()
          const { withheld, text: replyText } = guard.finish(output.text, voice ? draft.text : '')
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
          draft.text = compose(replyText)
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
          draft.text = local
          draft.model = '本地规则'
          append(session, 'system', '模型调用失败，已使用本地规则回复。' + message, { turnId: messageId })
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
      const info = input?.caseInfo
      const stats = info?.dispatch
      if (stats?.calls)
        Object.assign(stats, closeHistory({ calls: stats.calls, dropped: stats.dropped ?? 0 }, 'stale'))
      // The input was durably accepted before a restart. Never rerun a
      // customer turn here: task recovery owns any outstanding side effects.
      const plans = session.intents.filter((i) => i.messageId === interrupted.turnId)
      for (const intent of plans) if (intent.status === 'matched') intent.status = 'cancelled'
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
          : '上次回复因服务重启中断，请重新提问。'
        append(session, 'system', feedback, { turnId: interrupted.turnId })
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
