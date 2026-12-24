import { responseText, systemPrompt, digest, content } from './phrases.ts'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { Attachment, Intent, Message, Session } from '../shared.ts'
import { generationFields, type Generate } from '../models.ts'
import { cardForTask } from '../cards.ts'
import {
  checkDirectAnswer,
  dialogueAct,
  effectivePolicy,
  planTurn,
  refusedIntents,
  revisedText,
  type Plan,
} from './intent.ts'
import { createTasks, type RuntimeContext } from './tasks.ts'
import { deliveryJob, knowledgeSource, toolAnswer } from './taskReply.ts'
import { closeHistory, elapsed, firstDispatch, record } from './turnTrace.ts'
import { allowsPrefetch, directStep, draftCache, prefetch } from './turnPrefetch.ts'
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
  for (let n = session.messages.length - 1; n >= 0 && considered < 16; n--) {
    const m = session.messages[n]
    if (m.role === 'system' || !(m.text || m.attachments?.length)) continue
    considered++
    // Keep the original transcript intact. Never remove customer input or
    // refill filtered slots with older conversation outside this window.
    const text = m.role === 'assistant' ? filter(m) : m.text
    if (!text.trim() && !m.attachments?.length) continue
    history.push({
      role: m.role === 'user' ? 'user' : 'assistant',
      content: text.slice(0, 12000) || '请分析附件。',
    })
  }
  return history.reverse()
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
  const draftReads = draftCache()
  const pendingDispatch = new Map<string, () => NonNullable<NonNullable<Message['caseInfo']>['dispatch']>>()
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
      draftReads.remove(i)
      if (i.preloads) i.preloads = closeHistory(i.preloads)
      emit('intent.withdrawn', session.id, { revision: i.revision }, undefined, i.id)
    }
  }

  function interrupt(id: string, transition?: () => void) {
    const session = getSession(id)
    if (!session) return
    const turnId = session.pendingReply?.turnId
    const current = turns.get(id)
    const draft = streaming.get(id)
    const input = turnId ? session.messages.findLast((m) => m.id === turnId) : undefined
    const matched = turnId
      ? session.intents.filter((i) => i.messageId === turnId && i.status === 'matched')
      : []
    const stage = () => {
      if (current && turnId) {
        markInterrupted(session, turnId)
        const snapshot = pendingDispatch.get(turnId)
        if (snapshot && input?.caseInfo) input.caseInfo.dispatch = snapshot()
      }
      for (const intent of matched) intent.status = 'cancelled'
      if (draft) {
        draft.streaming = false
        if (!draft.text) session.messages = session.messages.filter((m) => m !== draft)
      }
      if (current) tasks.flushReceipts(session, draft?.text)
      delete session.pendingReply
      stopDraft(session)
      emit('runtime.interrupted', id, {
        ...(turnId && { turnId }),
        generation: !!current,
        backgroundTasks: 'preserved',
      })
      transition?.()
    }
    if (ctx.commitSession) {
      const related: object[] = [...matched]
      if (input) related.push(input)
      if (input?.caseInfo) related.push(input.caseInfo)
      if (draft) related.push(draft)
      ctx.commitSession(session, stage, turnId, lastDraft(session), related)
    } else {
      stage()
      save()
    }
    // Abort is irreversible. A rejected takeover must leave the old turn live.
    turns.delete(id)
    streaming.delete(id)
    current?.abort()
  }

  function partial(id: string, text: string): Intent | null {
    const session = active(id)
    const commit = (stage: () => void, provisional?: Intent) => {
      if (ctx.commitSession) ctx.commitSession(session, stage, undefined, provisional)
      else {
        stage()
        save()
      }
    }
    if (!text.trim()) {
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
    if (turns.has(id) && policy.allowInterrupt && allowBargeIn) interrupt(id)
    const draft = lastDraft(session)
    const plans = planTurn(state, session.agentId, text, session)
    const [{ intent, calls }] = plans
    if (draft) {
      intent.id = draft.id
      intent.revision = draft.revision + 1
    }
    const { reads, trace } = prefetch(state, policy, session, plans, text.trim(), 'partial', draft?.preloads)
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
        const read = reads.get(plans[0])?.value
        if (read?.kind === 'order') {
          intent.preview = read.preview
          emit('intent.preloaded', id, { ...read.preview }, undefined, intent.id)
        }
        emit('planning.prepared', id, { capabilities: calls.map((step) => step.id) }, undefined, intent.id)
      }
    }, draft ?? intent)
    draftReads.remove(draft)
    draftReads.save(intent, reads.values())
    return intent
  }

  async function send(
    id: string,
    raw: string,
    attachments: Attachment[] = [],
    receipt?: Pick<Message, 'id' | 'clientMessageId'>,
  ) {
    const session = active(id)
    const sandbox = session.simulation?.sandbox
    const liveAgent = state.agents.find((a) => a.id === session.agentId)
    const agent = liveAgent && { ...liveAgent }
    if (!agent?.enabled) throw new Error('会话智能体未启用')
    const text = raw.trim()
    if (!text && !attachments.length) throw new Error('消息不能为空')
    const act = dialogueAct(text, state.interruption)
    const switching = agent.topic?.enabled && switchesTopic(text)
    const started = Date.now()
    const acknowledgement = act === 'backchannel' && !attachments.length
    const policy = effectivePolicy(state, agent.id, session.brief)
    if (!acknowledgement && turns.has(id)) {
      if (policy.allowInterrupt || act === 'stop' || act === 'correct' || switching) interrupt(id)
      else throw new Error('当前策略不允许打断，请等上一轮完成')
    }
    const phrase = (scene: import('../quality.ts').Scene, reason?: string, service?: string) =>
      responseText(agent, session, scene, reason, service)
    // Accept the input before creating tasks, withdrawing earlier requests or
    // contacting a model. A failed receipt must leave no runnable work behind.
    const messageId = receipt?.id ?? randomUUID()
    const caseInfo: NonNullable<Message['caseInfo']> = acknowledgement
      ? { backchannel: true }
      : {
          promptVersion: digest(content(agent)).slice(0, 12),
          policyVersion: digest(policy).slice(0, 12),
        }
    const accept = () => {
      if (acknowledgement) stopDraft(session)
      append(session, 'user', text, {
        ...receipt,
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
    if (ctx.commitSession)
      ctx.commitSession(session, accept, messageId, acknowledgement ? lastDraft(session) : undefined)
    else {
      // In-memory runtimes have no receipt store. Normal inputs are flushed
      // with the plan, but an acknowledgement has no further processing.
      accept()
      if (acknowledgement) save()
    }
    if (acknowledgement) return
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
      const planTime = Date.now()
      const planningStarted = performance.now()
      const scoped =
        !switching && (act === 'correct' || act === 'normal') ? refusedIntents(text, session) : undefined
      if (act === 'stop' || act === 'correct' || switching || scoped) {
        if (!switching && act === 'correct' && revisedText(text, state.interruption))
          plans = planTurn(state, agent.id, text, session, ctx.search)
        const reported = tasks.revoke(session, act === 'stop' || !!switching, scoped)
        let unconfirmed = false
        for (const i of session.intents) {
          if (scoped && !scoped.has(i.id)) continue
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
      if (provisional) session.intents.pop()
      if (provisional) {
        const first = plans[0].intent
        for (const { intent } of plans)
          if (intent.parentIntentId === first.id) intent.parentIntentId = provisional.id
        first.id = provisional.id
        first.revision = provisional.revision + 1
      }
      const { reads, trace } = prefetch(
        state,
        policy,
        session,
        plans,
        text,
        'final',
        provisional?.preloads,
        draftReads.remove(provisional),
      )
      const prepared = reads.size
      const planMs = elapsed(planningStarted)
      const empty = { direct: 0, prepared, reused: 0, partial: 0, bound: 0, planMs }
      caseInfo.dispatch = { ...empty, ...trace }
      emit('planning.ready', id, {
        turnId: messageId,
        planMs,
        prepared,
        candidates: plans.filter(directStep).length,
      })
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
        const jobs = tasks.create(session, plan, text, reads)
        const read = reads.get(plan)
        if (read) {
          if (read.value.kind === 'binding') record(trace, read.call)
          if (jobs.length) read.call.taskId = jobs[0].id
        }
        return { plan, jobs }
      })
      function summarize() {
        const result = { ...empty, ...closeHistory(trace) }
        for (const read of reads.values()) {
          if (!read.used) continue
          const index = trace.calls.indexOf(read.call)
          if (index >= 0) result.calls[index] = { ...read.call, outcome: 'reused' }
          if (read.value.kind === 'binding') result.bound++
          else {
            result.reused++
            if (read.partial) result.partial++
          }
        }
        for (const {
          plan,
          jobs: [job],
        } of groups) {
          if (!directStep(plan) || !job?.firstDispatchedAt || job.approval) continue
          record(result, firstDispatch(job, plan.intent.revision, planTime))
          result.direct++
        }
        return result
      }
      const scheduled = groups.flatMap((g) => g.jobs)
      if (scheduled.length) {
        pendingDispatch.set(messageId, summarize)
        await tasks.wait(scheduled, signal)
      }
      signal.throwIfAborted()
      caseInfo.dispatch = summarize()
      pendingDispatch.delete(messageId)
      reads.clear()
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
        const system = systemPrompt(
          prompt ? { ...agent, knowledge: prompt.filterCopies(agent.knowledge) } : agent,
          modelNodes.map((p) => p.model || ''),
        )
        const { node, input } = decision
        const scoped = node.intent.topic
        const prior =
          input || scoped
            ? [{ role: 'user' as const, content: input || node.inputText || text }]
            : history(session, (message) =>
                prompt ? tasks.historyText(session, message, prompt) : message.text,
              )
        const messages = [{ role: 'system' as const, content: system }, ...prior]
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
      pendingDispatch.delete(messageId)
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
      const stats = session.messages.findLast((m) => m.id === interrupted.turnId)?.caseInfo?.dispatch
      if (stats?.calls)
        Object.assign(stats, closeHistory({ calls: stats.calls, dropped: stats.dropped ?? 0 }, 'stale'))
      // The input was durably accepted before a restart. Never rerun a
      // customer turn here: task recovery owns any outstanding side effects.
      const plans = session.intents.filter((i) => i.messageId === interrupted.turnId)
      for (const intent of plans) if (intent.status === 'matched') intent.status = 'cancelled'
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
    task: tasks.task,
    sessionTasks: tasks.sessionTasks,
    reportReceipt: tasks.reportReceipt,
    close() {
      closed = true
      for (const turn of turns.values()) turn.abort()
      draftReads.clear()
      pendingDispatch.clear()
      tasks.close()
    },
  }
}
