import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { Router } from 'express'
import { z } from 'zod'
import { maxReads } from '../agentPolicy.ts'
import { plannerTools, usesPlanner, type PlanningAgent } from '../planning.ts'
import { effectivePolicy, dialogueAct } from './intent.ts'
import { readableRule } from './readFeedback.ts'
import { detectInjection } from './turnSafety.ts'
import type { openStore } from './store.ts'
import type { Session } from '../shared.ts'

const profileSchema = z.strictObject({
  id: z.union([z.literal(''), z.uuid()]),
  version: z.int().nonnegative(),
  name: z.string().trim().min(1).max(60),
  agentId: z.string().trim().min(1).max(128),
  channel: z.enum(['manual', 'voice', 'chat', 'both']),
  modelId: z.string().max(128),
  reviewerId: z.string().max(128),
  instruction: z.string().trim().max(600),
  tools: z.array(z.enum(plannerTools)).min(1).max(plannerTools.length),
  strategy: z.enum(['priority', 'mcts']),
  iterations: z.int().min(16).max(128),
  maxReads: z.int().min(1).max(maxReads),
  parallel: z.int().min(1).max(3),
  timeoutMs: z.int().min(500).max(30000),
  verification: z.enum(['receipt', 'crosscheck']),
  replans: z.int().min(0).max(3),
  fallback: z.enum(['clarify', 'human']),
  format: z.enum(['concise', 'sources']),
})
const revision = z.strictObject({ version: z.int().positive() })
const runSchema = revision.extend({ text: z.string().trim().min(1).max(1200), requestId: z.uuid() })
const stale = '规划配置已变化，请重新载入后再操作。'

export function planningRoutes(
  store: ReturnType<typeof openStore>,
  trial: {
    key: (userId: string, requestId: string) => string
    start: (config: PlanningAgent, id: string, requestId: string) => Session
    send: (id: string, text: string) => Promise<void>
  },
) {
  const { state, emit, commitConfig } = store
  const router = Router()
  function validate(profile: PlanningAgent) {
    const agent = state.agents.find((a) => a.id === profile.agentId)
    if (!agent) throw Error('请选择服务智能体')
    if (new Set(profile.tools).size !== profile.tools.length || profile.parallel > profile.maxReads)
      throw Error('工具不能重复，并行数不能超过查询上限')
    if (profile.instruction && !profile.modelId) throw Error('请为规划指令选择对话模型')
    for (const id of [profile.modelId, profile.reviewerId]) {
      if (id && !state.models.some((m) => m.id === id && m.kind === 'chat'))
        throw Error('请检查规划或评估模型')
    }
    const policy = effectivePolicy(state, agent.id)
    if (profile.tools.some((tool) => !readableRule(state, agent, tool, policy)))
      throw Error('请检查服务智能体、只读能力、意图规则、置信度和审批策略')
    if (profile.channel !== 'manual' && agent.assistance?.readLimit === 0)
      throw Error('服务智能体的辅助查询已关闭，请先核对读取上限')
    const conflict = state.planners?.some(
      (other) =>
        other.id !== profile.id &&
        other.agentId === profile.agentId &&
        [true, false].some(
          (voice) => usesPlanner(profile.channel, voice) && usesPlanner(other.channel, voice),
        ),
    )
    if (conflict) throw Error('该智能体在此渠道已有规划 Agent，请先调整接入范围')
  }
  router.post('/', (req, res) => {
    const input: PlanningAgent = profileSchema.parse(req.body)
    const rows = state.planners ?? []
    const current = rows.find((p) => p.id === input.id)
    if (input.id ? !current || current.version !== input.version : input.version !== 0)
      return res.status(409).json({ error: stale })
    if (!current && rows.length >= 60) throw Error('最多保存 60 个规划 Agent')
    const next = { ...input, id: input.id || randomUUID(), version: input.version + 1 }
    // Disabling an existing binding must remain possible after a permission
    // change. A new run always rechecks the current permissions.
    if (!(
      current &&
      next.channel === 'manual' &&
      current.channel !== 'manual' &&
      isDeepStrictEqual({ ...current, channel: 'manual' }, input)
    ))
      validate(next)
    commitConfig(() => {
      state.planners = current ? rows.map((p) => (p === current ? next : p)) : [...rows, next]
      emit('config.planner.saved', '', {
        plannerId: next.id,
        version: next.version,
        channel: next.channel,
        operator: res.locals.user.name,
      })
    })
    res.status(current ? 200 : 201).json(next)
  })
  router.delete('/:id', (req, res) => {
    const { version } = revision.parse(req.body)
    const current = state.planners?.find((p) => p.id === req.params.id)
    if (!current || current.version !== version) return res.status(409).json({ error: stale })
    if (current.channel !== 'manual')
      return res.status(409).json({ error: '请先切换到仅独立试跑，再删除规划 Agent。' })
    commitConfig(() => {
      state.planners = state.planners!.filter((p) => p !== current)
      emit('config.planner.deleted', '', { plannerId: current.id, version, operator: res.locals.user.name })
    })
    res.json({ ok: true })
  })
  router.post('/:id/runs', async (req, res) => {
    const { version, text, requestId } = runSchema.parse(req.body)
    const id = trial.key(res.locals.user.id, requestId)
    const prior = store.getSession(id)
    if (prior) {
      const input = prior.messages[0]
      if (
        prior.plannerTest?.id !== req.params.id ||
        prior.plannerTest.version !== version ||
        input?.text !== text
      )
        return res.status(409).json({ error: '试跑编号已使用，请核对历史记录' })
      return res.json({ sessionId: id, turnId: input.id, duplicate: true })
    }
    const profile = state.planners?.find((p) => p.id === req.params.id)
    if (!profile || profile.version !== version) return res.status(409).json({ error: stale })
    validate(profile)
    if (detectInjection(text) || dialogueAct(text, state.interruption) !== 'normal')
      throw Error('请填写需要查询的具体业务目标')
    const session = trial.start(profile, id, requestId)
    try {
      await trial.send(id, text)
    } finally {
      if (session.status !== 'ended' && !session.pendingReply)
        store.commitSession(session, () => {
          session.status = 'ended'
          emit('session.end', id, { trial: true })
        })
    }
    res.json({ sessionId: id, turnId: session.messages[0]?.id })
  })
  return router
}
