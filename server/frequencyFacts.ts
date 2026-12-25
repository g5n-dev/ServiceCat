import type { Intent, Message, Session, State, Task } from '../shared.ts'
import type { FrequencyKind, FrequencyQuery } from '../frequency.ts'
import { questionPattern } from './questionPattern.ts'

export type Corpus = Pick<State, 'sessions' | 'tasks' | 'rules' | 'agents' | 'capabilities'>
export type TurnFacts = {
  session: Session
  input: Message
  ordinal: number
  unmatched: boolean
  intents: Intent[]
  jobs: Task[]
  attempts: number
  citations: NonNullable<Message['source']>[]
}
type Hit = (
  key: string,
  label: string,
  count?: number,
  job?: Task,
  reused?: boolean,
  carried?: boolean,
) => void

// Cache only the expensive lexical projection, never counts or task state.
// Weak keys follow retention. A late SIM transcript can update the same object.
const labels = new WeakMap<Message, { text: string; value?: string }>()
function question(input: Message) {
  const text = input.text
  if (input.caseInfo?.backchannel || !text || text.length > 512) return
  const saved = labels.get(input)
  if (saved && saved.text === text) return saved.value
  const value = questionPattern(text)
  labels.set(input, { text, value })
  return value
}

function matches(session: Session, query: FrequencyQuery) {
  const simulation = session.sandbox || session.simulation || session.fork
  const source = simulation ? 'sandbox' : session.demo ? 'demo' : 'live'
  return (
    (query.source ?? 'live') === source &&
    (!query.channel || query.channel === session.channel) &&
    (!query.agentId || query.agentId === session.agentId)
  )
}

// Cold text normalization is the expensive part of a report. Let live
// audio and other requests run between batches. This pass records no counts:
// the final synchronous join reads current ownership, text and task states.
export async function prepareQuestions(
  sessions: Session[],
  query: FrequencyQuery,
  at: number,
  closed: () => boolean,
) {
  const from =
    query.days === 0
      ? 0
      : at -
        (query.days ?? 7) *
          86400000 *
          (query.dimension === 'question' || query.within?.dimension === 'question' ? 2 : 1)
  let slice = performance.now(),
    scanned = 0
  for (const session of sessions) {
    if (!matches(session, query)) continue
    for (const input of session.messages) {
      if (
        input.role !== 'user' ||
        input.inherited ||
        input.injected ||
        input.streaming ||
        input.createdAt < from ||
        input.createdAt > at
      )
        continue
      question(input)
      if (++scanned % 128 === 0 && performance.now() - slice >= 3) {
        await new Promise<void>((resolve) => setImmediate(resolve))
        if (closed()) return
        slice = performance.now()
      }
    }
  }
}

// Only keep references to tasks, never spread or serialize them. A SQLite
// result may be a lazy getter. Build the turn join one session at a time.
export function frequencyFacts(state: Corpus, query: FrequencyQuery, from: number, until: number) {
  const agents = new Map(state.agents.map((a) => [a.id, a.name]))
  const capabilities = new Map(state.capabilities.map((c) => [c.id, c.name]))
  const rules = new Map(state.rules.map((r) => [r.type, r.name]))
  const jobs = new Map<string, Task[]>()
  for (const job of state.tasks) {
    if (
      !Number.isSafeInteger(job.attempts) ||
      job.attempts <= 0 ||
      (job.sandbox && query.source !== 'sandbox')
    )
      continue
    const list = jobs.get(job.sessionId)
    if (list) list.push(job)
    else jobs.set(job.sessionId, [job])
  }
  function scan(visit: (turn: TurnFacts) => void) {
    for (const session of state.sessions) {
      if (!matches(session, query)) continue
      const inputs = new Map<string, TurnFacts>()
      let ordinal = 0,
        legacyDemo: TurnFacts | undefined,
        latest: TurnFacts | undefined
      for (const input of session.messages) {
        if (input.role !== 'user') {
          if (
            (input.role === 'assistant' || (input.role === 'system' && input.turnId)) &&
            !input.streaming &&
            input.source &&
            !input.inherited &&
            !input.injected
          ) {
            const owner = input.turnId ? inputs.get(input.turnId) : latest
            owner?.citations.push(input.source)
          }
          continue
        }
        ordinal++
        latest = undefined
        if (session.demo && !input.turnId) legacyDemo = undefined
        if (
          input.inherited ||
          input.injected ||
          input.streaming ||
          input.createdAt < from ||
          input.createdAt > until
        )
          continue
        latest = {
          session,
          input,
          ordinal,
          unmatched: false,
          intents: [],
          jobs: [],
          attempts: 0,
          citations: [],
        }
        inputs.set(input.id, latest)
        if (session.demo && !input.turnId) legacyDemo = latest
      }
      if (!inputs.size) continue
      const byIntent = new Map<string, TurnFacts>()
      for (const intent of session.intents) {
        if (intent.status === 'provisional') continue
        const turn = intent.messageId
          ? inputs.get(intent.messageId)
          : session.demo && intent.id.startsWith('intent-SC-')
            ? legacyDemo
            : undefined
        if (!turn) continue
        // A cancelled intent may already have triggered a real dispatch.
        byIntent.set(intent.id, turn)
        if (intent.status === 'cancelled') continue
        turn.intents.push(intent)
        if (intent.status === 'unknown') turn.unmatched = true
      }
      for (const job of jobs.get(session.id) ?? []) {
        const turn = byIntent.get(job.intentId)
        if (!turn) continue
        turn.jobs.push(job)
        turn.attempts += job.attempts
      }
      for (const turn of inputs.values()) {
        if (query.unmatchedOnly && !turn.unmatched) continue
        const within = query.within
        if (within) {
          let matched = false
          hits(turn, within.dimension, (key) => {
            if (key === within.key) matched = true
          })
          if (!matched) continue
        }
        visit(turn)
      }
    }
  }

  function hits(turn: TurnFacts, kind: FrequencyKind, add: Hit) {
    const { input, session } = turn
    const info = input.caseInfo
    switch (kind) {
      case 'question': {
        const key = question(input)
        if (key) add(key, key)
        return
      }
      case 'agent':
        add(session.agentId, agents.get(session.agentId) ?? session.agentId)
        return
      case 'tool':
        for (const j of turn.jobs)
          add(j.capabilityId, capabilities.get(j.capabilityId) ?? j.capabilityId, j.attempts, j)
        return
      case 'intent':
        for (const intent of turn.intents) {
          if (intent.status === 'unknown') add('unknown', '未匹配')
          else add(intent.type, rules.get(intent.type) ?? intent.type)
        }
        return
      case 'prefetch':
        for (const c of info?.dispatch?.calls ?? []) {
          if (c.phase !== 'partial' && c.phase !== 'final') continue
          add(
            c.capabilityId,
            capabilities.get(c.capabilityId) ?? c.capabilityId,
            1,
            undefined,
            c.outcome === 'reused',
            c.sourceRevision !== undefined,
          )
        }
        return
      case 'model': {
        // A failed race has a primary error for diagnostics, but no chosen
        // model. A winning stream can also be interrupted before completion.
        const selected = info?.modelDecision
          ? info.modelDecision.candidates.find((candidate) => candidate.status === 'selected')
          : info?.model
        if (selected) add('chat/' + selected.id, selected.name || selected.id)
        for (const c of info?.voiceRouting?.candidates ?? []) {
          if ((c.status !== 'selected' && c.status !== 'transcribed') || !c.model) continue
          const type = c.engine === 'cascade' ? 'ASR' : c.provider
          add(type + '/' + c.model, type + ' · ' + c.model)
        }
        return
      }
      case 'knowledge':
        for (const ref of turn.citations) add(ref.scope + '/' + ref.title, ref.title)
    }
  }
  return { scan, hits }
}
