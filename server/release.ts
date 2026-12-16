import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { Router, type ErrorRequestHandler, type Response } from 'express'
import { z } from 'zod'
import type { Policy, State, Version } from '../shared.ts'
import type { Comparison } from '../quality.ts'
import {
  defaultReleaseConfig,
  type ReleaseCheck,
  type ReleaseRequest,
  type ReleaseState,
} from '../release.ts'
import {
  defaultStrategyGuide,
  guideTracks,
  optionalSteps,
  type GuideTrack,
  type StrategyGuide,
} from '../strategyGuide.ts'
import type { User } from './auth.ts'
import type { openStore } from './store.ts'

type Store = ReturnType<typeof openStore>
type Probe = (policy: Policy) => Pick<Comparison, 'next' | 'total' | 'checks' | 'improved'> & {
  fingerprint: string
  scopeSamples: number
}
const version = z.int().nonnegative()
const hiddenSteps = z
  .array(z.enum(optionalSteps))
  .max(optionalSteps.length)
  .refine((steps) => new Set(steps).size === steps.length)
  .optional()
const guide = z.strictObject({
  version,
  hidden: z.strictObject(
    Object.fromEntries(guideTracks.map((key) => [key, hiddenSteps])) as Record<
      GuideTrack,
      typeof hiddenSteps
    >,
  ),
})
const config = z
  .object({
    version,
    enabled: z.boolean(),
    requireApproval: z.boolean(),
    protectInterruptions: z.boolean().optional(),
    minSamples: z.int().min(1).max(10000),
    minImproved: z.int().min(0).max(10000),
    maxAgeHours: z.int().min(1).max(720),
    maxOpenCases: z.int().min(0).max(10000).nullable(),
  })
  .strict()
const note = z.string().trim().max(300).default('')
const check = z.object({ reportId: z.uuid() }).strict()
const submit = check.extend({ version, note })
const byId = z.object({ id: z.uuid() }).strict()
const review = byId.extend({ note })
const stale = '上线门禁配置已变化，请刷新后重试'
const changed = '上线申请状态已变化，请刷新后重试'
class ReleaseError extends Error {
  readonly status: number
  constructor(message: string, status = 409) {
    super(message)
    this.status = status
  }
}
function requireAdmin(user: User) {
  if (user.role !== 'admin') throw new ReleaseError('没有此操作的权限', 403)
}
function same(a: Policy, b: Policy) {
  return isDeepStrictEqual({ ...a, agentId: a.agentId || '' }, { ...b, agentId: b.agentId || '' })
}
function isLive(state: State, request: ReleaseRequest) {
  // A matching policy value may be a later deployment of the same parameters.
  return (
    request.status !== 'rolledBack' &&
    (request.publishedRevision ?? 0) === (state.policyRevision ?? 0) &&
    same(request.candidate, state.policy)
  )
}
function latest(release: ReleaseState) {
  let last: ReleaseRequest | undefined
  // Keep a rolled-back release as the latest publication. Skipping it would
  // expose an older backup and allow walking back through arbitrary policies.
  for (const r of release.requests) {
    if (!r.publishedAt || !r.backupId) continue
    if (!last || r.publishedAt > last.publishedAt!) last = r
  }
  return last
}
const open = (r: ReleaseRequest) => r.status === 'pending' || r.status === 'approved'
function replace(release: ReleaseState, request: ReleaseRequest): ReleaseState {
  return { ...release, requests: release.requests.map((r) => (r.id === request.id ? request : r)) }
}
function prepend(release: ReleaseState, request: ReleaseRequest): ReleaseState {
  const requests = [request, ...release.requests]
  if (requests.length > 100) {
    // Submitting or withdrawing other proposals must not destroy the rollback
    // pointer of the active release, even when that release has an old draft.
    const current = latest(release)
    const drop = requests.findLastIndex((r) => r !== current && !open(r))
    if (drop < 0) throw new ReleaseError('待处理申请已达上限，请先处理已有申请')
    requests.splice(drop, 1)
  }
  return { ...release, requests }
}

export function gated(state: State, res: Response) {
  if (!state.release?.config.enabled) return false
  res.status(409).json({ error: '策略上线门禁已启用，请使用评测报告提交上线申请' })
  return true
}

export function rollbackRelease(state: State, target: Version, operator: string): ReleaseState | undefined {
  const release = state.release
  const current = release && latest(release)
  if (
    !release ||
    !current ||
    current.backupId !== target.id ||
    !isLive(state, current) ||
    !same(current.baseline, target.policy)
  )
    return
  return replace(release, {
    ...current,
    status: 'rolledBack',
    rolledBackAt: Date.now(),
    rolledBackBy: operator,
  })
}

export function releaseRoutes(store: Store, compare: Probe) {
  const { state } = store
  const router = Router()
  const read = (): ReleaseState => state.release ?? { config: defaultReleaseConfig, requests: [] }
  function save(release: ReleaseState, action: string, user: User, req?: ReleaseRequest) {
    store.commitConfig(() => {
      state.release = release
      store.emit('config.release.' + action, '', {
        operator: user.name,
        version: release.config.version,
        key: req?.id,
        report: req?.reportId,
      })
    })
  }
  function active() {
    const release = read()
    if (!release.config.enabled) throw new ReleaseError('策略上线门禁尚未启用')
    return release
  }
  function request(release: ReleaseState, id: string) {
    const r = release.requests.find((r) => r.id === id)
    if (!r) throw new ReleaseError('上线申请不存在或已过期')
    return r
  }
  // Consult the current submission set as well as the immutable detail row.
  // An archived report remains readable but does not authorize publication.
  function probe(release: ReleaseState, id: string, enforce = true) {
    const { config: c } = release
    const report = state.policyReports?.some((r) => r.id === id && !r.appliedAt)
      ? store.getExperiment(id)
      : undefined
    if (!report || report.appliedAt) throw new ReleaseError('报告已应用、已过期或缺少明细，请重新评测')
    const fresh = compare(report.candidate)
    const checks: ReleaseCheck[] = []
    const add = (key: ReleaseCheck['key'], actual: number, limit: number, passed = actual >= limit) =>
      checks.push({ key, actual, limit, passed })
    add('fresh', Number(fresh.fingerprint === report.fingerprint), 1)
    const failed = fresh.total - fresh.next.passed
    add('regression', failed, 0, fresh.total > 0 && failed === 0)
    const metrics = fresh.checks?.filter((e) => !e.passed).length || 0
    add('metrics', metrics, 0, metrics === 0)
    add('samples', fresh.total, c.minSamples)
    if (report.candidate.agentId) add('scope', fresh.scopeSamples, 1)
    add('improved', fresh.improved, c.minImproved)
    const age = (Date.now() - report.at) / 3600000
    add('age', age, c.maxAgeHours, age >= 0 && age <= c.maxAgeHours)
    if (c.maxOpenCases !== null) {
      const cases = state.badCases?.filter((item) => item.status !== 'closed').length ?? 0
      add('cases', cases, c.maxOpenCases, cases <= c.maxOpenCases)
    }
    add('changed', Number(!same(state.policy, report.candidate)), 1)
    if (enforce && checks.some((c) => !c.passed))
      throw new ReleaseError('候选策略未通过上线门禁，请检查评测结果')
    return { report, checks }
  }
  router.use((_req, res, next) => {
    const role = res.locals.user?.role
    if (role === 'admin' || role === 'operator') next()
    else res.status(403).json({ error: '没有此操作的权限' })
  })
  router.post('/guide', (req, res) => {
    const user: User = res.locals.user
    requireAdmin(user)
    const input = guide.parse(req.body)
    const current = state.strategyGuide ?? defaultStrategyGuide
    if (input.version !== current.version) throw new ReleaseError('流程指引已更新，请刷新后重试')
    const next: StrategyGuide = { version: current.version + 1, hidden: input.hidden }
    // Display preferences must never invalidate pending reviews or change a release gate.
    store.commitConfig(() => {
      state.strategyGuide = next
      store.emit('config.strategyGuide.saved', '', { operator: user.name, version: next.version })
    })
    res.json(next)
  })
  router.post('/config', (req, res) => {
    const user: User = res.locals.user
    requireAdmin(user)
    const input = config.parse(req.body)
    const previous = read()
    if (input.version !== previous.config.version) throw new ReleaseError(stale)
    // Older editors do not know about the separate interruption guard.
    if (input.protectInterruptions === undefined && previous.config.protectInterruptions !== undefined)
      input.protectInterruptions = previous.config.protectInterruptions
    const next = { ...input, version: input.version + 1 }
    const requests = previous.requests.map((r): ReleaseRequest =>
      open(r) ? { ...r, status: 'cancelled', cancelledAt: Date.now(), cancelledBy: user.name } : r,
    )
    save({ config: next, requests }, 'configured', user)
    res.json(next)
  })
  router.post('/check', (req, res) => {
    const { reportId } = check.parse(req.body)
    res.json({ checks: probe(read(), reportId, false).checks })
  })
  router.post('/submit', (req, res) => {
    const user: User = res.locals.user
    const { reportId, note, version } = submit.parse(req.body)
    const release = active()
    if (release.config.version !== version) throw new ReleaseError(stale)
    if (release.requests.some((r) => r.reportId === reportId && open(r)))
      throw new ReleaseError('此报告已有待处理的上线申请')
    const { checks, report } = probe(release, reportId)
    const next: ReleaseRequest = {
      id: randomUUID(),
      reportId,
      name: report.name || report.id,
      configVersion: version,
      approvalRequired: release.config.requireApproval,
      baseline: report.baseline,
      candidate: report.candidate,
      status: release.config.requireApproval ? 'pending' : 'approved',
      checks,
      createdAt: Date.now(),
      createdBy: user.name,
      creatorId: user.id,
      note,
    }
    save(prepend(release, next), 'submitted', user, next)
    res.json(next)
  })
  for (const action of ['approve', 'reject'] as const)
    router.post('/' + action, (req, res) => {
      const user: User = res.locals.user
      requireAdmin(user)
      const { id, note } = review.parse(req.body)
      const release = active()
      const current = request(release, id)
      if (current.creatorId === user.id) throw new ReleaseError('提交人不能审批自己的上线申请', 403)
      if (current.configVersion !== release.config.version) throw new ReleaseError(stale)
      if (current.status !== 'pending') throw new ReleaseError(changed)
      const accepted = action === 'approve'
      const next: ReleaseRequest = {
        ...current,
        status: accepted ? 'approved' : 'rejected',
        checks: accepted ? probe(release, current.reportId).checks : current.checks,
        reviewedAt: Date.now(),
        reviewedBy: user.name,
        reviewNote: note,
      }
      save(replace(release, next), next.status, user, next)
      res.json(next)
    })
  router.post('/cancel', (req, res) => {
    const user: User = res.locals.user
    const { id } = byId.parse(req.body)
    const release = read()
    const current = request(release, id)
    if (user.role !== 'admin' && current.creatorId !== user.id)
      throw new ReleaseError('只能撤销本人提交的申请', 403)
    if (!open(current)) throw new ReleaseError(changed)
    const next: ReleaseRequest = {
      ...current,
      status: 'cancelled',
      cancelledAt: Date.now(),
      cancelledBy: user.name,
    }
    save(replace(release, next), next.status, user, next)
    res.json(next)
  })
  router.post('/publish', (req, res) => {
    const user: User = res.locals.user
    const { id } = byId.parse(req.body)
    const release = active()
    const current = request(release, id)
    if (current.configVersion !== release.config.version) throw new ReleaseError(stale)
    if (current.status !== 'approved') throw new ReleaseError(changed)
    const { report, checks } = probe(release, current.reportId)
    if (!same(current.baseline, state.policy) || !same(current.candidate, report.candidate))
      throw new ReleaseError(changed)
    store.applyExperiment(report, user.name, { id, checks })
    res.json(request(read(), id))
  })
  router.post('/verify', (req, res) => {
    const user: User = res.locals.user
    const { id } = byId.parse(req.body)
    const release = read()
    const current = request(release, id)
    if (latest(release) !== current || !isLive(state, current))
      throw new ReleaseError('只能复验当前生效的发布')
    const fresh = compare(state.policy)
    const passed =
      fresh.scopeSamples > 0 && fresh.next.passed === fresh.total && fresh.checks?.every((c) => c.passed)
    const next: ReleaseRequest = {
      ...current,
      status: passed ? 'verified' : 'failed',
      verifiedAt: Date.now(),
      verifiedBy: user.name,
      verifiedPassed: fresh.next.passed,
      verifiedTotal: fresh.total,
      verifiedScopeSamples: fresh.scopeSamples,
      verifiedMetricFailures: fresh.checks?.filter((c) => !c.passed).length ?? 0,
    }
    save(replace(release, next), next.status, user, next)
    res.json(next)
  })
  const errors: ErrorRequestHandler = (e, _req, res, next) => {
    if (e instanceof ReleaseError) res.status(e.status).json({ error: e.message })
    else next(e)
  }
  router.use(errors)
  return router
}
