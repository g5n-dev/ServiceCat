import { ButtonGroup } from './ButtonGroup'
import { useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore, type KeyboardEvent } from 'react'
import { CircleAlert, Clock3, Columns2, FilePenLine, Plus, Search } from 'lucide-react'
import type { Session } from '../shared'
import { useT } from './i18n'
import { DashboardFilter, matchesSession, carryFilter, ranges, type Drilldown } from './DashboardFilter'
import { phoneSummary, phoneStatus } from './phoneView'
import { navigateHash, seedVisitState, useVisitState } from './navigation'
import { draftKey, type SessionMemory } from './sessionMemory'
import { searchConversations } from './sessionSearch'
import { StreamingText } from './streamingTokens'
import { Avatar, ChannelIcon, channels, stamp, type PageProps } from './ui'
import { waitingSince } from './waitingSince'
import { MatchText } from './MatchText'

export function useInbox(sessions: Session[], { sub }: PageProps, memory: SessionMemory) {
  const sorted = useMemo(() => [...sessions].sort((a, b) => b.updatedAt - a.updatedAt), [sessions])
  const [scope, setScope] = useVisitState<Drilldown | undefined>('dashboard.filter', undefined)
  const cutoff = scope ? Date.now() - ranges[scope.range] : 0
  const tab = ['active', 'human', 'ended'].includes(sub || '') ? sub! : ''
  const [q, search] = useVisitState('inbox.q', scope ? '' : memory.q)
  const [channel, filter] = useVisitState('inbox.channel', scope ? '' : memory.channel)
  const [queue, setQueue] = useVisitState<SessionMemory['queue']>('inbox.queue', scope ? '' : memory.queue)
  const term = q.trim().toLowerCase()
  const { matches, snippets, waiting } = useMemo(() => {
    const rows = sorted.filter(
      (s) =>
        (!scope ||
          ((scope.interval || s.updatedAt >= cutoff) &&
            matchesSession(s, scope) &&
            (scope.metric !== 'active' || s.status !== 'ended'))) &&
        (!channel || channel === s.channel || channel === s.phone?.direction) &&
        (!tab || (tab === 'active' ? s.status === 'active' || s.status === 'paused' : tab === s.status)),
    )
    const snippets = new Map<string, { text: string; id: string }>()
    const matches = term
      ? searchConversations(rows, term, rows.length, 1).map((hit) => {
          if (hit.snippet && hit.messageId)
            snippets.set(hit.session.id, { text: hit.snippet, id: hit.messageId })
          return hit.session
        })
      : rows
    const waiting = matches
      .flatMap((session) => {
        if (session.status !== 'human') return []
        const since = waitingSince(session)
        return since === undefined ? [] : [{ session, since }]
      })
      .sort((a, b) => a.since - b.since)
      .map((item) => item.session)
    return { matches, snippets, waiting }
  }, [sorted, term, channel, tab, scope, cutoff])
  const badges = useSyncExternalStore(memory.subscribe, memory.snapshot)
  const drafts = useMemo(
    () => matches.filter((s) => memory.drafts.has(draftKey(s))),
    [memory, badges, matches],
  )
  const list = queue === 'drafts' ? drafts : queue === 'waiting' ? waiting : matches
  // Keep the selected match stable when a newer message reorders the list.
  // An explicit deep link is resolved separately, even outside this filter.
  const [first, remember] = useVisitState<string | undefined>(
    'inbox.first',
    () => list.find((s) => s.id === memory.first)?.id ?? list[0]?.id,
  )
  useLayoutEffect(() => {
    if (list[0] && !list.some((row) => row.id === first)) remember(list[0].id)
  }, [first, list, remember])
  useLayoutEffect(() => {
    if (scope) return
    memory.q = q
    memory.channel = channel
    memory.queue = queue
  }, [memory, q, channel, queue, scope])
  return {
    first,
    scope,
    setScope,
    tab,
    sorted,
    q,
    search,
    channel,
    filter,
    queue,
    setQueue,
    list,
    term,
    snippets,
    waiting,
    drafts,
  }
}

type InboxProps = ReturnType<typeof useInbox> & {
  s?: Session
  props: PageProps
  memory: SessionMemory
  open: (session: Session) => void
  create: () => void
  compare: () => void
}

export function SessionInbox({
  s,
  props,
  memory,
  open,
  create,
  compare,
  tab,
  sorted,
  scope,
  setScope,
  q,
  search,
  channel,
  filter,
  queue,
  setQueue,
  list,
  term,
  snippets,
  waiting,
  drafts,
}: InboxProps) {
  const tr = useT()
  const { id } = props
  const inbox = useRef<HTMLDivElement>(null)
  const field = useRef<HTMLInputElement>(null)
  useLayoutEffect(() => {
    if (!scope && inbox.current) inbox.current.scrollTop = memory.inboxTop
  }, [memory, id, scope])
  useEffect(() => {
    function focus(event: globalThis.KeyboardEvent) {
      if (
        event.key !== '/' ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.shiftKey ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.repeat ||
        event.defaultPrevented
      )
        return
      if (
        !field.current?.offsetWidth ||
        document.querySelector('dialog[open],.mobile-nav') ||
        document.activeElement?.closest('input,textarea,select,[contenteditable]')
      )
        return
      event.preventDefault()
      field.current.focus()
      field.current.select()
    }
    window.addEventListener('keydown', focus)
    return () => window.removeEventListener('keydown', focus)
  }, [])
  function draftBadge(item: Session) {
    const draft = memory.drafts.get(draftKey(item))
    if (!draft) return null
    if (draft.pending) return <span className="session-draft pending">{tr('发送中')}</span>
    if (draft.unconfirmed)
      return (
        <span className="session-draft">
          <Clock3 size={12} aria-hidden="true" />
          {tr('送达未确认')}
        </span>
      )
    if (draft.error)
      return (
        <span className="session-draft failed">
          <CircleAlert size={12} aria-hidden="true" />
          {tr('发送失败')}
        </span>
      )
    return <span className="session-draft">{tr('草稿')}</span>
  }
  function activate(item: Session) {
    const hit = snippets.get(item.id)
    if (!hit) open(item)
    else {
      const params = new URLSearchParams({ message: hit.id })
      if (tab) params.set('tab', tab)
      navigateHash('sessions/' + encodeURIComponent(item.id) + '?' + params.toString())
    }
    carryInbox(queue)
  }
  function carryInbox(nextQueue: SessionMemory['queue']) {
    if (!scope) return
    carryFilter(scope)
    seedVisitState('inbox.q', q)
    seedVisitState('inbox.channel', channel)
    seedVisitState('inbox.queue', nextQueue)
  }
  function resetScroll() {
    if (!scope) memory.inboxTop = 0
    if (inbox.current) inbox.current.scrollTop = 0
  }
  function changeQueue(next: SessionMemory['queue']) {
    resetScroll()
    if (!scope) memory.queue = next
    setQueue(next)
  }
  function clearFilters() {
    setScope(undefined)
    search('')
    filter('')
    changeQueue('')
    if (!scope) memory.channel = memory.q = ''
    if (tab) navigateHash('sessions' + (id ? '/' + encodeURIComponent(id) : ''), true)
  }
  function move(event: KeyboardEvent<HTMLElement>) {
    const fromField = event.target === field.current
    if (!fromField && !(event.target as Element).matches('.session-item')) return
    if (
      event.nativeEvent.isComposing ||
      event.nativeEvent.keyCode === 229 ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      event.shiftKey
    )
      return
    if (fromField && event.key === 'Enter') {
      event.preventDefault()
      if (list[0] && !event.repeat) activate(list[0])
      return
    }
    const keys = fromField ? ['ArrowDown', 'ArrowUp'] : ['ArrowUp', 'ArrowDown', 'Home', 'End', 'Escape']
    if (!keys.includes(event.key) || !inbox.current) return
    event.preventDefault()
    const rows = Array.from(inbox.current.querySelectorAll<HTMLButtonElement>('.session-item'))
    const i = rows.indexOf(event.target as HTMLButtonElement)
    const next =
      event.key === 'Escape'
        ? -1
        : event.key === 'Home'
          ? 0
          : event.key === 'End' || (fromField && event.key === 'ArrowUp')
            ? rows.length - 1
            : i + (event.key === 'ArrowDown' ? 1 : -1)
    ;(rows[next] ?? field.current)?.focus()
  }
  return (
    <section className="inbox" onKeyDown={move}>
      <div className="inbox-head">
        <div className="between">
          <h2>
            {tr('会话列表')}{' '}
            <span>
              {list.length}
              {list.length !== sorted.length && ' / ' + sorted.length}
            </span>
          </h2>
          <div className="row">
            <button
              className="btn sm inbox-compare"
              aria-label={tr('对比会话')}
              title={tr('对比会话')}
              onClick={compare}
            >
              <Columns2 size={15} />
              <span>{tr('对比')}</span>
            </button>
            <button
              className="icon-btn new"
              aria-label={tr('新建会话')}
              title={tr('新建会话')}
              onClick={create}
            >
              <Plus size={17} />
            </button>
          </div>
        </div>
        <div className="lookup-row">
          <div className="lookup">
            <Search size={15} />
            <input
              ref={field}
              type="search"
              aria-keyshortcuts="/"
              aria-label={tr('搜索会话')}
              placeholder={tr('搜索会话')}
              value={q}
              onChange={(e) => {
                resetScroll()
                search(e.target.value)
              }}
            />
            {!q && <kbd aria-hidden="true">/</kbd>}
          </div>
          <select
            className={channel ? 'filtered' : ''}
            value={channel}
            aria-label={tr('筛选渠道')}
            onChange={(e) => {
              resetScroll()
              filter(e.target.value)
            }}
          >
            <option value="">{tr('所有渠道')}</option>
            {Object.entries(channels).map(([key, name]) => (
              <option key={key} value={key}>
                {tr(name)}
              </option>
            ))}
            <option value="inbound">{tr('电话呼入')}</option>
            <option value="outbound">{tr('电话呼出')}</option>
          </select>
        </div>
        <ButtonGroup variant="underline" className="filters">
          {Object.entries({
            '': tr('全部'),
            active: tr('AI 接待'),
            human: tr('人工'),
            ended: tr('已结束'),
          }).map(([key, label]) => (
            <button
              key={key}
              aria-pressed={key === tab}
              className={key === tab ? 'chosen' : ''}
              onClick={() => {
                changeQueue('')
                props.onSub?.(key || 'all')
                carryInbox('')
              }}
            >
              {label}
            </button>
          ))}
        </ButtonGroup>
        {scope && (
          <DashboardFilter
            scope={scope}
            agent={props.state.agents.find((a) => a.id === scope.agent)?.name}
            clear={clearFilters}
          />
        )}
        <ButtonGroup variant="chip" className="inbox-queues" aria-label={tr('快捷筛选')}>
          <button
            aria-pressed={queue === 'waiting'}
            onClick={() => changeQueue(queue === 'waiting' ? '' : 'waiting')}
          >
            <Clock3 size={14} />
            {tr('待回复')}
            <b>{waiting.length}</b>
          </button>
          <button
            aria-pressed={queue === 'drafts'}
            onClick={() => changeQueue(queue === 'drafts' ? '' : 'drafts')}
          >
            <FilePenLine size={14} />
            {tr('草稿')}
            <b>{drafts.length}</b>
          </button>
        </ButtonGroup>
      </div>
      <div
        className="session-list"
        ref={inbox}
        onScroll={(e) => {
          if (!scope && e.currentTarget.clientHeight) memory.inboxTop = e.currentTarget.scrollTop
        }}
      >
        {s && !list.includes(s) && (
          <div className="session-context">
            <span>{tr('当前会话不在筛选结果中')}</span>
            <button onClick={clearFilters}>{tr('清除筛选')}</button>
          </div>
        )}
        {list.map((item) => (
          <button
            className={'session-item' + (item.id === s?.id ? ' selected' : '')}
            key={item.id}
            aria-current={item.id === s?.id ? 'true' : undefined}
            onClick={() => activate(item)}
          >
            <span className="face">
              <Avatar s={item} size={38} />
              <i className={'dot ' + item.status} />
            </span>
            <span className="item-copy">
              <span className="between">
                <b className="ellipsis">
                  <MatchText text={item.name} term={term} />
                </b>
                <time>{stamp(item.updatedAt)}</time>
              </span>
              <span className="preview ellipsis">
                {draftBadge(item)}
                {snippets.has(item.id) ? (
                  <MatchText text={snippets.get(item.id)!.text} term={term} />
                ) : item.messages.at(-1)?.streaming ? (
                  <StreamingText message={item.messages.at(-1)!} fallback={tr('等待输入…')} />
                ) : (
                  item.messages.at(-1)?.text ||
                  item.messages.at(-1)?.attachments?.[0]?.name ||
                  phoneStatus(item, tr) ||
                  tr('等待输入…')
                )}
              </span>
              <span className="source">
                <ChannelIcon channel={item.channel} />
                {phoneSummary(item, tr)}
                {item.simulation?.sandbox && <span className="tag orange">{tr('沙盒')}</span>}
                {item.status === 'human' && <span className="tag orange">{tr('人工')}</span>}
                <span className="space" />
                {!!item.unread && <em>{item.unread}</em>}
              </span>
            </span>
          </button>
        ))}
        {!list.length && (
          <div className="session-recovery">
            {sorted.length ? tr('没有匹配的会话') : tr('暂无会话')}
            {sorted.length > 0 && !s && (
              <button className="btn sm" onClick={clearFilters}>
                {tr('清除筛选')}
              </button>
            )}
          </div>
        )}
      </div>
    </section>
  )
}
