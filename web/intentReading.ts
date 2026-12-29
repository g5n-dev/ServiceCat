import { readPreviewPlan, type PreviewStep } from '../conversation.ts'
import type { EventRecord, Intent, Session } from '../shared.ts'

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

export function changedPlan(a: Reading | undefined, b: Reading) {
  return !!a?.type && !!b.type && !!(a.plan || b.plan) && JSON.stringify(a.plan) !== JSON.stringify(b.plan)
}

export function compactReading(s: PreviewStep): Reading {
  const { type, revision, source, labels, slots = {}, missing = [], inquiry, limited } = s
  const plan = readPreviewPlan(s.plan)
  return { type, revision, source, labels, slots, missing, inquiry, limited, ...(plan && { plan }) }
}

export function gapBefore(step: PreviewStep | undefined, events: EventRecord[]) {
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
