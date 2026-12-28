import { ChangedText } from './ChangedText'
import { streamingText } from './streamingDrafts'
import { StreamingText } from './streamingTokens'
import { BranchButton } from './BranchButton'
import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import {
  ArrowLeft,
  ArrowUpRight,
  AlertTriangle,
  ClipboardCheck,
  CornerDownRight,
  ChevronDown,
  ChevronsDownUp,
  ChevronsUpDown,
  Clock3,
  Columns2,
  FileText,
  Flag,
  Pin,
  Search,
  X,
} from 'lucide-react'
import {
  compareSessions,
  type Alignment,
  type CompareColumn,
  type CompareRow,
  type Difference,
} from '../sessionComparison'
import type { Message, State } from '../shared'
import { problemTurn, turnStatus, type Turn } from '../turns'
import { useT } from './i18n'
import { navigateHash, useVisitState, visit } from './navigation'
import { ResultCard } from './ResultCard'
import { SessionPicker } from './SessionPicker'
import { DispatchDialog, eligible } from './DispatchDialog'
import { duration, intentName, ordered, turnTimings } from './turnView'
import { ChannelIcon, channels, format, stamp, type PageProps } from './ui'
import './session-compare.css'

type Context = Pick<PageProps, 'go' | 'state'>
const columns = ['A', 'B', 'C', 'D']
const diffLabel: Record<Difference, string> = {
  missing: '缺少轮次',
  input: '原话不同',
  intent: '意图不同',
  reply: '回复不同',
  status: '状态不同',
}
const batch = 50
type Filter = 'all' | 'differences' | 'attention'
function rowCount(tr: ReturnType<typeof useT>, count: number) {
  return count === 1 ? tr('1 行') : count + ' ' + tr('行')
}
function turnCount(tr: ReturnType<typeof useT>, count: number) {
  return count === 1 ? tr('1 轮') : count + ' ' + tr('轮')
}
const address = (ids: string[]) => 'sessions/' + encodeURIComponent(ids.join(',')) + '?tab=compare'
const hasText = (s: string | undefined, q: string) => s?.toLowerCase().includes(q)
function matches(row: CompareRow, q: string, state: State) {
  return row.cells.some(
    (t) =>
      t &&
      ([t.input, ...t.responses].some(
        (m) =>
          hasText(streamingText(m), q) ||
          hasText(m.source?.title, q) ||
          m.attachments?.some((a) => hasText(a.name, q)) ||
          m.card?.blocks.some(
            (b) =>
              [b.title, b.subtitle, b.value].some((v) => hasText(v, q)) ||
              b.items?.some((i) => hasText(i.label, q) || hasText(i.value, q)),
          ),
      ) ||
        t.intents.some((i) => hasText(i.type, q) || hasText(intentName(state, i), q))),
  )
}

// A row can agree in every column and still contain several failed turns.
function RowAlerts({ row }: { row: CompareRow }) {
  const tr = useT()
  const groups = new Map<string, string[]>()
  row.cells.forEach((turn, index) => {
    if (!turn || !problemTurn(turn)) return
    const status = turnStatus(turn)
    groups.set(status, [...(groups.get(status) || []), columns[index]])
  })
  if (!groups.size) return null
  return (
    <span className="scmp-alerts">
      <AlertTriangle size={13} aria-label={tr('需关注')} />
      {[...groups].map(([status, letters]) => (
        <span key={status}>
          {letters.join(' / ')} {tr(status)}
        </span>
      ))}
    </span>
  )
}

function Column({
  column,
  index,
  change,
  remove,
  open,
  state,
}: {
  column: CompareColumn
  index: number
  change: () => void
  remove?: () => void
  open: () => void
  state: State
}) {
  const tr = useT()
  const { session: s, turns, p50, p95, measured, problems } = column
  const agent = state.agents.find((a) => a.id === s.agentId)?.name || s.agentId
  return (
    <section className="scmp-col">
      <div className="scmp-inline">
        <b className="scmp-letter">{columns[index]}</b>
        <h2 className="ellipsis" title={s.name}>
          {s.name}
        </h2>
        {index === 0 ? (
          <span className="tag green">{tr('基准')}</span>
        ) : (
          <button className="icon-btn" title={tr('设为基准')} aria-label={tr('设为基准')} onClick={change}>
            <Pin size={14} />
          </button>
        )}
        <button className="icon-btn" title={tr('打开原会话')} aria-label={tr('打开原会话')} onClick={open}>
          <ArrowUpRight size={17} />
        </button>
        {remove && (
          <button className="icon-btn" title={tr('移除会话')} aria-label={tr('移除会话')} onClick={remove}>
            <X size={14} />
          </button>
        )}
      </div>
      <div className="scmp-sub" title={agent + ' · ' + s.id + ' · ' + format(s.createdAt)}>
        <ChannelIcon channel={s.channel} />
        <span className="ellipsis">
          {tr(channels[s.channel])} · {agent} · {s.id}
        </span>
      </div>
      <dl title={tr('回复耗时仅统计有记录的轮次') + ' · ' + measured + ' / ' + turns.length}>
        <div>
          <dt>{tr('轮次')}</dt>
          <dd>{turns.length}</dd>
        </div>
        <div>
          <dt aria-label={tr('回复 P50')}>P50</dt>
          <dd>{duration(p50)}</dd>
        </div>
        <div>
          <dt aria-label={tr('回复 P95')}>P95</dt>
          <dd>{duration(p95)}</dd>
        </div>
        <div title={tr('需关注')}>
          <dt aria-label={tr('需关注')}>
            <AlertTriangle size={12} />
            <span>{tr('需关注')}</span>
          </dt>
          <dd className={problems ? 'scmp-warn' : ''}>{problems}</dd>
        </div>
      </dl>
    </section>
  )
}

type ComparedMessage = { m: Message; reveal?: boolean; other?: Message; baseline?: boolean }
function Content({ m, reveal, other, baseline }: ComparedMessage) {
  const tr = useT()
  return (
    <>
      {m.streaming ? (
        <p>
          <StreamingText message={m} />
        </p>
      ) : (
        m.text && (
          <p>
            {other && !other.streaming && other.role === m.role ? (
              <ChangedText
                before={baseline ? m.text : other.text}
                after={baseline ? other.text : m.text}
                side={baseline ? 'before' : 'after'}
              />
            ) : (
              m.text
            )}
          </p>
        )
      )}
      {m.streaming && <small>{tr('生成中')}</small>}
      {m.attachments?.map((a, i) => (
        <a key={i} href={a.url} download={a.name} className="scmp-file">
          <FileText size={13} />
          {a.name}
        </a>
      ))}
      {m.card && (
        <details className="scmp-card" open={reveal}>
          <summary>
            {tr('回复卡片')} · {m.card.blocks.find((b) => b.title)?.title || tr('查看详情')}
          </summary>
          <ResultCard card={m.card} />
        </details>
      )}
      {m.source && (
        <small className="knowledge-source">
          {tr(m.source.scope === 'tenant' ? '租户知识' : '平台知识')} · {m.source.title}
        </small>
      )}
    </>
  )
}
function Reply(props: ComparedMessage) {
  const { m } = props
  const tr = useT()
  return (
    <div className="scmp-reply">
      <div className="scmp-meta">
        <b>
          {m.role === 'operator' ? tr('人工回复') : m.role === 'system' ? tr('系统消息') : tr('智能体回复')}
        </b>
        {m.model && (
          <span className="ellipsis" title={m.model}>
            {m.model}
          </span>
        )}
        <time>{stamp(m.createdAt, true)}</time>
      </div>
      <Content {...props} />
    </div>
  )
}

function Speed({ turn, base }: { turn: Turn; base?: Turn }) {
  const tr = useT()
  // Only show a signed delta when both sides measured the same customer text.
  const delta =
    base &&
    base !== turn &&
    !!base.input.text.trim() &&
    base.input.text === turn.input.text &&
    !base.input.attachments?.length &&
    !turn.input.attachments?.length &&
    base.latency !== undefined &&
    turn.latency !== undefined
      ? turn.latency - base.latency
      : undefined
  const times = turnTimings(turn).filter(([, v]) => typeof v === 'number')
  return (
    <div className="scmp-speed">
      {times.length ? (
        times.map(([label, value]) => (
          <div key={label}>
            <span>{tr(label)}</span>
            <b>{duration(value as number)}</b>
            {label === '回复耗时' && delta !== undefined && (
              <small className={delta > 0 ? 'scmp-warn' : ''}>
                {tr('较基准')} {delta > 0 ? '+' : ''}
                {duration(delta)}
              </small>
            )}
          </div>
        ))
      ) : (
        <small>{tr('没有耗时记录')}</small>
      )}
    </div>
  )
}

function Cell({
  turn: t,
  base,
  candidate,
  open,
  speed,
  searching,
  state,
  go,
}: Context & {
  turn?: Turn
  base?: Turn
  candidate?: Turn
  open: boolean
  speed: boolean
  searching: boolean
}) {
  const tr = useT()
  if (!t) return <div className="scmp-cell scmp-missing">{tr('无对应轮次')}</div>
  // A baseline has a unique counterpart only in a two-column comparison.
  // Never align replies by index after a message is added or removed.
  const other = t === base ? candidate : base
  const intents = open ? ordered(t) : []
  const problem = problemTurn(t)
  const reply = t.responses.at(-1)
  const pending = t.session.pendingReply?.turnId === t.input.id
  return (
    <section className={'scmp-cell' + (open ? '' : ' scmp-compact')} data-problem={problem || undefined}>
      <div className="scmp-meta">
        <b>
          {tr('轮次')} {t.ordinal}
        </b>
        <time>{stamp(t.input.createdAt, true)}</time>
        <span className={'tag ' + (problem ? 'orange' : t.responses.length ? 'green' : '')}>
          {tr(turnStatus(t))}
        </span>
        {t.issue && <Flag size={13} aria-label={tr('已收录')} />}
        {t.latency !== undefined && (
          <span className="scmp-ms">
            <Clock3 size={12} />
            {duration(t.latency)}
          </span>
        )}
      </div>
      <div className="scmp-ask">
        <Content m={t.input} other={open ? other?.input : undefined} baseline={t === base} />
      </div>
      {!open && (
        <div className="scmp-snippet">
          <CornerDownRight size={13} />
          <span className="ellipsis">
            {reply?.streaming ? (
              <StreamingText message={reply} fallback={tr('生成中')} />
            ) : (
              reply?.text || reply?.attachments?.[0]?.name || tr(pending ? '生成中' : '暂无回复')
            )}
          </span>
        </div>
      )}
      {speed && <Speed turn={t} base={base} />}
      {open && (
        <>
          {intents.length > 0 &&
            !(intents.length === 1 && intents[0].type === 'unknown' && turnStatus(t) === '未匹配') && (
              <div className="scmp-intents">
                {intents.map((i, n) => (
                  <span key={i.id} title={i.type + ' · ' + (i.reason || '')}>
                    {n > 0 && <span aria-hidden="true">→ </span>}
                    {i.type === 'unknown' ? tr('未匹配') : intentName(state, i)}{' '}
                    <small>{Math.round(i.confidence * 100)}%</small>
                  </span>
                ))}
              </div>
            )}
          {t.responses.map((m, i) => (
            <Reply
              key={m.id}
              m={m}
              reveal={searching}
              baseline={t === base}
              other={other?.responses.length === t.responses.length ? other.responses[i] : undefined}
            />
          ))}
          {!t.responses.length && <p className="muted">{tr(pending ? '生成中' : '暂无回复')}</p>}
          <div className="scmp-links">
            <button onClick={() => go('quality', t.input.id, 'metrics')}>
              {tr('查看轮次')}
              <ArrowUpRight size={13} />
            </button>
            <button
              onClick={() =>
                navigateHash(
                  'sessions/' +
                    encodeURIComponent(t.session.id) +
                    '?message=' +
                    encodeURIComponent(t.input.id),
                )
              }
            >
              {tr('定位原话')}
            </button>
          </div>
        </>
      )}
    </section>
  )
}

type Expansion = { mode: 'all' | 'auto' | 'none'; exceptions: string[] }
const initialExpansion: Expansion = { mode: 'auto', exceptions: [] }

export function SessionCompare({ state, go, id, user }: PageProps) {
  const tr = useT()
  const requested = useMemo(() => (id ? [...new Set(id.split(',').filter(Boolean))] : []), [id])
  const sessions = useMemo(() => {
    if (!id) return state.sessions.toSorted((a, b) => b.updatedAt - a.updatedAt).slice(0, 2)
    const index = new Map(state.sessions.map((s) => [s.id, s]))
    return requested.flatMap((key) => index.get(key) ?? []).slice(0, columns.length)
  }, [id, requested, state.sessions])
  const ids = sessions.map((s) => s.id)
  const branch =
    sessions.find((s) => s.fork && ids.includes(s.fork.sessionId)) ??
    sessions.find((s) => s.fork) ??
    state.sessions.find((s) => s.fork && ids.includes(s.fork.sessionId))
  const [picking, pick] = useState(!!id && requested.length === 1 && sessions.length === 1)
  const [selection, setSelection] = useState<Turn[]>()
  const [alignment, align] = useVisitState<Alignment>('compare.align', 'ordinal')
  const [query, search] = useVisitState('compare.query', '')
  const [filter, setFilter] = useVisitState<Filter>('compare.filter', 'all')
  const [speed, measure] = useVisitState('compare.speed', false)
  const [limit, more] = useVisitState('compare.limit', batch)
  const [expansion, expand] = useVisitState<Expansion>('compare.open', initialExpansion)
  const [notes, showNotes] = useVisitState('compare.notes', false)
  const [position] = useVisitState('compare.position', () => ({ x: 0, y: 0 }))
  const board = useRef<HTMLDivElement>(null)
  const [overflow, setOverflow] = useState(false)
  // Pin the initial pair before live updates can reorder the inbox. Do not
  // silently substitute an unrelated session for a broken or expired link.
  useLayoutEffect(() => {
    if (!id && ids.length === 2) navigateHash(address(ids), true)
  }, [id, ids.join(',')])
  // Token streams can replace the session array even when another conversation
  // is the only one changing. The selected session objects stay referentially stable.
  const { columns: items, rows } = useMemo(
    () => compareSessions(state, sessions, alignment),
    [
      sessions[0],
      sessions[1],
      sessions[2],
      sessions[3],
      state.events,
      state.tasks,
      state.badCases,
      alignment,
    ],
  )
  const term = query.trim().toLowerCase()
  const { filtered, targets, available, delta, flagged, problems } = useMemo(() => {
    const filtered: number[] = []
    const selected = new Map<string, Turn>()
    let delta = 0,
      flagged = 0,
      problems = 0
    rows.forEach((row, index) => {
      if (term && !matches(row, term, state)) return
      const count = row.cells.reduce((n, t) => n + (t && problemTurn(t) ? 1 : 0), 0)
      if (row.differences.length) delta++
      if (count) flagged++
      problems += count
      if ((filter === 'differences' && !row.differences.length) || (filter === 'attention' && !count)) return
      filtered.push(index)
      // Assign all real turns from each matching row, including the baseline
      // and those beyond the current display batch. Missing cells are not tasks.
      for (const turn of row.cells) {
        if (turn && !turn.input.inherited) selected.set(turn.session.id + '/' + turn.input.id, turn)
      }
    })
    const targets = [...selected.values()]
    return { filtered, targets, available: targets.filter(eligible).length, delta, flagged, problems }
  }, [rows, filter, term, state.rules])
  const shown = filtered.slice(0, limit).map((index) => rows[index])
  const opened = (row: CompareRow) =>
    (expansion.mode === 'all' || (expansion.mode === 'auto' && filtered.length === 1)) !==
    expansion.exceptions.includes(row.key)
  const allOpen = shown.length > 0 && shown.every(opened)
  const ready = items.length >= 2
  useLayoutEffect(() => {
    const el = board.current
    if (!el) return
    el.scrollLeft = position.x
    el.scrollTop = position.y
    const resize = () => setOverflow(el.scrollWidth > el.clientWidth + 1)
    const observer = new ResizeObserver(resize)
    observer.observe(el)
    resize()
    return () => observer.disconnect()
  }, [ready, items.length, position])
  function reset(topOnly = true) {
    more(batch)
    position.y = 0
    if (!topOnly) position.x = 0
    board.current?.scrollTo(position.x, 0)
  }
  function choose(next: string[]) {
    pick(false)
    if (next.join(',') === id) return
    reset(false)
    expand(initialExpansion)
    navigateHash(address(next), true)
  }
  const noSelection = state.sessions.length < 2
  const other = items.some((c) => c.unlinked.length)
  const label = alignment === 'ordinal' ? '轮次' : '对照组'
  return (
    <main className="page scmp-page">
      <header className="page-head">
        <div className="scmp-title">
          <h1>{tr('会话对比')}</h1>
          {branch && <BranchButton key={branch.id} state={state} go={go} seed={branch.id} />}
          {ready && (user?.role === 'admin' || user?.role === 'operator') && (
            <button
              className="row"
              style={{ color: 'var(--accent)', fontSize: 12 }}
              onClick={() => go('evaluations', ids.join(','), 'evidence')}
            >
              {tr('分层评测')}
              <ArrowUpRight size={13} />
            </button>
          )}
          {ready && (
            <span className="scmp-total" aria-live="polite">
              {rowCount(tr, filtered.length)} · {turnCount(tr, targets.length)}
            </span>
          )}
        </div>
        <div className="scmp-actions">
          <button
            className="btn scmp-back"
            title={tr(visit()?.previous ? '返回' : '会话列表')}
            onClick={() => (visit()?.previous ? history.back() : go('sessions'))}
          >
            <ArrowLeft size={15} />
            <span>{tr(visit()?.previous ? '返回' : '会话列表')}</span>
          </button>
          <button className="btn scmp-pick" aria-label={tr('选择会话')} onClick={() => pick(true)}>
            <Columns2 size={16} />
            <span className="scmp-pick-full">{tr('选择会话')}</span>
            <span className="scmp-pick-short">{tr('选择')}</span>
            <span className="scmp-pick-count">{ids.length} / 4</span>
          </button>
          {ready && (
            <button
              className="btn primary scmp-assign"
              aria-label={tr('分发评测')}
              title={tr('将筛选结果中的所有有效轮次送入评测选择器')}
              disabled={!available}
              onClick={() => setSelection(targets)}
            >
              <ClipboardCheck size={16} />
              {tr('分发评测')} <span>{available}</span>
            </button>
          )}
        </div>
      </header>
      {id && requested.length > ids.length && (
        <div className="scmp-notice" role="status">
          {tr('部分会话不可用或超出四列，已跳过。')}
        </div>
      )}
      {!ready ? (
        <div className="panel scmp-empty">
          <Columns2 size={28} />
          <h2>{tr(noSelection ? '至少需要两个会话' : '请选择对比会话')}</h2>
          <p>
            {tr(
              noSelection ? '创建或接入更多会话后再来对比。' : '保留当前可用会话，再选择其他会话开始对比。',
            )}
          </p>
          <button className="btn" onClick={() => (noSelection ? go('sessions') : pick(true))}>
            {tr(noSelection ? '返回会话列表' : '选择对比会话')}
          </button>
        </div>
      ) : (
        <>
          <div className="scmp-tools">
            <div className="scmp-inline scmp-align">
              <select
                aria-label={tr('对齐方式')}
                value={alignment}
                onChange={(e) => {
                  align(e.target.value as Alignment)
                  expand(initialExpansion)
                  reset()
                }}
              >
                <option value="ordinal">{tr('按轮次对齐')}</option>
                <option value="input">{tr('按原话对齐')}</option>
              </select>
            </div>
            <div className="scmp-inline scmp-filters">
              <label className="scmp-check">
                <input
                  type="checkbox"
                  aria-label={tr('只看差异')}
                  checked={filter === 'differences'}
                  onChange={(e) => {
                    setFilter(e.target.checked ? 'differences' : 'all')
                    reset()
                  }}
                />
                {tr('只看差异')} <b>{rowCount(tr, delta)}</b>
              </label>
              <label className={'scmp-check' + (flagged ? ' scmp-attention' : '')}>
                <input
                  type="checkbox"
                  aria-label={tr('需关注')}
                  checked={filter === 'attention'}
                  onChange={(e) => {
                    setFilter(e.target.checked ? 'attention' : 'all')
                    reset()
                  }}
                />
                {tr('需关注')}{' '}
                <b>
                  {rowCount(tr, flagged)} · {turnCount(tr, problems)}
                </b>
              </label>
            </div>
            <label className="scmp-search">
              <Search size={15} />
              <input
                type="search"
                value={query}
                onChange={(e) => {
                  search(e.target.value)
                  if (e.target.value.trim() && !term) expand({ mode: 'all', exceptions: [] })
                  reset()
                }}
                aria-label={tr('搜索对比内容')}
                placeholder={tr('搜索原话、回复、意图')}
              />
            </label>
            <div className="scmp-inline scmp-controls">
              <button className="btn sm" aria-pressed={speed} onClick={() => measure(!speed)}>
                <Clock3 size={14} />
                {tr(speed ? '收起耗时' : '展开耗时')}
              </button>
              <button
                className="btn sm"
                disabled={!shown.length}
                onClick={() => expand({ mode: allOpen ? 'none' : 'all', exceptions: [] })}
              >
                {allOpen ? <ChevronsDownUp size={15} /> : <ChevronsUpDown size={15} />}
                {tr(allOpen ? '全部收起' : '全部展开')}
              </button>
            </div>
            {overflow && (
              <div className="scmp-jump">
                {items.map(({ session: s }, i) => (
                  <button
                    key={s.id}
                    aria-label={tr('定位会话') + ' ' + columns[i] + ' · ' + s.name}
                    title={s.name}
                    onClick={() => {
                      const el = board.current
                      if (el) el.scrollLeft = (el.scrollWidth * i) / items.length
                    }}
                  >
                    {columns[i]}
                  </button>
                ))}
              </div>
            )}
          </div>
          <div
            className="panel scmp-board"
            ref={board}
            tabIndex={0}
            role="region"
            aria-label={tr('会话对照表')}
            onScroll={(e) => {
              position.x = e.currentTarget.scrollLeft
              position.y = e.currentTarget.scrollTop
            }}
            style={{ '--cols': items.length } as CSSProperties}
          >
            <div className="scmp-matrix">
              <div className="scmp-grid scmp-top">
                {items.map((c, i) => (
                  <Column
                    key={c.session.id}
                    column={c}
                    index={i}
                    state={state}
                    change={() => choose([ids[i], ...ids.filter((v) => v !== ids[i])])}
                    remove={items.length > 2 ? () => choose(ids.filter((v) => v !== ids[i])) : undefined}
                    open={() => go('sessions', c.session.id, '')}
                  />
                ))}
              </div>
              {shown.map((row, index) => {
                const open = opened(row)
                return (
                  <div
                    key={row.key}
                    className="scmp-turn"
                    data-different={!!row.differences.length || undefined}
                  >
                    <button
                      className="scmp-bar"
                      aria-expanded={open}
                      onClick={() =>
                        expand({
                          ...expansion,
                          exceptions: expansion.exceptions.includes(row.key)
                            ? expansion.exceptions.filter((k) => k !== row.key)
                            : [...expansion.exceptions, row.key],
                        })
                      }
                    >
                      <span>
                        <ChevronDown size={15} />
                        <strong>
                          {tr(label)}{' '}
                          {alignment === 'ordinal' ? row.cells.find((t) => t)?.ordinal : filtered[index] + 1}
                        </strong>
                        <span className="ellipsis">
                          {row.differences.map((d) => tr(diffLabel[d])).join(' · ') || tr('内容一致')}
                        </span>
                        <RowAlerts row={row} />
                      </span>
                    </button>
                    <div className="scmp-grid">
                      {row.cells.map((t, i) => (
                        <Cell
                          key={ids[i]}
                          turn={t}
                          base={row.cells[0]}
                          candidate={row.cells.length === 2 ? row.cells[1] : undefined}
                          open={open}
                          speed={speed}
                          searching={!!term}
                          state={state}
                          go={go}
                        />
                      ))}
                    </div>
                  </div>
                )
              })}
              {other && !term && filter === 'all' && (
                <div>
                  <button className="scmp-bar" aria-expanded={notes} onClick={() => showNotes(!notes)}>
                    <span>
                      <ChevronDown size={15} />
                      {tr('其他消息与系统记录')}
                    </span>
                  </button>
                  {notes && (
                    <div className="scmp-grid">
                      {items.map(({ session: s, unlinked }) => (
                        <div key={s.id} className="scmp-cell">
                          {unlinked.map((m) => (
                            <Reply key={m.id} m={m} />
                          ))}
                          {!unlinked.length && '—'}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
              {!shown.length && (
                <div className="scmp-bottom">
                  <p>
                    {tr(
                      !rows.length
                        ? '会话中尚无客户发言'
                        : filter === 'differences' && !delta
                          ? '未发现内容差异'
                          : filter === 'attention'
                            ? '没有需关注的轮次'
                            : '没有符合条件的轮次',
                    )}
                  </p>
                  {(filter !== 'all' || term) && (
                    <button
                      className="btn sm"
                      onClick={() => {
                        setFilter('all')
                        search('')
                        reset()
                      }}
                    >
                      {tr('清除筛选')}
                    </button>
                  )}
                </div>
              )}
              {shown.length > 0 && (
                <div className="scmp-bottom">
                  <span>
                    {tr('已显示')} {shown.length} / {filtered.length}
                  </span>
                  {shown.length < filtered.length && (
                    <button className="btn sm" onClick={() => more(limit + batch)}>
                      {tr('加载更多')}
                    </button>
                  )}
                  <span>{tr(alignment === 'input' ? '相同原话按出现顺序匹配' : '同一行表示轮次相同')}</span>
                </div>
              )}
            </div>
          </div>
        </>
      )}
      {picking && <SessionPicker state={state} initial={ids} onApply={choose} onClose={() => pick(false)} />}
      {selection && (
        <DispatchDialog
          canAddStaff={user?.role === 'admin'}
          turns={selection}
          onClose={() => setSelection(undefined)}
          onCreated={(key) => go('quality', key, 'challenges')}
        />
      )}
    </main>
  )
}
