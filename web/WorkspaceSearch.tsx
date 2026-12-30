import { lazy, Suspense, useCallback, useRef, useState } from 'react'
import { Search } from 'lucide-react'
import { useT } from './i18n'
import { WorkflowLinks, scopes, type Scope } from './WorkflowLinks'
import type { SearchProps } from './WorkspaceResults'
import { unavailablePanel } from './ChunkFallback'
import './workspace-search.css'

const WorkspaceResults = lazy(() => import('./WorkspaceResults').catch(unavailablePanel))

// Keep keystrokes local to the dialog. Neither a chart, nor an open draft,
// nor the workspace's SSE subscription depends on a search term.
export function WorkspaceSearch(props: SearchProps) {
  const { links, navigate } = props
  const tr = useT()
  const [q, search] = useState('')
  const [scope, setScope] = useState<Scope>('all')
  const includePages = scope === 'all' || scope === 'pages'
  const placeholder = tr(scopes.find(([id]) => id === scope)![2])
  const list = useRef<HTMLDivElement>(null)
  const loading = useRef<HTMLParagraphElement>(null)
  const pending = useRef<{ last: boolean; open: boolean } | null>(null)
  const cancelPending = () => {
    pending.current = null
  }
  // The first key can arrive before the lazy results mount. Consume it once,
  // only for the original input and scope. Arrows alone never open a result.
  const flushPending = useCallback(() => {
    const action = pending.current
    if (!action) return
    pending.current = null
    const rows = list.current?.querySelectorAll<HTMLButtonElement>('button.navlink:enabled')
    if (!rows?.length) return
    const result = rows[action.last ? rows.length - 1 : 0]
    if (action.open) result.click()
    else result.focus()
  }, [])
  return (
    <div
      className="command"
      onKeyDown={(e) => {
        if (
          e.target instanceof HTMLSelectElement ||
          e.nativeEvent.isComposing ||
          e.nativeEvent.keyCode === 229 ||
          e.altKey ||
          e.ctrlKey ||
          e.metaKey ||
          e.shiftKey
        )
          return
        const field = e.target instanceof HTMLInputElement
        if (field && e.key === 'Enter') {
          e.preventDefault()
          if (!e.repeat) {
            pending.current = { last: pending.current?.last ?? false, open: true }
            if (!loading.current) flushPending()
          }
          return
        }
        if (!['ArrowDown', 'ArrowUp'].includes(e.key) && (field || !['Home', 'End'].includes(e.key))) return
        e.preventDefault()
        cancelPending()
        const entries = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('input,button:enabled'))
        if (field && loading.current && entries.length === 1) {
          pending.current = { last: e.key === 'ArrowUp', open: false }
          return
        }
        const index = entries.indexOf(document.activeElement as HTMLElement)
        const next =
          e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? entries.length - 1
              : (index + (e.key === 'ArrowDown' ? 1 : -1) + entries.length) % entries.length
        entries[next]?.focus()
      }}
    >
      <div className="command-field">
        <Search size={17} aria-hidden="true" />
        <input
          data-initial-focus
          inputMode="search"
          aria-label={placeholder}
          placeholder={placeholder}
          value={q}
          onBlur={cancelPending}
          onCompositionStart={cancelPending}
          onChange={(e) => {
            cancelPending()
            if (list.current?.scrollTop) list.current.scrollTop = 0
            search(e.target.value)
          }}
        />
        <select
          value={scope}
          aria-label={tr('搜索范围')}
          onChange={(e) => {
            cancelPending()
            if (list.current) list.current.scrollTop = 0
            setScope(e.target.value as Scope)
          }}
        >
          {scopes.map(([key, label]) => (
            <option value={key} key={key}>
              {tr(label)}
            </option>
          ))}
        </select>
      </div>
      <div className="command-scroll" ref={list}>
        {!q.trim() && includePages && (
          <>
            <h3>{tr('快捷访问')}</h3>
            <WorkflowLinks links={links} navigate={navigate} />
          </>
        )}
        <Suspense
          fallback={
            <p ref={loading} role="status" className="empty">
              {tr('正在加载')}
            </p>
          }
        >
          <WorkspaceResults {...props} q={q} scope={scope} onReady={flushPending} />
        </Suspense>
      </div>
      <footer aria-hidden="true">
        <span>
          <kbd>↑</kbd>
          <kbd>↓</kbd>
          {tr('选择结果')}
        </span>
        <span>
          <kbd>Enter</kbd>
          {tr('打开结果')}
        </span>
        <span>
          <kbd>Esc</kbd>
          {tr('关闭')}
        </span>
      </footer>
    </div>
  )
}
