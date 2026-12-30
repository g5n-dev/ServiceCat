import { check } from './check.ts'
export { check } from './check.ts'
import { validSequence } from '../routing.ts'
import { guardDiscovery, retainedDiscoveryAssets } from './intentDiscovery.ts'
import { additionalBadCases } from '../badcases.ts'
import { topicVariantLimit, topicVariantError } from '../topic.ts'
import { caseConflict, evaluationVersion, sameDefinition } from './evaluationVersion.ts'
import { formalPlanner, formalResult } from './formalEvaluation.ts'
import type { replayRequests } from './replayRequest.ts'
import { prepareEvaluations } from './evaluationContext.ts'
import { checkTopic } from './topic.ts'
import { gated, rollbackRelease } from './release.ts'
import { content, updateProfile } from './phrases.ts'
import { randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { phoneStageLabels, validateWords, type Interruption, type PhoneStage } from '../speech.ts'
import { compareInterruptions, restoreInterruption } from '../interruptionReplay.ts'
import { flowError, parseCondition } from '../flowRules.ts'
import { maxMemoryDays, maxReads } from '../agentPolicy.ts'
import { maxAlternatives, modelRouteIssue } from '../modelRouteRules.ts'
import { cueIds, orchestrationIssue } from '../voiceOrchestration.ts'
import { defaultClarification } from '../clarification.ts'
import { voicePreview } from './voicePreview.ts'
import { Router, type Response } from 'express'
import { z } from 'zod'
import { version } from './seed.ts'
import { isDeepStrictEqual } from 'node:util'
import { needsApproval } from '../capabilityRules.ts'
import { validateSql, sqlSources } from './sql.ts'
import { planPreview, planTurn, previewPlans } from './intent.ts'
import { mockResult, sandboxSchema } from './sandbox.ts'
import { resolveCapability } from './connections.ts'
import { saveConnection, deleteConnection, discoveryConnection } from './connectionConfig.ts'
import { callTool, discoverA2A, discoverMCP, discoverMCPPage, prepare } from './tools.ts'
import type { State, Capability } from '../shared.ts'
import type { openStore } from './store.ts'
import type { createGateway } from './gateway.ts'

export const id = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[\w.:-]+$/)
const name = z.string().trim().min(1).max(100)
const text = z.string().max(50000)
const risk = z.enum(['low', 'medium', 'high'])
const timeoutMs = z.number().int().min(100).max(120000)
const words = z.array(z.string().trim().min(1).max(60)).max(128)
const interruptionProfile = z.strictObject({
  threshold: z.number().min(0.003).max(0.2),
  attackMs: z.number().int().min(20).max(500).multipleOf(20),
  endMs: z.number().int().min(200).max(2000).multipleOf(20),
  adaptive: z.boolean(),
  noiseMultiplier: z.number().min(1).max(8).optional(),
  noiseCeiling: z.number().min(0.003).max(0.2).optional(),
  sustainRatio: z.number().min(0.5).max(1),
  mode: z.enum(['immediate', 'semantic', 'off']),
  backchannels: words,
  corrections: words,
  stops: words,
})
const stages = Object.keys(phoneStageLabels) as PhoneStage[]
const interruptionSettings = interruptionProfile.extend({
  sustainRatio: interruptionProfile.shape.sustainRatio.default(1),
  phone: z.partialRecord(z.enum(stages), interruptionProfile).optional(),
})
const interruptionInput = interruptionSettings.extend({ previous: interruptionSettings.optional() })
const policy = z.object({
  minConfidence: z.number().min(0).max(1),
  approval: z.enum(['all', 'write']),
  timeoutMs,
  retries: z.number().int().min(0).max(5),
  allowPredict: z.boolean(),
  allowInterrupt: z.boolean(),
  maxConcurrent: z.number().int().min(1).max(100),
  agentId: z.string().optional(),
})
const flow = z.object({
  id,
  name,
  enabled: z.boolean(),
  nodes: z
    .array(
      z.object({
        id,
        x: z.number(),
        y: z.number(),
        type: z.enum(['trigger', 'condition', 'capability', 'reply', 'approval', 'model', 'wait', 'handoff']),
        label: name,
        value: text,
      }),
    )
    .max(250),
  edges: z.array(z.object({ id, source: id, target: id, branch: z.enum(['yes', 'no']).optional() })).max(500),
})
const avatar = z.enum(['', 'servicecat:emerald', 'servicecat:blue', 'servicecat:violet', 'servicecat:amber'])
const avatarUpdate = z.strictObject({
  id,
  avatarChange: z.strictObject({ previous: avatar, value: avatar }),
})
const assistance = z.strictObject({
  readLimit: z.int().min(0).max(maxReads),
  memoryDays: z.int().min(0).max(maxMemoryDays),
  feedback: z.boolean(),
  strictFacts: z.boolean(),
})
const modelRoute = z.strictObject({
  alternatives: z.array(z.string().min(1).max(128)).max(maxAlternatives),
  preferMs: z.number(),
})
const voiceOrchestration = z.strictObject({
  reflexModelId: z.string().max(128),
  historyLimit: z.int(),
  delayMs: z.int(),
  timeoutMs: z.int(),
  trigger: z.enum(['all', 'matched']),
  fallback: z.enum(['local', 'skip']),
  delivery: z.enum(['early', 'final']),
  style: z.enum(['warm', 'brief']),
  signals: z.array(z.enum(cueIds)).min(1).max(cueIds.length),
})
const promptLine = z.string().trim().min(1).max(240)
const clarification = z.strictObject({
  minConfidence: z.number().min(0).max(1),
  mergeReads: z.boolean(),
  low: promptLine,
  conflict: promptLine,
  choice: promptLine,
  collision: promptLine,
  slots: promptLine,
  competing: promptLine,
})
const additionalReplies = z.array(z.string().trim().min(1).max(500)).max(topicVariantLimit - 1)
const topicSettings = z.strictObject({
  enabled: z.boolean(),
  roots: z.array(id).max(100),
  redirectAfter: z.int().min(1).max(10),
  redirect: z.string().trim().max(500),
  boundary: z.string().trim().max(500),
  redirectVariants: additionalReplies.optional(),
  boundaryVariants: additionalReplies.optional(),
})
const schemas = {
  agents: z.object({
    id,
    name,
    enabled: z.boolean(),
    description: text,
    prompt: text,
    knowledge: text,
    modelId: text,
    assistance: assistance.optional(),
    voiceOrchestration: voiceOrchestration
      .nullable()
      .transform((value) => value ?? undefined)
      .optional(),
    modelRoute: modelRoute
      .nullable()
      .transform((value) => value ?? undefined)
      .optional(),
    flowId: text.optional(),
    capabilityIds: z.array(id),
    clarification: clarification.optional(),
    topic: topicSettings.optional(),
    avatar: z.string().max(250).optional(),
  }),
  flows: flow,
  capabilities: z.object({
    id,
    name,
    enabled: z.boolean(),
    description: text,
    risk,
    connectionId: id.optional(),
    kind: z.enum(['builtin', 'http', 'mcp', 'a2a', 'sql']),
    source: z.string().trim().max(64).optional(),
    query: z.string().trim().max(4096).optional(),
    replyPath: z
      .string()
      .trim()
      .max(256)
      .regex(/^[\w-]+(?:\.[\w-]+)*$/)
      .optional(),
    a2aVersion: z.enum(['1.0', '0.3']).optional(),
    url: z.string().max(4096).optional(),
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).optional(),
    tool: text.optional(),
    secret: z.string().max(4096).optional(),
    timeoutMs,
    schema: text.optional(),
    body: text.optional(),
    idempotent: z.boolean().optional(),
  }),
  rules: z.object({
    prefetch: z.boolean().optional(),
    id,
    name,
    enabled: z.boolean(),
    type: id,
    keywords: z.array(name).min(1).max(100),
    capabilityId: text,
    risk,
    priority: z.number().int().min(0).max(1000),
    parentId: id.optional(),
  }),
  evaluations: z.object({
    id,
    text: text.trim().min(1),
    expected: z.string().trim().max(1050).refine(validSequence),
    agentId: id,
  }),
}
// Avatars have their own update path. Phrases are managed by the prompt
// editor. Compare only the fields the ordinary agent form replaces.
const agentForm = schemas.agents.omit({ avatar: true })
function known(state: State, key: 'agents' | 'models' | 'flows' | 'capabilities', id: string) {
  return state[key].some((it) => it.id === id)
}
function validateFlow(state: State, draft: State['flows'][number]) {
  const issue = flowError(draft, state.rules)
  if (issue) throw new Error(issue)
  for (const node of draft.nodes)
    if (node.type === 'capability' && node.value.trim())
      check(known(state, 'capabilities', node.value.trim()), '流程引用了不存在的能力')
}

// Check references before the rule disappears. A bare, unqualified intent
// must not silently become a keyword when an operator renames its rule.
function checkRuleChange(state: State, removed?: string, added?: string) {
  for (const flow of state.flows) {
    for (const node of flow.nodes) {
      if (node.type === 'trigger') check(node.value.trim() !== removed, '请先解除流程与触发意图的绑定')
      if (node.type !== 'condition') continue
      if (node.value.trim() === added) throw new Error('新增意图与流程关键词重名，请先将条件改为 text=关键词')
      const parsed = parseCondition(node.value, state.rules)
      if (typeof parsed !== 'string' && parsed.field === 'intent')
        check(parsed.value !== removed, '请先解除流程与条件意图的绑定')
    }
  }
}

function references(state: State) {
  for (const profile of state.planners ?? [])
    check(known(state, 'agents', profile.agentId), '仍有规划 Agent 绑定此智能体，请先调整规划配置')
  const chats = new Set(state.models.filter((model) => model.kind === 'chat').map((model) => model.id))
  for (const a of state.agents) {
    // Restored versions bypass form parsing. Validate the merged group so
    // an edit by a legacy client cannot duplicate an existing alternative.
    if (a.topic && (a.topic.redirectVariants !== undefined || a.topic.boundaryVariants !== undefined)) {
      const config = topicSettings.parse(a.topic)
      const issue = topicVariantError(config)
      if (issue) throw new Error(issue)
    }
    checkTopic(a.topic, state.rules)
    if (a.assistance !== undefined) assistance.parse(a.assistance)
    if (a.voiceOrchestration !== undefined) {
      voiceOrchestration.parse(a.voiceOrchestration)
      const issue = orchestrationIssue(a, chats)
      if (issue) throw new Error(issue)
    }
    if (a.clarification !== undefined) clarification.parse(a.clarification)
    check(!a.modelId || chats.has(a.modelId), '请检查智能体绑定的模型')
    if (a.modelRoute !== undefined) {
      // A restored version doesn't pass through the agent form schema.
      modelRoute.parse(a.modelRoute)
      const issue = modelRouteIssue(a, chats)
      if (issue) throw new Error(issue)
    }
    check(!a.flowId || known(state, 'flows', a.flowId), '请先解除智能体与流程的绑定')
    check(
      a.capabilityIds.every((c) => known(state, 'capabilities', c)),
      '请检查智能体授权的能力',
    )
  }
  const byId = new Map(state.rules.map((rule) => [rule.id, rule]))
  for (const rule of state.rules) {
    const path = new Set([rule.id])
    let parentId = rule.parentId
    while (parentId) {
      const ancestor = byId.get(parentId)
      check(ancestor, '父意图不存在，请先解除关联')
      check(!path.has(parentId), '意图不能循环嵌套')
      path.add(parentId)
      check(path.size <= 8, '最多支持八层意图')
      parentId = ancestor.parentId
    }
  }
  for (const r of state.rules)
    check(!r.capabilityId || known(state, 'capabilities', r.capabilityId), '请检查意图规则绑定的能力')
  for (const f of state.flows)
    for (const n of f.nodes)
      if (n.type === 'capability' && n.value.trim())
        check(known(state, 'capabilities', n.value.trim()), '流程引用了不存在的能力')
  check(!state.policy.agentId || known(state, 'agents', state.policy.agentId), '请检查策略生效的智能体')
  check(
    state.sessions.every((s) => s.status === 'ended' || known(state, 'agents', s.agentId)),
    '仍有会话在使用该智能体',
  )
}
export function parsePolicy(state: State, value: unknown) {
  const next = policy.parse(value)
  references({ ...state, policy: next })
  return next
}
function secretFor(saved: Capability | undefined, url: string, secret?: string) {
  if (secret?.trim()) return
  if (saved?.secret) check(saved.url === url, '变更接口地址需要重新输入凭证')
}
function external(item: Capability) {
  if (item.schema?.trim()) JSON.parse(item.schema)
  if (item.body?.trim()) {
    const body = JSON.parse(item.body)
    if (item.kind === 'sql')
      check(body && typeof body === 'object' && !Array.isArray(body), '请求参数必须为 JSON 对象')
    if (item.kind === 'a2a')
      check(typeof body?.text === 'string' && body.text.trim(), 'A2A 消息必须包含非空 text 字段')
  }
  if (item.kind === 'sql') {
    validateSql(item)
    return ''
  }
  check(item.url, '请填写服务地址')
  const u = new URL(item.url)
  check(
    !u.username &&
      !u.password &&
      !u.hash &&
      (u.protocol === 'https:' ||
        (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname))),
    '请使用 HTTPS 或本机 HTTP 地址',
  )
  if (item.kind === 'http') check(item.method, '请选择请求方法')
  if (item.kind === 'mcp') check(item.tool?.trim(), '请填写工具名')

  return item.url
}
const trial = z
  .object({
    capability: schemas.capabilities.extend({ clearSecret: z.boolean().optional() }),
    input: z.record(z.string(), z.unknown()),
    confirm: z.boolean(),
    sandbox: sandboxSchema.optional(),
  })
  .strict()
function routedAgents(agents: State['agents']) {
  return new Map(
    agents
      .filter((a) => a.modelRoute)
      .map(({ id, enabled, modelId, modelRoute }) => [id, { enabled, modelId, modelRoute }] as const),
  )
}
export function configuration(
  store: ReturnType<typeof openStore>,
  gateway: ReturnType<typeof createGateway>,
  respond: ReturnType<typeof replayRequests>,
  search?: (text: string) => import('../knowledge.ts').Match[],
  entryAgent?: () => string | undefined,
) {
  function checkAgentBindings(
    agents: State['agents'],
    res: Response,
    routeConfirmed = true,
    voiceConfirmed = true,
  ) {
    const voiceBindings = (items: State['agents']) =>
      new Map(
        items
          .filter((a) => a.voiceOrchestration)
          .map((a) => [a.id, [a.enabled, a.modelId, a.voiceOrchestration]] as const),
      )
    if (!isDeepStrictEqual(voiceBindings(agents), voiceBindings(state.agents))) {
      if (res.locals.user.role !== 'admin') {
        res.status(403).json({ error: '仅管理员可以更改语音编排' })
        return false
      }
      if (!voiceConfirmed) {
        res.status(409).json({ error: '请先核对语音编排，再更改主模型或启停状态。' })
        return false
      }
    }
    if (res.locals.user.role !== 'admin') {
      const hosts = new Set(state.planners?.map((p) => p.agentId))
      const scopes = (items: State['agents']) =>
        new Map(
          items
            .filter((a) => hosts.has(a.id))
            .map((a) => [a.id, [a.enabled, a.flowId, a.topic?.enabled, a.capabilityIds]]),
        )
      if (!isDeepStrictEqual(scopes(agents), scopes(state.agents))) {
        res.status(403).json({ error: '仅管理员可更改规划 Agent 使用的智能体授权。' })
        return false
      }
      const protectedAgents = (items: State['agents']) =>
        new Map(
          items
            .filter((a) => a.assistance)
            .map(
              (a) =>
                [
                  a.id,
                  [a.assistance, a.enabled, a.modelId, a.capabilityIds, a.flowId, !!a.topic?.enabled],
                ] as const,
            ),
        )
      if (!isDeepStrictEqual(protectedAgents(agents), protectedAgents(state.agents))) {
        res.status(403).json({ error: '仅管理员可更改智能体辅助策略及其授权。' })
        return false
      }
      const settings = (items: State['agents']) =>
        new Map(items.filter((a) => a.clarification).map((a) => [a.id, a.clarification]))
      if (!isDeepStrictEqual(settings(agents), settings(state.agents))) {
        res.status(403).json({ error: '仅管理员可更改消歧话术与识别阈值。' })
        return false
      }
    }
    // Protect all paths that can add destinations, including restoring a snapshot.
    if (!isDeepStrictEqual(routedAgents(state.agents), routedAgents(agents))) {
      if (res.locals.user.role !== 'admin') {
        res.status(403).json({ error: '仅管理员可以更改多模型路由' })
        return false
      }
      if (!routeConfirmed) {
        res.status(409).json({ error: '请先核对多模型路由，再更改主模型或启停状态。' })
        return false
      }
    }
    checkBinding(agents)
    return true
  }
  function checkBinding(agents: State['agents']) {
    const bound = entryAgent?.()
    check(!bound || agents.some((a) => a.id === bound && a.enabled), '请先关闭对外服务或更换绑定的智能体')
  }
  const { state, emit } = store
  function interruptionRegression(next: Interruption) {
    if (!state.release?.config.protectInterruptions || next === state.interruption) return
    const { suite, regressions } = compareInterruptions(state.interruption, next)
    if (regressions.length) return { error: '打断回归检查未通过，已保留当前设置。', suite, regressions }
  }
  const router = Router()
  const actor = new AsyncLocalStorage<string>()
  router.use((_req, res, next) => actor.run(res.locals.user.name, next))
  function commit(type: string, changes: Partial<State>, key?: string) {
    store.commitConfig(() => {
      Object.assign(state, changes)
      emit('config.' + type, '', { operator: actor.getStore(), key })
    })
  }
  router.get('/sql/sources', (_req, res) => {
    res.json({ sources: sqlSources(store.sqlDir) })
  })
  router.post('/connections', (req, res) => {
    const { connections, id } = saveConnection(state, req.body, gateway.encrypt)
    commit('connections.saved', { connections }, id)
    res.json({ ok: true, id })
  })
  router.delete('/connections/:id', (req, res) => {
    const connections = deleteConnection(state, req.params.id)
    commit('connections.deleted', { connections }, req.params.id)
    res.json({ ok: true })
  })
  router.post('/agents', (req, res, next) => {
    if (req.body?.avatarChange === undefined) return next()
    const {
      id,
      avatarChange: { previous, value },
    } = avatarUpdate.parse(req.body)
    const current = state.agents.find((agent) => agent.id === id)
    if (!current) return res.status(404).json({ error: '智能体不存在' })
    const existing = current.avatar ?? ''
    if (!avatar.safeParse(existing).success)
      return res.status(409).json({ error: '此智能体已有其他头像配置，无法在此修改' })
    if (previous !== existing) return res.status(409).json({ error: '虚拟形象已更新，请刷新后重试' })
    if (value !== existing) {
      const updated = { ...current }
      if (value) updated.avatar = value
      else delete updated.avatar
      commit(
        'agents.saved',
        { agents: state.agents.map((agent) => (agent === current ? updated : agent)) },
        id,
      )
    }
    res.json({ ok: true, id })
  })
  for (const key of Object.keys(schemas) as (keyof typeof schemas)[]) {
    router.post('/' + key, (req, res) => {
      const item = schemas[key].parse(req.body)
      // This check is specific to a draft carried over from discovery.
      // The origin is not part of the saved intent rule.
      if (
        key === 'rules' &&
        req.body.discovery !== undefined &&
        !guardDiscovery(state, req.body.discovery, res)
      )
        return
      const current = state[key].find((x) => x.id === item.id)
      if (
        key === 'evaluations' &&
        !sameDefinition(
          state.evaluations.find((e) => e.id === item.id),
          req.body.previous,
        )
      )
        return res.status(409).json(caseConflict)
      if (key === 'evaluations' && current && 'origin' in current && current.origin)
        Object.assign(item, { origin: current.origin })
      if (key === 'agents' && req.body.previous !== undefined) {
        const base = req.body.previous === null ? null : agentForm.parse(req.body.previous)
        const saved = current ? agentForm.parse(current) : null
        if (!isDeepStrictEqual(base, saved))
          return res.status(409).json({ error: '智能体配置已更新，请重新打开后核对修改。' })
      }
      // Explicit null disables routing. Older clients omit the field on unrelated edits.
      if ('prompt' in item) {
        if (req.body.voiceOrchestration === null) delete item.voiceOrchestration
        else if (!item.voiceOrchestration && current && 'prompt' in current && current.voiceOrchestration)
          item.voiceOrchestration = current.voiceOrchestration
        if (req.body.modelRoute === null) delete item.modelRoute
        else if (!item.modelRoute && current && 'prompt' in current && current.modelRoute)
          item.modelRoute = current.modelRoute
      }
      if ('prompt' in item && current && 'prompt' in current && current.assistance && !item.assistance)
        item.assistance = current.assistance
      if ('prompt' in item && item.assistance && !Object.values(item.assistance).some(Boolean))
        delete item.assistance
      // Older clients can still edit the agent without silently removing
      // configured boundaries. Disabling a topic requires an explicit flag.
      if ('prompt' in item && current && 'prompt' in current) {
        if (current.clarification && !item.clarification) item.clarification = current.clarification
        if (current.topic && !item.topic) item.topic = current.topic
        else if (current.topic && item.topic) {
          // Omission preserves stored choices. Send [] to return to one reply.
          for (const key of ['boundaryVariants', 'redirectVariants'] as const) {
            if (!item.topic[key] && current.topic[key]) item.topic[key] = current.topic[key]
          }
        }
        // A stale full form cannot undo a separate avatar edit, including a reset.
        // Keep explicit legacy avatar updates available to existing API clients.
        if (
          item.avatar === undefined ||
          current.avatar?.startsWith('servicecat:') ||
          item.avatar.startsWith('servicecat:')
        ) {
          if (current.avatar === undefined) delete item.avatar
          else item.avatar = current.avatar
        }
      }
      if ('kind' in item) {
        const old = state.capabilities.find((x) => x.id === item.id)
        if (old?.kind === 'builtin' || item.kind === 'builtin') {
          check(
            old?.kind === 'builtin' && item.kind === 'builtin' && old.risk === item.risk,
            '内置能力的类型及风险等级固定',
          )
          check(!item.connectionId, '内置能力不能绑定连接器')
          item.secret = undefined
        } else if (item.kind === 'sql') {
          external(item)
          item.secret = undefined
        } else if (item.connectionId) {
          check(!item.secret, '请使用连接器设置的地址与凭据')
          external(resolveCapability(state, item))
          item.secret = undefined
        } else {
          const url = external(item)
          if (req.body.clearSecret === true) item.secret = undefined
          else {
            secretFor(old, url, item.secret)
            item.secret = item.secret?.trim() ? gateway.encrypt(item.secret.trim()) : old?.secret
          }
        }
      }
      if ('nodes' in item) validateFlow(state, item)
      // Older editors omit prefetch. Keep an explicit opt-out until an editor enables it.
      if (
        'keywords' in item &&
        item.prefetch === undefined &&
        current &&
        'keywords' in current &&
        current.prefetch === false
      )
        item.prefetch = false
      if ('keywords' in item) {
        check(!state.rules.some((r) => r.id !== item.id && r.type === item.type), '意图标识重复')
        const oldType = current && 'keywords' in current ? current.type : undefined
        if (item.type !== oldType) checkRuleChange(state, oldType, item.type)
      }
      const list = [...state[key]]
      if (current) list[list.indexOf(current)] = item
      else list.push(item)
      if (
        key === 'agents' &&
        !checkAgentBindings(
          list as State['agents'],
          res,
          req.body.modelRoute !== undefined,
          req.body.voiceOrchestration !== undefined,
        )
      )
        return
      const next = { ...state, [key]: list }
      references(next)
      if ('prompt' in item && current && 'prompt' in current) {
        const previous = { ...current }
        if (current.prompt !== item.prompt)
          updateProfile(
            next,
            previous,
            { ...content(current), prompt: item.prompt },
            '智能体配置更新',
            actor.getStore() || '',
            true,
          )
        Object.assign(item, { phrases: previous.phrases })
      }
      commit(key + '.saved', { [key]: list, promptProfiles: next.promptProfiles }, item.id)
      res.json({ ok: true, id: item.id })
    })
    router.delete('/' + key + '/:id', (req, res) => {
      const current = state[key].find((i) => i.id === req.params.id)
      if (
        key === 'evaluations' &&
        !sameDefinition(
          state.evaluations.find((e) => e.id === req.params.id),
          req.body?.previous,
        )
      )
        return res.status(409).json(caseConflict)
      check(current, '记录不存在')
      if ('keywords' in current) checkRuleChange(state, current.type)
      if ('kind' in current) check(current.kind !== 'builtin', '内置能力可停用')
      const list = state[key].filter((i) => i !== current)
      if (key === 'agents') check(list.length, '至少保留一个智能体')
      if (key === 'agents' && !checkAgentBindings(list as State['agents'], res)) return
      references({ ...state, [key]: list })
      const changes: Partial<State> = { [key]: list }
      if (key === 'agents')
        changes.promptProfiles = state.promptProfiles?.filter((p) => p.agentId !== current.id)
      commit(key + '.deleted', changes, current.id)
      res.json({ ok: true })
    })
  }
  // Apply the full draft against its original snapshot. Never merge two operators'
  // edits by array position or accidentally overwrite a changed keyword or mapping.
  const priorities = z.object({
    base: z.array(schemas.rules),
    rules: z.array(schemas.rules.pick({ id: true, priority: true, parentId: true })),
  })
  for (const mode of ['apply', 'preview'])
    router.post('/rules/priority/' + mode, (req, res) => {
      const { base, rules } = priorities.parse(req.body)
      if (!isDeepStrictEqual(base, JSON.parse(JSON.stringify(state.rules)))) {
        res.status(409).json({ error: '意图规则已更新，请重新加载后再试' })
        return
      }
      const draft = new Map(rules.map((r) => [r.id, r]))
      check(draft.size === rules.length && draft.size === state.rules.length, '请提交完整且不重复的意图列表')
      const next = state.rules.map((rule) => {
        const item = draft.get(rule.id)
        check(item, '意图列表不一致')
        const updated = { ...rule, priority: item.priority }
        if (item.parentId) updated.parentId = item.parentId
        else delete updated.parentId
        return updated
      })
      const ctx = { ...state, rules: next }
      references(ctx)
      if (mode === 'preview') {
        const { agentId, text } = z
          .object({ agentId: id, text: z.string().trim().min(1).max(2000) })
          .parse(req.body)
        check(
          state.agents.some((a) => a.id === agentId && a.enabled),
          '请选择已启用的智能体',
        )
        res.json({ intents: planTurn(ctx, agentId, text, undefined, search).map((p) => p.intent) })
        return
      }
      if (!isDeepStrictEqual(next, state.rules)) {
        const snapshot = version(state, '意图优先级与层级调整前自动备份')
        commit('rules.priority', { versions: [snapshot, ...state.versions], rules: next }, snapshot.id)
      }
      res.json({ ok: true })
    })
  router.post('/interruption', (req, res) => {
    const { previous, ...cfg } = interruptionInput.parse(req.body)
    if (previous?.phone && !Object.keys(previous.phone).length) delete previous.phone
    if (previous && !isDeepStrictEqual(previous, state.interruption))
      return res.status(409).json({ error: '打断策略已更新，请放弃修改后重新核对。' })
    // Older clients know only the shared settings. Explicit {} opts every
    // stage back into inheritance and has the same stored shape as a legacy profile.
    if (!cfg.phone && state.interruption.phone) cfg.phone = state.interruption.phone
    else if (cfg.phone && !Object.keys(cfg.phone).length) delete cfg.phone
    const conflict = validateWords(cfg)
    if (conflict) throw new Error(conflict)
    for (const stage of stages) {
      const profile = cfg.phone?.[stage]
      const problem = profile && validateWords(profile)
      if (problem) throw new Error(phoneStageLabels[stage] + ' · ' + problem)
    }
    const blocked = interruptionRegression(cfg)
    if (blocked) return res.status(409).json(blocked)
    commit('interruption.saved', { interruption: cfg })
    res.json(cfg)
  })
  router.post('/policy', (req, res) => {
    if (gated(state, res)) return
    const next = policy.parse(req.body)
    if (
      req.body.previous !== undefined &&
      !isDeepStrictEqual(policy.parse(req.body.previous), policy.parse(state.policy))
    )
      return res.status(409).json({ error: '运行策略已更新，请重置后核对修改。' })
    references({ ...state, policy: next })
    commit('policy.saved', { policy: next })
    res.json(next)
  })
  const discovery = z.strictObject({
    id: id.optional(),
    connectionId: id.optional(),
    url: z.string().trim().min(1).max(4096),
    secret: z.string().trim().max(4096).optional(),
    clearSecret: z.boolean().optional(),
  })
  function discoveryAuth(kind: 'mcp' | 'a2a', body: unknown) {
    const options = discovery.parse(body)
    const { url, secret, clearSecret } = options
    const connection = discoveryConnection(state, kind, options)
    if (connection)
      return {
        url: connection.url,
        token: connection.secret ? gateway.decrypt(connection.secret) : '',
        connection,
      }
    const saved = state.capabilities.find((c) => c.id === options.id)
    let token = clearSecret ? '' : secret || ''
    if (!clearSecret && !token && saved?.secret) {
      check(
        saved.kind === kind &&
          saved.url &&
          (kind === 'a2a' ? new URL(saved.url).origin === new URL(url).origin : saved.url === url),
        '变更接口地址需要重新输入凭证',
      )
      token = gateway.decrypt(saved.secret)
    }
    return { url, token, connection: undefined }
  }
  // Store no pages or sessions in the workspace. Resume an authenticated
  // upstream session only under the original tenant, operator and credentials.
  const directoryScope = randomUUID()
  const pagedDiscovery = discovery.extend({
    paged: z.literal(true),
    pageToken: z.string().min(1).max(24000).optional(),
  })
  router.post('/mcp/discover', async (req, res) => {
    if (req.body?.paged !== true) {
      const { url, token, connection } = discoveryAuth('mcp', req.body)
      res.json({ tools: await discoverMCP(url, token, connection) })
      return
    }
    const { paged: _, pageToken, ...body } = pagedDiscovery.parse(req.body)
    const { url, token, connection } = discoveryAuth('mcp', body)
    const scope = JSON.stringify([
      'mcp-directory',
      directoryScope,
      res.locals.user.id,
      url,
      token,
      connection,
    ])
    let resume
    if (pageToken) {
      try {
        const page = JSON.parse(gateway.decrypt(pageToken, scope))
        if (page.expires <= Date.now()) throw Error()
        resume = page.next
      } catch {
        throw Error('分页已失效，请重新发现工具')
      }
    }
    const { tools, continuation } = await discoverMCPPage(url, token, connection, resume)
    let nextPageToken
    if (continuation) {
      const payload = JSON.stringify({ expires: Date.now() + 180000, next: continuation })
      check(Buffer.byteLength(payload) <= 16384, 'MCP 分页标识无效')
      nextPageToken = gateway.encrypt(payload, scope)
    }
    res.json({ tools, nextPageToken })
  })
  router.post('/a2a/discover', async (req, res) => {
    const { url, token, connection } = discoveryAuth('a2a', req.body)
    res.json(await discoverA2A(url, token, connection))
  })
  router.post('/capabilities/test', async (req, res) => {
    const { capability: draft, input, confirm, sandbox } = trial.parse(req.body)
    check(!draft.connectionId || !draft.secret, '请使用连接器设置的地址与凭据')
    const cap = resolveCapability(state, draft)
    const connection = state.connections?.find((c) => c.id === draft.connectionId)
    const saved = state.capabilities.find((c) => c.id === cap.id)
    check(cap.kind !== 'builtin' && saved?.kind !== 'builtin', '仅支持外部能力试调用')
    check(Buffer.byteLength(JSON.stringify(input)) <= 65536, '试调用参数不能超过 64 KiB')
    if (sandbox) {
      const start = performance.now()
      external(cap)
      prepare(cap, input)
      const result = mockResult(sandbox, cap, input)
      res.json({ result, sandbox: true, elapsedMs: Math.round(performance.now() - start) })
      return
    }
    check(confirm || (!needsApproval(cap) && state.policy.approval !== 'all'), '请先确认本次真实调用')
    const url = external(cap)
    if (cap.kind !== 'sql' && !connection && !draft.clearSecret) secretFor(saved, url, draft.secret)
    const token =
      cap.kind === 'sql'
        ? ''
        : connection
          ? connection.secret
            ? gateway.decrypt(connection.secret)
            : ''
          : draft.clearSecret
            ? ''
            : draft.secret?.trim() || (saved?.secret ? gateway.decrypt(saved.secret) : '')
    const controller = new AbortController()
    const abort = () => controller.abort()
    res.on('close', abort)
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(cap.timeoutMs)])
    const start = performance.now()
    try {
      const result = await callTool(cap, input, randomUUID(), token, signal, connection, {
        sqlDir: store.sqlDir,
      })
      check(result !== undefined, '外部接口没有返回结果')
      res.json({ result, elapsedMs: Math.round(performance.now() - start) })
    } catch (error) {
      if (signal.aborted) throw new Error('试调用超时，请先核实外部结果')
      throw error
    } finally {
      res.off('close', abort)
    }
  })
  router.post('/preview', (req, res) => {
    if (req.body?.voice !== undefined) {
      const sample = z
        .strictObject({
          agentId: id,
          text: z.string().trim().min(1).max(512),
          voice: z.strictObject({
            flowId: z.string().max(128),
            minConfidence: z.number().min(0).max(1).optional(),
            confidence: z.number().min(0).max(1).optional(),
            alternative: z.string().trim().min(1).max(500).optional(),
          }),
        })
        .parse(req.body)
      const agent = state.agents.find((a) => a.id === sample.agentId)
      check(agent, '智能体不存在')
      const { flowId, minConfidence, confidence, alternative } = sample.voice
      check(!flowId || known(state, 'flows', flowId), '流程不存在')
      const clarification = agent.clarification ?? defaultClarification
      const draft = {
        ...agent,
        flowId,
        clarification: { ...clarification, minConfidence: minConfidence ?? clarification.minConfidence },
      }
      return res.json(
        voicePreview(state, draft, sample.text, search, {
          confidence,
          ...(alternative && { alternatives: [{ text: alternative }] }),
        }),
      )
    }
    const {
      agentId,
      text: message,
      flow: draft,
      evaluationId,
    } = z
      .object({ agentId: id, text: text.min(1), flow: flow.optional(), evaluationId: id.optional() })
      .parse(req.body)
    if (evaluationId) {
      check(!draft, '编辑用例时不能同时预览流程草稿')
      const saved = state.evaluations.find((item) => item.id === evaluationId)
      if (!sameDefinition(saved, req.body.previous)) return res.status(409).json(caseConflict)
      if (!saved) return res.status(409).json({ error: '本批用例已变化，请重新选择。' })
      // Resolve the origin on the server. A changed input is a standalone
      // trial even when the original evaluation used a session prefix.
      const context = prepareEvaluations(state, search)({ ...saved, agentId, text: message })
      return res.json({
        ...previewPlans(context.plan()),
        contextCount: context.contextCount,
        contextError: context.contextError,
      })
    }
    if (draft) validateFlow(state, draft)
    const ctx = draft
      ? {
          ...state,
          flows: [{ ...draft, enabled: true }, ...state.flows],
          agents: state.agents.map((a) => (a.id === agentId ? { ...a, flowId: draft.id } : a)),
        }
      : state
    res.json(planPreview(ctx, agentId, message, search))
  })
  function currentSuite(token: unknown) {
    return token === undefined || token === evaluationVersion(state.evaluations)
  }
  router.post('/evaluations/run', (req, res) => {
    const input = z
      .strictObject({
        ids: z.array(id).min(1).max(30).optional(),
        evaluationVersion: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional(),
      })
      .parse(req.body ?? {})
    if (!currentSuite(input.evaluationVersion)) return res.status(409).json(caseConflict)
    const ids = input.ids && new Set(input.ids)
    const suite = ids ? state.evaluations.filter((item) => ids.has(item.id)) : state.evaluations
    if (input.ids && (ids?.size !== input.ids.length || suite.length !== input.ids.length))
      return res.status(409).json({ error: '本批用例已变化，请重新选择。' })
    return respond(req, res, async (replay) => {
      const results = await formalPlanner(state, replay).evaluate(suite)
      if (!ids) return formalResult(results, () => commit('evaluations.run', { evaluations: results }))
      const updated = new Map(results.map((item) => [item.id, item]))
      const evaluations = state.evaluations.map((item) => updated.get(item.id) ?? item)
      return formalResult(results, () => commit('evaluations.batch', { evaluations }))
    })
  })
  // Publishing and rollback also depend on the live release gate and
  // backups. They can change without affecting a routing configuration.
  function releaseGuard() {
    const { versions, release, policyRevision } = state
    return () =>
      versions === state.versions && release === state.release && policyRevision === state.policyRevision
  }
  function checkVersion(value: unknown) {
    const { expectedVersion } = z
      .object({ expectedVersion: z.int().nonnegative().optional() })
      .parse(value ?? {})
    return expectedVersion === undefined || expectedVersion === (state.workspaceHistory?.[0]?.seq ?? 0)
  }
  const versionConflict = { error: '工作区版本已更新，请重新核对变更' }
  router.post('/versions', (req, res) => {
    if (!checkVersion(req.body)) return res.status(409).json(versionConflict)
    if (!currentSuite(req.body?.evaluationVersion)) return res.status(409).json(caseConflict)
    const { note, checkBadCases } = z
      .object({
        note: z.string().trim().min(1).max(300),
        checkBadCases: z.boolean().optional(),
      })
      .parse(req.body)
    return respond(
      req,
      res,
      async (replay) => {
        const planner = formalPlanner(state, replay)
        const evaluations = await planner.evaluate()
        if (!evaluations.length || !evaluations.every((e) => e.passed)) {
          return formalResult(
            { error: '回归测试未通过，请先检查测试评估' },
            () => commit('evaluations.run', { evaluations }),
            400,
          )
        }
        const extra = checkBadCases || state.release?.config.enabled ? additionalBadCases(state) : []
        const failed = await planner.firstFailure(extra)
        if (failed)
          return formalResult(
            { error: '已标注的 Badcase 未通过，未保存快照', badCaseId: failed.id },
            undefined,
            409,
          )
        const v = version(state, note)
        return formalResult(v, () =>
          store.commitConfig(() => {
            state.evaluations = evaluations
            state.versions = [v, ...state.versions]
            emit('config.evaluations.run', '', { operator: actor.getStore() })
            emit('config.version.created', '', {
              operator: actor.getStore(),
              key: v.id,
              evaluations: evaluations.length,
              additionalCases: extra.length,
            })
          }),
        )
      },
      releaseGuard(),
    )
  })
  router.post('/versions/:id/rollback', (req, res) => {
    if (!checkVersion(req.body)) return res.status(409).json(versionConflict)
    if (!currentSuite(req.body?.evaluationVersion)) return res.status(409).json(caseConflict)
    const target = state.versions.find((v) => v.id === req.params.id)
    const protectedPolicy = !!state.release?.config.enabled
    // The confirmation may have been open while another admin changed the gate.
    // Older clients omit this precondition. The live gate always decides access.
    const { expectedScope } = z
      .object({ expectedScope: z.enum(['policy', 'workspace']).optional() })
      .parse(req.body ?? {})
    if (expectedScope && expectedScope !== (protectedPolicy ? 'policy' : 'workspace')) {
      res.status(409).json({ error: '上线门禁已变更，请重新核对回滚范围' })
      return
    }
    const release = target && rollbackRelease(state, target, res.locals.user.name)
    if (protectedPolicy && !release) {
      res.status(409).json({ error: '仅可回滚当前发布的原始备份' })
      return
    }
    check(target, '找不到指定版本')
    // A policy release never changes the rest of the workspace. Reverting it
    // must preserve edits made to unrelated workflows and agents since then.
    const policy = { ...target.policy }
    const { flows, rules, agents, interruption: snapshot } = protectedPolicy ? state : structuredClone(target)
    const interruption = protectedPolicy
      ? state.interruption
      : restoreInterruption(state.interruption, snapshot)
    const blocked = interruptionRegression(interruption)
    if (blocked) return res.status(409).json(blocked)
    const next = { ...state, policy, flows, rules, agents, interruption }
    if (!checkAgentBindings(agents, res)) return
    references(next)
    // Evaluate both configurations now, on the same ordered set of formal cases.
    // A stale result or an existing failure must not prevent recovery.
    return respond(
      req,
      res,
      async (replay) => {
        const candidate = formalPlanner(next, replay)
        const baseline = formalPlanner(state, replay)
        const evaluations = await candidate.evaluate()
        const live = await baseline.evaluate()
        if (evaluations.some((item, index) => live[index].passed && !item.passed))
          return formalResult({ error: '回滚会导致已通过的正式用例失败，已保留当前配置' }, undefined, 400)
        const regression = await candidate.firstFailure(additionalBadCases(state), baseline.check)
        if (regression)
          return formalResult(
            { error: '回滚会导致已通过的 Badcase 失败，已保留当前配置', badCaseId: regression.id },
            undefined,
            409,
          )
        const backup = version(state, '回滚前自动备份')
        return formalResult({ ok: true }, () => {
          // A new live session or a binding can appear during planning.
          checkBinding(agents)
          references({ ...state, policy, flows, rules, agents, interruption })
          commit(
            'version.rollback',
            {
              policy,
              flows,
              rules,
              agents,
              interruption,
              evaluations,
              versions: [backup, ...state.versions],
              ...(release ? { release } : {}),
            },
            target.id,
          )
        })
      },
      releaseGuard(),
    )
  })
  router.post('/settings', (req, res) => {
    const settings = z
      .object({
        workspace: name,
        operator: name,
        budget: z.number().nonnegative(),
        inputPrice: z.number().nonnegative(),
        outputPrice: z.number().nonnegative(),
        retentionDays: z.number().int().min(1).max(3650),
      })
      .parse({ ...state.settings, ...req.body })
    const changes: Partial<State> = { settings }
    const discovery = state.intentDiscovery
    if (discovery && settings.retentionDays < state.settings.retentionDays) {
      const now = Date.now()
      const cutoff = now - settings.retentionDays * 86400000
      const reviews = discovery.reviews.filter((r) => r.at >= cutoff)
      const assets =
        discovery.assets && retainedDiscoveryAssets(discovery.assets, settings.retentionDays, now)
      if (reviews.length !== discovery.reviews.length || assets !== discovery.assets)
        changes.intentDiscovery = { ...discovery, revision: discovery.revision + 1, reviews, assets }
    }
    commit('settings.saved', changes)
    res.json(state.settings)
  })
  return router
}
