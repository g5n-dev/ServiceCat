import { CopyButton } from './CopyButton'
import { useT } from './i18n'
import { useVisitState, visit } from './navigation'
import { useState, useEffect, useRef, useLayoutEffect } from 'react'
import { useValidSearchOrigin, type SearchOrigin } from './KnowledgeCitation'
import {
  ArrowRight,
  BookOpen,
  Building2,
  CalendarClock,
  ChevronRight,
  CloudDownload,
  Copy,
  FileText,
  FileCheck2,
  FileUp,
  Globe,
  KeyRound,
  Library,
  PauseCircle,
  PencilLine,
  Plus,
  Search,
  Trash2,
  UploadCloud,
} from 'lucide-react'
import { api, apiRoot, failed, format, Modal, toast, type PageProps } from './ui'
import type { Article, DocumentEntry, LibraryView, Match, PausedMatch, SearchExplanation } from '../knowledge'
import { KnowledgeReview, PublishedArticle, knowledgeDate, liveAge } from './KnowledgeReview'
import { KnowledgeStars } from './KnowledgeStars'
import { KnowledgeCasesLink, KnowledgeConflicts } from './KnowledgeConflicts'
import { openKnowledgeHit, resolveKnowledgeHit, type KnowledgeHit } from './KnowledgeHit'
import './knowledge.css'

const example = {
  documents: [
    {
      id: 'warranty',
      title: '保修期限',
      keywords: ['保修', '质保'],
      content: '耳机自购买日起提供一年保修。',
    },
  ],
}
const tabs = {
  tenant: '租户知识',
  platform: '平台知识',
  ontology: '知识星图',
  integration: '企业接入',
  search: '检索测试',
}
const scopeName = (scope: string) => (scope === 'platform' ? '平台知识' : '租户知识')
function label(row: DocumentEntry) {
  return !row.publishedAt ? '草稿' : row.modified ? '有新草稿' : '已发布'
}

function Integration({ admin, view, refresh }: { admin: boolean; view: LibraryView; refresh: () => void }) {
  const tr = useT()

  const [url, setURL] = useState(''),
    [token, setToken] = useState(''),
    [secret, show] = useState('')
  const [busy, wait] = useState(false),
    [confirm, ask] = useState('')
  const [result, report] = useState('')
  const endpoint = location.origin + apiRoot + '/knowledge/sync'
  async function request(action: string) {
    wait(true)
    ask('')
    report('')
    try {
      if (action === 'pull') {
        const out = await api('/knowledge/pull', { url, token })
        setToken('')
        report(tr('已同步 {n} 篇草稿，请到租户知识中审核发布。').replace('{n}', String(out.drafts)))
      } else {
        const out = await api('/knowledge/token', {}, action === 'revoke' ? 'DELETE' : 'POST')
        show(out.token || '')
        toast(out.token ? '凭证已生成，请立即保存' : '接入凭证已撤销')
      }
      refresh()
    } catch (e) {
      failed(e)
    } finally {
      wait(false)
    }
  }
  return (
    <section className="kb-connect">
      <article className="panel">
        <h2>
          <CloudDownload size={18} />
          {tr('从企业接口拉取')}
        </h2>
        <p>{tr('通过 GET 读取 JSON。相同标识会更新租户草稿，已发布版本保持生效。')}</p>
        <form
          className="form"
          onSubmit={(e) => {
            e.preventDefault()
            void request('pull')
          }}
        >
          <label className="field">
            {tr('接口地址')}
            <input
              type="url"
              required
              placeholder="https://example.com/knowledge"
              value={url}
              onChange={(e) => setURL(e.target.value)}
              disabled={!admin}
            />
          </label>
          <label className="field">
            {tr('Bearer 凭证（可选）')}
            <input
              type="password"
              autoComplete="off"
              value={token}
              disabled={!admin}
              onChange={(e) => setToken(e.target.value)}
              placeholder={tr('仅用于本次拉取，不保存')}
            />
          </label>
          <div>
            <button className="btn primary" disabled={!admin || busy || !url}>
              <CloudDownload size={16} />
              {tr('拉取草稿')}
            </button>
          </div>
        </form>
        {result && (
          <p className="kb-notice" role="status">
            {result}
          </p>
        )}
      </article>
      <article className="panel">
        <h2>
          <UploadCloud size={18} />
          {tr('由企业系统推送')}
        </h2>
        <p>{tr('使用当前租户的专用凭证，以 POST 方式推送。只允许写入租户草稿。')}</p>
        <span className="kb-endpoint">
          <code>{endpoint}</code>
          <CopyButton className="icon-btn" text={endpoint} aria-label={tr('复制推送地址')}>
            <Copy size={15} />
          </CopyButton>
        </span>
        <p>
          <code>{tr('Authorization: Bearer <凭证>')}</code>
        </p>
        <div className="row">
          <button
            className="btn"
            disabled={!admin || busy}
            onClick={() => (view.tokenActive ? ask('rotate') : void request('generate'))}
          >
            <KeyRound size={15} />
            {view.tokenActive ? tr('轮换凭证') : tr('生成凭证')}
          </button>
          {view.tokenActive && (
            <button className="btn danger" disabled={!admin || busy} onClick={() => ask('revoke')}>
              {tr('撤销')}
            </button>
          )}
        </div>
        {secret && (
          <div className="kb-secret">
            <span>{tr('凭证仅显示一次，请保存。')}</span>
            <code>{secret}</code>
            <div className="row">
              <CopyButton className="btn sm" text={secret}>
                {tr('复制凭证')}
              </CopyButton>
              <button className="btn sm" onClick={() => show('')}>
                {tr('我已保存')}
              </button>
            </div>
          </div>
        )}
      </article>
      <article className="panel">
        <div className="between">
          <h2>
            <FileText size={18} />
            {tr('同步数据格式')}
          </h2>
          <CopyButton className="btn sm" text={JSON.stringify(example, null, 2)}>
            <Copy size={13} />
            {tr('复制示例')}
          </CopyButton>
        </div>
        <p>
          {tr('请求和响应使用 application/json。每批最多 100 篇，每篇正文最多 60,000 字。')}
          {!admin && tr('请联系管理员管理接入凭证与拉取。')}
        </p>
        <pre className="json">{JSON.stringify(example, null, 2)}</pre>
      </article>
      {confirm && (
        <Modal title={confirm === 'rotate' ? tr('轮换接入凭证') : tr('撤销接入凭证')} onClose={() => ask('')}>
          <div className="form">
            {tr('现有接入凭证将立即失效。')}
            <div className="foot">
              <button className="btn" onClick={() => ask('')}>
                {tr('取消')}
              </button>
              <button className="btn danger" onClick={() => void request(confirm)}>
                {tr('确认操作')}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </section>
  )
}

function SearchActions({
  item,
  library,
  paused = false,
}: {
  item: Match | PausedMatch
  library: LibraryView
  paused?: boolean
}) {
  const tr = useT()
  return (
    <div className="kb-hit-actions">
      <button className="btn sm" onClick={() => openKnowledgeHit(item)}>
        <BookOpen size={14} />
        {tr('查看线上原文')}
      </button>
      {(item.scope === 'tenant' || library.canManagePlatform) && (
        <button className="btn sm" onClick={() => openKnowledgeHit(item, 'edit')}>
          {paused ? <CalendarClock size={14} /> : <PencilLine size={14} />}
          {tr(paused ? '复核知识' : '编辑草稿')}
        </button>
      )}
      <KnowledgeCasesLink hit={item} />
    </div>
  )
}

function SearchTest({
  state,
  library,
  recheck,
  newArticle,
  reviewLibrary,
}: {
  state: PageProps['state']
  library: LibraryView
  recheck: (signal: AbortSignal) => Promise<void>
  newArticle: () => void
  reviewLibrary: (scope: 'tenant' | 'platform') => void
}) {
  const tr = useT()

  const [text, write] = useVisitState('knowledge.test', ''),
    [result, list] = useVisitState<SearchExplanation | Match[] | undefined>('knowledge.hits', undefined),
    [receivedAt, mark] = useVisitState('knowledge.receivedAt', 0)
  const [origin, link] = useVisitState<SearchOrigin | 'invalid' | undefined>(
    'knowledge.search-origin',
    undefined,
  )
  const valid = useValidSearchOrigin(state, origin, text)
  const [failure, report] = useState('')
  const [cancelled, cancel] = useState(false)
  const [pending, set] = useState(false)
  const [checking, check] = useState(false)
  const [syncError, setSyncError] = useState(false)
  const active = useRef<AbortController | null>(null)
  useEffect(() => () => active.current?.abort(), [])
  const pausedList = useRef<HTMLElement>(null)
  const question = useRef<HTMLTextAreaElement>(null)
  const details = Array.isArray(result) ? undefined : result
  const hits = Array.isArray(result) ? result : result?.hits
  // Advance the server's clock, rather than comparing raw timestamps
  // between machines. This also catches a review interval expiring in place.
  const now = details && receivedAt ? details.evaluatedAt + Math.max(0, Date.now() - receivedAt) : Date.now()
  // Back navigation restores the server snapshot. A review in the editor
  // can change eligibility without changing the published revision.
  const changed = (item: Match | PausedMatch, paused: boolean) => {
    if (!item.entityId || !item.liveRevision) return false
    const current = resolveKnowledgeHit(library, { ...item, mode: 'read' })
    const age = current && liveAge(current, now)
    return (
      !current ||
      age?.paused !== paused ||
      (item.freshnessDays != null && age.days !== item.freshnessDays) ||
      (current.verifiedAt ?? 0) > (details?.evaluatedAt ?? 0)
    )
  }
  const versionMismatch = (snapshot: SearchExplanation) =>
    !!snapshot.indexVersion && !!library.indexVersion && snapshot.indexVersion !== library.indexVersion
  const stale =
    details &&
    (versionMismatch(details) ||
      details.hits.some((hit) => changed(hit, false)) ||
      details.paused.some((hit) => changed(hit, true)))
  // A superseded price must not remain visible as a usable quote. Historical
  // conversations retain their original replies independently of this test.
  const hideFees = !!(details?.feeQuery || details?.feeIssue) && (stale || checking)
  const conflict = details?.feeIssue === 'conflict'
  async function sync(signal: AbortSignal) {
    check(true)
    setSyncError(false)
    try {
      await recheck(signal)
    } catch {
      if (!signal.aborted) setSyncError(true)
    } finally {
      if (!signal.aborted) check(false)
    }
  }
  function begin() {
    active.current?.abort()
    active.current = new AbortController()
    check(false)
    setSyncError(false)
    return active.current.signal
  }
  function reset() {
    active.current?.abort()
    set(false)
    check(false)
    setSyncError(false)
    list(undefined)
    report('')
    cancel(false)
  }
  useLayoutEffect(() => {
    if (!valid) {
      reset()
      write('')
      link('invalid')
    }
  }, [valid])
  function stop() {
    reset()
    cancel(true)
    question.current?.focus()
  }
  return (
    <section className="kb-test panel">
      <h2>{tr('模拟客户提问')}</h2>
      <p>
        {tr('仅检索已发布的标题、关键词和正文。匹配程度相近时优先引用租户知识。')}{' '}
        {tr('每逾期一个复核周期扣 2 分，最多扣 6 分。')} {tr('已暂停的知识不参与排序。')}
      </p>
      <form
        onSubmit={async (e) => {
          e.preventDefault()
          if (pending || !text.trim() || !valid || origin === 'invalid') return
          const signal = begin()
          list(undefined)
          report('')
          cancel(false)
          set(true)
          try {
            const snapshot = await api<SearchExplanation | Match[]>(
              '/knowledge/search',
              { query: text, explain: true },
              'POST',
              AbortSignal.any([signal, AbortSignal.timeout(20000)]),
            )
            if (signal.aborted) return
            list(snapshot)
            mark(Date.now())
            // A platform publication may not generate a tenant event.
            // Reconcile once per explicit query; never resubmit its text.
            if (!Array.isArray(snapshot) && versionMismatch(snapshot)) void sync(signal)
          } catch (e) {
            if (!signal.aborted) report(e instanceof Error && e.message ? e.message : '操作失败')
          } finally {
            if (!signal.aborted) set(false)
          }
        }}
      >
        <textarea
          ref={question}
          rows={1}
          autoFocus
          aria-label={tr('模拟问题')}
          value={text}
          maxLength={500}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && pending && !e.nativeEvent.isComposing) {
              e.preventDefault()
              stop()
              return
            }
            if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return
            e.preventDefault()
            e.currentTarget.form?.requestSubmit()
          }}
          onChange={(e) => {
            reset()
            link(undefined)
            write(e.target.value)
          }}
          placeholder={tr('例如，耳机保修期有多久？')}
        />
        {pending ? (
          <button key="cancel" type="button" className="btn" onClick={stop}>
            {tr('取消检索')}
          </button>
        ) : (
          <button key="search" type="submit" className="btn primary" disabled={!text.trim()}>
            <Search size={16} />
            {tr('检索')}
          </button>
        )}
      </form>
      {details && !hideFees && (
        <div className="kb-search-summary" role="status">
          <span>
            {tr('检索时间')} {format(details.evaluatedAt)}
          </span>
          <strong>
            {tr('检索命中')} · {details.hits.length}
          </strong>
          {details.matchedAlias && (
            <span>
              {tr('按别名匹配')} · {details.matchedAlias}
            </span>
          )}
          {!!details.pausedCount && (
            <button
              type="button"
              className="kb-paused-count"
              onClick={() => {
                pausedList.current?.focus({ preventScroll: true })
                pausedList.current?.scrollIntoView({ block: 'start' })
              }}
            >
              <PauseCircle size={14} />
              {tr('已暂停召回')} · {details.pausedCount}
            </button>
          )}
        </div>
      )}
      {checking ? (
        <p role="status">{tr('正在核对线上版本…')}</p>
      ) : stale && syncError ? (
        <p className="kb-pause-note" role="alert">
          {tr('未能确认检索结果是否仍然有效。')}
          <button type="button" className="btn sm" onClick={() => void sync(begin())}>
            {tr('重试核对')}
          </button>
        </p>
      ) : hideFees ? (
        <p className="kb-pause-note" role="status">
          {tr('知识已更新或复核状态已变化，请重新检索收费条款。')}
          <button type="button" className="btn sm" onClick={() => question.current?.form?.requestSubmit()}>
            <Search size={14} />
            {tr('重新检索')}
          </button>
        </p>
      ) : (
        stale && (
          <p className="kb-pause-note" role="status">
            {tr('线上版本或复核状态已变化。以下为上次检索结果，请重新检索。')}
          </p>
        )
      )}
      {origin === 'invalid' ? (
        <p className="kb-pause-note" role="alert">
          <span>{tr('原轮次的检索依据已失效。请返回核对或重新输入问题。')}</span>
          <button type="button" className="btn sm" onClick={() => history.back()}>
            {tr('返回原轮次')}
          </button>
        </p>
      ) : failure ? (
        <p className="kb-pause-note" role="alert">
          <span>{tr(failure)}</span>
          <button type="button" className="btn sm" onClick={() => question.current?.form?.requestSubmit()}>
            {tr('重试检索')}
          </button>
        </p>
      ) : cancelled ? (
        <p role="status">{tr('已取消检索。')}</p>
      ) : hideFees ? null : pending && !hits ? (
        <p role="status">{tr('正在检索…')}</p>
      ) : hits === undefined ? (
        <div className="empty">
          <Library size={34} />
          <p>{tr('输入问题，查看命中片段和回答来源。')}</p>
        </div>
      ) : !hits.length && (stale || checking) ? (
        <p>{tr('上次检索没有可召回的内容。')}</p>
      ) : !hits.length && details?.feeIssue && (conflict || !details.pausedCount) ? (
        <div className="kb-fee-issue">
          <div role="status">
            <h3>{tr(conflict ? '生效的收费条款给出了不同报价' : '未找到适用于本次提问的收费条款')}</h3>
            <p>
              {tr(
                conflict
                  ? '请核对同一适用范围的条款，统一报价后重新检索。核实前请勿向客户报价。'
                  : '请核对业务、门店和会员条件。确认适用范围前，请勿引用其他条款报价。',
              )}
            </p>
          </div>
          <div className="kb-hit-actions">
            {conflict ? (
              <>
                <button className="btn sm" type="button" onClick={() => reviewLibrary('tenant')}>
                  {tr('查看租户知识')}
                </button>
                <button className="btn sm" type="button" onClick={() => reviewLibrary('platform')}>
                  {tr('查看平台知识')}
                </button>
              </>
            ) : (
              <>
                <button className="btn sm" type="button" onClick={() => question.current?.focus()}>
                  <PencilLine size={14} />
                  {tr('调整问题')}
                </button>
                <button className="btn sm" type="button" onClick={newArticle}>
                  <Plus size={14} />
                  {tr('补充租户知识')}
                </button>
              </>
            )}
          </div>
        </div>
      ) : !hits.length && details?.pausedCount ? (
        <p>{tr('匹配的知识均已暂停。客服会建议人工核实，不会用内置说明或模型补答这个问题。')}</p>
      ) : !hits.length ? (
        <div className="empty">{tr('没有命中已发布的知识。请检查发布状态或补充关键词。')}</div>
      ) : (
        hits.map((hit, i) => (
          <div className="kb-hit" key={hit.scope + hit.id}>
            <div className="row">
              <span className="tag">{tr(scopeName(hit.scope))}</span>
              <h3>{hit.title}</h3>
              {!i && (
                <span className={'tag ' + (stale || checking ? '' : 'green')}>
                  {tr(stale || checking ? '检索时首选' : '首选')}
                </span>
              )}
              <small className="muted">
                {tr('匹配分')} {hit.score}
              </small>
            </div>
            {hit.freshnessDays != null && (
              <div className="kb-hit-fresh">
                <span className={'tag ' + (hit.freshnessPenalty ? 'orange' : 'green')}>
                  <CalendarClock size={13} />
                  {hit.freshnessPenalty ? tr('到期复核') : tr('周期内')}
                  {' · '}
                  {hit.freshnessDays} / {hit.reviewAfterDays ?? 90} {tr('天')}
                </span>
                {hit.sourceUpdatedAt && (
                  <span>
                    {tr('来源更新日期')} {knowledgeDate(hit.sourceUpdatedAt)}
                  </span>
                )}
                {hit.publishedAt && (
                  <span>
                    {tr('正文生效')} {knowledgeDate(hit.publishedAt)}
                  </span>
                )}
                {hit.freshnessAt && (
                  <span>
                    {tr('计时基准')} {knowledgeDate(hit.freshnessAt)}
                  </span>
                )}
                {hit.verifiedAt && (
                  <span>
                    {tr('上次复核')} {format(hit.verifiedAt)}
                  </span>
                )}
                {hit.rankScore != null && hit.freshnessPenalty != null && (
                  <strong>
                    {tr('排序分')} {hit.rankScore} = {tr('匹配分')} {hit.score}
                    {hit.scope === 'tenant' && <> + {tr('租户加分')} 12</>}
                    {' − '}
                    {tr('鲜度降权')} {hit.freshnessPenalty}
                  </strong>
                )}
              </div>
            )}
            <p>{hit.passage}</p>
            <SearchActions item={hit} library={library} />
          </div>
        ))
      )}
      {!hideFees && !!details?.pausedCount && (
        <section className="kb-paused" aria-label={tr('已暂停召回')} tabIndex={-1} ref={pausedList}>
          <div className="kb-paused-heading">
            <PauseCircle size={16} />
            <h3>
              {tr('已暂停召回')} · {details.pausedCount}
            </h3>
            {details.paused.length < details.pausedCount && (
              <span>{tr('仅展示前 {n} 篇').replace('{n}', String(details.paused.length))}</span>
            )}
          </div>
          <p>{tr('以下文章已到复核期限，未参与本次检索。按到期时间从早到晚最多列出 8 篇。')}</p>
          {details.paused.map((item) => (
            <article key={item.scope + '/' + item.id} className="kb-paused-row">
              <div>
                <span className="tag">{tr(scopeName(item.scope))}</span>
                <strong>{item.title}</strong>
                <small>
                  {tr('计时基准')} {knowledgeDate(item.freshnessAt)} · {item.freshnessDays} /{' '}
                  {item.reviewAfterDays} {tr('天')}
                </small>
              </div>
              <SearchActions item={item} library={library} paused />
            </article>
          ))}
        </section>
      )}
    </section>
  )
}

export function Knowledge({ user, sub, onSub, state }: PageProps) {
  const tr = useT()

  const tab = Object.hasOwn(tabs, sub || '') ? (sub as keyof typeof tabs) : 'tenant'
  const scope = tab === 'platform' ? 'platform' : 'tenant'
  const [view, set] = useState<LibraryView>(),
    [error, warn] = useState('')
  const [q, filter] = useVisitState('knowledge.query', ''),
    [draft, edit] = useState<Article & Partial<DocumentEntry>>(),
    [review, inspect] = useState<DocumentEntry[]>(),
    [saveError, showError] = useState(''),
    [confirm, ask] = useState('')
  const [dueOnly, showDue] = useVisitState('knowledge.due', false)
  const [pausedOnly, showPaused] = useVisitState('knowledge.paused', false)
  const [link] = useVisitState<KnowledgeHit | undefined>('knowledge.hit', undefined)
  const [entry] = useState(() => visit()?.key)
  const [editing, startEdit] = useState(link?.mode === 'edit')
  const [, tick] = useState(0)
  useEffect(() => {
    const timer = window.setInterval(() => tick((n) => n + 1), 60000)
    return () => clearInterval(timer)
  }, [])
  const [pending, wait] = useState(false),
    [tags, tag] = useState('')
  const file = useRef<HTMLInputElement>(null)
  const fetchId = useRef(0)
  async function readLibrary(signal?: AbortSignal) {
    const id = ++fetchId.current
    try {
      const next = await api<LibraryView>(
        '/knowledge',
        undefined,
        'GET',
        signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : undefined,
      )
      if (id !== fetchId.current || signal?.aborted) return
      set(next)
      warn('')
    } catch (e) {
      if (id !== fetchId.current || signal?.aborted) return
      if (signal) throw e
      warn(e instanceof Error ? e.message : '加载失败')
    }
  }
  function load() {
    void readLibrary()
  }
  const revision = state.events.findLast((e) => e.type.startsWith('knowledge.'))?.id
  useEffect(() => {
    load()
    window.addEventListener('focus', load)
    return () => {
      fetchId.current++
      window.removeEventListener('focus', load)
    }
  }, [revision])
  const enabled = scope === 'tenant' || view?.canManagePlatform
  const rows = view?.[scope] || []
  const current = rows.find((r) => r.id === draft?.id)
  const now = Date.now()
  const online = current && liveAge(current, now)
  const canVerify =
    enabled &&
    current &&
    !current.modified &&
    online?.due &&
    draft?.revision &&
    current.revision === draft.revision &&
    current.title === draft.title &&
    current.content === draft.content &&
    (current.category ?? '') === (draft.category ?? '') &&
    current.keywords.join('，') === tags &&
    current.sourceUpdatedAt === draft.sourceUpdatedAt &&
    current.reviewAfterDays === draft.reviewAfterDays &&
    !!current.pauseWhenDue === !!draft.pauseWhenDue
  const period = draft?.reviewAfterDays ?? 90
  const invalidPeriod = !Number.isInteger(period) || period < 1 || period > 3650
  const invalidDate =
    draft?.sourceUpdatedAt != null && !(draft.sourceUpdatedAt > 0 && draft.sourceUpdatedAt <= now)
  const text = q.trim().toLowerCase()
  const searched = rows.filter((r) =>
    [r.title, r.category, ...r.keywords, r.content].join(' ').toLowerCase().includes(text),
  )
  const due = searched.filter((r) => liveAge(r, now)?.due)
  const paused = dueOnly ? due.filter((row) => liveAge(row, now)?.paused) : []
  // Reviewing the last paused article should reveal the remaining overdue
  // articles immediately, even before the obsolete filter is cleared.
  const matches = pausedOnly && paused.length ? paused : dueOnly ? due : searched
  useEffect(() => {
    if (view && pausedOnly && !paused.length) showPaused(false)
  }, [view, pausedOnly, paused.length, showPaused])
  const pendingRows = matches.filter((r) => !r.publishedAt || r.modified)
  function open(row?: DocumentEntry) {
    showError('')
    tag(row?.keywords.join('，') || '')
    edit(row || { title: '', content: '', id: crypto.randomUUID(), keywords: [] })
  }
  const linked = view && link && tab === link.scope ? resolveKnowledgeHit(view, link) : undefined
  const changed = '线上知识已变更或撤回，请返回后重新核对。'
  const stale = !!link && (!linked || !enabled || linked.revision !== draft?.revision)
  useEffect(() => {
    if (!draft && editing && enabled && linked && !error) open(linked)
  }, [draft, editing, enabled, linked, error])
  function close() {
    if (!link) edit(undefined)
    else if (visit()?.key === entry) history.back()
  }
  async function save(action: string) {
    if (!draft || pending || stale || (action === 'verify' && !canVerify)) return
    const path = '/knowledge/' + scope + '/documents/' + draft.id
    wait(true)
    showError('')
    const revision = draft.revision ?? null
    try {
      if (action === 'delete') await api(path, { revision }, 'DELETE')
      else if (action === 'withdraw') await api(path + '/withdraw', { revision })
      else if (action === 'verify') await api(path + '/verify', { revision })
      else
        await api(
          path,
          {
            title: draft.title,
            category: draft.category?.trim() || undefined,
            keywords: [
              ...new Set(
                tags
                  .split(/[,，、\n]/)
                  .map((s) => s.trim())
                  .filter(Boolean),
              ),
            ],
            content: draft.content,
            sourceUpdatedAt: draft.sourceUpdatedAt,
            reviewAfterDays: draft.reviewAfterDays,
            pauseWhenDue: !!draft.pauseWhenDue,
            revision,
            publish: action === 'publish',
          },
          'PUT',
        )
      toast(
        (
          {
            delete: '已删除',
            withdraw: '已撤回发布',
            publish: '知识已发布',
            save: '草稿已保存',
            verify: '已复核线上知识',
          } as Record<string, string>
        )[action],
      )
      if (link) return close()
      load()
      close()
      if (action !== 'verify') filter('')
    } catch (e) {
      showError(e instanceof Error ? e.message : '保存失败')
      load()
    } finally {
      wait(false)
      ask('')
    }
  }
  async function upload(files: FileList | null) {
    if (!files?.length) return
    try {
      const selected = Array.from(files)
      if (selected.length > 100 || selected.reduce((sum, f) => sum + f.size, 0) > 4000000)
        throw new Error('一次最多上传 100 份文件，总大小 4 MB 以内')
      const documents = []
      for (const f of selected) {
        const content = await f.text()
        if (/\.json$/i.test(f.name)) documents.push(...JSON.parse(content).documents)
        else if (/\.(md|txt)$/i.test(f.name))
          documents.push({ title: f.name.replace(/\.[^.]+$/, ''), id: crypto.randomUUID(), content })
        else throw new Error('仅支持 Markdown、TXT 或 JSON 文件')
      }
      const out = await api('/knowledge/import', { documents })
      load()
      toast(tr('已导入 {n} 篇草稿').replace('{n}', String(out.drafts)))
    } catch (e) {
      failed(e)
    } finally {
      if (file.current) file.current.value = ''
    }
  }
  if (link && !draft) {
    const published = linked?.live ?? linked
    const age = linked && liveAge(linked, now)
    return (
      <main className="page kb">
        <Modal title={tr(editing ? '编辑草稿' : '线上原文')} width={680} onClose={close}>
          <div className="kb-original">
            {error ? (
              <div role="alert">
                {tr(error)}{' '}
                <button className="btn sm" onClick={load}>
                  {tr('重试')}
                </button>
              </div>
            ) : !view || (editing && linked && enabled) ? (
              <p role="status">{tr('正在读取知识库…')}</p>
            ) : !published || editing ? (
              <p role="alert">{tr(changed)}</p>
            ) : (
              <>
                <div className="kb-hit-actions">
                  <span className="tag green">{tr(scopeName(scope))}</span>
                  <span className="muted">{tr('已发布')}</span>
                  {linked?.modified && <span className="tag orange">{tr('有新草稿')}</span>}
                  {age?.due && (
                    <span className="tag orange">{tr(age.paused ? '已暂停召回' : '到期复核')}</span>
                  )}
                </div>
                <h3>{published.title}</h3>
                {age && (
                  <small className="muted">
                    {tr('线上版本')} · {tr(published.pauseWhenDue ? '到期暂停召回' : '到期降低排序')} ·{' '}
                    {age.days} / {age.period} {tr('天')}
                  </small>
                )}
                <article>{published.content}</article>
              </>
            )}
            <div className="kb-hit-actions">
              <button className="btn" onClick={close}>
                {tr('返回')}
              </button>
              {published && enabled && !editing && !error && (
                <button
                  className="btn primary"
                  onClick={() => {
                    set(undefined)
                    startEdit(true)
                    load()
                  }}
                >
                  <PencilLine size={15} />
                  {tr(age?.paused ? '复核知识' : '编辑草稿')}
                </button>
              )}
            </div>
          </div>
        </Modal>
      </main>
    )
  }
  return (
    <main className="page kb">
      <header className="page-head">
        <div>
          <h1>{tr('企业知识')}</h1>
          <p>{tr('管理客服可引用的知识内容，验证每个回答的来源。')}</p>
        </div>
        {(tab === 'tenant' || tab === 'platform') && enabled && (
          <div className="row">
            {scope === 'tenant' && (
              <>
                <input
                  hidden
                  type="file"
                  accept=".md,.txt,.json"
                  ref={file}
                  multiple
                  onChange={(e) => void upload(e.target.files)}
                />
                <button
                  className="btn"
                  title={tr('支持 Markdown、TXT、JSON')}
                  onClick={() => file.current?.click()}
                >
                  <FileUp size={16} />
                  {tr('导入文件')}
                </button>
              </>
            )}
            <button className="btn primary" onClick={() => open()}>
              <Plus size={16} />
              {tr('新建知识')}
            </button>
          </div>
        )}
      </header>
      <div className="kb-tabs">
        {Object.entries(tabs).map(([k, v]) => (
          <button key={k} aria-pressed={k === tab} onClick={() => onSub?.(k)}>
            {tr(v)}
          </button>
        ))}
      </div>
      {error ? (
        <div className="empty">
          {tr(error)}
          <button className="btn" onClick={load}>
            {tr('重试')}
          </button>
        </div>
      ) : !view ? (
        <div className="empty">{tr('正在读取知识库…')}</div>
      ) : tab === 'ontology' ? (
        <KnowledgeStars library={view} />
      ) : tab === 'integration' ? (
        <Integration view={view} admin={user?.role === 'admin'} refresh={load} />
      ) : tab === 'search' ? (
        <SearchTest
          state={state}
          library={view}
          recheck={readLibrary}
          newArticle={() => open()}
          reviewLibrary={(scope) => onSub?.(scope)}
        />
      ) : (
        <section className="panel kb-index">
          <header>
            <div className="kb-heading">
              <i>{scope === 'platform' ? <Globe /> : <Building2 />}</i>
              <div>
                <h2>
                  {tr(scopeName(scope))} <small>{rows.length}</small>
                </h2>
                <p>
                  {tr(
                    scope === 'platform'
                      ? '平台知识由所有租户共享，已暂停的文章仅供核查。'
                      : '仅供本租户使用，智能体只检索未暂停的线上版本。',
                  )}
                </p>
              </div>
            </div>
            {enabled && pendingRows.length > 0 && (
              <button className="btn" onClick={() => inspect(pendingRows.slice(0, 100))}>
                <FileCheck2 size={16} />
                {tr('审核草稿（')}
                {Math.min(100, pendingRows.length)}
                {tr('）')}
              </button>
            )}
            <KnowledgeConflicts library={view} scope={scope} state={state} />
            <div className="kb-due-controls">
              <button
                className="btn kb-due"
                aria-label={tr('到期复核')}
                aria-pressed={dueOnly}
                title={tr('仅按线上版本判断是否到期')}
                onClick={() => showDue(!dueOnly)}
              >
                <CalendarClock size={15} />
                {tr('到期复核')} · {due.length}
              </button>
              {!!paused.length && (
                <label className="kb-paused-only">
                  <input
                    type="checkbox"
                    aria-label={tr('仅看暂停')}
                    checked={pausedOnly}
                    onChange={(e) => showPaused(e.target.checked)}
                  />
                  {tr('仅看暂停')} · {paused.length}
                </label>
              )}
            </div>
            <label>
              <Search size={15} />
              <input
                type="search"
                aria-label={tr('搜索知识')}
                value={q}
                onChange={(e) => filter(e.target.value)}
                placeholder={tr('搜索标题、正文或关键词')}
              />
            </label>
          </header>
          {matches.length ? (
            <>
              <div className="kb-grid kb-header">
                <span>{tr('知识标题')}</span>
                <span>{tr('关键词')}</span>
                <span>{tr('状态')}</span>
                <span>{tr('最后更新')}</span>
              </div>
              {matches.map((row) => {
                const age = liveAge(row, now)
                return (
                  <button className="kb-grid" key={row.id} onClick={() => open(row)}>
                    <div>
                      <FileText size={18} />
                      <div>
                        <strong className="ellipsis">{row.title}</strong>
                        <p className="ellipsis">{row.content}</p>
                      </div>
                    </div>
                    <div className="ellipsis">{row.keywords.slice(0, 3).join(' · ') || '—'}</div>
                    <div className="kb-state">
                      <span className={'tag ' + (row.modified ? 'orange' : row.publishedAt ? 'green' : '')}>
                        {tr(label(row))}
                      </span>
                      {age?.due && (
                        <small title={tr('仅按线上版本判断是否到期')}>
                          {age.paused ? <PauseCircle size={12} /> : <CalendarClock size={12} />}
                          {tr(age.paused ? '已暂停召回' : '到期复核')}
                        </small>
                      )}
                    </div>
                    <time>{format(row.updatedAt)}</time>
                    <ChevronRight size={16} />
                  </button>
                )
              })}
            </>
          ) : (
            <div className="empty">
              <BookOpen size={38} />
              <h2>
                {dueOnly
                  ? tr('没有到期的线上知识')
                  : text
                    ? tr('没有匹配的知识')
                    : tr('暂无' + scopeName(scope))}
              </h2>
              {dueOnly && (
                <button className="btn" onClick={() => showDue(false)}>
                  {tr('取消到期筛选')}
                </button>
              )}
              {!text && !dueOnly && enabled && (
                <>
                  <p>{tr('从一条常见问题开始，添加标题、答案和客户常用的提问方式。')}</p>
                  <button className="btn" onClick={() => open()}>
                    {tr('编写第一篇')} <ArrowRight size={15} />
                  </button>
                </>
              )}
              {!enabled && !text && <p>{tr('平台发布的共享知识将在这里显示。')}</p>}
            </div>
          )}
        </section>
      )}
      {review && (
        <KnowledgeReview
          scope={scope}
          entries={review}
          onClose={() => {
            inspect(undefined)
            load()
          }}
        />
      )}
      {draft && (
        <Modal
          width={650}
          title={!enabled ? tr('查看知识') : current || link ? tr('编辑知识') : tr('新建知识')}
          onClose={() => !pending && close()}
        >
          <div className="form kb-form" aria-busy={pending}>
            <div className="between">
              <span className="tag green">{tr(scopeName(scope))}</span>
              <span className="muted">{scope === 'platform' ? tr('所有租户共享') : tr('仅当前租户')}</span>
            </div>
            <label className="field">
              {tr('知识标题')}
              <input
                data-initial-focus
                readOnly={!enabled}
                disabled={pending}
                maxLength={100}
                placeholder={tr('例如，耳机保修期限')}
                value={draft.title}
                onChange={(e) => edit({ ...draft, title: e.target.value })}
              />
            </label>
            <label className="field">
              {tr('知识分类')}
              <input
                readOnly={!enabled}
                disabled={pending}
                maxLength={64}
                placeholder={tr('未填写时按知识库归类')}
                value={draft.category || ''}
                onChange={(e) => edit({ ...draft, category: e.target.value })}
              />
            </label>
            <label className="field">
              {tr('关键词')}
              <input
                readOnly={!enabled}
                disabled={pending}
                value={tags}
                onChange={(e) => tag(e.target.value)}
                placeholder={tr('用逗号分隔，每个词至少两个字')}
              />
            </label>
            <label className="field">
              {tr('知识正文')}
              <textarea
                readOnly={!enabled}
                disabled={pending}
                value={draft.content}
                maxLength={60000}
                onChange={(e) => edit({ ...draft, content: e.target.value })}
                rows={5}
                placeholder={tr('请写入可以直接提供给客户的答案。用空行分隔不同主题。')}
              />
            </label>
            <div className="kb-fresh">
              <label className="field">
                {tr('来源更新日期')}
                <input
                  type="date"
                  readOnly={!enabled}
                  disabled={pending}
                  max={knowledgeDate(now)}
                  value={draft.sourceUpdatedAt == null ? '' : knowledgeDate(draft.sourceUpdatedAt)}
                  onChange={(e) =>
                    edit({
                      ...draft,
                      sourceUpdatedAt: e.target.value
                        ? new Date(e.target.value + 'T00:00:00').getTime()
                        : undefined,
                    })
                  }
                />
              </label>
              <label className="field">
                {tr('复核周期（天）')}
                <input
                  type="number"
                  min={1}
                  max={3650}
                  step={1}
                  placeholder="90"
                  readOnly={!enabled}
                  disabled={pending}
                  value={draft.reviewAfterDays ?? ''}
                  onChange={(e) =>
                    edit({ ...draft, reviewAfterDays: e.target.value ? Number(e.target.value) : undefined })
                  }
                />
              </label>
              <small>{tr('默认 90 天。首次按来源更新和正文生效中较早的日期起算，复核后重新计时。')}</small>
              <label className="kb-pause-policy">
                <input
                  type="checkbox"
                  aria-label={tr('到期暂停召回')}
                  checked={!!draft.pauseWhenDue}
                  disabled={pending || !enabled}
                  onChange={(e) => edit({ ...draft, pauseWhenDue: e.target.checked })}
                />
                <span>
                  <strong>{tr('到期暂停召回')}</strong>
                  <small>
                    {tr(
                      draft.pauseWhenDue
                        ? '发布后，到期即停止在新回复中引用，复核通过后恢复。'
                        : '关闭时，到期只降低排序，仍可被引用。',
                    )}
                  </small>
                </span>
              </label>
              {online && (
                <small className={online.due ? 'kb-late' : ''}>
                  {tr('线上版本')} · {tr('计时基准')} {knowledgeDate(online.at)} · {online.days} /{' '}
                  {online.period} {tr('天')} ·{' '}
                  {tr(online.paused ? '已暂停召回' : online.due ? '到期复核' : '周期内')}
                  {current?.verifiedAt && (
                    <>
                      {' '}
                      · {tr('上次复核')} {format(current.verifiedAt)}
                    </>
                  )}
                </small>
              )}
              {enabled && !stale && online?.due && (
                <div className="kb-verify">
                  <small>
                    {tr(
                      canVerify
                        ? online.paused
                          ? '确认内容仍适用后，恢复召回并重新开始复核周期。'
                          : '核实正文仍适用后，重新开始复核周期。'
                        : '仅无草稿和未保存改动的最新线上版本可复核。',
                    )}
                  </small>
                  <button
                    className="btn sm"
                    type="button"
                    disabled={pending || !canVerify}
                    onClick={() => void save('verify')}
                  >
                    {tr('确认内容仍有效')}
                  </button>
                </div>
              )}
              {(invalidPeriod || invalidDate) && (
                <small role="alert">
                  {tr(
                    invalidDate ? '来源日期需晚于 1970 年初且不能晚于今天' : '复核周期应为 1 至 3650 的整数',
                  )}
                </small>
              )}
            </div>
            {draft.live && <PublishedArticle entry={draft} />}
            {(saveError || stale) && (
              <p role="alert" className="kb-editor-error">
                {tr(saveError || (linked ? '知识内容已变更，请重新打开并核对最新版本。' : changed))}
              </p>
            )}
            {stale && (
              <div className="foot">
                <button className="btn" disabled={pending} onClick={close}>
                  {tr('返回')}
                </button>
              </div>
            )}
            {enabled && !stale && (
              <div className="foot">
                {current && (
                  <button
                    className="icon-btn danger"
                    title={tr('删除知识')}
                    aria-label={tr('删除知识')}
                    disabled={pending}
                    onClick={() => ask('delete')}
                  >
                    <Trash2 size={15} />
                  </button>
                )}
                {current?.publishedAt && (
                  <button className="btn" disabled={pending} onClick={() => ask('withdraw')}>
                    {tr('撤回发布')}
                  </button>
                )}
                <span className="space" />
                <button
                  className="btn"
                  disabled={
                    pending || invalidDate || invalidPeriod || !draft.title.trim() || !draft.content.trim()
                  }
                  onClick={() => void save('save')}
                >
                  {tr('保存草稿')}
                </button>
                <button
                  className="btn primary"
                  disabled={
                    pending || invalidDate || invalidPeriod || !draft.title.trim() || !draft.content.trim()
                  }
                  onClick={() => (scope === 'platform' ? ask('publish') : void save('publish'))}
                >
                  {tr('发布知识')}
                </button>
              </div>
            )}
          </div>
        </Modal>
      )}
      {confirm && !stale && (
        <Modal
          title={
            confirm === 'delete'
              ? tr('删除知识')
              : confirm === 'publish'
                ? tr('发布平台知识')
                : tr('撤回发布')
          }
          onClose={() => !pending && ask('')}
        >
          <div className="form">
            {confirm === 'delete'
              ? tr('这将同时删除草稿和已发布的内容。')
              : confirm === 'publish'
                ? tr('本次发布将向所有租户共享这篇知识，请确认内容可以公开共享。')
                : tr('后续检索将不再引用这篇知识，已有消息会保留。')}
            <div className="foot">
              <button className="btn" disabled={pending} onClick={() => ask('')}>
                {tr('取消')}
              </button>
              <button className="btn primary" disabled={pending || stale} onClick={() => void save(confirm)}>
                {tr('确认')}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </main>
  )
}
