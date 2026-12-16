import type { Message, Session, State } from './shared.ts'
import { buildTurns, percentile, problemTurn, turnStatus, type Turn } from './turns.ts'

export type Alignment = 'ordinal' | 'input'
export type Difference = 'missing' | 'input' | 'intent' | 'reply' | 'status'
export type CompareRow = {
  key: string
  cells: (Turn | undefined)[]
  differences: Difference[]
}
export type CompareColumn = {
  session: Session
  turns: Turn[]
  p50?: number
  p95?: number
  measured: number
  problems: number
  unlinked: Message[]
}

// Live attachments have per-session download paths, not content identifiers.
// Keep the bytes when present in a full snapshot, and compare the metadata
// available in both columns when either side only has a download path.
const download = /(?:^|\/)sessions\/[^/]+\/messages\/[^/]+\/attachments\/\d+$/
function content(message: Message) {
  const { role, text, attachments, source, card } = message
  return [
    role,
    text,
    (attachments ?? []).map(({ name, mime }) => [name, mime]),
    source && [source.scope, source.title],
    card?.theme,
    card?.blocks.map(({ type, title, subtitle, value, icon, items }) => [
      type,
      title,
      subtitle,
      value,
      icon,
      (items ?? []).map((item) => [item.label, item.value, item.action]),
    ]),
  ]
}

function messagesDiffer(groups: Message[][]) {
  const reference = JSON.stringify(groups[0].map(content))
  const urls: string[] = []
  for (const group of groups) {
    if (group !== groups[0] && JSON.stringify(group.map(content)) !== reference) return true
    let index = 0
    for (const message of group) {
      for (const { url } of message.attachments ?? []) {
        if (!download.test(url)) {
          urls[index] ??= url
          if (urls[index] !== url) return true
        }
        index++
      }
    }
  }
  return false
}

function differences(cells: CompareRow['cells']) {
  const present = cells.filter((turn) => turn !== undefined)
  const result: Difference[] = []
  if (present.length !== cells.length) result.push('missing')
  if (present.length < 2) return result
  const differs = (project: (turn: Turn) => string) => {
    const first = project(present[0])
    return present.some((turn, i) => i > 0 && project(turn) !== first)
  }
  if (messagesDiffer(present.map((t) => [t.input]))) result.push('input')
  if (differs((t) => JSON.stringify(t.intents.map((i) => [i.type, i.status])))) result.push('intent')
  if (messagesDiffer(present.map((t) => t.responses))) result.push('reply')
  if (differs(turnStatus)) result.push('status')
  return result
}

export function compareSessions(
  state: Pick<State, 'tasks' | 'events' | 'badCases'>,
  sessions: Session[],
  alignment: Alignment,
): { columns: CompareColumn[]; rows: CompareRow[] } {
  const grouped = new Map(sessions.map((session) => [session, [] as Turn[]]))
  const linked = new Set<Message>()
  // buildTurns returns newest first. Restore the actual conversation order,
  // even if timestamps were identical or changed during an import.
  for (const turn of buildTurns({ ...state, sessions: [...grouped.keys()] })) {
    grouped.get(turn.session)![turn.ordinal - 1] = turn
    linked.add(turn.input)
    for (const message of turn.responses) linked.add(message)
  }
  const columns = sessions.map((session) => {
    const turns = grouped.get(session)!
    return {
      session,
      turns,
      p50: percentile(turns, 0.5),
      p95: percentile(turns, 0.95),
      measured: turns.filter((t) => t.latency !== undefined).length,
      problems: turns.filter(problemTurn).length,
      unlinked: session.messages.filter((m) => !linked.has(m)),
    }
  })
  const rows: CompareRow[] = []
  function append(key: string) {
    const row: CompareRow = { key, cells: Array(columns.length).fill(undefined), differences: [] }
    rows.push(row)
    return row
  }
  // Each exact utterance owns an ordered list of rows. New occurrences in
  // later columns append to the table and can be reused by subsequent ones.
  const byText = new Map<string, CompareRow[]>()
  columns.forEach(({ turns }, index) => {
    const counts = new Map<string, number>()
    for (const turn of turns) {
      if (alignment === 'ordinal') {
        const row = rows[turn.ordinal - 1] ?? append('ordinal:' + turn.ordinal)
        row.cells[index] = turn
        continue
      }
      const text = turn.input.text
      const key = 'input:' + index + ':' + turn.ordinal
      if (!text.trim()) {
        append(key).cells[index] = turn
        continue
      }
      const matches = byText.get(text) ?? []
      const occurrence = counts.get(text) ?? 0
      if (!matches.length) byText.set(text, matches)
      if (!matches[occurrence]) matches.push(append(key))
      matches[occurrence].cells[index] = turn
      counts.set(text, occurrence + 1)
    }
  })
  for (const row of rows) row.differences = differences(row.cells)
  return { columns, rows }
}
