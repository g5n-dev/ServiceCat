import { ArrowUpRight, ChevronLeft, ChevronRight } from 'lucide-react'
import type { ReactNode } from 'react'
import { useT } from './i18n'
import './admin.css'

export function Link({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" className="ad-link" onClick={onClick}>
      {children}
      <ArrowUpRight size={14} />
    </button>
  )
}
export function Heading({ title, aside }: { title: string; aside?: ReactNode }) {
  return (
    <div className="ad-between">
      <h2>{title}</h2>
      {aside}
    </div>
  )
}
export function Pager({
  page,
  onPage,
  pages,
}: {
  page: number
  onPage: (page: number) => void
  pages: number
}) {
  const tr = useT()

  if (pages <= 1) return null
  return (
    <div className="ad-pager">
      <button
        className="icon-btn"
        disabled={!page}
        aria-label={tr('上一页')}
        onClick={() => onPage(page - 1)}
      >
        <ChevronLeft size={15} />
      </button>
      {page + 1} / {pages}
      <button
        className="icon-btn"
        disabled={page + 1 >= pages}
        aria-label={tr('下一页')}
        onClick={() => onPage(page + 1)}
      >
        <ChevronRight size={15} />
      </button>
    </div>
  )
}
export function ReportHeader({
  title,
  summary,
  children,
}: {
  title: string
  summary: string
  children?: ReactNode
}) {
  return (
    <header className="page-head">
      <div>
        <h1>{title}</h1>
        <p>{summary}</p>
      </div>
      {children}
    </header>
  )
}
