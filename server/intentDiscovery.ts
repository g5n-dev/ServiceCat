import { Router, type Response } from 'express'
import { z } from 'zod'
import {
  defaultDiscovery,
  type DiscoveryAsset,
  type DiscoveryConfig,
  type DiscoveryGroup,
  type DiscoveryRun,
  type DiscoveryState,
} from '../intentDiscovery.ts'
import { ambiguousObject, discoverIntents, skippedInputs, skipDiscoveryInput } from './discoverIntents.ts'
import { actionPrefix } from '../intentTerms.ts'
import { planPreview } from './intent.ts'
import type { IntentRule, State } from '../shared.ts'
import type { openStore } from './store.ts'

const configSchema = z
  .object({
    enabled: z.boolean(),
    intervalMinutes: z.int().min(1).max(10080),
    lookbackDays: z.int().min(1).max(30),
    minCount: z.int().min(2).max(100),
    minSessions: z.int().min(1).max(100),
    lowConfidence: z.int().min(1).max(100),
    includeLowConfidence: z.boolean(),
  })
  .strict()
const revision = z.object({ revision: z.int().nonnegative() }).strict()
const settings = revision.extend({ config: configSchema })
const source = revision.extend({ id: z.string().min(1).max(128) })
const review = source.extend({
  status: z.enum(['ignored', 'assigned', 'pending']),
  ruleId: z.string().trim().min(1).max(128).optional(),
})
const maxReviews = 200
const replay = z.object({ assetRevision: z.int().positive() }).strict()
const maxAssets = 100
const maxAssetBytes = 256 * 1024
const staleEvidence = '分组依据已变化，请重新扫描后核对'

// Bad-case edits and interrupted turns can change a group's evidence
// without changing the discovery revision. Verify the original window,
// not the latest settings or the five examples shown in the workspace.
export function guardDiscovery(state: State, origin: unknown, res: Response) {
  const { revision, id } = source.parse(origin)
  const current = state.intentDiscovery
  const last = current?.last
  if (current?.revision === revision && last) {
    const group = last.groups.find((g) => g.id === id)
    if (group?.evidence) {
      const fresh = discoverIntents(state, last.config, last.at, id).groups.find((g) => g.id === id)
      if (fresh?.evidence === group.evidence) return true
    }
  }
  res.status(409).json({ error: staleEvidence })
  return false
}

// Newest first. Count the actual serialized array, including separators and
// escaped characters. The unchanged reference lets callers skip idle writes.
export function retainedDiscoveryAssets(
  assets: DiscoveryAsset[],
  retentionDays: number,
  at: number,
): DiscoveryAsset[] {
  const cutoff = at - retentionDays * 86400000
  const kept: DiscoveryAsset[] = []
  let bytes = 2
  for (const asset of assets) {
    if (asset.at < cutoff) continue
    if (kept.length === maxAssets) break
    bytes += Buffer.byteLength(JSON.stringify(asset)) + Number(kept.length > 0)
    if (bytes > maxAssetBytes) break
    kept.push(asset)
  }
  return kept.length === assets.length ? assets : kept
}

// Copy only the discovery fields and the rule definition. Neither the turn,
// attachments nor the capability behind the rule belong in this snapshot.
function capture(
  group: DiscoveryGroup,
  rule: IntentRule,
  revision: number,
  at: number,
  by: string,
): DiscoveryAsset {
  return {
    revision,
    id: group.id,
    at,
    by,
    agentId: group.agentId,
    title: group.title,
    count: group.count,
    sessions: group.sessions,
    ...(group.corrections && { corrections: { ...group.corrections } }),
    samples: group.samples
      .slice(0, 5)
      .map(({ sessionId, messageId, reason }) => ({ sessionId, messageId, reason })),
    keywords: [...group.keywords],
    rule: {
      id: rule.id,
      name: rule.name,
      type: rule.type,
      keywords: [...rule.keywords],
      capabilityId: rule.capabilityId,
      enabled: rule.enabled,
      priority: rule.priority,
      risk: rule.risk,
      ...(rule.parentId !== undefined && { parentId: rule.parentId }),
    },
  }
}

function nextTime(config: DiscoveryConfig, at: number) {
  return config.enabled ? at + config.intervalMinutes * 60000 : undefined
}

export function intentDiscovery(store: ReturnType<typeof openStore>) {
  const router = Router()
  const { state } = store
  let closed = false
  let timer: NodeJS.Timeout | undefined

  function retained(current: DiscoveryState, at: number): DiscoveryState {
    const cutoff = at - state.settings.retentionDays * 86400000
    const rules = new Set(state.rules.map((r) => r.id))
    const reviews = current.reviews
      .filter((r) => r.at >= cutoff && (r.status !== 'assigned' || (r.ruleId && rules.has(r.ruleId))))
      .slice(0, maxReviews)
    const assets = current.assets && retainedDiscoveryAssets(current.assets, state.settings.retentionDays, at)
    if (reviews.length === current.reviews.length && assets === current.assets) return current
    return { ...current, reviews, ...(assets && { assets }) }
  }

  // A workspace without settings gets an in-memory deadline. The next
  // configuration commit or clean shutdown persists it without forcing a
  // rewrite of all historical sessions when an older workspace first opens.
  state.intentDiscovery ??= {
    revision: 0,
    config: { ...defaultDiscovery },
    nextAt: nextTime(defaultDiscovery, Date.now()),
    reviews: [],
  }
  // Paused workspaces can keep a pre-upgrade report indefinitely. Remove
  // its object-only draft terms and dependent lexical suggestions without
  // changing saved rules, review decisions or the scan's sampling window.
  for (const group of state.intentDiscovery.last?.groups ?? []) {
    // Earlier scans did not bind suggestions to all the source turns.
    // Existing reviews and archived decisions remain historical facts.
    if (!group.evidence) delete group.ruleId
    const action = group.title.match(actionPrefix)?.[0]
    // Older reports collapsed both "get invoice" and "invoice" into one
    // group. Keep the historical label and require a fresh scan to split it.
    if (!action && !ambiguousObject.test(group.title)) continue
    const object = group.title.slice(action?.length ?? 0)
    if (!group.keywords.includes(object)) continue
    group.keywords = group.keywords.filter((word) => word !== object)
    if (!group.corrected && !group.lowConfidence) delete group.ruleId
  }
  const read = () => state.intentDiscovery!
  function check(value: number, res: Response, error = '高频意图已更新，请刷新后重试') {
    const current = read()
    if (value === current.revision) return current
    res.status(409).json({ error })
  }

  function arm(retry = false) {
    clearTimeout(timer)
    const scheduled = read()
    if (closed || !scheduled.config.enabled) return
    const delay = retry ? 60000 : Math.max(0, (scheduled.nextAt ?? Date.now()) - Date.now())
    timer = setTimeout(() => {
      if (closed) return
      // The workspace retention setting can prune snapshots without
      // rescheduling this timer. Always scan the most recent revision.
      const current = read()
      if (!current.config.enabled) return
      if (current.nextAt && current.nextAt > Date.now()) return arm()
      try {
        run(current, 'scheduled', '系统')
      } catch {
        // A failed write rolls back the same state and audit event. Avoid
        // repeatedly firing an already-overdue deadline while storage is down.
        arm(true)
      }
    }, delay).unref()
  }

  function commit(
    next: DiscoveryState,
    action: 'saved' | 'ran' | 'reviewed',
    operator: string,
    details: Record<string, unknown>,
  ) {
    store.commitConfig(() => {
      state.intentDiscovery = next
      store.emit('config.discovery.' + action, '', {
        operator,
        revision: next.revision,
        enabled: next.config.enabled,
        ...details,
      })
    })
    arm()
    return next
  }

  function run(current: DiscoveryState, source: DiscoveryRun['source'], operator: string) {
    const at = Date.now()
    const report = discoverIntents(state, current.config, at)
    const last: DiscoveryRun = { ...report, at, source, config: { ...current.config } }
    const cleaned = retained(current, at)
    const next = { ...cleaned, last, nextAt: nextTime(current.config, at) }
    // A heartbeat advances the next scan and its display timestamps, but
    // must not create an audit event or invalidate a pending human review.
    const same = current.last
      ? JSON.stringify({ ...current.last, at, source }) === JSON.stringify(last)
      : report.scanned === 0
    if (source === 'scheduled' && cleaned === current && same) {
      state.intentDiscovery = next
      arm()
      return next
    }
    return commit({ ...next, revision: current.revision + 1 }, 'ran', operator, {
      source,
      scanned: report.scanned,
      candidates: report.candidates,
      qualified: report.qualified,
      truncated: report.truncated,
    })
  }

  router.get('/', (_req, res) => res.json(read()))
  router.post('/settings', (req, res) => {
    const { revision, config } = settings.parse(req.body)
    const current = check(revision, res)
    if (!current) return
    const at = Date.now()
    res.json(
      commit(
        {
          ...retained(current, at),
          revision: revision + 1,
          config,
          nextAt: nextTime(config, at),
        },
        'saved',
        res.locals.user.name,
        { intervalMinutes: config.intervalMinutes },
      ),
    )
  })
  router.post('/run', (req, res) => {
    const current = check(revision.parse(req.body).revision, res)
    if (current) res.json(run(current, 'manual', res.locals.user.name))
  })
  router.post('/review', (req, res) => {
    const { revision, id, status, ruleId } = review.parse(req.body)
    const current = check(revision, res, status === 'pending' ? undefined : staleEvidence)
    if (!current) return
    const group = current.last?.groups.find((group) => group.id === id)
    if (!group) throw new Error('意图分组不存在，请重新扫描')
    if (status !== 'pending' && !guardDiscovery(state, { revision, id }, res)) return
    const rule = state.rules.find((r) => r.id === ruleId)
    if (status === 'assigned' ? !rule : ruleId !== undefined) throw new Error('请选择已有的意图规则')
    const by = res.locals.user.name
    const at = Date.now()
    const reviews = current.reviews.filter((r) => r.id !== id)
    if (status !== 'pending') reviews.unshift({ id, at, by, status, ...(ruleId && { ruleId }) })
    const assets = (current.assets ?? []).map((asset) =>
      asset.id === id && asset.retiredAt === undefined ? { ...asset, retiredAt: at } : asset,
    )
    if (rule) assets.unshift(capture(group, rule, revision + 1, at, by))
    const next = retained(
      { ...current, revision: revision + 1, reviews, ...(assets.length && { assets }) },
      at,
    )
    if (rule && next.assets?.[0]?.revision !== next.revision)
      throw new Error('归类快照超出容量限制，请精简规则后重试')
    res.json(
      commit(next, 'reviewed', by, {
        id,
        status,
        ruleId,
      }),
    )
  })
  router.post('/replay', (req, res) => {
    const { assetRevision } = replay.parse(req.body)
    const cutoff = Date.now() - state.settings.retentionDays * 86400000
    const asset = read().assets?.find((a) => a.revision === assetRevision && a.at >= cutoff)
    if (!asset) return res.status(404).json({ error: '归类快照不存在或已过期' })
    const agent = state.agents.find((a) => a.id === asset.agentId)
    const skipped = skippedInputs(state)
    const results = asset.samples.slice(0, 5).map(({ sessionId, messageId }) => {
      const missing = { sessionId, messageId, actual: null, matched: null }
      const session = state.sessions.find((s) => s.id === sessionId)
      if (
        !agent ||
        !session ||
        session.agentId !== agent.id ||
        session.demo ||
        session.sandbox ||
        session.simulation ||
        session.pendingReply?.turnId === messageId
      )
        return missing
      const input = session.messages.find((m) => m.id === messageId)
      if (
        input?.role !== 'user' ||
        input.streaming ||
        typeof input.text !== 'string' ||
        !input.text.trim() ||
        skipDiscoveryInput(input, sessionId, skipped)
      )
        return missing
      const { intents } = planPreview(state, agent.id, input.text)
      return {
        sessionId,
        messageId,
        actual: intents.map((i) => i.type),
        matched: intents.some((i) => i.ruleId === asset.rule.id && i.type === asset.rule.type),
      }
    })
    res.json({ assetRevision, results })
  })
  // A disabled schedule may otherwise never clean up decisions that expired
  // while the workspace was closed. Keep the previous scan as its snapshot.
  const current = read()
  const cleaned = retained(current, Date.now())
  if (cleaned !== current)
    commit({ ...cleaned, revision: current.revision + 1 }, 'reviewed', '系统', {
      expired: current.reviews.length - cleaned.reviews.length,
      expiredAssets: (current.assets?.length ?? 0) - (cleaned.assets?.length ?? 0),
    })
  else arm()
  return {
    router,
    close() {
      closed = true
      clearTimeout(timer)
    },
  }
}
