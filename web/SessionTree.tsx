import { ChangedText } from './ChangedText'
import { RangeInput } from './RangeInput'
import { useMemo, useState } from 'react'
import { ArrowUpRight, GitBranch, Columns2, CornerDownRight } from 'lucide-react'
import type { Session, Message } from '../conversation'
import { compareSessions, type CompareRow, type Difference } from '../sessionComparison'
import { downlink } from '../turnSignals'
import { turnStatus, type Turn } from '../turns'
import { Modal, statuses, type PageProps } from './ui'
import { useT } from './i18n'
import './session-tree.css'

type Props = Pick<PageProps, 'state' | 'go'> & { seed: string; close: () => void }
type Node = { session: Session; depth: number; parent?: Session }

// Only explicit fork links connect sessions. Equal text and inherited
// message IDs are not evidence of ancestry. Limit expansion to visible data.
function family(sessions: Session[], seed: string) {
  const byId = new Map(sessions.map((s) => [s.id, s]))
  const children = new Map<string, Session[]>()
  for (const s of sessions)
    if (s.fork) {
      const id = s.fork.sessionId
      const group = children.get(id) ?? []
      group.push(s)
      children.set(id, group)
    }
  const seen = new Set<string>()
  let root = byId.get(seed)
  while (root?.fork && byId.has(root.fork.sessionId)) {
    if (seen.has(root.id)) return []
    seen.add(root.id)
    root = byId.get(root.fork.sessionId)
  }
  if (!root) return []
  seen.clear()
  const stack: Node[] = [{ session: root, depth: 0 }]
  const result: Node[] = []
  while (stack.length) {
    const node = stack.pop()!
    const { session, depth } = node
    if (seen.has(session.id)) continue
    seen.add(session.id)
    result.push(node)
    for (const child of children.get(session.id) ?? [])
      stack.push({ session: child, depth: depth + 1, parent: session })
  }
  return result
}
function summary(message: Message, tr: ReturnType<typeof useT>) {
  const { text, attachments, source, card } = message
  return [
    text,
    ...(attachments ?? []).map((a) => tr('附件') + ' · ' + a.name + ' · ' + a.mime),
    source && tr(source.scope === 'tenant' ? '租户知识' : '平台知识') + ' · ' + source.title,
    card &&
      [
        tr('回复卡片'),
        ...card.blocks.flatMap((b) => [
          b.title,
          b.subtitle,
          b.value,
          ...(b.items ?? []).map((item) => item.label + ' · ' + item.value),
        ]),
      ]
        .filter(Boolean)
        .join(' · '),
  ]
    .filter(Boolean)
    .join('\n')
}

function facts(t: Turn | undefined, tr: ReturnType<typeof useT>) {
  const voice = t && downlink(t)
  return [
    t && summary(t.input, tr),
    t?.responses.map((r) => summary(r, tr)).join('\n'),
    t?.intents.map((i) => i.type + ' · ' + tr(statuses[i.status] || i.status)).join(' → '),
    t?.jobs.map((j) => j.capabilityId + ' · ' + tr(statuses[j.status] || j.status)).join(' / '),
    t && tr(turnStatus(t)),
    voice == null ? undefined : voice + ' ms',
  ]
}
const fields: [string, Difference?][] = [
  ['客户原话', 'input'],
  ['回复', 'reply'],
  ['意图', 'intent'],
  ['工具与状态'],
  ['轮次状态', 'status'],
  ['Tvoice'],
]

// Keep slider state below the family and comparison indexes. Dragging to
// another turn reads only that row and never remounts the navigation tree.
function BranchTurns({
  rows,
  start,
  parent,
  child,
  go,
  close,
}: Pick<Props, 'go' | 'close'> & {
  rows: CompareRow[]
  start: number
  parent: Session
  child: Session
}) {
  const tr = useT()
  const [offset, step] = useState(0)
  const count = rows.length - start
  const index = Math.max(0, Math.min(count - 1, offset))
  const row = rows[start + index]
  if (!row) return <p>{tr('分叉后还没有新轮次')}</p>
  const cells = row.cells
  const values = cells.map((t) => facts(t, tr))
  return (
    <>
      <div className="branch-steps">
        <span>
          {tr('轮次')} {start + index + 1}
        </span>
        <RangeInput
          aria-label={tr('选择分叉后的轮次')}
          aria-valuetext={tr('轮次') + ' ' + (start + index + 1)}
          value={index + 1}
          min={1}
          max={count}
          disabled={count < 2}
          onChange={(e) => step(e.target.valueAsNumber - 1)}
        />
        <small>
          {index + 1} / {count}
        </small>
      </div>
      <div className="branch-diff">
        {[parent, child].map((s, k) => (
          <b key={s.id}>
            {tr(k ? '当前分支' : '上级会话')} · {s.id.slice(-6)}
          </b>
        ))}
        {fields.map(([label, field], i) => {
          const changed = field
            ? row.differences.includes(field) || row.differences.includes('missing')
            : values[0][i] !== values[1][i]
          const [before, after] = values.map((v, k) => (cells[k] ? v[i] || '—' : tr('无对应轮次')))
          return (
            <div className="branch-pair" key={label} data-different={changed || undefined}>
              <small>
                {tr(label)} {changed && <strong>{tr('不同')}</strong>}
              </small>
              <span>{changed ? <ChangedText before={before} after={after} side="before" /> : before}</span>
              <span>{changed ? <ChangedText before={before} after={after} /> : after}</span>
            </div>
          )
        })}
        {cells.map((t, k) =>
          t && !t.input.inherited ? (
            <button
              type="button"
              className="btn sm"
              key={k}
              onClick={() => {
                close()
                go('quality', t.input.id, 'metrics')
              }}
            >
              {tr('查看轮次')}
              <ArrowUpRight size={13} />
            </button>
          ) : (
            <span key={k} />
          ),
        )}
      </div>
    </>
  )
}

const pageSize = 40

export default function SessionTree({ state, go, seed, close }: Props) {
  const tr = useT()
  const nodes = useMemo(() => family(state.sessions, seed), [state.sessions, seed])
  // When the requested branch has no visible parent, do not silently
  // switch the comparison to one of its children.
  const [id, pick] = useState(() => {
    const root = nodes[0]?.session
    return root?.id === seed && !root.fork ? nodes[1]?.session.id : seed
  })
  const focus = useMemo(() => nodes.findIndex((n) => n.session.id === id), [nodes, id])
  const selected = nodes[focus]
  const [range, expand] = useState(() => {
    const start = Math.floor(Math.max(0, focus) / pageSize) * pageSize
    return { start, end: start + pageSize }
  })
  const first = Math.max(0, Math.min(focus, range.start))
  const end = Math.max(focus + 1, range.end)
  const parent = selected?.parent
  const child = selected?.session
  const pair = useMemo(() => {
    if (!parent || !child?.fork) return
    const { messageId } = child.fork
    const { columns, rows } = compareSessions(state, [parent, child], 'ordinal')
    const point = columns[0].turns.find((t) => t.input.id === messageId)
    if (!point || columns[1].turns.length < point.ordinal) return
    // The inherited history is a prefix, not an arbitrary set of turns.
    if (columns[1].turns.some((t, i) => (i < point.ordinal ? !t.input.inherited : t.input.inherited))) return
    return { point, rows }
  }, [parent, child, state.events, state.tasks, state.badCases])
  return (
    <Modal title={tr('分支对比')} onClose={close} width={990} className="branch-dialog">
      <div className="branch-layout">
        <nav aria-label={tr('分支树')}>
          {first > 0 && (
            <button className="btn sm" onClick={() => expand({ start: Math.max(0, first - pageSize), end })}>
              {tr('上方分支')}
            </button>
          )}
          {nodes.slice(first, end).map(({ session: s, depth, parent: p }, i) => {
            const body = (
              <>
                <small>
                  {depth ? tr('分支') + ' ' + (first + i) : tr(s.fork ? '上级会话不可用' : '原会话')} ·{' '}
                  {s.id.slice(-6)}
                </small>
                <b>{s.name}</b>
              </>
            )
            if (!p)
              return (
                <div className="branch-root" key={s.id}>
                  <GitBranch size={16} />
                  <span>{body}</span>
                </div>
              )
            return (
              <div
                className="branch-child"
                key={s.id}
                style={{ marginInlineStart: Math.min(5, depth - 1) * 14 }}
              >
                <button type="button" aria-pressed={s.id === id} onClick={() => pick(s.id)}>
                  <CornerDownRight size={15} />
                  <span>{body}</span>
                </button>
              </div>
            )
          })}
          {end < nodes.length && (
            <button className="btn sm" onClick={() => expand({ start: first, end: end + pageSize })}>
              {tr('加载更多')}
            </button>
          )}
        </nav>
        <section>
          {parent && child && pair ? (
            <>
              <header>
                <strong>
                  {tr('分叉点')} · {tr('轮次')} {pair.point.ordinal}
                </strong>
                <button
                  className="btn sm"
                  onClick={() => {
                    close()
                    go('sessions', parent.id + ',' + child.id, 'compare')
                  }}
                >
                  <Columns2 size={14} />
                  {tr('完整对比')}
                </button>
              </header>
              <blockquote>{summary(pair.point.input, tr) || '—'}</blockquote>
              <BranchTurns
                key={child.id}
                parent={parent}
                child={child}
                rows={pair.rows}
                start={pair.point.ordinal}
                close={close}
                go={go}
              />
              <button
                className="btn sm"
                onClick={() => {
                  close()
                  go('sessions', child.id, '')
                }}
              >
                {tr('打开分支')} <ArrowUpRight size={13} />
              </button>
            </>
          ) : (
            <p role="status">{tr('上级会话或分叉点不可用，无法对齐。')}</p>
          )}
        </section>
      </div>
    </Modal>
  )
}
