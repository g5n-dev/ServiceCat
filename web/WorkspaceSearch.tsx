import { ButtonGroup } from './ButtonGroup'
import { useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Activity,
  Bot,
  ChevronRight,
  ClipboardCheck,
  Inbox,
  Library,
  ListChecks,
  Search,
  TestTubes,
} from 'lucide-react'
import { useT } from './i18n'
import { usePreferences } from './Preferences'
import { searchConversations } from './sessionSearch'
import { MatchText } from './MatchText'
import { taskMatches } from './taskMatch'
import type { PageProps } from './ui'
import { destination, type MenuLink, type MenuGroup, type MenuPage, type Target } from './workspaceMenu'
import './workspace-search.css'

const routes = [
  {
    page: 'quality',
    sub: 'training',
    label: '训练标注',
    short: '标注',
    alias: 'annotate',
    en: 'Label',
    icon: ClipboardCheck,
  },
  {
    page: 'evaluations',
    sub: '',
    label: '测试评估',
    short: '评测',
    alias: 'evaluate',
    en: 'Eval',
    icon: TestTubes,
  },
  {
    page: 'knowledge',
    sub: 'ontology',
    label: '知识星图',
    short: '星图',
    alias: 'ontology',
    en: 'Graph',
    icon: Library,
  },
  {
    page: 'quality',
    sub: 'metrics',
    label: '轮次观测',
    short: '轮次',
    alias: 'turns',
    en: 'Turns',
    icon: Activity,
  },
] as const

type Jump = (typeof routes)[number]

// Derive shortcuts from the authorized menu. Never add a second route registry
// that can bypass a hidden section or link.
export function workflowLinks(groups: MenuGroup[]) {
  return routes.filter(({ page, sub }) =>
    groups.some((g) =>
      g.items.some((section) =>
        sub ? section.links.some((link) => link.page === page && link.sub === sub) : section.page === page,
      ),
    ),
  )
}

type Shortcuts = { links: Jump[]; navigate: (link: MenuLink) => void }
export function WorkflowLinks({ links, navigate, current }: Shortcuts & { current?: Target }) {
  const tr = useT()
  const { language } = usePreferences()
  return (
    <ButtonGroup className="workflow-jumps" aria-label={tr('快捷访问')}>
      {links.map((link) => {
        const { icon: Icon, label, short, alias } = link
        const active =
          current?.page === link.page &&
          (link.sub ? current.sub === link.sub : !current.sub || current.sub === 'all')
        return (
          <button
            key={alias}
            type="button"
            title={tr(label)}
            aria-label={tr('快速前往') + tr(label)}
            aria-current={active ? 'page' : undefined}
            onClick={() => navigate(link)}
          >
            <Icon size={15} aria-hidden="true" />
            {current ? (language === 'en' ? link.en : short) : tr(label)}
          </button>
        )
      })}
    </ButtonGroup>
  )
}

const scopes = [
  ['all', '全部', '搜索页面、客户、消息或智能体'],
  ['pages', '页面', '搜索页面或菜单'],
  ['conversations', '会话', '搜索客户、消息或附件'],
  ['tasks', '业务操作', '搜索任务、订单号、能力或客户'],
  ['agents', '智能体', '搜索智能体'],
] as const
type Scope = (typeof scopes)[number][0]

type SearchProps = Shortcuts &
  Pick<PageProps, 'go' | 'state'> & {
    groups: MenuGroup[]
    pageTitle: (page: MenuPage) => string
    sourceTitle: (page: MenuPage) => string
    showMessage: (id: string, message: string) => void
    nav: (page: MenuPage) => ReactNode
  }

// Keep keystrokes local to the dialog. Neither a chart, nor an open draft,
// nor the workspace's SSE subscription depends on a search term.
export function WorkspaceSearch({
  groups,
  state,
  go,
  navigate,
  nav,
  links,
  pageTitle,
  sourceTitle,
  showMessage,
}: SearchProps) {
  const tr = useT()
  const [q, search] = useState('')
  const [scope, setScope] = useState<Scope>('all')
  const includePages = scope === 'all' || scope === 'pages'
  const placeholder = tr(scopes.find(([id]) => id === scope)![2])
  const list = useRef<HTMLDivElement>(null)
  const term = q.trim().toLowerCase()
  const pages: MenuPage[] = []
  const matches: { key: MenuPage; link: MenuLink; title: string }[] = []
  const first =
    includePages &&
    term &&
    links.find(
      (link) =>
        [link.short, link.alias, link.label, tr(link.label).toLowerCase()].includes(term) ||
        (link.sub === 'ontology' && term === '本体') ||
        (link.page === 'evaluations' && term === '评估'),
    )
  for (const group of includePages ? groups : []) {
    const matchGroup =
      term.length >= 2 && [group.label, tr(group.label)].some((label) => label.toLowerCase().includes(term))
    for (const { page: key, keywords, links: children } of group.items) {
      if (
        (!first || first.sub || first.page !== key) &&
        (!term ||
          matchGroup ||
          [pageTitle(key), sourceTitle(key), key, keywords].some((label) =>
            label?.toLowerCase().includes(term),
          ))
      )
        pages.push(key)
      if (!term) continue
      for (const link of children) {
        if (first && first.page === link.page && first.sub === link.sub) continue
        const title = link.literal ? link.label : tr(link.label)
        if (
          [link.label, title, link.keywords, link.sub ?? link.id ?? link.view ?? link.page]
            .join(' ')
            .toLowerCase()
            .includes(term)
        )
          matches.push({ key, link, title })
      }
    }
  }
  const conversations = useMemo(
    () => (scope === 'all' || scope === 'conversations' ? searchConversations(state.sessions, term) : []),
    [scope, state.sessions, term],
  )
  const agents =
    scope === 'all' || scope === 'agents'
      ? state.agents.filter((a) => a.name.toLowerCase().includes(term))
      : []
  const sessions = useMemo(
    () => (scope === 'tasks' ? new Map(state.sessions.map((s) => [s.id, s])) : undefined),
    [scope, state.sessions],
  )
  const capabilities = useMemo(
    () => (scope === 'tasks' ? new Map(state.capabilities.map((c) => [c.id, c.name])) : undefined),
    [scope, state.capabilities],
  )
  const tasks = useMemo(() => {
    const result: typeof state.tasks = []
    if (scope !== 'tasks' && !(scope === 'all' && term)) return result
    for (const task of state.tasks) {
      if (
        sessions && capabilities
          ? taskMatches(task, term, sessions, capabilities)
          : task.id.toLowerCase().includes(term)
      )
        result.push(task)
      if (result.length === 10) break
    }
    return result
  }, [scope, term, state.tasks, sessions, capabilities])
  const empty =
    !first && !pages.length && !matches.length && !conversations.length && !agents.length && !tasks.length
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
          if (!e.repeat) list.current?.querySelector<HTMLButtonElement>('.navlink')?.click()
          return
        }
        if (!['ArrowDown', 'ArrowUp'].includes(e.key) && (field || !['Home', 'End'].includes(e.key))) return
        e.preventDefault()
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
          onChange={(e) => {
            if (list.current?.scrollTop) list.current.scrollTop = 0
            search(e.target.value)
          }}
        />
        <select
          value={scope}
          aria-label={tr('搜索范围')}
          onChange={(e) => {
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
        {!term && includePages && (
          <>
            <h3>{tr('快捷访问')}</h3>
            <WorkflowLinks links={links} navigate={navigate} />
          </>
        )}
        {(!!first || pages.length + matches.length > 0) && <h3>{tr('工作空间导航')}</h3>}
        {first && (
          <button className="navlink" onClick={() => navigate(first)}>
            <first.icon size={17} />
            <span>{tr(first.label)}</span>
          </button>
        )}
        {pages.map((key) => nav(key))}
        {matches.map(({ key, link, title }) => (
          <button key={key + '/' + destination(link)} className="navlink" onClick={() => navigate(link)}>
            <ChevronRight size={15} />
            <span className="ellipsis">
              <MatchText text={title} term={term} />
            </span>
            <small>{pageTitle(key)}</small>
          </button>
        ))}
        {!!conversations.length && <h3>{tr('实时会话')}</h3>}
        {conversations.map(({ session: s, messageId: matched, snippet }) => (
          <button
            className={'navlink' + (matched ? ' message-hit' : '')}
            key={s.id + '/' + (matched || '')}
            onClick={() => {
              if (!matched) return go('sessions', s.id, '')
              showMessage(s.id, matched)
            }}
          >
            <Inbox size={16} />
            <span className="search-target">
              <span className="ellipsis">
                <MatchText text={s.name} term={term} />
              </span>
              {snippet && (
                <span className="ellipsis">
                  <MatchText text={snippet} term={term} />
                </span>
              )}
            </span>
            <small>
              <MatchText text={s.id} term={term} />
            </small>
          </button>
        ))}
        {!!agents.length && <h3>{tr('智能体')}</h3>}
        {agents.map((a) => (
          <button key={a.id} className="navlink" onClick={() => go('agents', a.id)}>
            <Bot size={16} />
            <MatchText text={a.name} term={term} />
          </button>
        ))}
        {!!tasks.length && <h3>{tr('业务操作')}</h3>}
        {tasks.map((t) => (
          <button key={'task/' + t.id} className="navlink" onClick={() => go('executions', t.id, '')}>
            <ListChecks size={16} />
            <span className="search-target">
              <span className="ellipsis">
                <MatchText text={t.id} term={term} />
              </span>
              {capabilities && (
                <span className="ellipsis">
                  <MatchText
                    text={[
                      capabilities.get(t.capabilityId) ?? t.capabilityId,
                      sessions?.get(t.sessionId)?.name,
                      typeof t.input.orderId === 'string' ? t.input.orderId : undefined,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                    term={term}
                  />
                </span>
              )}
            </span>
            <small>{pageTitle('executions')}</small>
          </button>
        ))}
        {empty && (
          <p role="status" className="empty">
            {tr('没有匹配结果')}
          </p>
        )}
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
