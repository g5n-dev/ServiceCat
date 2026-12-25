import { StreamingText } from './streamingTokens'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowRight, ChevronDown, Search, SearchX, X } from 'lucide-react'
import type { Session, State } from '../shared'
import { useT } from './i18n'
import { searchConversations, type SessionMatch } from './sessionSearch'
import { Avatar, ChannelIcon, Modal, channels, format } from './ui'
import './session-picker.css'

type Props = {
  state: State
  initial: string[]
  onApply: (ids: string[]) => void
  onClose: () => void
}
const columns = ['A', 'B', 'C', 'D']
const batch = 24

function matches(sessions: Session[], channel: string, text: string) {
  const rows: SessionMatch[] = []
  for (const session of sessions) {
    if (channel && session.channel !== channel) continue
    // A conversation can contain many matching messages. Only its most recent
    // match belongs in this list, so one checkbox always represents one ID.
    const item = text ? searchConversations([session], text, 1)[0] : { session }
    if (item) rows.push(item)
  }
  return rows
}

export function SessionPicker({ state, initial, onApply, onClose }: Props) {
  const tr = useT()
  const sessions = state.sessions
  const byId = useMemo(() => new Map(sessions.map((s) => [s.id, s])), [sessions])
  const sorted = useMemo(() => sessions.toSorted((a, b) => b.updatedAt - a.updatedAt), [sessions])
  const [ids, setIds] = useState(() =>
    [...new Set(initial)].filter((id) => byId.has(id)).slice(0, columns.length),
  )
  const [query, search] = useState('')
  const [channel, filter] = useState('')
  const [limit, more] = useState(batch)
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const chips = useRef<HTMLDivElement>(null)
  const term = query.trim().toLowerCase()
  const options = useMemo(() => matches(sorted, channel, term), [sorted, channel, term])
  const selected = ids.filter((id) => byId.has(id))
  const full = selected.length === columns.length
  const ready = selected.length >= 2 && selected.length <= columns.length

  useEffect(() => {
    input.current?.focus()
  }, [])
  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = 0
    more(batch)
  }, [term, channel])
  function remove(id: string, index: number) {
    setIds(selected.filter((v) => v !== id))
    requestAnimationFrame(() => {
      const buttons = chips.current?.querySelectorAll('button')
      const next = buttons?.[index] || buttons?.[index - 1] || input.current
      next?.focus()
    })
  }
  return (
    <Modal title={tr('选择对比会话')} width={700} onClose={onClose}>
      <div className="session-picker">
        <div className="sp-overview" aria-live="polite">
          <b>
            {tr('已选会话')} {selected.length} / {columns.length}
          </b>
          <span>{tr(full ? '已选满，移除后可更换。' : '选择 2 至 4 个会话，按勾选顺序排列。')}</span>
        </div>
        <div className="sp-selection" ref={chips}>
          {columns.map((letter, i) => {
            const s = byId.get(selected[i])
            return (
              <div key={letter} className={'sp-chip' + (s ? ' picked' : '')}>
                <span aria-hidden="true">{letter}</span>
                <div className="ellipsis" title={s ? s.name + ' · ' + s.id : undefined}>
                  {i === 0 && <small>{tr('首列')}</small>} {s?.name}
                </div>
                {s && (
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={tr('移除会话') + ' ' + letter + ' · ' + s.name}
                    title={tr('移除会话') + ' · ' + s.name}
                    onClick={() => remove(s.id, i)}
                  >
                    <X size={14} />
                  </button>
                )}
              </div>
            )
          })}
        </div>
        <div className="sp-tools">
          <label>
            <Search size={15} />
            <input
              ref={input}
              type="search"
              value={query}
              onChange={(e) => search(e.target.value)}
              aria-label={tr('搜索对比会话')}
              placeholder={tr('姓名、会话号或消息原文')}
            />
          </label>
          <select value={channel} onChange={(e) => filter(e.target.value)} aria-label={tr('筛选渠道')}>
            <option value="">{tr('所有渠道')}</option>
            {Object.entries(channels).map(([id, name]) => (
              <option key={id} value={id}>
                {tr(name)}
              </option>
            ))}
          </select>
        </div>
        <div className="sp-options" ref={list} role="group" aria-label={tr('可选会话')}>
          {options.slice(0, limit).map(({ session: s, snippet }) => {
            const index = selected.indexOf(s.id)
            const picked = index !== -1
            const last = s.messages.at(-1)
            const text =
              snippet ||
              (last?.streaming ? (
                <StreamingText message={last} fallback={tr('生成中')} />
              ) : (
                last?.text || last?.attachments?.[0]?.name || tr('暂无消息')
              ))
            return (
              <label className={'sp-option' + (picked ? ' picked' : '')} key={s.id}>
                <input
                  type="checkbox"
                  checked={picked}
                  disabled={full && !picked}
                  aria-label={s.name + ' · ' + s.id + ' · ' + tr(channels[s.channel])}
                  onChange={(e) => {
                    if (!e.target.checked) setIds(selected.filter((id) => id !== s.id))
                    else if (!full && !picked) setIds([...selected, s.id])
                  }}
                />
                <Avatar s={s} size={33} />
                <span className="sp-content">
                  <span className="sp-main">
                    <b className="ellipsis">{s.name}</b>
                    {picked && <strong>{columns[index]}</strong>}
                    <code className="ellipsis">{s.id}</code>
                    <time>{format(s.updatedAt)}</time>
                  </span>
                  <span className="sp-sub">
                    <span>
                      <ChannelIcon channel={s.channel} />
                      {tr(channels[s.channel])}
                    </span>
                    <span className="ellipsis">{text}</span>
                  </span>
                </span>
              </label>
            )
          })}
          {limit < options.length && (
            <button
              className="sp-more"
              type="button"
              onClick={() => {
                more(limit + batch)
                requestAnimationFrame(() =>
                  list.current?.querySelectorAll<HTMLInputElement>('input')[limit]?.focus(),
                )
              }}
            >
              <ChevronDown size={14} />
              {tr('加载更多')} · {limit} / {options.length}
            </button>
          )}
          {!options.length && (
            <div className="sp-empty">
              <SearchX size={21} />
              <p>{tr(sessions.length ? '没有符合条件的会话' : '暂无可供对比的会话')}</p>
              {(query || channel) && (
                <button
                  className="btn sm"
                  type="button"
                  onClick={() => {
                    search('')
                    filter('')
                    input.current?.focus()
                  }}
                >
                  {tr('清除筛选')}
                </button>
              )}
            </div>
          )}
        </div>
        <footer>
          <span className="muted">
            {tr('搜索结果')} · {options.length}
          </span>
          <button className="btn" type="button" onClick={onClose}>
            {tr('取消')}
          </button>
          <button
            className="btn primary"
            type="button"
            disabled={!ready}
            aria-label={tr('开始对比')}
            onClick={() => {
              if (ready) onApply(selected)
            }}
          >
            {tr('开始对比')}
            <ArrowRight size={15} />
          </button>
        </footer>
      </div>
    </Modal>
  )
}
