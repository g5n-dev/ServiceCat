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
  const pendingEnter = useRef(false)
  const cancelEnter = () => {
    pendingEnter.current = false
  }
  // A fast typist can submit before the first results chunk arrives. Consume
  // that request once, even if there are no matches or StrictMode remounts.
  const flushEnter = useCallback(() => {
    if (!pendingEnter.current) return
    pendingEnter.current = false
    list.current?.querySelector<HTMLButtonElement>('button.navlink:enabled')?.click()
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
            pendingEnter.current = true
            if (!loading.current) flushEnter()
          }
          return
        }
        if (!['ArrowDown', 'ArrowUp'].includes(e.key) && (field || !['Home', 'End'].includes(e.key))) return
        e.preventDefault()
        cancelEnter()
        const entries = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('input,button:enabled'))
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
          onBlur={cancelEnter}
          onCompositionStart={cancelEnter}
          onChange={(e) => {
            cancelEnter()
            if (list.current?.scrollTop) list.current.scrollTop = 0
            search(e.target.value)
          }}
        />
        <select
          value={scope}
          aria-label={tr('搜索范围')}
          onChange={(e) => {
            cancelEnter()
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
          <WorkspaceResults {...props} q={q} scope={scope} onReady={flushEnter} />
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
