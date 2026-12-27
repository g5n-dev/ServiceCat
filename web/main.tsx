import { ProcessGuide } from './StrategyGuide'
import { WorkspaceSidebar } from './WorkspaceSidebar'
import {
  canVisit,
  destination,
  locateMenu,
  workspaceMenu,
  type MenuPage,
  type MenuLink,
} from './workspaceMenu'
import { OpsAssistant } from './OpsAssistant'
import { useChallengeHub } from './challengeHub'
import { searchConversations } from './sessionSearch'
import { useT } from './i18n'
import { PreferenceButton, usePreferences } from './Preferences'
import { Workspace } from './Workspace'
import type { Identity } from './workspaceIdentity'
import { Interruptions } from './Interruptions'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import {
  useState,
  useRef,
  useEffect,
  useLayoutEffect,
  lazy,
  Suspense,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import {
  ChevronLeft,
  Link2,
  Library,
  SlidersHorizontal,
  ClipboardCheck,
  PanelsTopLeft,
  Building2,
  Activity,
  AudioLines,
  Bell,
  Bot,
  ChartNoAxesCombined,
  ChevronRight,
  CircleDollarSign,
  CloudUpload,
  Cpu,
  GitFork,
  Headset,
  Inbox,
  LayoutDashboard,
  ListChecks,
  LoaderCircle,
  Menu,
  Moon,
  PanelLeft,
  Plug,
  ScanLine,
  Search,
  Settings2,
  ShieldCheck,
  Sun,
  TestTubes,
  Workflow,
  type LucideIcon,
} from 'lucide-react'
import type { Page } from '../shared'
import { tenantPrefix, Modal, stamp, toast, type PageProps } from './ui'
import { promptTab } from './phraseScenes'
import {
  latestSession,
  pageLink,
  navigateHash,
  startNavigation,
  useRestorePosition,
  visit,
  updateVisitState,
  seedVisitState,
} from './navigation'
import './base.css'
import './date-fields.css'
import './graph.css'
import './shell.css'
import './motion.css'
const CardDesigner = lazy(() => import('./CardDesigner').then((x) => ({ default: x.CardDesigner })))
const Tenants = lazy(() => import('./Tenants').then((x) => ({ default: x.Tenants })))
const Knowledge = lazy(() => import('./Knowledge').then((x) => ({ default: x.Knowledge })))
const Studio = lazy(() => import('./Studio').then((x) => ({ default: x.Studio })))
const Models = lazy(() => import('./Models').then((x) => ({ default: x.Models })))
const Evidence = lazy(() => import('./Evidence'))
const RaceHub = lazy(() => import('./RaceHub').then((x) => ({ default: x.RaceHub })))
const Tau2Leaderboard = lazy(() => import('./Tau2Leaderboard').then((x) => ({ default: x.Tau2Leaderboard })))
const SessionCompare = lazy(() => import('./SessionCompare').then((x) => ({ default: x.SessionCompare })))
const Sessions = lazy(() => import('./Sessions').then((x) => ({ default: x.Sessions })))
const Voice = lazy(() => import('./Voice').then((x) => ({ default: x.Voice })))
const Operations = lazy(() => import('./Operations').then((x) => ({ default: x.Operations })))
const Admin = lazy(() => import('./Admin').then((x) => ({ default: x.Admin })))
const PromptStudio = lazy(() => import('./PromptStudio').then((x) => ({ default: x.PromptStudio })))
const BadCases = lazy(() => import('./BadCases').then((x) => ({ default: x.BadCases })))
const PolicyComparison = lazy(() =>
  import('./PolicyComparison').then((x) => ({ default: x.PolicyComparison })),
)
const QualityAutomation = lazy(() =>
  import('./QualityAutomation').then((x) => ({ default: x.QualityAutomation })),
)
const Challenges = lazy(() => import('./Challenges').then((x) => ({ default: x.Challenges })))
const TrainingDesk = lazy(() => import('./TrainingDesk'))
const TurnMetrics = lazy(() => import('./TurnMetrics').then((x) => ({ default: x.TurnMetrics })))
const SystemObservability = lazy(() => import('./SystemObservability'))
const ABExperiment = lazy(() => import('./ABExperiment'))
const pages: Record<MenuPage, [string, LucideIcon]> = {
  overview: ['运营概览', LayoutDashboard],
  sessions: ['实时会话', Inbox],
  voice: ['语音交互', AudioLines],
  executions: ['业务操作', ListChecks],
  knowledge: ['企业知识', Library],
  cards: ['卡片设计', PanelsTopLeft],
  tenants: ['租户管理', Building2],
  agents: ['智能体', Bot],
  models: ['模型接入', Cpu],
  intents: ['意图管理', ScanLine],
  flow: ['流程编排', Workflow],
  capabilities: ['能力中心', Plug],
  policies: ['策略管理', ShieldCheck],
  simulator: ['仿真调试', Headset],
  quality: ['提示词与话术', SlidersHorizontal],
  reviews: ['质检与标注', ClipboardCheck],
  evaluations: ['测试评估', TestTubes],
  insights: ['意图洞察', ChartNoAxesCombined],
  trace: ['链路追踪', Activity],
  deployment: ['版本发布', CloudUpload],
  billing: ['用量与成本', CircleDollarSign],
  settings: ['系统设置', Settings2],
}
function RestorePosition({ entry }: { entry: string }) {
  useRestorePosition(entry)
  return null
}
function decodeId(value?: string) {
  if (!value) return
  try {
    return decodeURIComponent(value)
  } catch {
    return undefined
  }
}
function path(hash = location.hash) {
  const [slug, query] = hash.slice(1).split('?')
  const [p, k] = (slug || 'overview').split('/')
  const params = new URLSearchParams(query)
  return {
    page: (p !== 'reviews' && Object.hasOwn(pages, p) ? p : 'sessions') as Page,
    id: decodeId(k),
    sub: params.get('tab') || '',
    view: p === 'trace' ? params.get('view') || undefined : undefined,
    messageId: p === 'sessions' ? params.get('message') || undefined : undefined,
  }
}
function Loading() {
  const tr = useT()
  return (
    <div className="splash">
      <LoaderCircle size={26} className="spin" />
      {tr('正在连接工作空间')}
    </div>
  )
}
const compactScreen = window.matchMedia('(max-width: 960px)')
function App({ user, state, logout, online, leaving }: Identity) {
  const { pending: reviews } = useChallengeHub()
  const admin = user.role === 'admin'
  const platform = admin && !tenantPrefix
  const access = { admin, platform }
  const [locationState, route] = useState(() => path())
  const { page, id, sub, messageId } = locationState
  const allowed = canVisit(access, locationState)
  const groups = workspaceMenu(state, access)
  const channel =
    id && (page === 'voice' || page === 'simulator') && sub !== 'interruptions'
      ? state.sessions.find((s) => s.id === id)?.channel
      : undefined
  const active = allowed
    ? locateMenu(groups, channel ? { ...locationState, sub: channel } : locationState)
    : undefined
  const parent = active?.section.page ?? page
  const child = active?.link
  const pageTitle = (key: MenuPage) => tr(pages[key][0])
  const linkTitle = (link: MenuLink) => (link.literal ? link.label : tr(link.label))
  const { dark, toggleDark } = usePreferences()
  const themeRun = useRef(0)
  // Reveal the next theme as a circle that grows from the toggle.
  function switchTheme(event: ReactMouseEvent<HTMLButtonElement>) {
    const root = document.documentElement
    if (!document.startViewTransition || matchMedia('(prefers-reduced-motion: reduce)').matches) {
      toggleDark()
      return
    }
    const box = event.currentTarget.getBoundingClientRect()
    const x = box.left + box.width / 2
    const y = box.top + box.height / 2
    const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y))
    const run = ++themeRun.current
    root.classList.add('theme-switching')
    const transition = document.startViewTransition(() => flushSync(toggleDark))
    transition.ready
      .then(() =>
        root.animate(
          { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`] },
          {
            duration: 520,
            easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
            pseudoElement: '::view-transition-new(root)',
          },
        ),
      )
      .catch(() => undefined)
    transition.finished.finally(() => {
      if (themeRun.current === run) root.classList.remove('theme-switching')
    })
  }
  const tr = useT()
  const [fold, collapse] = useState(localStorage.fold === '1')
  useEffect(() => {
    localStorage.fold = fold ? '1' : '0'
  }, [fold])
  const [mobile, open] = useState(false)
  const [compact, resize] = useState(compactScreen.matches)
  const burger = useRef<HTMLButtonElement>(null)
  const wasOpen = useRef(false)
  useLayoutEffect(() => {
    function change() {
      resize(compactScreen.matches)
      open(false)
    }
    compactScreen.addEventListener('change', change)
    return () => compactScreen.removeEventListener('change', change)
  }, [])
  useLayoutEffect(() => {
    if (!mobile && wasOpen.current && compact) burger.current?.focus({ preventScroll: true })
    wasOpen.current = mobile
  }, [mobile, compact])
  const [dialog, show] = useState('')
  const [q, search] = useState('')
  useEffect(() => {
    let activeHash = location.hash
    const onHash = () => {
      activeHash = location.hash
      startNavigation(user.id + '/' + user.role)
      const next = path()
      route(next)
      open(false)
      show('')
    }
    // Two drafts can have the same URL but distinct visit keys. Traversing
    // those entries fires only popstate. Other URLs still use hashchange.
    const onPopState = () => {
      if (location.hash === activeHash) onHash()
    }
    const keys = (e: KeyboardEvent) => {
      if (e.isComposing || document.querySelector('dialog[open]')) return
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        search('')
        show('search')
      }
      if (e.key === 'Escape') {
        open(false)
        show('')
      }
      if ((e.metaKey || e.ctrlKey) && e.key === 'b') {
        e.preventDefault()
        collapse((v) => !v)
      }
    }
    window.addEventListener('hashchange', onHash)
    window.addEventListener('popstate', onPopState)
    window.addEventListener('keydown', keys)
    return () => {
      window.removeEventListener('hashchange', onHash)
      window.removeEventListener('popstate', onPopState)
      window.removeEventListener('keydown', keys)
    }
  }, [])
  function go(next: Page, key?: string, section?: string) {
    show('')
    open(false)
    const tab =
      section ??
      (next === page && key && sub !== 'compare' && ['sessions', 'executions', 'trace'].includes(next)
        ? sub
        : '')
    const previous = visit()?.key
    navigateHash(
      next + (key ? '/' + encodeURIComponent(key) : '') + (tab ? '?tab=' + encodeURIComponent(tab) : ''),
    )
    if (
      previous &&
      previous !== visit()?.key &&
      page === 'quality' &&
      next === 'quality' &&
      promptTab(sub) &&
      promptTab(tab) &&
      id === key
    ) {
      const agentId = id ?? (state.agents.find((a) => a.enabled) || state.agents[0])?.id
      const field = 'prompts.buffer.' + agentId
      updateVisitState(previous, field, (buffer) => {
        seedVisitState(field, buffer)
        return buffer
      })
    }
  }
  const currentVisit = visit()
  const prior = currentVisit?.previous ? path(currentVisit.previous) : undefined
  const nested = destination(locationState) !== destination({ page: parent })
  // Old shared interruption links return to the voice stage without a prior visit.
  const backHome = page === 'voice' && sub === 'interruptions' ? 'voice' : parent
  const canGoBack = !!(prior || nested)
  const backTitle = prior
    ? tr('返回') + pageTitle(locateMenu(groups, prior)?.section.page ?? prior.page)
    : nested
      ? tr('返回') + pageTitle(backHome)
      : tr('暂无上一页')
  function back() {
    if (prior) history.back()
    else if (nested) navigateHash(destination({ page: backHome }), true)
  }
  async function copyLink() {
    const link = pageLink()
    try {
      await navigator.clipboard.writeText(link)
      toast(tr('页面链接已复制'))
    } catch {
      show('link')
    }
  }
  useEffect(() => {
    document.title =
      (parent !== page && child && !child.literal ? tr(child.label) + ' · ' : '') +
      tr(pages[parent][0]) +
      ' · ServiceCat'
  }, [parent, page, child?.label, child?.literal, tr])
  const visibleSession = useRef<string | undefined>(undefined)
  const props: PageProps = {
    visibleSession,
    leaving,
    page,
    id,
    messageId,
    state,
    go,
    sub,
    user,
    onSub: (value) => go(page, undefined, value),
  }
  function navigate(link: MenuLink) {
    show('')
    open(false)
    if (page === 'quality' && link.page === 'quality' && promptTab(sub) && promptTab(link.sub)) {
      go('quality', id, link.sub)
      return
    }
    if (link.view === 'apm') {
      // Freeze the visible conversation before a new SSE event can move the latest pointer.
      const target = visibleSession.current ?? latestSession(state.sessions, state.events)?.id
      navigateHash(destination({ ...link, id: target }))
    } else navigateHash(destination(link))
  }
  const count = state.sessions.filter((s) => s.status !== 'ended').length
  const pending = state.tasks.filter((t) => t.status === 'waiting_approval' || t.status === 'uncertain')
  const alerts = state.events
    .filter((e) => e.type.endsWith('.failed'))
    .slice(-6)
    .reverse()
  const Body =
    page === 'trace' && sub === 'system'
      ? SystemObservability
      : page === 'evaluations' && sub === 'race'
        ? RaceHub
        : page === 'evaluations' && sub === 'leaderboard'
          ? Tau2Leaderboard
        : page === 'evaluations' && sub === 'evidence'
          ? Evidence
        : page === 'quality'
          ? sub === 'training'
            ? TrainingDesk
            : sub === 'challenges' || sub === 'annotations'
              ? Challenges
              : sub === 'cases'
                ? BadCases
                : sub === 'ab'
                  ? ABExperiment
                  : sub === 'policy'
                    ? PolicyComparison
                    : sub === 'automation'
                      ? QualityAutomation
                      : sub === 'metrics'
                        ? TurnMetrics
                        : PromptStudio
          : page === 'tenants'
            ? Tenants
            : page === 'cards'
              ? CardDesigner
              : page === 'knowledge'
                ? Knowledge
                : page === 'voice' && sub === 'interruptions'
                  ? Interruptions
                  : page === 'models'
                    ? Models
                    : page === 'sessions'
                      ? sub === 'compare'
                        ? SessionCompare
                        : Sessions
                      : ['simulator', 'voice'].includes(page)
                        ? Voice
                        : ['executions', 'evaluations', 'trace'].includes(page)
                          ? Operations
                          : ['overview', 'insights', 'billing', 'settings'].includes(page)
                            ? Admin
                            : Studio
  const term = q.trim().toLowerCase()
  const sections = groups.flatMap((group) => group.items)
  const subResults = term
    ? sections.flatMap(({ page: key, links }) =>
        links
          .filter((link) =>
            (
              link.label +
              ' ' +
              linkTitle(link) +
              ' ' +
              (link.keywords ?? '') +
              ' ' +
              (link.sub ?? link.id ?? link.view ?? link.page)
            )
              .toLowerCase()
              .includes(term),
          )
          .map((link) => ({ key, link })),
      )
    : []
  const results = groups.flatMap((group) => {
    const matchGroup =
      term.length >= 2 && [group.label, tr(group.label)].some((label) => label.toLowerCase().includes(term))
    return group.items
      .filter(
        ({ page: key, keywords }) =>
          matchGroup ||
          [pages[key][0], pageTitle(key), key, keywords].some((label) => label?.toLowerCase().includes(term)),
      )
      .map((item) => item.page)
  })
  function nav(
    key: MenuPage,
    selected = false,
    current = false,
    trigger?: (anchor: HTMLButtonElement) => void,
    popupOpen?: boolean,
  ) {
    const [source, Icon] = pages[key]
    const label = tr(source)
    return (
      <button
        key={key}
        title={label}
        aria-label={label}
        aria-current={current ? 'page' : undefined}
        className={'navlink' + (selected ? ' selected' : '')}
        aria-expanded={popupOpen}
        aria-controls={popupOpen ? 'menu-' + key : undefined}
        onClick={(event) => (trigger ? trigger(event.currentTarget) : navigate({ page: key, label }))}
      >
        <Icon size={17} />
        <span>{label}</span>
        {key === 'sessions' && count > 0 ? (
          <small key={'n' + count}>{count}</small>
        ) : key === 'reviews' && reviews > 0 ? (
          <small key={'n' + reviews}>{reviews}</small>
        ) : key === 'executions' && pending.length > 0 ? (
          <small key={'n' + pending.length}>{pending.length}</small>
        ) : null}
      </button>
    )
  }
  return (
    <div className={'app' + (fold ? ' folded' : '') + (mobile ? ' mobile-nav' : '')}>
      {mobile && <div className="nav-mask" aria-hidden="true" onClick={() => open(false)} />}
      <WorkspaceSidebar
        groups={groups}
        current={active}
        visitKey={currentVisit?.key || location.hash}
        folded={fold}
        compact={compact}
        mobile={mobile}
        home={() => go('sessions')}
        manage={() => show('workspace')}
        close={() => open(false)}
        workspace={state.settings.workspace}
        open={navigate}
        label={pageTitle}
        renderPage={nav}
      />
      <header className="topbar" inert={mobile}>
        <button
          ref={burger}
          aria-expanded={mobile}
          aria-controls="workspace-menu"
          className="icon-btn burger"
          aria-label={tr('打开导航')}
          onClick={() => open(true)}
        >
          <Menu size={19} />
        </button>
        <button
          className="icon-btn collapse"
          title={tr(fold ? '展开导航 ⌘B' : '收起导航 ⌘B')}
          aria-expanded={!fold}
          aria-controls="workspace-menu"
          onClick={() => collapse(!fold)}
        >
          <PanelLeft size={17} />
        </button>
        <button
          className="icon-btn nav-back"
          aria-label={tr('返回上一页')}
          title={backTitle}
          disabled={!canGoBack}
          onClick={back}
        >
          <ChevronLeft size={18} />
        </button>
        <span className="vr" />
        <span className="crumb">{tr(active?.group.label ?? '工作空间')}</span>
        <ChevronRight size={14} color="var(--dim)" />
        {nested ? (
          <button
            className="crumb-parent"
            aria-label={tr('打开') + pageTitle(parent) + tr('首页')}
            title={tr('打开') + pageTitle(parent) + tr('首页')}
            onClick={() => navigate({ page: parent, label: pageTitle(parent) })}
          >
            <strong>{pageTitle(parent)}</strong>
          </button>
        ) : (
          <strong>{pageTitle(parent)}</strong>
        )}
        {child && (
          <span className="crumb-child" title={linkTitle(child)}>
            <ChevronRight size={13} />
            {linkTitle(child)}
          </span>
        )}
        <button
          className="icon-btn copy-page"
          aria-label={tr('复制页面链接')}
          title={tr('复制页面链接')}
          onClick={() => void copyLink()}
        >
          <Link2 size={16} />
        </button>
        <div className="space" />
        <span className={'connection' + (online ? '' : ' offline')}>
          <i className="dot" />
          {online ? tr('运行正常') : tr('重新连接中')}
        </span>
        <button
          className="cmd"
          title={tr('搜索 ⌘K')}
          aria-label={tr('搜索工作空间')}
          onClick={() => {
            show('search')
            search('')
          }}
        >
          <Search size={15} />
          <span>{tr('搜索')}</span>
          <kbd>⌘ K</kbd>
        </button>
        <PreferenceButton />
        <button className="icon-btn theme-quick" aria-label={tr('切换主题')} onClick={switchTheme}>
          {dark ? <Sun size={18} /> : <Moon size={18} />}
        </button>
        <button className="icon-btn alert-icon" aria-label={tr('通知')} onClick={() => show('alerts')}>
          <Bell size={18} />
          {pending.length + reviews + alerts.length > 0 && <i />}
        </button>
        {(admin || user.role === 'operator') && <OpsAssistant key={user.id} {...props} suspended={mobile} />}
        <button className="profile" title={user.name} onClick={() => show('workspace')}>
          <img className="avatar" src="/avatars/26.jpg" width={30} height={30} alt={tr('账户')} />
        </button>
        {allowed && <ProcessGuide key={currentVisit?.key || location.hash} {...props} />}
      </header>
      <main inert={mobile} className="content" data-page={page} data-tab={sub}>
        <Suspense fallback={<Loading />}>
          {!allowed ? (
            <div className="splash">
              {tr('此页面仅向管理员开放')}
              <button className="btn" onClick={() => go('overview')}>
                {tr('返回概览')}
              </button>
            </div>
          ) : (
            <>
              <Body
                key={
                  page +
                  ':' +
                  sub +
                  (['trace', 'executions'].includes(page) ? '' : ':' + (currentVisit?.key ?? ''))
                }
                {...props}
              />
              <RestorePosition entry={currentVisit?.key || ''} />
            </>
          )}
        </Suspense>
      </main>
      {dialog && (
        <Modal
          title={
            dialog === 'link'
              ? tr('复制页面链接')
              : dialog === 'workspace'
                ? state.settings.workspace
                : dialog === 'search'
                  ? tr('搜索工作空间')
                  : tr('待办与异常')
          }
          width={dialog === 'workspace' ? 345 : 510}
          onClose={() => show('')}
        >
          {dialog === 'link' ? (
            <label className="field">
              {tr('请手动复制此链接')}
              <input data-initial-focus readOnly value={pageLink()} onFocus={(e) => e.target.select()} />
            </label>
          ) : dialog === 'search' ? (
            <div
              className="command"
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return
                if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
                e.preventDefault()
                const entries = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('input,button'))
                const index = entries.indexOf(document.activeElement as HTMLElement)
                entries[(index + (e.key === 'ArrowDown' ? 1 : -1) + entries.length) % entries.length]?.focus()
              }}
            >
              <input
                data-initial-focus
                placeholder={tr('搜索页面、客户、消息或智能体')}
                value={q}
                onChange={(e) => search(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key !== 'Enter' || e.nativeEvent.isComposing) return
                  // The dialog closes synchronously. Don't let Enter activate
                  // the button that regains focus after the result opens.
                  e.preventDefault()
                  e.currentTarget.parentElement?.querySelector('button')?.click()
                }}
              />
              {results.map((key) => nav(key))}
              {subResults.map(({ key, link }) => (
                <button
                  key={key + '/' + destination(link)}
                  className="navlink"
                  onClick={() => navigate(link)}
                >
                  <ChevronRight size={15} />
                  <span className="ellipsis">{linkTitle(link)}</span>
                  <small>{pageTitle(key)}</small>
                </button>
              ))}
              {searchConversations(state.sessions, term).map(
                ({ session: s, messageId: matched, snippet }) => (
                  <button
                    className={'navlink' + (matched ? ' message-hit' : '')}
                    key={s.id + '/' + (matched || '')}
                    onClick={() => {
                      if (!matched) return go('sessions', s.id, '')
                      show('')
                      open(false)
                      navigateHash(
                        'sessions/' + encodeURIComponent(s.id) + '?message=' + encodeURIComponent(matched),
                      )
                    }}
                  >
                    <Inbox size={16} />
                    <span className="search-target">
                      <span className="ellipsis">{s.name}</span>
                      {snippet && <span className="ellipsis">{snippet}</span>}
                    </span>
                    <small>{s.id}</small>
                  </button>
                ),
              )}
              {state.agents
                .filter((a) => a.name.toLowerCase().includes(term))
                .map((a) => (
                  <button key={a.id} className="navlink" onClick={() => go('agents', a.id)}>
                    <Bot size={16} />
                    {a.name}
                  </button>
                ))}
              {!!term &&
                state.tasks
                  .filter((t) => t.id.toLowerCase().includes(term))
                  .slice(0, 10)
                  .map((t) => (
                    <button
                      key={'task/' + t.id}
                      className="navlink"
                      onClick={() => go('executions', t.id, '')}
                    >
                      <ListChecks size={16} />
                      <span className="ellipsis">{t.id}</span>
                      <small>{pageTitle('executions')}</small>
                    </button>
                  ))}
              <p className="no-results muted">{tr('没有匹配结果')}</p>
            </div>
          ) : dialog === 'workspace' ? (
            <>
              <p className="muted" style={{ marginBottom: 14 }}>
                {user.name} · {admin ? tr('管理员') : tr('运营')}
              </p>
              {sections
                .flatMap((section) => section.links)
                .filter((link) => link.page === 'billing' || (link.page === 'deployment' && !link.sub))
                .map((link) => nav(link.page))}
              {groups.at(-1)!.items.map(({ page: key }) => nav(key))}
              <button className="navlink danger" onClick={logout} disabled={leaving} aria-busy={leaving}>
                {tr('退出登录')}
              </button>
            </>
          ) : (
            <>
              {reviews > 0 && (
                <button className="navlink" onClick={() => go('quality', undefined, 'challenges')}>
                  <ListChecks size={16} />
                  {tr('评测挑战')}
                  <small>{reviews}</small>
                </button>
              )}
              {pending.map((t) => {
                const session = state.sessions.find((s) => s.id === t.sessionId)
                return (
                  <button
                    className="navlink task-notice"
                    key={t.id}
                    onClick={() => go('executions', t.id, '')}
                  >
                    <ListChecks size={16} />
                    <span className="search-target">
                      <span className="ellipsis">
                        {state.capabilities.find((c) => c.id === t.capabilityId)?.name ?? t.capabilityId}
                      </span>
                      <span className="ellipsis">
                        {session?.name ?? t.sessionId} · {t.id}
                      </span>
                    </span>
                    <small>
                      {t.sandbox ? tr('沙盒') : tr('非沙盒')} ·{' '}
                      {t.status === 'uncertain' ? tr('待核实') : tr('待审批')}
                    </small>
                  </button>
                )
              })}
              {alerts.map((e) => (
                <button className="navlink" key={e.id} onClick={() => go('trace', e.id, '')}>
                  <GitFork size={16} />
                  <span className="ellipsis">
                    {e.data.sandbox === true && tr('沙盒') + ' · '}
                    {e.type}
                  </span>
                  <small>{stamp(e.time)}</small>
                </button>
              ))}
              {!reviews && !pending.length && !alerts.length && (
                <p className="muted">{tr('没有待处理的审批或异常。')}</p>
              )}
            </>
          )}
        </Modal>
      )}
    </div>
  )
}
createRoot(document.getElementById('root')!).render(<Workspace Studio={App} Loading={Loading} />)
