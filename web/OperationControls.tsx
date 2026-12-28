import { ButtonGroup } from './ButtonGroup'
import { eventLabels } from './eventLabels'
import { useT } from './i18n'
import { type ReactNode } from 'react'
import { ArrowUpRight, Copy, Link2, Search } from 'lucide-react'
import type { EventRecord, Session } from '../shared'
import { Avatar, failed, stamp, toast, type PageProps } from './ui'
import './operations.css'

export function SearchBox({
  value,
  set,
  placeholder,
}: {
  value: string
  set: (value: string) => void
  placeholder: string
}) {
  return (
    <label className="op-search">
      <Search size={15} />
      <input
        type="search"
        aria-label={placeholder}
        placeholder={placeholder}
        value={value}
        onChange={(e) => set(e.target.value)}
      />
    </label>
  )
}
type Tab = { name: string; key: string; count?: number }
export function Tabs({
  tabs,
  selected,
  onChange,
}: {
  tabs: Tab[]
  selected: string
  onChange: (value: string) => void
}) {
  return (
    <ButtonGroup variant="underline" className="op-tabs">
      {tabs.map((t) => (
        <button key={t.key} aria-pressed={selected === t.key} onClick={() => onChange(t.key)}>
          {t.name}
          {t.count !== undefined && <small>{t.count}</small>}
        </button>
      ))}
    </ButtonGroup>
  )
}
export function CopyKey({ value }: { value: string }) {
  const tr = useT()
  return (
    <button
      type="button"
      title={tr('复制 ') + value}
      aria-label={tr('复制 ') + value}
      className="op-copy"
      onClick={() =>
        navigator.clipboard
          .writeText(value)
          .then(() => toast(tr('已复制')))
          .catch(failed)
      }
    >
      <code className="ellipsis">{value}</code>
      <Copy size={13} />
    </button>
  )
}
export function clock(ms: number) {
  return stamp(ms, true) + '.' + String(ms % 1000).padStart(3, '0')
}
export function includes(value: string, q: string) {
  return value.toLowerCase().includes(q.trim().toLowerCase())
}
export function download(data: unknown, name: string) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }))
  const a = document.createElement('a')
  a.href = url
  a.download = name + '.json'
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
export function DetailHeading({ children, link }: { children: ReactNode; link?: ReactNode }) {
  return (
    <div className="between op-section-title">
      <h3>{children}</h3>
      {link}
    </div>
  )
}
export function OpenSession({ go, session }: { go: PageProps['go']; session: Session }) {
  return (
    <button className="op-link" onClick={() => go('sessions', session.id)}>
      <Avatar s={session} size={22} />
      <span className="ellipsis">{session.name}</span>
      <ArrowUpRight size={13} />
    </button>
  )
}

export function CopyDetail({ path }: { path: string }) {
  const tr = useT()
  return (
    <button
      className="icon-btn op-permalink"
      aria-label={tr('复制详情链接')}
      title={tr('复制详情链接')}
      onClick={() => {
        const url = new URL(location.href)
        url.hash = path
        navigator.clipboard
          .writeText(url.href)
          .then(() => toast(tr('详情链接已复制')))
          .catch(failed)
      }}
    >
      <Link2 size={15} />
    </button>
  )
}

export function revealRow(panel: HTMLDivElement | null) {
  const row = panel?.querySelector<HTMLElement>('[aria-pressed=true]')
  if (!panel || !row) return
  const top = row.getBoundingClientRect().top - panel.getBoundingClientRect().top
  if (top < 40 || top + row.offsetHeight > panel.clientHeight)
    panel.scrollTop += top - panel.clientHeight / 2 + row.offsetHeight / 2
}

export function label(e: EventRecord, tr: ReturnType<typeof useT>) {
  return eventLabels[e.type] ? tr(eventLabels[e.type]) : e.type
}
export function tone(e: EventRecord) {
  if (/failed|uncertain|error|unavailable/.test(e.type) || e.data.status === 'blocked' || e.data.error)
    return 'op-bad'
  if (/waiting|pause|cancel|interrupt/.test(e.type)) return 'op-warn'
  if (/intent|model/.test(e.type)) return 'op-info'
  return ''
}
