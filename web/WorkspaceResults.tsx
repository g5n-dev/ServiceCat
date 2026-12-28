import { useLayoutEffect, useMemo, type ReactNode } from 'react'
import { Bot, ChevronRight, Inbox, ListChecks } from 'lucide-react'
import { useT } from './i18n'
import { searchConversations } from './sessionSearch'
import { MatchText } from './MatchText'
import { taskMatches } from './taskMatch'
import type { PageProps } from './ui'
import type { Scope, Shortcuts } from './WorkflowLinks'
import { destination, type MenuLink, type MenuGroup, type MenuPage } from './workspaceMenu'

export type SearchProps = Shortcuts &
  Pick<PageProps, 'go' | 'state'> & {
    groups: MenuGroup[]
    pageTitle: (page: MenuPage) => string
    sourceTitle: (page: MenuPage) => string
    showMessage: (id: string, message: string) => void
    nav: (page: MenuPage) => ReactNode
  }

export default function WorkspaceResults({
  scope,
  q,
  groups,
  state,
  go,
  navigate,
  nav,
  links,
  pageTitle,
  sourceTitle,
  showMessage,
  onReady,
}: SearchProps & { scope: Scope; q: string; onReady: () => void }) {
  const tr = useT()
  useLayoutEffect(onReady, [onReady])
  const includePages = scope === 'all' || scope === 'pages'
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
    <>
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
    </>
  )
}
