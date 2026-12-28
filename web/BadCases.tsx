import { ButtonGroup } from './ButtonGroup'
import { ruleLabels } from './qualityLabels'
import { IntentSequence } from './IntentSequence'
import { useEffect, useRef, useState } from 'react'
import {
  ArrowRight,
  ArrowUpRight,
  CircleCheck,
  CircleDashed,
  CircleX,
  ClipboardList,
  ScanSearch,
  FlaskConical,
  History,
  ListFilter,
  MessageSquare,
  Plus,
  RefreshCw,
  Search,
  SquareArrowOutUpRight,
  X,
} from 'lucide-react'
import {
  caseCauses,
  caseOrigin,
  caseStatuses,
  matchingCase,
  type BadCase,
  type CaseFields,
  type CaseSource,
} from '../badcases'
import { useT } from './i18n'
import { useVisitState, visit } from './navigation'
import { api, format, Modal, navigateHash, type PageProps } from './ui'
import './badcases.css'

const fields = (item: CaseFields): CaseFields => ({
  cause: item.cause,
  expected: item.expected,
  status: item.status,
  owner: item.owner,
  outcome: item.outcome,
  notes: item.notes,
})
const fresh: CaseFields = { cause: 'intent', expected: '', status: 'open', owner: '', outcome: '', notes: '' }
const causes = Object.keys(caseCauses) as BadCase['cause'][]
const statuses = Object.keys(caseStatuses) as BadCase['status'][]
const defaults = { q: '', status: '', owner: '', agent: '', cause: '', metric: '' }
const evaluationId = (item: BadCase) => 'bc-' + item.id

function Result({ item }: { item: BadCase }) {
  const tr = useT()
  const ok = item.passed
  const Icon = ok === undefined ? CircleDashed : ok ? CircleCheck : CircleX
  return (
    <span className={'bc-result ' + (ok === undefined ? 'muted' : ok ? 'bc-pass' : 'danger')}>
      <Icon size={14} />
      {tr(!item.expected ? '待标注' : ok === undefined ? '未复测' : ok ? '复测通过' : '复测失败')}
    </span>
  )
}

export function BadCases(props: PageProps) {
  const tr = useT()
  const { state, go, id } = props
  const [filters, set] = useVisitState('bc.filters', defaults)
  const [limit, more] = useVisitState('bc.limit', 60)
  const [latest, update] = useState<BadCase>()
  const cases = state.badCases ?? []
  const names = new Map(state.agents.map((a) => [a.id, a.name]))
  const promoted = new Set(state.evaluations.map((e) => e.id))
  const owners = [...new Set(cases.map((c) => c.owner).filter(Boolean))]
  const metrics = [
    { key: '', label: '全部案例', icon: ClipboardList, match: () => true },
    { key: 'open', label: '未关闭', icon: CircleDashed, match: (c: BadCase) => c.status !== 'closed' },
    { key: 'unlabeled', label: '待标注', icon: ScanSearch, match: (c: BadCase) => !c.expected },
    { key: 'failed', label: '复测失败', icon: CircleX, match: (c: BadCase) => c.passed === false },
    {
      key: 'promoted',
      label: '已转正式用例',
      icon: FlaskConical,
      match: (c: BadCase) => promoted.has(evaluationId(c)),
    },
  ]
  const keyword = filters.q.trim().toLowerCase()
  const base = cases.filter(
    (c) =>
      (!filters.agent || filters.agent === c.agentId) &&
      (!filters.status || filters.status === c.status) &&
      (!filters.cause || filters.cause === c.cause) &&
      (!filters.owner || c.owner === filters.owner) &&
      (!keyword ||
        [c.text, c.expected, c.observed, c.notes, c.owner, c.outcome, c.sessionId, c.id]
          .join(' ')
          .toLowerCase()
          .includes(keyword)),
  )
  const rows = base
    .filter(metrics.find((m) => m.key === filters.metric)!.match)
    .sort((a, b) => b.updatedAt - a.updatedAt)
  function filter(change: Partial<typeof defaults>) {
    set((old) => ({ ...old, ...change }))
    more(60)
  }
  function close() {
    const previous = visit()?.previous
    if (
      previous === '#quality?tab=cases' ||
      previous?.split(/[/?]/)[0] === '#deployment' ||
      (previous?.startsWith('#quality') && /[?]tab=(metrics|policy|automation|challenges)$/.test(previous)) ||
      (previous && source && !issue)
    )
      history.back()
    else navigateHash('quality?tab=cases', true)
  }
  const item = cases.find((c) => c.id === id) || (latest?.id === id ? latest : undefined)
  const [prefix, first, second] = id?.split(':') || []
  const source: CaseSource | undefined =
    prefix === 'm' && first && second
      ? { sessionId: first, messageId: second }
      : prefix === 's' && first
        ? { sessionId: first }
        : prefix === 'e' && first
          ? { eventId: first }
          : undefined
  let issue = ''
  if (id && !item && id !== 'new') {
    try {
      if (!source) throw Error('问题案例不存在')
      caseOrigin(state, source)
    } catch (e) {
      issue = tr((e as Error).message)
    }
  }
  return (
    <div className="page bc-page">
      <header className="page-head">
        <div>
          <h1>{tr('Badcase 管理')}</h1>
          <p>{tr('收录有问题的对话，跟进处理进度并复测意图路由。')}</p>
        </div>
        <div className="bc-inline">
          <button className="btn" onClick={() => go('quality', undefined, 'policy')}>
            <FlaskConical size={15} />
            {tr('策略对比评测')}
          </button>
          <button className="btn primary" onClick={() => go('quality', 'new', 'cases')}>
            <Plus size={16} />
            {tr('新建案例')}
          </button>
        </div>
      </header>
      <section className="bc-board panel">
        <ButtonGroup variant="underline" className="bc-metrics">
          {metrics.map(({ key, label, icon: Icon, match }) => (
            <button
              key={key}
              aria-pressed={filters.metric === key}
              onClick={() => filter({ metric: filters.metric === key ? '' : key })}
            >
              <span>
                <Icon size={15} />
                {tr(label)}
              </span>
              <strong>{base.filter(match).length}</strong>
            </button>
          ))}
        </ButtonGroup>
        <div className="bc-tools">
          <label>
            <Search size={15} />
            <input
              type="search"
              aria-label={tr('搜索案例')}
              value={filters.q}
              placeholder={tr('搜索输入、意图或备注')}
              onChange={(e) => filter({ q: e.target.value })}
            />
          </label>
          <select
            aria-label={tr('筛选智能体')}
            value={filters.agent}
            onChange={(e) => filter({ agent: e.target.value })}
          >
            <option value="">{tr('全部智能体')}</option>
            {state.agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
          <select
            aria-label={tr('处理状态')}
            value={filters.status}
            onChange={(e) => filter({ status: e.target.value })}
          >
            <option value="">{tr('全部状态')}</option>
            {statuses.map((k) => (
              <option key={k} value={k}>
                {tr(caseStatuses[k])}
              </option>
            ))}
          </select>
          <select
            aria-label={tr('问题归因')}
            value={filters.cause}
            onChange={(e) => filter({ cause: e.target.value })}
          >
            <option value="">{tr('全部归因')}</option>
            {causes.map((k) => (
              <option key={k} value={k}>
                {tr(caseCauses[k])}
              </option>
            ))}
          </select>
          <select
            aria-label={tr('负责人')}
            value={filters.owner}
            onChange={(e) => filter({ owner: e.target.value })}
          >
            <option value="">{tr('全部负责人')}</option>
            {owners.map((o) => (
              <option key={o}>{o}</option>
            ))}
          </select>
          <button
            className="icon-btn"
            aria-label={tr('清除筛选')}
            title={tr('清除筛选')}
            disabled={!Object.values(filters).some(Boolean)}
            onClick={() => filter(defaults)}
          >
            <X size={16} />
          </button>
        </div>
        <div className="bc-grid bc-head">
          {['用户输入', '问题归因', '负责人', '处理状态', '复测结果', '更新时间'].map((name) => (
            <span key={name}>{tr(name)}</span>
          ))}
        </div>
        {rows.slice(0, limit).map((item) => (
          <button key={item.id} className="bc-grid bc-row" onClick={() => go('quality', item.id, 'cases')}>
            <span className="bc-text">
              <b className="ellipsis">{item.text}</b>
              <small className="ellipsis">
                {names.get(item.agentId) || item.agentId} · {item.autoReasons && tr('自动抽检') + ' · '}
                {item.expected || tr('待标注')}
              </small>
            </span>
            <span>{tr(caseCauses[item.cause])}</span>
            <span className="ellipsis">{item.owner || tr('未分配')}</span>
            <span className={'tag bc-' + item.status}>{tr(caseStatuses[item.status])}</span>
            <Result item={item} />
            <small>{format(item.updatedAt)}</small>
            <ArrowUpRight size={15} />
          </button>
        ))}
        {!rows.length && (
          <div className="bc-empty">
            <ListFilter size={24} className="empty-icon" aria-hidden="true" />
            <h3>{tr(cases.length ? '没有符合筛选条件的案例' : '还没有收录问题案例')}</h3>
            <p>{tr('可从会话或链路事件收录，也可以手动添加。')}</p>
            {cases.length ? (
              <button className="btn" onClick={() => filter(defaults)}>
                {tr('清除筛选')}
              </button>
            ) : (
              <button className="btn" onClick={() => go('sessions')}>
                <MessageSquare size={15} />
                {tr('查看会话')}
              </button>
            )}
          </div>
        )}
        {rows.length > limit && (
          <button className="bc-more" onClick={() => more(limit + 60)}>
            {tr('加载更多')}
          </button>
        )}
      </section>
      {id &&
        (issue ? (
          <Modal title={tr('无法打开案例')} onClose={close}>
            <p role="alert">{issue}</p>
            <button className="btn bc-more" onClick={close}>
              {tr('返回案例列表')}
            </button>
          </Modal>
        ) : (
          <CaseEditor
            key={id}
            {...props}
            item={item}
            source={source}
            close={close}
            created={(item) => {
              update(item)
              navigateHash('quality/' + item.id + '?tab=cases', true)
            }}
          />
        ))}
    </div>
  )
}

type EditorProps = PageProps & {
  item?: BadCase
  source?: CaseSource
  close: () => void
  created: (item: BadCase) => void
}
function CaseEditor({ state, user, go, id, item, source, created, close }: EditorProps) {
  const tr = useT()
  const initial = source ? caseOrigin(state, source) : undefined
  const [challenge] = useVisitState<Pick<CaseFields, 'cause' | 'notes'> | undefined>(
    'bc.challenge.' + id,
    undefined,
  )
  const initialFields = {
    ...fresh,
    expected: initial?.observed === 'unknown' ? '' : initial?.observed || '',
    cause: initial?.event && /^(audio|asr)\./.test(initial.event.type) ? ('voice' as const) : fresh.cause,
  }
  const [draft, set] = useVisitState('bc.draft.' + id, () => ({
    base: item,
    fields: item ? fields(item) : { ...initialFields, ...challenge },
    sessionId: initial?.session.id || '',
    messageId: initial?.message?.id || '',
    agentId: state.agents.find((a) => a.enabled)?.id || '',
    observed: 'unknown',
    text: '',
  }))
  const { base, fields: values } = draft
  const [busy, lock] = useState(false)
  const [error, problem] = useState('')
  const [linked, mark] = useState(false)
  const [saved, notice] = useState('')
  const form = useRef<HTMLFormElement>(null)
  const origin =
    !base && draft.sessionId
      ? caseOrigin(state, { ...source, sessionId: draft.sessionId, messageId: draft.messageId || undefined })
      : undefined
  const sessionId = base?.sessionId || origin?.session.id
  const session = state.sessions.find((s) => s.id === sessionId)
  const messageId = base?.messageId || origin?.message?.id
  const text = base?.text || origin?.text || draft.text
  const observed = base?.observed || origin?.observed || draft.observed
  const agentId = base?.agentId || origin?.session.agentId || draft.agentId
  const eventId = base?.eventId || source?.eventId
  const event = state.events.find((e) => e.id === eventId)
  const duplicate =
    !base && matchingCase(state.badCases || [], { sessionId, messageId, eventId, text, agentId })
  const dirty = base
    ? JSON.stringify(fields(base)) !== JSON.stringify(values)
    : !!draft.text || JSON.stringify(initialFields) !== JSON.stringify(values)
  const stale = item && base && item.updatedAt > base.updatedAt
  const formal = !!base && (linked || state.evaluations.some((e) => e.id === evaluationId(base)))
  const locked = busy || !!stale
  useEffect(() => {
    if (saved || error || stale || duplicate) {
      form.current?.querySelector('[role="alert"], [role="status"]')?.scrollIntoView({ block: 'center' })
    }
  }, [saved, error, stale, !!duplicate])
  const start = session?.messages.findIndex((m) => m.id === messageId) ?? -1
  const next =
    start >= 0
      ? session?.messages
          .slice(start + 1)
          .find((m) => m.role !== 'system' && (!m.turnId || m.turnId === messageId))
      : undefined
  const reply = next && (next.role === 'assistant' || next.role === 'operator') ? next.text : ''
  const rules = [...new Set([...state.rules.map((r) => r.type), 'unknown', draft.observed])].filter(Boolean)
  const intentOptions = rules.map((type) => (
    <option value={type} key={type}>
      {state.rules.find((r) => r.type === type)?.name || (type === 'unknown' ? tr('未识别') : type)} · {type}
    </option>
  ))
  function change(patch: Partial<typeof draft>) {
    set((current) => ({ ...current, ...patch }))
    notice('')
    problem('')
  }
  function patch(patch: Partial<CaseFields>) {
    change({ fields: { ...values, ...patch } })
  }
  function accept(next: BadCase) {
    change({ base: next, fields: fields(next) })
  }
  async function submit(action: '' | 'retest' | 'promote' = '') {
    if (locked || duplicate) return
    lock(true)
    problem('')
    notice('')
    try {
      const signal = AbortSignal.timeout(15000)
      if (!base) {
        const result = await api<BadCase>(
          '/badcases',
          {
            ...values,
            sessionId,
            messageId,
            eventId,
            agentId,
            text,
            observed,
          },
          'POST',
          signal,
        )
        created(result)
        return
      }
      const result = await api<BadCase>(
        '/badcases/' + base.id + (action ? '/' + action : ''),
        {
          updatedAt: base.updatedAt,
          ...(!action ? values : {}),
        },
        'POST',
        signal,
      )
      accept(result)
      if (action === 'promote') mark(true)
      notice(action === 'promote' ? '已转正式用例' : action === 'retest' ? '已复测当前路由' : '案例已保存')
    } catch (e) {
      problem((e as Error).message)
    } finally {
      lock(false)
    }
  }
  function dismiss() {
    if (busy) return
    if (dirty && !confirm(tr('放弃未保存的案例修改？'))) return
    close()
  }
  const title = base ? tr('案例详情') : source ? tr('收录问题案例') : tr('新建案例')
  const messageLink =
    'sessions/' +
    encodeURIComponent(sessionId || '') +
    (messageId ? '?message=' + encodeURIComponent(messageId) : '')
  return (
    <Modal title={title} onClose={dismiss} width={704}>
      <form
        ref={form}
        inert={busy}
        className="bc-editor"
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
      >
        {base && (
          <div className="bc-meta">
            <small>
              {base.createdBy} · {format(base.createdAt)}
            </small>
            <span className={'tag bc-' + base.status}>{tr(caseStatuses[base.status])}</span>
          </div>
        )}
        {!base && !source && (
          <label className="field">
            {tr('案例来源')}
            <select
              value={draft.sessionId}
              onChange={(e) => {
                const sessionId = e.target.value
                const source = sessionId ? caseOrigin(state, { sessionId }) : undefined
                change({
                  sessionId,
                  messageId: source?.message?.id || '',
                  fields: {
                    ...values,
                    expected: source?.observed === 'unknown' ? '' : source?.observed || '',
                  },
                })
              }}
            >
              <option value="">{tr('手动输入')}</option>
              {state.sessions
                .filter((s) =>
                  s.messages.some((m) => m.role === 'user' && (m.text.trim() || m.attachments?.length)),
                )
                .map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} · {s.id}
                  </option>
                ))}
            </select>
          </label>
        )}
        {origin &&
          !source?.messageId &&
          !origin.linked &&
          (origin.users.length > 1 || (origin.users.length > 0 && !!origin.event)) && (
            <label className="field">
              {tr('选择用户消息')}
              <select
                value={draft.messageId}
                onChange={(e) => {
                  const messageId = e.target.value
                  const observed = caseOrigin(state, { sessionId, messageId }).observed
                  change({
                    messageId,
                    fields: { ...values, expected: observed === 'unknown' ? '' : observed },
                  })
                }}
              >
                {origin.event && <option value="">{tr('手动输入')}</option>}
                {origin.users.map((m) => (
                  <option key={m.id} value={m.id}>
                    {format(m.createdAt)} · {m.text.slice(0, 70) || tr('仅附件')}
                  </option>
                ))}
              </select>
            </label>
          )}
        {base || origin ? (
          <section className="bc-origin">
            <div className="between">
              <b>{state.agents.find((a) => a.id === agentId)?.name || agentId}</b>
              <div className="bc-inline">
                {session && (
                  <button type="button" onClick={() => navigateHash(messageLink)}>
                    {tr('原会话')} <ArrowUpRight size={13} />
                  </button>
                )}
                {messageId && session && (
                  <button type="button" onClick={() => go('quality', messageId, 'metrics')}>
                    {tr('查看轮次')} <ArrowUpRight size={13} />
                  </button>
                )}
                {event && (
                  <button type="button" onClick={() => go('trace', event.id)}>
                    {tr('原始事件')} <ArrowUpRight size={13} />
                  </button>
                )}
              </div>
            </div>
            {(base || origin?.text) && <p>{text}</p>}
            {origin?.message?.attachments?.length && !origin.message.text && (
              <small>{tr('仅含附件，请填写用于复测的文字。')}</small>
            )}
            {reply && (
              <details>
                <summary>{tr('查看当时回复')}</summary>
                <p>{reply}</p>
              </details>
            )}
            <small>
              {tr('原始意图')} · <code>{observed}</code>
            </small>
            {base?.autoReasons && (
              <div className="bc-auto">
                <b>
                  <ScanSearch size={14} />
                  {tr('自动抽检')}
                </b>
                {base.autoReasons.map((k) => (
                  <span className="tag orange" key={k}>
                    {tr(ruleLabels[k])}
                  </span>
                ))}
                {!base.expected && (
                  <p>{tr('请核对原话并选择预期意图。保存后才能复测、转正式用例或参与策略评测。')}</p>
                )}
              </div>
            )}
          </section>
        ) : (
          <div className="bc-pair">
            <label className="field">
              {tr('接待智能体')}
              <select required value={draft.agentId} onChange={(e) => change({ agentId: e.target.value })}>
                {state.agents.map((a) => (
                  <option key={a.id} disabled={!a.enabled} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              {tr('原始意图')}
              <select value={draft.observed} onChange={(e) => change({ observed: e.target.value })}>
                {intentOptions}
              </select>
            </label>
          </div>
        )}
        {!base && !origin?.text && (
          <label className="field">
            {tr('用户输入')}
            <textarea
              required
              rows={2}
              maxLength={12000}
              placeholder={tr('输入待复现的问题，避免填写敏感信息')}
              value={draft.text}
              onChange={(e) => change({ text: e.target.value })}
            />
          </label>
        )}
        <div className="bc-pair">
          <label className="field">
            {tr('问题归因')}
            <select
              value={values.cause}
              onChange={(e) => patch({ cause: e.target.value as BadCase['cause'] })}
            >
              {causes.map((k) => (
                <option key={k} value={k}>
                  {tr(caseCauses[k])}
                </option>
              ))}
            </select>
          </label>
          <IntentSequence
            value={values.expected}
            rules={state.rules}
            change={(expected) => patch({ expected })}
          />
          <label className="field">
            {tr('处理状态')}
            <select
              value={values.status}
              onChange={(e) => patch({ status: e.target.value as BadCase['status'] })}
            >
              {statuses.map((k) => (
                <option key={k} value={k}>
                  {tr(caseStatuses[k])}
                </option>
              ))}
            </select>
          </label>
          <div className="field">
            <label htmlFor="bc-owner">{tr('负责人')}</label>
            <div className="bc-owner">
              <input
                id="bc-owner"
                maxLength={80}
                value={values.owner}
                placeholder={tr('未分配')}
                onChange={(e) => patch({ owner: e.target.value })}
              />
              {user && (
                <button type="button" onClick={() => patch({ owner: user.name })}>
                  {tr('分配给我')}
                </button>
              )}
            </div>
          </div>
        </div>
        <label className="field">
          {tr('期望结果')}
          <textarea
            rows={2}
            value={values.outcome}
            maxLength={2000}
            onChange={(e) => patch({ outcome: e.target.value })}
            placeholder={tr('说明正确的回复或应完成的业务操作')}
          />
        </label>
        <label className="field">
          {tr('处理备注')}
          <textarea
            rows={2}
            value={values.notes}
            maxLength={4000}
            onChange={(e) => patch({ notes: e.target.value })}
            placeholder={tr('记录根因、修复方法和验证结果')}
          />
        </label>
        {base && (
          <section className="bc-review">
            <div className="between">
              <Result item={base} />
              <small>{base.at && format(base.at)}</small>
            </div>
            <div className="bc-intent">
              <code>{observed}</code>
              <ArrowRight size={13} />
              <code>{base.actual || '—'}</code>
              <span>
                {tr('预期意图')} · {base.expected || tr('待标注')}
              </span>
            </div>
            <small>{tr('复测只检查当前意图路由。请另行核对回复和实际执行结果。')}</small>
            <div className="bc-links">
              <button type="button" onClick={() => go('quality', agentId, 'scripts')}>
                {tr('提示词与话术')}
                <ArrowUpRight size={13} />
              </button>
              <button type="button" onClick={() => go('quality', undefined, 'policy')}>
                {tr('策略对比评测')}
                <ArrowUpRight size={13} />
              </button>
              <button
                type="button"
                onClick={() => go(values.cause === 'knowledge' ? 'knowledge' : 'intents')}
              >
                {tr(values.cause === 'knowledge' ? '企业知识' : '意图管理')}
                <ArrowUpRight size={13} />
              </button>
            </div>
          </section>
        )}
        {base && (
          <details className="bc-audit">
            <summary>
              <History size={14} />
              {tr('处理记录')}
            </summary>
            {state.events
              .filter((e) => e.type.startsWith('config.badcase.') && e.data.key === base.id)
              .reverse()
              .slice(0, 20)
              .map((e) => (
                <p key={e.id}>
                  {format(e.time)} · {String(e.data.operator)} · {tr(e.type)} ·{' '}
                  {tr(caseStatuses[e.data.status as BadCase['status']])}
                </p>
              ))}
          </details>
        )}
        {duplicate && (
          <div className="bc-notice" role="alert">
            {tr('这条问题已收录')}
            <button
              type="button"
              onClick={() => navigateHash('quality/' + duplicate.id + '?tab=cases', true)}
            >
              {tr('打开已有案例')}
              <ArrowUpRight size={14} />
            </button>
          </div>
        )}
        {stale && (
          <div className="bc-notice" role="alert">
            {tr('该案例已更新，请载入最新版本后重试')}
            <button type="button" onClick={() => accept(item)}>
              {tr('载入最新版本')}
            </button>
          </div>
        )}
        {formal && dirty && base?.expected !== values.expected && (
          <small>{tr('保存后将同步正式用例的预期意图，并清除旧复测结果。')}</small>
        )}
        {error && !stale && !duplicate && (
          <div role="alert" className="danger">
            {tr(error)}
          </div>
        )}
        {saved && (
          <span className="bc-pass" role="status">
            {tr(saved)}
          </span>
        )}
        <footer>
          {base && (
            <button
              className="btn"
              type="button"
              disabled={locked || dirty || !base.expected}
              onClick={() => void submit('retest')}
            >
              <RefreshCw size={14} />
              {tr('复测路由')}
            </button>
          )}
          {base &&
            (formal ? (
              <button className="btn" type="button" onClick={() => go('evaluations', evaluationId(base))}>
                <SquareArrowOutUpRight size={14} />
                {tr('查看正式用例')}
              </button>
            ) : (
              <button
                type="button"
                className="btn"
                disabled={locked || dirty || !base.expected}
                onClick={() => void submit('promote')}
              >
                {tr('转为正式用例')}
              </button>
            ))}
          <span className="space" />
          <button className="btn" type="button" disabled={busy} onClick={dismiss}>
            {tr(base ? '关闭' : '取消')}
          </button>
          <button
            className="btn primary"
            disabled={locked || !!duplicate || (!!base && (!dirty || !values.expected))}
          >
            {tr(base ? '保存修改' : '确认收录')}
          </button>
        </footer>
      </form>
    </Modal>
  )
}
