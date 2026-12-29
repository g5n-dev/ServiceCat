import { jobReceipts, type ReceiptEvent } from '../jobReceipts.ts'
import { continuationIntents, readPreviewPlan, type PreviewStep } from '../conversation.ts'
import type { EventRecord, Intent, Session, Task } from '../shared.ts'
import type { Turn } from '../turns.ts'
import { expandPath, recordedPath, receiptPoint, snapshotPoint, type PathPoint } from './intentPath.ts'
import { eventLabels } from './eventLabels.ts'

type SlotValue = string | number // numeric versions never represent actual user values
export type Reading = {
  type: string
  limited?: true
  ruleId?: string
  labels?: string[]
  plan?: PreviewStep['plan']
  source?: PreviewStep['source']
  revision: number
  slots: Record<string, SlotValue>
  missing: string[]
  inquiry?: string
}
export type Change = {
  name: string
  before?: SlotValue
  after?: SlotValue
  kind: '待补充' | '已补齐' | '已识别' | '已更正' | '已移除' | '沿用' | '终稿值' | '未提供'
}
export type Step = {
  key: string
  at: number
  order: number
  turn: Turn
  stage: 'preview' | 'prefetch' | 'intent' | 'flow' | 'control' | 'tool' | 'reply'
  label: string
  text?: string
  reading?: Reading
  previous?: Reading
  changes: Change[]
  switched?: '预判变化' | '意图切换'
  held?: boolean
  locked?: boolean
  gap?: boolean
  origin?: number
  event?: EventRecord | ReceiptEvent
  actor?: string
  point?: PathPoint
  job?: Task
  decision?: string
  detail?: string
  partial?: boolean
}

export function reading(i: Intent): Reading {
  return {
    type: i.type,
    ruleId: i.ruleId,
    revision: i.revision,
    slots: i.entities,
    missing: i.missingSlot ? [i.missingSlot] : [],
    inquiry: i.inquiryFor,
  }
}

export function hypothesis(e: EventRecord): Reading | undefined {
  const { type, revision, entities, missingSlot, missing, labels, source, inquiryFor } = e.data
  if (typeof type !== 'string' || typeof revision !== 'number') return
  const plan = readPreviewPlan(e.data.plan)
  if (e.type === 'voice.intent') {
    const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === 'string')
    return {
      type,
      revision,
      ...(plan && { plan }),
      limited: e.data.limited === true ? true : undefined,
      slots: Object.fromEntries(
        Object.entries(e.data.slots ?? {}).filter(
          ([, v]) => typeof v === 'number' && Number.isSafeInteger(v) && v > 0,
        ),
      ),
      source: source === 'rules' || source === 'model' || source === 'both' ? source : undefined,
      labels: strings(labels) ? labels : undefined,
      missing: strings(missing) ? missing : [],
    }
  }
  if (e.type === 'intent.hypothesis.updated')
    return {
      type,
      revision,
      ...(plan && { plan }),
      slots: Object.fromEntries(Object.entries(entities ?? {}).filter(([, v]) => typeof v === 'string')),
      missing: typeof missingSlot === 'string' ? [missingSlot] : [],
      inquiry: typeof inquiryFor === 'string' ? inquiryFor : undefined,
    }
}

export function differences(before: Reading | undefined, after: Reading, draft = false): Change[] {
  const old = before?.slots ?? {}
  const keys = new Set([
    ...Object.keys(old),
    ...Object.keys(after.slots),
    ...(before?.missing ?? []),
    ...after.missing,
  ])
  const result: Change[] = []
  for (const name of keys) {
    const a = Object.hasOwn(old, name) ? old[name] : undefined
    const b = Object.hasOwn(after.slots, name) ? after.slots[name] : undefined
    const requested = before?.missing.includes(name)
    if (after.missing.includes(name)) {
      result.push({ name, before: a, kind: '待补充' })
    } else if (b !== undefined) {
      const kind = requested
        ? '已补齐'
        : a === undefined
          ? '已识别'
          : typeof a !== typeof b
            ? draft
              ? '已识别'
              : '终稿值'
            : a !== b
              ? '已更正'
              : '沿用'
      result.push({ name, before: typeof a === typeof b ? a : undefined, after: b, kind })
    } else if (a !== undefined && !after.source) {
      result.push({ name, before: a, kind: '已移除' })
    }
  }
  return result
}

export function locksIntent(i?: Intent, status = i?.status) {
  return (
    !!i?.type &&
    i.type !== 'unknown' &&
    !i.disambiguation &&
    !['provisional', 'cancelled', 'blocked', 'interrupted', 'unknown'].includes(status ?? '')
  )
}

// A new undetermined fragment must not eject the last committed intent.
// A submitted, unmatched turn still has its own explicit unknown result.
export function latestIntent(session: Session) {
  return session.intents.findLast((i) =>
    i.status === 'provisional' ? !!i.type && i.type !== 'unknown' : i.status !== 'cancelled' || !!i.messageId,
  )
}

function changed(a: Reading | undefined, b: Reading) {
  if (!a?.type || !b.type) return false
  if (a.type === '查询进度' && b.inquiry) return false
  return a.type !== b.type || a.inquiry !== b.inquiry
}

// A guest prediction may describe several clauses. Compare the set of
// planned categories, never compare the entire prediction to clause one.
function predictionChanged(preview: Reading | undefined, current: Reading, all: Intent[]) {
  if (!preview?.labels || all.length <= 1) return changed(preview, current)
  const predicted = new Set(preview.type.split(' / '))
  const actual = new Set(all.map((i) => (i.inquiryFor ? '查询进度' : i.type)))
  return actual.size !== predicted.size || [...actual].some((type) => !predicted.has(type))
}
export function changedPlan(a: Reading | undefined, b: Reading) {
  return !!a?.type && !!b.type && !!(a.plan || b.plan) && JSON.stringify(a.plan) !== JSON.stringify(b.plan)
}

function same(a: Reading | undefined, b: Reading) {
  return (
    !!a &&
    a.type === b.type &&
    a.inquiry === b.inquiry &&
    a.limited === b.limited &&
    a.source === b.source &&
    !changedPlan(a, b) &&
    a.missing.join('/') === b.missing.join('/') &&
    Object.keys(a.slots).length === Object.keys(b.slots).length &&
    Object.keys(a.slots).every((k) => a.slots[k] === b.slots[k])
  )
}

function compactReading(s: PreviewStep): Reading {
  const { type, revision, source, labels, slots = {}, missing = [], inquiry, limited } = s
  const plan = readPreviewPlan(s.plan)
  return { type, revision, source, labels, slots, missing, inquiry, limited, ...(plan && { plan }) }
}

function gapBefore(step: PreviewStep | undefined, events: EventRecord[]) {
  const missing = step?.gapBefore
  return missing === true || (typeof missing === 'string' && !events.some((e) => e.id === missing))
}

export type SlotStep = { key: string; change: Change }
export function slotHistory(session: Session, events: EventRecord[], intent: Intent) {
  const history: SlotStep[] = []
  let before: Reading | undefined
  const append = (item: Reading, step: string, draft = false) => {
    let added = false
    for (const c of differences(before, item, draft)) {
      if (c.kind === '沿用' || (c.kind === '待补充' && before?.missing.includes(c.name))) continue
      history.push({ key: step + '/' + c.name, change: c })
      added = true
    }
    // Keep a still-required field in view after a different slot changes.
    for (const name of item.missing)
      if (added && history.at(-1)?.change.name !== name)
        history.push({ key: step + '/waiting/' + name, change: { name, kind: '待补充' } })
    before = item
  }
  const chain: Intent[] = []
  const seen = new Set([intent.id])
  let resume = intent.resumesId
  while (resume && !seen.has(resume) && chain.length < 32) {
    const older = session.intents.find((i) => i.id === resume)
    if (!older) break
    seen.add(older.id)
    chain.push(older)
    resume = older.resumesId
  }
  for (const previous of chain.reverse()) append(reading(previous), previous.id)
  const input = intent.messageId && session.messages.find((m) => m.id === intent.messageId)
  // Only the leading intent owns the submitted draft, and a compound
  // guest estimate never supplies fields to an individual clause.
  const primary = input && session.intents.find((i) => i.messageId === input.id)?.id === intent.id
  const steps = new Map(
    (primary && input ? input.caseInfo?.previews?.steps : undefined)?.map((s) => [s.id, s]),
  )
  const drafts: { reading: Reading; key: string; at: number; gap: boolean }[] = []
  for (const event of events) {
    if (event.sessionId !== session.id) continue
    if (event.type === 'voice.intent') {
      if (!primary || event.data.turnId !== intent.messageId) continue
    } else if (
      event.type !== 'intent.hypothesis.updated' ||
      (!steps.has(event.id) &&
        (event.intentId !== intent.id || Number(event.data.revision) >= intent.revision))
    )
      continue
    const draft = hypothesis(event)
    if (!draft) continue
    const gap = gapBefore(steps.get(event.id), events)
    steps.delete(event.id)
    const key = event.intentId === intent.id ? intent.id + '/' + draft.revision : event.id
    drafts.push({ reading: draft, key, at: event.time, gap })
  }
  for (const s of steps.values())
    drafts.push({ reading: compactReading(s), key: s.id, at: s.at, gap: gapBefore(s, events) })
  for (const d of drafts.sort((a, b) => a.at - b.at || a.reading.revision - b.reading.revision)) {
    if (d.gap) before = undefined
    if (d.reading.limited || d.reading.type === 'unknown') {
      before = undefined
      continue
    }
    if (d.reading.labels && d.reading.labels.length > 1) continue
    append(d.reading, d.key, true)
  }
  append(reading(intent), intent.id + '/' + intent.revision)
  // Keep the latest observation of each active field even if another
  // field was edited many more times. Otherwise the condition wheel
  // would show "not provided" for a confirmed, unchanged order number.
  if (history.length <= 32) return history
  const fields = new Set(Object.keys(intent.entities))
  if (intent.missingSlot) fields.add(intent.missingSlot)
  const keep = new Set<SlotStep>()
  for (let i = history.length - 1; i >= 0 && fields.size; i--) {
    const row = history[i]
    if (fields.delete(row.change.name)) keep.add(row)
  }
  for (let i = history.length - 1; i >= 0 && keep.size < 32; i--) keep.add(history[i])
  return history.filter((row) => keep.has(row))
}

type Revision = {
  gap?: boolean
  key: string
  at: number
  order: number
  reading: Reading
  event?: EventRecord
  text?: string
}
function revisions(t: Turn, positions: Map<string, number>) {
  const saved = t.input.caseInfo?.previews?.steps ?? []
  const recorded = new Map(saved.map((s) => [s.id, s]))
  const output: Revision[] = []
  const owners = new Set(t.intents.map((i) => i.id))
  for (const [index, e] of t.events.entries()) {
    if (e.sessionId !== t.session.id) continue
    const voice = e.type === 'voice.intent'
    if (
      voice
        ? e.data.turnId !== t.input.id
        : e.type !== 'intent.hypothesis.updated' ||
          (!recorded.has(e.id) && (!e.intentId || !owners.has(e.intentId)))
    )
      continue
    const current = hypothesis(e)
    if (!current) continue
    const input = t.events[index - 1]
    const text =
      !voice &&
      input?.sessionId === e.sessionId &&
      input.traceId === e.traceId &&
      input.type === 'asr.partial.received' &&
      typeof input.data.text === 'string'
        ? input.data.text
        : undefined
    const gap = gapBefore(recorded.get(e.id), t.events)
    recorded.delete(e.id)
    output.push({ gap, key: e.id, at: e.time, order: positions.get(e.id)!, reading: current, event: e, text })
  }
  // Compact records supply only categories, fields and change versions. A
  // discarded transcript must not be replaced with the eventual final text.
  for (const s of recorded.values()) {
    output.push({
      gap: gapBefore(s, t.events),
      key: s.id,
      at: s.at,
      order: -100 + output.length,
      reading: compactReading(s),
    })
  }
  return output.sort((a, b) => a.at - b.at || a.reading.revision - b.reading.revision)
}

const controls = new Set([
  'intent.stopped',
  'intent.corrected',
  'intent.topic_changed',
  'runtime.interrupted',
  'runtime.recovered',
  'asr.clarification',
  'voice.arbitrated',
  'session.handoff',
  'safety.blocked',
])
const labels: Record<string, string> = {
  ...eventLabels,
  'intent.topic_changed': '切换话题',
  'safety.blocked': '已拦截',
  'response.failed': '回复保存失败',
  'execution.approval_invalidated': '原审批已失效',
}
const isKnown = (value?: Reading) => value?.type && value.type !== 'unknown'
// The mutable intent may already have been superseded at review time.
type Origin = { intent: Intent; turn: Turn; locked: boolean; released?: number }
function lockedAt(origin: Origin | undefined, at: number) {
  return !!origin?.locked && (origin.released === undefined || at < origin.released)
}

// Replay staff evidence, never re-run the planner. Separate sibling intents
// are independent, even when they have identical types or share an order.
export function dialogueTimeline(turns: Turn[], sessionId: string): Step[] {
  const ordered = turns.filter((t) => t.session.id === sessionId).sort((a, b) => a.ordinal - b.ordinal)
  const origins = new Map<string, Origin>()
  let prior: Origin | undefined
  const result: Step[] = []
  for (const turn of ordered) {
    const { input, events, intents } = turn
    const positions = new Map(events.map((e, i) => [e.id, i]))
    const here = new Map(intents.map((i) => [i.id, i]))
    const tasks = new Map(
      turn.jobs.filter((j) => j.sessionId === sessionId && here.has(j.intentId)).map((j) => [j.id, j]),
    )
    const ownEvents = events.filter((e) => e.sessionId === sessionId)
    const recognition = new Map(
      ownEvents.filter((e) => e.type === 'intent.recognized').map((e) => [e.intentId, e]),
    )
    const registered = new Map(input.caseInfo?.registrations?.map((r) => [r.intentId, r]))
    const policies = new Map(
      ownEvents.filter((e) => e.type === 'policy.evaluated').map((e) => [e.intentId, e.data]),
    )
    for (const intent of intents) {
      // Answering a clarification changes the old intent to cancelled.
      // Old workspaces preserve wasMissing even after event rotation.
      const initial = policies.get(intent.id)?.status ?? registered.get(intent.id)?.decision
      const status = typeof initial === 'string' ? initial : intent.wasMissing ? 'missing' : intent.status
      origins.set(intent.id, { intent, turn, locked: locksIntent(intent, status) })
    }
    const added = new Set<string>()
    const append = (
      step: Omit<Step, 'turn' | 'changes' | 'order'> & Partial<Pick<Step, 'changes' | 'order'>>,
    ) => {
      if (added.has(step.key) || !Number.isFinite(step.at)) return
      added.add(step.key)
      const owner = step.actor ? origins.get(step.actor) : undefined
      if (
        owner &&
        (step.event?.type === 'execution.cancelled' ||
          (!step.event && step.partial && step.job?.status === 'cancelled'))
      )
        owner.released = step.at
      result.push({
        locked: owner && lockedAt(owner, step.at),
        turn,
        changes: [],
        order: step.event ? positions.get(step.event.id)! : events.length,
        ...step,
      })
    }
    let preview: Reading | undefined
    for (const rev of revisions(turn, positions)) {
      // Unmatched typing is not a new forecast. Only surface the loss of
      // a previously visible prediction, exactly as the live view does.
      const now: Reading =
        rev.reading.type === 'unknown'
          ? { type: '', revision: rev.reading.revision, slots: {}, missing: [] }
          : rev.reading
      if (rev.gap) preview = undefined
      if ((!now.type && !preview && !now.limited && !rev.gap) || same(preview, now)) continue
      append({
        ...rev,
        reading: now,
        stage: 'preview',
        label: now.limited
          ? '预判记录已截断'
          : changedPlan(preview, now)
            ? '候选变化'
            : now.type
              ? '意图预判'
              : '预判已撤回',
        switched: changed(preview, now) ? '预判变化' : undefined,
        previous: preview,
        changes: now.limited ? [] : differences(preview, now, true),
        partial: !rev.event,
      })
      preview = now.type ? now : undefined
    }
    const continued = continuationIntents(input.caseInfo, turn.session.intents).filter((i) =>
      origins.has(i.id),
    )
    if (!intents.length && !continued.length) {
      const e = ownEvents.find((e) => e.type === 'message.received' || e.type === 'interaction.backchannel')
      const hold =
        lockedAt(prior, input.createdAt) && (input.caseInfo?.backchannel || input.caseInfo?.playbackPause)
      append({
        key: e?.id ?? input.id,
        at: input.createdAt,
        order: e ? positions.get(e.id)! : -1,
        ...(hold &&
          prior && {
            actor: prior.intent.id,
            held: true,
            origin: prior.turn.ordinal,
            reading: { ...reading(prior.intent), slots: {}, missing: [] },
          }),
        stage: 'control',
        event: e,
        text: input.text,
        label: input.caseInfo?.backchannel
          ? '短回应'
          : input.caseInfo?.playbackPause
            ? '暂停播报'
            : input.caseInfo?.orderClarification
              ? '需要澄清'
              : '客户发言',
      })
    }
    for (const i of continued) {
      const source = origins.get(i.id)!
      append({
        key: input.id + '/resume/' + i.id,
        at: input.createdAt,
        order: -1,
        stage: 'intent',
        actor: i.id,
        label: '续接意图',
        reading: reading(i),
        text: input.text,
        origin: source.turn.ordinal,
        changes: differences(reading(i), reading(i)),
      })
    }
    for (const [index, i] of intents.entries()) {
      const e = recognition.get(i.id)
      const current = reading(i)
      const linked = i.resumesId ? origins.get(i.resumesId) : undefined
      const interrupted = i.interruptedId ? origins.get(i.interruptedId) : undefined
      const draft = index === 0 ? preview : undefined
      const source = linked ? reading(linked.intent) : undefined
      const context = prior && !index && !i.parentIntentId ? reading(prior.intent) : undefined
      const switched = predictionChanged(draft, current, intents)
        ? '预判变化'
        : !index && isKnown(context) && isKnown(current) && changed(context, current)
          ? '意图切换'
          : undefined
      const previous = switched === '意图切换' ? context : (draft ?? source)
      const reason = policies.get(i.id)?.reason
      const registration = registered.get(i.id)
      const status = policies.get(i.id)?.status ?? registration?.decision
      const changes = differences(draft?.labels && intents.length > 1 ? source : (draft ?? source), current)
      // A preview can already contain the answer to an earlier clarification.
      // Retain the link to that requested field on confirmation as well.
      for (const item of changes)
        if (item.kind === '沿用' && source?.missing.includes(item.name)) item.kind = '已补齐'
      append({
        key: e?.id ?? registration?.eventId ?? i.id,
        at: e?.time ?? registration?.at ?? Math.max(i.createdAt, input.createdAt),
        order: e ? positions.get(e.id)! : -1 + index / intents.length,
        stage: 'intent',
        event: e,
        reading: current,
        actor: i.id,
        previous,
        changes,
        switched,
        origin: linked?.turn.ordinal ?? interrupted?.turn.ordinal,
        label: i.parentIntentId
          ? '子意图'
          : linked
            ? '恢复先前诉求'
            : interrupted
              ? '暂挂先前诉求'
              : i.inquiryFor
                ? '查询进度'
                : i.type === 'unknown'
                  ? '未匹配'
                  : index
                    ? '并列意图'
                    : draft
                      ? '终稿确认'
                      : '意图识别',
        text: input.text,
        decision: typeof status === 'string' ? status : undefined,
        detail: typeof reason === 'string' ? reason : undefined,
        partial: !e,
      })
    }
    if (intents.length) prior = origins.get(intents[0].id)
    else if (continued.length) prior = origins.get(continued[0].id)
    else if (input.intentChange?.boundary || input.caseInfo?.humanOnly) prior = undefined
    for (const record of input.caseInfo?.paths ?? []) {
      if (record.sessionId !== sessionId || positions.has(record.eventId)) continue
      const actor = here.get(record.intentId)
      if (!actor) continue
      const points = expandPath(record)
      // Different intents often share a millisecond. Each archived route
      // follows its own intent in registration order, before live receipts.
      const start = -1 + (intents.indexOf(actor) + 0.25) / intents.length
      for (const [index, point] of points.entries())
        append({
          key: point.key,
          at: record.at,
          order: start + index / (2 * points.length * intents.length),
          point,
          stage: 'flow',
          actor: actor.id,
          label: point.label,
          reading: reading(actor),
          partial: true,
        })
    }
    const observed = new Map<string, string>()
    const proofs = jobReceipts(tasks, ownEvents)
    for (const [n, { event: e, job, saved, gap, after, initial }] of proofs.entries()) {
      const point = receiptPoint(e, job)
      if (!point) continue
      observed.set(job.id, e.type)
      // An archived receipt falls after the saved route, but before the
      // next surviving event even when the clock did not advance.
      const anchor = after ? (positions.get(after) ?? -1) + 1 : 0
      // Creating a task records its queue / approval before registration
      // of the next sibling. Restore this relationship on coarse clocks.
      const offset = (n + 1) / (proofs.length + 1)
      const order =
        initial && registered.has(job.intentId)
          ? -1 + (intents.indexOf(here.get(job.intentId)!) + 0.75 + offset / 4) / intents.length
          : anchor - 1e-6 * (1 - offset)
      append({
        key: e.id,
        at: e.time,
        event: e,
        stage: 'tool',
        label: labels[e.type],
        job,
        point,
        actor: job.intentId,
        reading: reading(here.get(job.intentId)!),
        gap,
        ...(saved && { partial: true, order }),
      })
    }
    const answers = new Map(turn.responses.map((m) => [m.id, m]))
    for (const e of ownEvents) {
      const label = labels[e.type]
      if (e.type === 'policy.evaluated' || e.type === 'capability.matched') {
        const actor = e.intentId && here.get(e.intentId)
        if (!actor) continue
        const plans = recordedPath(e)
        for (const [index, point] of plans.entries())
          append({
            key: point.key,
            at: e.time,
            order: positions.get(e.id)! + index / plans.length,
            event: e,
            stage: 'flow',
            point,
            actor: actor.id,
            label: point.label,
            reading: reading(actor),
          })
      } else if (e.type === 'intent.preloaded' || e.type === 'voice.prefetch') {
        if (e.type === 'voice.prefetch' && e.data.turnId && e.data.turnId !== input.id) continue
        if (e.type === 'intent.preloaded' && !here.has(e.intentId ?? '')) continue
        append({
          key: e.id,
          at: e.time,
          event: e,
          stage: 'prefetch',
          label: e.data.outcome === 'miss' ? '预取未命中' : '暂存只读结果',
          detail:
            e.type === 'intent.preloaded' && typeof e.data.orderId === 'string' ? e.data.orderId : undefined,
        })
      } else if (controls.has(e.type) && label) {
        append({ key: e.id, at: e.time, event: e, stage: 'control', label })
      } else if (
        e.type === 'response.generated' ||
        e.type === 'response.failed' ||
        e.type === 'message.operator'
      ) {
        const id = String(e.data.messageId ?? '')
        const answer = answers.get(id)
        if (answer) answers.delete(id)
        append({ key: e.id, at: e.time, event: e, stage: 'reply', label, text: answer?.text })
      }
    }
    for (const job of tasks.values()) {
      const point = snapshotPoint(job, observed.get(job.id))
      if (point)
        append({
          key: point.key,
          at: job.updatedAt,
          stage: 'tool',
          job,
          point,
          actor: job.intentId,
          reading: reading(here.get(job.intentId)!),
          label: point.label,
          partial: true,
        })
    }
    for (const m of answers.values())
      if (!m.streaming && m.text)
        append({
          key: m.id,
          at: m.createdAt,
          stage: 'reply',
          text: m.text,
          partial: true,
          label: m.interrupted
            ? '已打断'
            : m.role === 'operator'
              ? '客服发言'
              : m.role === 'system'
                ? '执行反馈'
                : '生成回复',
        })
  }
  return result.sort((a, b) => a.at - b.at || a.turn.ordinal - b.turn.ordinal || a.order - b.order)
}

export function activeVoicePreview(session: Session, events: EventRecord[]) {
  if (session.status !== 'active') return
  const latest = events.findLast(
    (e) =>
      e.sessionId === session.id &&
      (e.type === 'voice.intent' ||
        e.type === 'message.received' ||
        e.type === 'message.user' ||
        e.type === 'session.takeover' ||
        e.type === 'session.pause' ||
        e.type === 'session.end'),
  )
  if (
    latest?.type !== 'voice.intent' ||
    !latest.data.type ||
    typeof latest.data.turnId !== 'string' ||
    session.messages.some((m) => m.id === latest.data.turnId)
  )
    return
  return latest
}
