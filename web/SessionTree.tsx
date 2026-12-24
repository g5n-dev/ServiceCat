import { useMemo, useState } from 'react'
import { ArrowUpRight, GitBranch, Columns2, CornerDownRight } from 'lucide-react'
import type { Session } from '../conversation'
import { compareSessions } from '../sessionComparison'
import { downlink } from '../turnSignals'
import { turnStatus, type Turn } from '../turns'
import { Modal, type PageProps } from './ui'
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
function facts(t: Turn | undefined, tr: ReturnType<typeof useT>) {
  const voice = t && downlink(t)
  return [
    t?.input.text,
    t?.responses.map((r) => r.text).join('\n'),
    t?.intents.map((i) => i.type).join(' → '),
    t?.jobs.map((j) => j.capabilityId + ' · ' + tr(j.status)).join(' / '),
    t && tr(turnStatus(t)),
    voice == null ? undefined : voice + ' ms',
  ]
}
const labels = ['客户原话', '回复', '意图', '工具与状态', '轮次状态', 'Tvoice']

export default function SessionTree({ state, go, seed, close }: Props) {
  const tr = useT()
  const nodes = useMemo(() => family(state.sessions, seed), [state.sessions, seed])
  const [id, pick] = useState(
    () => nodes.find((n) => n.session.id === seed && n.parent)?.session.id ?? nodes[1]?.session.id,
  )
  const [offset, step] = useState(0)
  const [limit, more] = useState(40)
  const selected = nodes.find((n) => n.session.id === id)
  const parent = selected?.parent
  const child = selected?.session
  const fork = child?.fork
  const pair = useMemo(
    () => (parent && child ? compareSessions(state, [parent, child], 'ordinal') : undefined),
    [parent, child, state.events, state.tasks, state.badCases],
  )
  const point = pair?.columns[0].turns.find((t) => t.input.id === fork?.messageId)
  const start = point?.ordinal ?? 0
  const available =
    !!point && !!pair && pair.columns[1].turns.filter((t) => t.input.inherited).length === start
  const count = available ? Math.max(0, pair!.rows.length - start) : 0
  const index = Math.max(0, Math.min(count - 1, offset))
  const cells = available ? pair?.rows[start + index]?.cells : undefined
  const values = [facts(cells?.[0], tr), facts(cells?.[1], tr)]
  const focus = Math.max(
    0,
    nodes.findIndex((n) => n.session.id === id),
  )
  const first = focus >= limit ? Math.max(0, focus - limit + 1) : 0
  return (
    <Modal title={tr('分支对比')} onClose={close} width={990} className="branch-dialog">
      <div className="branch-layout">
        <nav aria-label={tr('分支树')}>
          {first > 0 && (
            <button className="btn sm" onClick={() => more((n) => n + 40)}>
              {tr('上方分支')}
            </button>
          )}
          {nodes.slice(first, first + limit).map(({ session: s, depth, parent: p }, i) => {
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
                <button
                  type="button"
                  aria-pressed={s.id === id}
                  onClick={() => {
                    pick(s.id)
                    step(0)
                  }}
                >
                  <CornerDownRight size={15} />
                  <span>{body}</span>
                </button>
              </div>
            )
          })}
          {first + limit < nodes.length && (
            <button className="btn sm" onClick={() => more((n) => n + 40)}>
              {tr('加载更多')}
            </button>
          )}
        </nav>
        <section>
          {parent && child && available && point ? (
            <>
              <header>
                <strong>
                  {tr('分叉点')} · {tr('轮次')} {start}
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
              <blockquote>{point.input.text}</blockquote>
              {count > 0 && cells ? (
                <>
                  <div className="branch-steps">
                    <span>
                      {tr('轮次')} {start + index + 1}
                    </span>
                    <input
                      type="range"
                      aria-label={tr('选择分叉后的轮次')}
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
                    {labels.map((label, i) => {
                      const changed = values[0][i] !== values[1][i]
                      return (
                        <div className="branch-pair" key={label} data-different={changed || undefined}>
                          <small>
                            {tr(label)} {changed && <strong>{tr('不同')}</strong>}
                          </small>
                          {values.map((v, k) => (
                            <span key={k}>{cells[k] ? v[i] || '—' : tr('无对应轮次')}</span>
                          ))}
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
              ) : (
                <p>{tr('分叉后还没有新轮次')}</p>
              )}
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
