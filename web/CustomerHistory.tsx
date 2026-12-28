import { ButtonGroup } from './ButtonGroup'
import { useMemo, useRef, useState } from 'react'
import { AudioLines, ChevronRight, FilePenLine, History, MessageCircle, Search } from 'lucide-react'
import type { Session } from '../shared'
import { useT } from './i18n'
import { MatchText } from './MatchText'
import { messageMatch, snippet } from './sessionSearch'
import { format, Modal } from './ui'

type Props = {
  sessions: Session[]
  current: string
  drafts: Record<string, { text: string; files: File[] }>
  sending: Set<string>
  open: (id: string, messageId?: string) => void
  close: () => void
}

const filters = [
  ['all', '全部'],
  ['open', '接待中'],
  ['ended', '已结束'],
  ['draft', '草稿'],
] as const
type Filter = (typeof filters)[number][0]

export function CustomerHistory({ sessions, current, drafts, sending, open, close }: Props) {
  const tr = useT()
  const [query, search] = useState('')
  const [filter, select] = useState<Filter>('all')
  const term = query.trim().toLowerCase()
  const field = useRef<HTMLInputElement>(null)
  const results = useRef<HTMLDivElement>(null)
  const items = useMemo(() => {
    const rows: { id: string; title: string; session?: Session; hit?: string; snippet?: string }[] = []
    const recent = [...sessions].sort((a, b) => b.updatedAt - a.updatedAt)
    for (const s of drafts[''] ? [undefined, ...recent] : recent) {
      const id = s?.id ?? ''
      const draft = drafts[id]
      if (filter === 'draft' && !draft) continue
      if (filter === 'ended' && s?.status !== 'ended') continue
      if (filter === 'open' && (!s || s.status === 'ended')) continue
      const first = s?.messages[0]
      const title =
        first?.text ||
        first?.attachments?.[0]?.name ||
        (!s && (draft?.text || draft?.files[0]?.name)) ||
        tr(s?.channel === 'voice' ? '语音咨询' : '新咨询')
      if (!term) {
        rows.push({ id, title, session: s })
        continue
      }
      const content = [draft?.text, ...(draft?.files.map((f) => f.name) ?? [])].find((t) =>
        t?.toLowerCase().includes(term),
      )
      if (content) {
        rows.push({
          id,
          title,
          session: s,
          snippet: snippet(content, content.toLowerCase().indexOf(term), term.length),
        })
        continue
      }
      const hit = s && messageMatch(s, term)
      if (hit || title.toLowerCase().includes(term))
        rows.push({ id, title, session: s, hit: hit?.messageId, snippet: hit?.snippet })
    }
    return rows
  }, [sessions, drafts, filter, term, tr])
  return (
    <Modal title={tr('我的咨询')} onClose={close} width={540} className="history-dialog">
      <div
        className="history-browser"
        onKeyDown={(e) => {
          if (
            e.nativeEvent.isComposing ||
            e.nativeEvent.keyCode === 229 ||
            e.altKey ||
            e.metaKey ||
            e.ctrlKey ||
            e.shiftKey
          )
            return
          const fromField = e.target === field.current
          if (fromField && e.key === 'Enter') {
            e.preventDefault()
            if (!e.repeat && items[0]) open(items[0].id, items[0].hit)
            return
          }
          if (!fromField && !results.current?.contains(e.target as Node)) return
          if (!['ArrowDown', 'ArrowUp'].includes(e.key)) return
          e.preventDefault()
          const rows = Array.from(results.current?.querySelectorAll('button') ?? [])
          const i = rows.indexOf(e.target as HTMLButtonElement)
          const at = e.key === 'ArrowDown' ? i + 1 : fromField ? rows.length - 1 : i - 1
          ;(rows[at] ?? field.current)?.focus()
        }}
      >
        <div className="history-field">
          <Search size={16} />
          <input
            type="search"
            ref={field}
            data-initial-focus
            value={query}
            aria-label={tr('搜索消息、附件或草稿')}
            placeholder={tr('搜索消息、附件或草稿')}
            onChange={(e) => {
              search(e.target.value)
              if (results.current) results.current.scrollTop = 0
            }}
          />
        </div>
        <ButtonGroup variant="segment" className="history-tabs" aria-label={tr('筛选咨询记录')}>
          {filters.map(([key, label]) => (
            <button
              key={key}
              aria-pressed={filter === key}
              onClick={() => {
                select(key)
                if (results.current) results.current.scrollTop = 0
              }}
            >
              {tr(label)}
            </button>
          ))}
        </ButtonGroup>
        <div className="history-list" ref={results}>
          {items.map(({ id, session, title, hit, snippet }) => {
            const Icon = !session ? FilePenLine : session.channel === 'voice' ? AudioLines : MessageCircle
            return (
              <button
                className="portal-history"
                key={id}
                aria-current={id === current}
                onClick={() => open(id, hit)}
              >
                <Icon size={17} />
                <span className="history-copy">
                  <b className="ellipsis">
                    <MatchText text={title} term={term} />
                  </b>
                  {snippet && snippet !== title.replace(/\s+/g, ' ') && (
                    <span className="ellipsis">
                      <MatchText text={snippet} term={term} />
                    </span>
                  )}
                  <small>
                    {session && (
                      <time dateTime={new Date(session.createdAt).toISOString()}>
                        {format(session.createdAt)}
                      </time>
                    )}
                    {sending.has(id) ? (
                      <span className="tag">{tr('发送中')}</span>
                    ) : drafts[id] ? (
                      <span className="tag orange">{tr('草稿')}</span>
                    ) : session?.status === 'ended' ? (
                      tr('已结束')
                    ) : (
                      tr('接待中')
                    )}
                  </small>
                </span>
                <ChevronRight size={15} />
              </button>
            )
          })}
          {!items.length && (
            <div role="status" className="empty">
              <History size={24} className="empty-icon" aria-hidden="true" />
              {tr(term || filter !== 'all' ? '没有匹配结果' : '暂无咨询记录')}
              {(term || filter !== 'all') && (
                <button
                  className="btn sm"
                  onClick={() => {
                    search('')
                    select('all')
                    field.current?.focus()
                  }}
                >
                  {tr('清除筛选')}
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </Modal>
  )
}
