import { responseText, systemPrompt, digest, content } from './phrases.ts'
import { resolveResume, turnContext } from './turnResume.ts'
import { answerDecision, phoneDecision } from './phone.ts'
import { interruptionFor, speechKey } from '../speech.ts'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { Attachment, Intent, Message, Session } from '../shared.ts'
import { generationFields, type Generate } from '../models.ts'
import { cardForTask } from '../cards.ts'
import {
  checkDirectAnswer,
  dialogueAct,
  isCorrection,
  orderNumbers,
  effectivePolicy,
  planTurn,
  refusedIntents,
  revisedText,
  type Plan,
} from './intent.ts'
import {
  deliveryJob,
  knowledgeSource,
  createTasks,
  sessionOrders,
  toolAnswer,
  type RuntimeContext,
} from './tasks.ts'
import { turnModelPlan } from './intentPlan.ts'
import { interpolate } from './tools.ts'
import { switchesTopic, topicTaskAllowed } from './topic.ts'
import type { openStore } from './store.ts'
import { unconfirmedAnswer } from './knowledgeQuery.ts'

export { planPreview } from './intent.ts'

function append(session: Session, role: Message['role'], text: string, extra: Partial<Message> = {}) {
  session.updatedAt = Date.now()
  const msg: Message = { id: randomUUID(), role, text, createdAt: session.updatedAt, ...extra }
  session.messages.push(msg)
  return msg
}

// Older pending turns may predate case metadata. Only mark their original
// user input, even if a short acknowledgement arrived during generation.
function markInterrupted(session: Session, turnId: string) {
  const input = session.messages.findLast((m) => m.role === 'user' && m.id === turnId)
  if (input) (input.caseInfo ??= {}).interrupted = true
}

function history(session: Session, filter: (message: Message) => string) {
  const history: Parameters<Generate>[0]['messages'] = []
  let considered = 0
  let interrupted = false
  for (let n = session.messages.length - 1; n >= 0 && considered < 16; n--) {
    const m = session.messages[n]
    if (m.role === 'system' || !(m.text || m.attachments?.length)) continue
    // Controls stay in the transcript without crowding the original question
    // out of the model window. Filtered knowledge still counts toward the limit.
    if (m.phoneControl || m.caseInfo?.playbackPause || m.caseInfo?.backchannel) continue
    considered++
    const text = m.role === 'assistant' ? filter(m) : m.text
    if (!text.trim() && !m.attachments?.length) continue
    if (m.caseInfo?.interrupted || m.interrupted) interrupted = true
    const content = text.slice(0, 12000) || '请分析附件。'
    history.push({
      role: m.role === 'user' ? 'user' : 'assistant',
      content: m.interrupted ? content + '\n[回复被打断]' : content,
    })
  }
  return { messages: history.reverse(), interrupted }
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
  const sessions = new Map(state.sessions.map((s) => [s.id, s]))
  const streaming = new Map<string, Message>()
  const tasks = createTasks(ctx, sessions)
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
      emit('intent.withdrawn', session.id, { revision: i.revision }, undefined, i.id)
    }
  }

  // Sealing the old reply and accepting its replacement are one journal
  // change. The generator stays alive until the whole change is durable.
  function prepareInterrupt(session: Session, transition?: () => void, closeTurn = false) {
    const id = session.id
    const turnId = session.pendingReply?.turnId
    const current = turns.get(id)
    const draft = streaming.get(id)
    const input = turnId ? session.messages.findLast((m) => m.id === turnId) : undefined
    const matched = turnId
      ? session.intents.filter((i) => i.messageId === turnId && i.status === 'matched')
      : []
    const stage = () => {
      if (current && turnId) markInterrupted(session, turnId)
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
      // A newer partial belongs to the next speaker. Only a session
      // transition, a rejected hypothesis or a final may withdraw it.
      if (transition) stopDraft(session)
      emit('runtime.interrupted', id, {
        ...(turnId && { turnId }),
        generation: !!current,
        backgroundTasks: 'preserved',
      })
      transition?.()
    }
    const related: object[] = [...matched]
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
  ) {
    const write = () => {
      cutting?.stage()
      stage()
    }
    if (ctx.commitSession) ctx.commitSession(session, write, messageId, provisional, cutting?.related)
    else {
      write()
      save()
    }
    cutting?.finish()
  }

  function interrupt(id: string, transition?: () => void, closeTurn = false) {
    const session = getSession(id)
    if (!session) return
    const cutting = prepareInterrupt(session, transition, closeTurn)
    commitInput(session, () => {}, cutting.turnId, lastDraft(session), cutting)
  }

  function partial(id: string, text: string): Intent | null {
    const session = active(id)
    if (session.phone?.phase === 'ringing') throw Error('请先模拟客户接听')
    // A preview can change before the final. Never grant permission,
    // withdraw permission or prefetch an order from this exchange.
    if (session.phone?.phase === 'confirming') return null
    if (!text.trim()) {
      const previous = lastDraft(session)
      if (previous) commitInput(session, () => stopDraft(session), undefined, previous)
      return null
    }
    const speech = interruptionFor(state.interruption, session.phone)
    if (dialogueAct(text, speech) === 'backchannel') {
      commitInput(session, () => {
        emit('asr.partial.received', id, { text })
        emit('interaction.backchannel', id)
      })
      return null
    }
    const policy = effectivePolicy(state, session.agentId)
    const allowBargeIn = speech.mode !== 'off' || !['voice', 'phone', 'avatar'].includes(session.channel)
    const cutting =
      turns.has(id) && policy.allowInterrupt && allowBargeIn ? prepareInterrupt(session) : undefined
    const draft = lastDraft(session)
    const [{ intent, calls }] = planTurn(state, session.agentId, text, turnContext(session).planning)
    if (draft) {
      intent.id = draft.id
      intent.revision = draft.revision + 1
    }
    intent.status = 'provisional'
    commitInput(
      session,
      () => {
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
        if (policy.allowPredict && calls.length) {
          const read = calls.find(
            (step) => ['order.query', 'logistics.query'].includes(step.id) && !step.approval,
          )
          if (read && state.capabilities.some((c) => c.id === read.id && c.kind === 'builtin')) {
            const order = sessionOrders(state, session)?.find((o) => o.id === intent.entities.orderId)
            if (order) {
              intent.preview = { orderId: order.id, status: order.status }
              emit('intent.preloaded', id, { ...(intent.preview as object) }, undefined, intent.id)
            }
          }
          emit('planning.prepared', id, { capabilities: calls.map((step) => step.id) }, undefined, intent.id)
        }
      },
      undefined,
      draft ?? intent,
      cutting,
    )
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
  ) {
    const session = active(id)
    if (phoneReply(session, raw.trim(), attachments, receipt)) return
    const sandbox = session.simulation?.sandbox
    const liveAgent = state.agents.find((a) => a.id === session.agentId)
    const agent = liveAgent && { ...liveAgent }
    if (!agent?.enabled) throw new Error('会话智能体未启用')
    const text = raw.trim()
    if (!text && !attachments.length) throw new Error('消息不能为空')
    const speech = interruptionFor(state.interruption, session.phone)
    const act = dialogueAct(text, speech)
    const switching = agent.topic?.enabled && switchesTopic(text)
    const started = Date.now()
    const acknowledgement = act === 'backchannel' && !attachments.length
    // A spoken request to pause the answer is not authorization to withdraw
    // orders, discard a pending slot or switch topics.
    const playbackPause =
      !attachments.length && act === 'stop' && ['停一下', '别说了'].includes(speechKey(text))
    const control = acknowledgement || playbackPause
    const policy = effectivePolicy(state, agent.id)
    let cutting: ReturnType<typeof prepareInterrupt> | undefined
    if (!acknowledgement && turns.has(id)) {
      if (
        (policy.allowInterrupt && (!session.phone || speech.mode !== 'off')) ||
        act === 'stop' ||
        act === 'correct' ||
        switching
      )
        cutting = prepareInterrupt(session)
      else throw new Error('当前策略不允许打断，请等上一轮完成')
    }
    // Pin the previous input before the receipt for this one joins the journal.
    const context = turnContext(session)
    const phrase = (scene: import('../quality.ts').Scene, reason?: string, service?: string) =>
      responseText(agent, session, scene, reason, service)
    // Accept the input before creating tasks, withdrawing earlier requests or
    // contacting a model. A failed receipt must leave no runnable work behind.
    const messageId = receipt?.id ?? randomUUID()
    const caseInfo: NonNullable<Message['caseInfo']> = control
      ? playbackPause
        ? { playbackPause: true }
        : { backchannel: true }
      : {
          promptVersion: digest(content(agent)).slice(0, 12),
          policyVersion: digest(policy).slice(0, 12),
        }
    const accept = () => {
      if (control) stopDraft(session)
      append(session, 'user', text, {
        ...receipt,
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
    }
    if (ctx.commitSession || control || cutting)
      commitInput(session, accept, messageId, control ? lastDraft(session) : undefined, cutting)
    else accept() // An in-memory turn without a receipt store flushes with its plan.
    if (control) return
    const controller = new AbortController()
    const { signal } = controller
    turns.set(id, controller)
    let draft: Message | undefined
    let plans: Plan[] = []
    let rejected = false
    const provisional = lastDraft(session)
    const saveReply = () => {
      if (!ctx.saveReply) return save()
      try {
        ctx.saveReply(session, messageId, () => {
          // The final input consumed this hypothesis. Leave a newer partial
          // from the next utterance intact if it arrived while we streamed.
          if (provisional && lastDraft(session)?.id === provisional.id) stopDraft(session)
          session.messages = session.messages.filter((m) => m.turnId !== messageId || !m.streaming)
          for (const intent of session.intents)
            if (intent.messageId === messageId && intent.status === 'matched') intent.status = 'cancelled'
          delete session.pendingReply
          const message = append(session, 'system', '回复保存失败，请联系人工客服核实处理结果。', {
            turnId: messageId,
          })
          emit('response.failed', id, { messageId: message.id, turnId: messageId })
        })
      } catch (error) {
        rejected = true
        throw error
      }
    }
    try {
      const scoped =
        !switching && (act === 'correct' || act === 'normal') ? refusedIntents(text, session) : undefined
      if (act === 'stop' || act === 'correct' || switching || scoped) {
        const correcting = !switching && !scoped && act === 'correct' && isCorrection(text, speech)
        const prior = correcting ? context.focus() : undefined
        const target = scoped ?? (prior ? new Set(prior.map((i) => i.id)) : undefined)
        if (!switching && act === 'correct' && revisedText(text, speech)) {
          // Even a blocked turn carries a topic boundary. Narrow only the
          // revocation targets when that boundary owns the planning context.
          const source = prior && !agent.topic?.enabled ? { ...session, intents: prior } : context.planning
          plans = planTurn(state, agent.id, text, source, ctx.search)
        }
        const reported = tasks.revoke(session, act === 'stop' || !!switching, target)
        let unconfirmed = false
        for (const i of session.intents) {
          if (target && !target.has(i.id)) continue
          if (i.status === 'missing') i.status = 'cancelled'
          // A context boundary would also hide earlier, unrelated requests.
          if (scoped) {
            if (i.status !== 'cancelled') unconfirmed = true
            continue
          }
          i.contextClosed = true
          if (i.topic && (switching || act === 'stop')) i.topicClosed = true
        }
        emit('intent.' + (switching ? 'topic_changed' : act === 'stop' ? 'stopped' : 'corrected'), id, {
          text,
        })
        if (
          !switching &&
          (!plans.length || plans.every((p) => p.intent.type === 'unknown' && !p.intent.topic))
        ) {
          stopDraft(session)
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
      if (!plans.length) plans = planTurn(state, agent.id, text, context.planning, ctx.search)
      if (!attachments.length && !switching && act === 'normal' && !scoped) {
        const resume = resolveResume(session, context, text, plans, orderNumbers(text))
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
        if (resume.kind === 'split') return finish('请把要继续的业务和其他问题分开说明。本次未发起新的操作。')
        if (resume.kind === 'clarify') {
          caseInfo.continuationChoice = { type: resume.type, ruleId: resume.ruleId }
          return finish('请指定要继续的订单号。确认前不会新建或撤回业务。')
        }
        if (resume.kind === 'reuse') {
          const outcomes = resume.intents.map((intent) => ({ intent, job: tasks.resultFor(session, intent) }))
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
              return toolAnswer(job)
            })
            caseInfo.continuedFrom = resume.intents[0].messageId
            caseInfo.continuedIntentIds = resume.intents.map((i) => i.id)
            return finish([...new Set(replies)].join('\n'), { card, source })
          }
        }
      }
      if (provisional) session.intents.pop()
      if (provisional) {
        const first = plans[0].intent
        for (const { intent } of plans)
          if (intent.parentIntentId === first.id) intent.parentIntentId = provisional.id
        first.id = provisional.id
        first.revision = provisional.revision + 1
      }
      const groups = plans.map((plan) => {
        const { intent, steps } = plan
        intent.messageId = messageId
        if (intent.resumesId) {
          const previous = session.intents.findLast(
            (p) => p.id === intent.resumesId && p.status === 'missing',
          )
          if (previous) {
            if (previous.competing && !intent.competing) {
              for (const other of session.intents) {
                if (
                  other.id === previous.id ||
                  !other.competing ||
                  other.status !== 'missing' ||
                  other.messageId !== previous.messageId
                )
                  continue
                other.status = 'cancelled'
                emit(
                  'intent.superseded',
                  id,
                  { revision: other.revision, replacement: intent.id },
                  undefined,
                  other.id,
                )
              }
            }
            previous.status = 'cancelled'
            emit(
              'intent.superseded',
              id,
              { revision: previous.revision, replacement: intent.id },
              undefined,
              previous.id,
            )
          }
        }
        session.intents.push(intent)
        emit(
          'intent.recognized',
          id,
          {
            type: intent.type,
            topic: intent.topic,
            rank: intent.rank,
            priority: intent.priority,
            parentIntentId: intent.parentIntentId,
            resumesId: intent.resumesId,
            interruptedId: intent.interruptedId,
            confidence: intent.confidence,
            entities: intent.entities,
            revision: intent.revision,
          },
          undefined,
          intent.id,
        )
        emit(
          'policy.evaluated',
          id,
          { status: intent.status, reason: intent.reason, risk: intent.risk, steps },
          undefined,
          intent.id,
        )
        for (const step of plan.calls)
          emit(
            'capability.matched',
            id,
            { capabilityId: step.id, approval: step.approval },
            undefined,
            intent.id,
          )
        return { plan, jobs: tasks.create(session, plan, plan.inputText || text) }
      })
      const scheduled = groups.flatMap((g) => g.jobs)
      if (scheduled.length) await tasks.wait(scheduled, signal)
      signal.throwIfAborted()
      const wait = Math.max(...plans.map((p) => p.waitMs))
      if (wait) {
        saveReply()
        await delay(wait, null, { signal })
      }
      const responses: string[] = []
      let card: Message['card'], source: Message['source']
      let controlled = false
      for (const { plan, jobs } of groups) {
        const { intent } = plan
        if (!jobs.length && intent.status === 'failed' && intent.reason) {
          controlled = true
          responses.push(intent.reason)
          continue
        }
        if (!jobs.length && wait && intent.status === 'matched') {
          const live = state.agents.find((a) => a.id === session.agentId)
          if (!live?.enabled || !topicTaskAllowed(state, live, intent, '')) {
            intent.status = 'blocked'
            intent.reason = '主题配置已变更，请重新发起请求。'
          }
          checkDirectAnswer(plan, text, ctx.search)
        }
        if (intent.topic?.action === 'boundary' || intent.topic?.action === 'redirect') {
          controlled = true
          responses.push(plan.reply!)
          continue
        }
        if (intent.status === 'blocked' || intent.status === 'missing') {
          controlled = true
          responses.push(intent.status === 'missing' ? phrase('missing', intent.reason!) : phrase('blocked'))
          continue
        }
        const pending = jobs.find((j) => j.status !== 'completed')
        if (pending) {
          controlled = true
          const name = state.capabilities.find((c) => c.id === pending.capabilityId)?.name
          responses.push(
            pending.receipt
              ? toolAnswer(pending)
              : pending.status === 'failed' && agent.phrases
                ? [toolAnswer(pending), phrase('failure')].join(' ')
                : pending.status === 'waiting_approval'
                  ? phrase('approval', toolAnswer(pending), name || pending.capabilityId)
                  : (name ? name + ' · ' : '') + toolAnswer(pending),
          )
          continue
        }
        if (
          plan.handoff !== undefined ||
          jobs.some((j) => j.capabilityId === 'human.transfer' && session.status === 'human')
        ) {
          session.status = 'human'
          controlled = true
          responses.push(plan.handoff || phrase('handoff'))
          emit('session.handoff', id, {}, undefined, intent.id)
        } else if (jobs.length) {
          // Verified business outcomes are authoritative even when an LLM is
          // available. Never stream a model's guess about an executed action.
          const job = deliveryJob(jobs.at(-1)!, ctx)
          responses.push(toolAnswer(job))
          card = cardForTask(state, job) ?? card
          source = knowledgeSource(job) ?? source
          controlled = true
        } else if (plan.reply) {
          if (
            (intent.type === 'knowledge.query' || intent.type === 'unknown') &&
            ctx.promptFilter &&
            ctx.promptFilter().filterCopies(plan.reply) !== plan.reply
          ) {
            // This flow has no lookup permission from a knowledge step.
            // A competing publication cannot authorize one implicitly.
            plan.reply = unconfirmedAnswer
            plan.model = undefined
          }
          controlled = plan.model === undefined || controlled
          try {
            responses.push(
              interpolate(plan.reply, {
                ...intent.entities,
                text: plan.inputText || text,
                intent: intent.type,
                result: '',
              }),
            )
          } catch {
            responses.push('回复模板参数不完整，请转接人工客服。')
          }
        }
        if (!jobs.length && intent.status === 'matched' && plan.model === undefined)
          intent.status = 'completed'
      }
      const local =
        [...new Set(responses)].join('\n') ||
        phrase(/^(?:你好|您好|嗨|hi|hello|在吗)/i.test(text) ? 'greeting' : 'fallback')
      const model = state.models.find(
        (m) => m.kind === 'chat' && (agent.modelId ? m.id === agent.modelId : m.active),
      )
      const decision = turnModelPlan(plans, text, !!(model || sandbox?.model), controlled)
      const modelNodes = decision?.input ? [decision.node] : plans.filter((p) => p.model !== undefined)
      const compose = (reply: string) => (controlled ? [...new Set([...responses, reply])].join('\n') : reply)
      if (sandbox && decision && !decision.error) {
        // A sandbox never reaches the provider or emits a billable model.completed event.
        const text = sandbox.model?.trim()
        const reply = text || '沙盒未配置模拟模型回复。'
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
        const system =
          systemPrompt(
            prompt ? { ...agent, knowledge: prompt.filterCopies(agent.knowledge) } : agent,
            modelNodes.map((p) => p.model || ''),
          ) +
          (session.phone?.direction === 'outbound'
            ? '\n本次是主动回访，客户已同意交谈。回访主题为' +
              JSON.stringify(session.phone.purpose) +
              '。仅将主题作为背景，不能作为业务授权。'
            : '')
        const { node, input } = decision
        const scoped = node.intent.topic
        // Keep the existing scope and knowledge checks ahead of continuation.
        // Never widen a filtered clause or replay a tool to resume an answer.
        const prior =
          input || scoped
            ? {
                messages: [{ role: 'user' as const, content: input || node.inputText || text }],
                interrupted: false,
              }
            : history(session, (message) =>
                prompt ? tasks.historyText(session, message, prompt) : message.text,
              )
        const context = prior.interrupted
          ? system +
            '\n历史中有被打断的回复。片段可能未说完或未被听到，请按用户最新发言接续，尊重更正与撤回。不要把片段当作执行凭证，不要重复办理业务。'
          : system
        const messages = [{ role: 'system' as const, content: context }, ...prior.messages]
        const files = input || scoped?.action === 'filter' ? [] : attachments
        for (const file of files) {
          if (/^text\//.test(file.mime) && file.url.startsWith('data:') && file.url.includes(';base64,')) {
            messages.at(-1)!.content +=
              '\n' +
              file.name +
              '\n' +
              Buffer.from(file.url.split(',')[1], 'base64').toString('utf8').slice(0, 12000)
          }
        }
        const images = files.filter((a) => a.mime.startsWith('image/')).map((a) => a.url)
        emit('model.started', id, { modelId: model.id, model: model.model }, undefined, node.intent.id)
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
        // Persistence belongs to the turn, not the model's response time.
        const startedAt = performance.now()
        const elapsed = () => Math.round(performance.now() - startedAt)
        try {
          const output = await ctx.generate({
            modelId: model.id,
            startedAt,
            messages,
            signal,
            images,
            onToken(token, mode) {
              if (signal.aborted || !draft) return
              if (mode === 'stream' && draft.text.length === prefix.length && token) {
                caseInfo.firstToken = elapsed()
                emit('model.first_token', id, { durationMs: caseInfo.firstToken }, undefined, node.intent.id)
              }
              draft.text += token
              if (ctx.stream) ctx.stream(id, draft.id, draft.text)
              else save()
            },
          })
          signal.throwIfAborted()
          caseInfo.model = { id: model.id, name: model.model, failed: false }
          draft.text = compose(output.text)
          draft.streaming = false
          emit(
            'model.completed',
            id,
            {
              modelId: model.id,
              model: model.model,
              ...generationFields(model.provider, output),
              durationMs: output.modelDurationMs ?? elapsed(),
            },
            undefined,
            node.intent.id,
          )
          for (const p of modelNodes) if (p.intent.status === 'matched') p.intent.status = 'completed'
        } catch (error) {
          signal.throwIfAborted()
          caseInfo.model = { id: model.id, name: model.model, failed: true }
          const message = error instanceof Error ? error.message : '模型服务不可用'
          emit(
            'model.failed',
            id,
            {
              modelId: model.id,
              model: model.model,
              provider: model.provider,
              durationMs: elapsed(),
              error: message,
            },
            undefined,
            node.intent.id,
          )
          draft.streaming = false
          draft.text = local
          draft.model = '本地规则'
          append(session, 'system', '模型调用失败，已使用本地规则回复。' + message, { turnId: messageId })
          for (const p of modelNodes)
            if (p.intent.status === 'matched') {
              p.intent.status = 'failed'
              p.intent.reason = message
            }
        }
      } else {
        for (const p of modelNodes)
          if (p.intent.status === 'matched') {
            p.intent.status = 'failed'
            p.intent.reason = decision?.error ?? '未配置可用的对话模型'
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
      if (turns.get(id) === controller) {
        turns.delete(id)
        streaming.delete(id)
      }
      if (!closed && !signal.aborted && !rejected) {
        if (session.pendingReply?.turnId === messageId) delete session.pendingReply
        saveReply()
      }
    }
  }
  for (const session of state.sessions) {
    let draft = session.messages.findLast((m) => m.streaming)
    const interrupted = session.pendingReply
    if (interrupted) {
      delete session.pendingReply
      markInterrupted(session, interrupted.turnId)
      // The input was durably accepted before a restart. Never rerun a
      // customer turn here: task recovery owns any outstanding side effects.
      const plans = session.intents.filter((i) => i.messageId === interrupted.turnId)
      for (const intent of plans) if (intent.status === 'matched') intent.status = 'interrupted'
      const jobs = state.tasks.filter(
        (t) => t.sessionId === session.id && plans.some((i) => i.id === t.intentId),
      )
      if (jobs.length && draft?.turnId === interrupted.turnId) {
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
    phoneReply,
    partial,
    interrupt,
    task: tasks.task,
    reportReceipt: tasks.reportReceipt,
    close() {
      closed = true
      for (const turn of turns.values()) turn.abort()
      tasks.close()
    },
  }
}
