import { routeResult, validSequence, sequenceSeparator } from '../routing.ts'
import { randomUUID } from 'node:crypto'
import { Router, type Response } from 'express'
import { z } from 'zod'
import {
  caseCauses,
  caseStatuses,
  caseOrigin,
  caseEvaluationId,
  matchingCase,
  sameSample,
  type BadCase,
} from '../badcases.ts'
import type { Match } from '../knowledge.ts'
import type { Evaluation } from '../shared.ts'
import type { openStore } from './store.ts'
import { planEvaluation, prepareEvaluations } from './evaluationContext.ts'

const key = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[\w.:-]+$/)
const form = z
  .object({
    expected: z.string().trim().max(1050).refine(validSequence),
    cause: z.enum(Object.keys(caseCauses) as BadCase['cause'][]),
    owner: z.string().trim().max(80),
    outcome: z.string().trim().max(2000),
    notes: z.string().trim().max(4000),
    status: z.enum(Object.keys(caseStatuses) as BadCase['status'][]),
  })
  .strict()
const create = form.extend({
  sessionId: key.optional(),
  messageId: key.optional(),
  eventId: key.optional(),
  text: z.string().trim().min(1).max(12000).optional(),
  agentId: key.optional(),
  observed: z.string().trim().max(1050).refine(validSequence).optional(),
})
const version = z.object({ updatedAt: z.number().int().positive() }).strict()
const edit = form.partial().extend(version.shape)

export function badCaseRoutes(store: ReturnType<typeof openStore>, search?: (text: string) => Match[]) {
  const { state, commitConfig, emit } = store
  const router = Router()
  function commit(
    res: Response,
    item: BadCase,
    action: 'created' | 'updated' | 'tested' | 'promoted',
    evaluations?: Evaluation[],
  ) {
    item.updatedAt = Math.max(Date.now(), item.updatedAt + 1)
    item.updatedBy = res.locals.user.name
    const { messageId, sessionId } = item
    const session = action === 'created' && sessionId ? store.getSession(sessionId) : undefined
    const reviewed = messageId && session?.turnReviews?.[messageId] ? session : undefined
    commitConfig(() => {
      const cases = state.badCases ?? []
      state.badCases =
        action === 'created' ? [item, ...cases] : cases.map((c) => (c.id === item.id ? item : c))
      if (evaluations) state.evaluations = evaluations
      if (reviewed && messageId) {
        const next = { ...reviewed.turnReviews }
        delete next[messageId]
        if (Object.keys(next).length) reviewed.turnReviews = next
        else delete reviewed.turnReviews
      }
      emit('config.badcase.' + action, '', {
        key: item.id,
        operator: item.updatedBy,
        status: item.status,
        cause: item.cause,
        passed: item.passed,
      })
    }, reviewed)
    res.json(item)
  }
  function draft(id: string, updatedAt: number, res: Response) {
    const item = state.badCases?.find((c) => c.id === id)
    if (!item) {
      res.status(404).json({ error: '问题案例不存在' })
      return
    }
    if (item.updatedAt !== updatedAt) {
      res.status(409).json({ error: '该案例已更新，请载入最新版本后重试' })
      return
    }
    return { ...item }
  }
  function validate(expected: string, agentId?: string) {
    if (!agentId || !state.agents.some((a) => a.id === agentId)) throw new Error('请选择有效的智能体')
    if (
      expected
        .split(sequenceSeparator)
        .some((type) => type !== 'unknown' && !state.rules.some((r) => r.type === type))
    )
      throw new Error('请选择有效的预期意图')
  }
  router.get('/', (_req, res) => res.json(state.badCases || []))
  router.post('/', (req, res) => {
    const { agentId, text, observed, sessionId, messageId, eventId, ...fields } = create.parse(req.body)
    const origin =
      sessionId || messageId || eventId ? caseOrigin(state, { sessionId, messageId, eventId }) : undefined
    const agent = origin?.session.agentId || agentId
    const input = origin?.text || text
    if (!input || input.length > 12000 || !agent) throw new Error('请提供用户输入和智能体')
    if (origin && ((agentId && agentId !== agent) || (origin.text && text && text !== origin.text)))
      throw new Error('请核对原始消息和接待智能体')
    validate(fields.expected, agent)
    const now = Date.now()
    const actor = res.locals.user.name
    const item: BadCase = {
      id: randomUUID(),
      ...fields,
      agentId: agent,
      text: input,
      observed: origin?.observed || observed || 'unknown',
      sessionId: origin?.session.id,
      messageId: origin?.message?.id,
      eventId: origin?.event?.id,
      createdAt: now,
      updatedAt: now - 1,
      createdBy: actor,
      updatedBy: actor,
    }
    const found = matchingCase(state.badCases ?? [], item)
    if (found) {
      res.status(409).json({ error: '这条问题已收录', id: found.id })
      return
    }
    res.status(201)
    commit(res, item, 'created')
  })
  router.post('/:id', (req, res) => {
    const { updatedAt, ...patch } = edit.parse(req.body)
    const item = draft(req.params.id, updatedAt, res)
    if (!item) return
    let evaluations: Evaluation[] | undefined
    if (patch.expected && patch.expected !== item.expected) {
      validate(patch.expected, item.agentId)
      const formal = state.evaluations.find((e) => e.id === caseEvaluationId(item))
      if (formal) {
        if (!sameSample(formal, item)) {
          res.status(409).json({ error: '正式用例已单独修改，请先核对测试评估' })
          return
        }
        const revised = { ...formal, expected: patch.expected }
        delete revised.at
        delete revised.passed
        delete revised.actual
        delete revised.blockedReason
        evaluations = state.evaluations.map((e) => (e === formal ? revised : e))
      }
      delete item.at
      delete item.passed
      delete item.actual
    }
    Object.assign(item, patch)
    commit(res, item, 'updated', evaluations)
  })
  router.post('/:id/retest', (req, res) => {
    const item = draft(req.params.id, version.parse(req.body).updatedAt, res)
    if (!item) return
    if (!item.expected) throw new Error('请先标注预期意图')
    const intents = planEvaluation(state, item, search).map((plan) => plan.intent)
    item.at = Date.now()
    Object.assign(item, routeResult(intents, item.expected))
    if (item.status === 'closed' && !item.passed) item.status = 'fixing'
    commit(res, item, 'tested')
  })
  router.post('/:id/promote', (req, res) => {
    const item = draft(req.params.id, version.parse(req.body).updatedAt, res)
    if (!item) return
    if (!item.expected) throw new Error('请先标注预期意图')
    const { text, agentId, expected } = item
    validate(expected, agentId)
    const id = caseEvaluationId(item)
    const existing = state.evaluations.find((e) => e.id === id)
    if (existing) {
      if (!sameSample(existing, item)) {
        res.status(409).json({ error: '正式用例已单独修改，请先核对测试评估' })
        return
      }
      res.json(item)
      return
    }
    // Preserve the original formal ID and its results. A manual edit to
    // that case must still block a subsequent, conflicting label change.
    if (item.sessionId && item.messageId) {
      const prepare = prepareEvaluations(state)
      const matches = state.evaluations.filter((e) => {
        if (
          e.agentId !== agentId ||
          e.text !== text ||
          e.origin?.kind !== 'turn' ||
          e.origin.messageId !== item.messageId
        )
          return false
        return (e.origin.sessionId ?? prepare(e).sessionId) === item.sessionId
      })
      if (matches.length > 1 || (matches.length === 1 && matches[0].expected !== expected))
        return res.status(409).json({ error: '正式用例已单独修改，请先核对测试评估' })
      if (matches.length) {
        item.evaluationId = matches[0].id
        return commit(res, item, 'promoted')
      }
    }
    // A separately collected formal case may have been deleted. Never
    // resurrect that unrelated ID; start a regular promotion instead.
    delete item.evaluationId
    const entry: Evaluation = { id: caseEvaluationId(item), text, agentId, expected }
    if (item.sessionId && item.messageId)
      entry.origin = { kind: 'turn', sessionId: item.sessionId, messageId: item.messageId }
    commit(res, item, 'promoted', [entry, ...state.evaluations])
  })
  return router
}
