import { ShareBar } from './ShareBar'
import { useT } from './i18n'
import { estimate, modelUsage, tokenCounts, tokenScene } from '../usage'
import {
  TokenUsage,
  dayOf,
  initialFilters,
  sceneLabels,
  useTokenReport,
  matchesModel,
  modelVariant,
  usageLabels,
} from './TokenUsage'
import { navigateHash, useVisitState } from './navigation'
import { useState } from 'react'
import {
  Building2,
  ChevronRight,
  CircleDollarSign,
  CloudUpload,
  FileClock,
  Save,
  ShieldCheck,
  Wallet,
} from 'lucide-react'
import type { State, EventRecord } from '../shared'
import { api, Empty, format, Modal, toast, tenantPrefix, type PageProps } from './ui'
import { costs, count, share, tokenLabel } from './adminData'
import { Heading, Pager, Link, ReportHeader } from './ReportControls'
import { AccountManager } from './AccountManager'

type Settings = State['settings']
const currency = (value: number) =>
  '¥' + value.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 6 })

export function Admin(props: PageProps) {
  const tr = useT()
  if (props.user?.role !== 'admin') return <Empty>{tr('仅管理员可以查看此页面。')}</Empty>
  return props.page === 'settings' ? <SettingsPage {...props} /> : <Billing {...props} />
}

function useSettingsSave(state: State) {
  const tr = useT()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function save(changes: Partial<Settings>, close?: () => void) {
    if (busy) return
    if (
      changes.retentionDays &&
      changes.retentionDays < state.settings.retentionDays &&
      !confirm(tr('缩短留存期会立即清理超期事件，无法撤销。确认保存吗？'))
    )
      return
    setBusy(true)
    setError('')
    try {
      await api('/settings', changes)
      toast('工作空间设置已更新')
      close?.()
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败')
    } finally {
      setBusy(false)
    }
  }
  return {
    busy,
    save,
    alert: error && (
      <p className="ad-error" role="alert">
        {tr(error)}
      </p>
    ),
  }
}

function Billing({ state, go, user }: PageProps) {
  const tr = useT()

  const { events, settings } = state
  const [edit, setEdit] = useState(false)
  const platform = user?.role === 'admin' && !tenantPrefix
  const [saved, setFilters] = useVisitState('usage.filters', initialFilters)
  const filters = platform || !saved.tenant ? saved : initialFilters
  const cross = !!filters.tenant
  const target = filters.model
  const [page, setPage] = useState(0)
  const calls = events.filter((e) => e.type === 'model.completed')
  const groups = state.modelUsage ?? []
  const total = estimate(groups, settings)
  const ratio = settings.budget ? total.total / settings.budget : 0
  const usage = useTokenReport(calls.at(-1)?.id, cross)
  const report = usage.report
  const from = report ? dayOf(report.today, 1 - filters.days) : ''
  const calendar = report && new Intl.DateTimeFormat('sv-SE', { timeZone: report.timeZone })
  const change = (next: typeof filters) => {
    setFilters(next)
    setPage(0)
  }
  const setTarget = (model: string) => change({ ...filters, model })
  const connections = new Map<string, string>()
  if (calls.some((e) => e.data.personalPlan === true))
    connections.set('personal-token-plan', tr('阿里云 Token Plan'))
  for (const model of state.models) if (model.kind === 'chat') connections.set(model.id, model.name)
  const localRows = cross ? [] : (report?.rows ?? [])
  const historical = (id: string) => tr('历史配置') + ' · ' + id.slice(0, 8)
  // A deleted connection's lifetime total may cover models no longer in
  // the 90-day window. Never label that budget with the last model used.
  for (const { id, model } of [...groups, ...localRows]) {
    if (!connections.has(id))
      connections.set(
        id,
        id === 'personal-token-plan' ? tr('阿里云 Token Plan') : id === model ? id : historical(id),
      )
  }
  const names = usageLabels(localRows, connections, tr('全部模型'))
  const windowCounts = new Map<string, number>()
  for (const row of localRows) windowCounts.set(row.id, (windowCounts.get(row.id) ?? 0) + row.count)
  if (!cross && target && !names.has(target)) {
    // A saved model filter may have aged out while visiting a different page.
    let label = historical(target)
    if (target.startsWith('[')) {
      try {
        const variant = JSON.parse(target)
        if (Array.isArray(variant) && variant.length === 2 && variant.every((v) => typeof v === 'string'))
          label = (connections.get(variant[0]) || historical(variant[0])) + ' · ' + variant[1]
      } catch {
        // Older filters can be plain model names.
      }
    }
    names.set(target, label)
  }
  const callName = (e: EventRecord) => {
    const row = modelUsage(e)
    return names.get(modelVariant(row)) || names.get(row.id) || row.model
  }
  const relevant = cross
    ? []
    : calls
        .filter((e) => {
          if (
            (target && !matchesModel(modelUsage(e), target)) ||
            (filters.scene && tokenScene(e) !== filters.scene)
          )
            return false
          if (!calendar || !report) return false
          const date = calendar.format(e.time)
          return date >= from && date <= report.today
        })
        .reverse()
  const current = Math.min(page, Math.max(0, Math.ceil(relevant.length / 8) - 1))
  return (
    <div className="page ad">
      <ReportHeader
        title={tr('用量与成本')}
        summary={tr(
          cross
            ? '按租户、功能和模型汇总 Token 用量。'
            : '按日查看 Token 用量，按当前单价估算工作空间累计成本。',
        )}
      >
        {!cross && (
          <button className="btn primary" onClick={() => setEdit(true)}>
            <Wallet size={16} />
            {tr('设置单价与预算')}
          </button>
        )}
      </ReportHeader>
      <div className="ad-stack">
        <TokenUsage
          key={cross ? 'cross' : 'local'}
          platform={platform}
          {...usage}
          names={names}
          filters={filters}
          change={change}
        />
        {!cross && (
          <div className="ad-grid">
            <section className="panel ad-block">
              <Heading
                title={target ? names.get(target) + tr(' · 调用明细') : tr('调用明细')}
                aside={
                  target && (
                    <button
                      className="ad-link"
                      onClick={() => {
                        setTarget('')
                        setPage(0)
                      }}
                    >
                      {tr('全部模型')}
                    </button>
                  )
                }
              />
              <small>{tr('受上方筛选条件限制，仅显示最近 3,000 条事件内的记录。')}</small>
              <div className="ad-records">
                {relevant.slice(current * 8, current * 8 + 8).map((e) => {
                  const c = costs([e], settings)
                  const usage = tokenCounts(e)
                  const isPersonal = e.data.personalPlan === true
                  const reported = (key: 'input' | 'output') =>
                    usage[key] !== null && !usage.estimated?.includes(key)
                  const priced = reported('input') || reported('output')
                  const detail = (key: 'input' | 'output') =>
                    usage[key] === null
                      ? '—'
                      : (usage.estimated?.includes(key) ? '≈ ' : '') + count(usage[key])
                  const status = isPersonal
                    ? '个人配对 · 预算外'
                    : usage.estimated?.length
                      ? priced || !usage.estimated.includes('total')
                        ? '混合估算'
                        : '全量估算'
                      : usage.input === null && usage.output === null && usage.total === null
                        ? '未上报'
                        : usage.input === null || usage.output === null
                          ? '部分上报'
                          : ''
                  const label = tr(sceneLabels[tokenScene(e)])
                  const s = state.sessions.find((s) => s.id === e.sessionId)
                  return (
                    <button
                      className="ad-call"
                      key={e.id}
                      disabled={!s}
                      onClick={() =>
                        s &&
                        navigateHash(
                          'trace/' + encodeURIComponent(s.id) + '?view=apm&node=' + encodeURIComponent(e.id),
                        )
                      }
                    >
                      <span>
                        <b>{callName(e)}</b>
                        <small>
                          {s?.demo && tr('示例 · ')}
                          {s?.name ? s.name + ' · ' : ''}
                          {label} · {format(e.time)}
                        </small>
                      </span>
                      <span>
                        {tr('输入')} {detail('input')}
                        <small>
                          {tr('输出')} {detail('output')}
                        </small>
                      </span>
                      <span>
                        <b>{tokenLabel([e])} Token</b>
                        {!isPersonal && priced && <small>{currency(c.total)}</small>}
                        {status && <small className="tu-partial">{tr(status)}</small>}
                      </span>
                      {s && <ChevronRight size={15} />}
                    </button>
                  )
                })}
              </div>
              {!!report && !relevant.length && <Empty>{tr('当前事件窗口内没有调用明细')}</Empty>}
              <Pager page={current} onPage={setPage} pages={Math.ceil(relevant.length / 8)} />
            </section>
            <section className="panel ad-block tu-budget">
              <Heading
                title={tr('累计成本与预算')}
                aside={<Link onClick={() => go('models')}>{tr('模型接入')}</Link>}
              />
              <div className="ad-bill-stats tu-cost">
                {[
                  [
                    tr('预估成本'),
                    total.count && !total.input && !total.output ? '—' : currency(total.total),
                  ],
                  [tr('成功调用数'), count(total.count)],
                ].map(([k, v]) => (
                  <span key={k}>
                    <small>{k}</small>
                    <strong>{v}</strong>
                  </span>
                ))}
              </div>
              <div className="ad-between">
                <b>{settings.budget ? tr('预算 ') + currency(settings.budget) : tr('未设置预算限制')}</b>
                <span className={ratio >= 1 ? 'ad-error' : 'ad-hint'}>
                  {settings.budget
                    ? (ratio >= 1 ? tr('已达到预算 · ') : '') + share(total.total, settings.budget)
                    : tr('按每百万 Token 计价')}
                </span>
              </div>
              {settings.budget > 0 && (
                <ShareBar className={'ad-budget' + (ratio >= 1 ? ' exceeded' : '')} value={ratio} />
              )}
              <p className="ad-hint ad-pricing">
                {tr('输入')} {currency(settings.inputPrice)} {tr('/ 百万 · 输出')}{' '}
                {currency(settings.outputPrice)}{' '}
                {tr('/ 百万。仅按已上报的输入与输出计费，未拆分或缺失的用量不参与估算。')}{' '}
                {tr('累计成本不随筛选变化，不含语音、外部业务接口和电话费用。实际费用以供应商账单为准。')}
              </p>
              <div className="tu-models">
                <h2>{tr('按模型配置查看')}</h2>
              </div>
              <div className="ad-quality">
                {groups.map((row) => {
                  const key = row.id
                  const label = windowCounts.get(key) === row.count ? names.get(key) : connections.get(key)
                  return (
                    <button
                      key={key}
                      aria-pressed={key === target}
                      onClick={() => {
                        setTarget(key === target ? '' : key)
                        setPage(0)
                      }}
                    >
                      <span>
                        {label === '未记录' ? tr('未记录') : label}
                        <small>
                          {row.count === 1 ? (
                            tr('1 次调用')
                          ) : (
                            <>
                              {row.count} {tr('次调用')}
                            </>
                          )}
                        </small>
                      </span>
                      <strong>
                        {row.count && !row.input && !row.output
                          ? '—'
                          : currency(estimate([row], settings).total)}
                      </strong>
                    </button>
                  )
                })}
              </div>
              {!groups.length && (
                <p className="ad-hint">{tr('配置模型并发起会话后，这里会显示各模型的成本。')}</p>
              )}
            </section>
          </div>
        )}
      </div>
      {!cross && edit && <BudgetForm state={state} onClose={() => setEdit(false)} />}
    </div>
  )
}

function BudgetForm({ state, onClose }: { state: State; onClose: () => void }) {
  const tr = useT()

  const { budget, inputPrice, outputPrice } = state.settings
  const [draft, setDraft] = useState({
    budget: String(budget),
    inputPrice: String(inputPrice),
    outputPrice: String(outputPrice),
  })
  const values = {
    budget: Number(draft.budget),
    inputPrice: Number(draft.inputPrice),
    outputPrice: Number(draft.outputPrice),
  }
  const complete = Object.values(draft).every((field) => field !== '')
  const { save, busy, alert } = useSettingsSave(state)
  return (
    <Modal title={tr('单价与预算')} width={455} onClose={onClose}>
      <form
        className="ad ad-stack"
        onSubmit={(e) => {
          e.preventDefault()
          if (complete) save(values, onClose)
        }}
      >
        {(
          [
            ['inputPrice', tr('输入单价（元 / 百万 Token）')],
            ['outputPrice', tr('输出单价（元 / 百万 Token）')],
            ['budget', tr('工作空间预算（元）')],
          ] as const
        ).map(([key, label]) => (
          <label key={key} className="field">
            {tr(label)}
            <input
              required
              type="number"
              min={0}
              step="any"
              value={draft[key]}
              onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
            />
          </label>
        ))}
        <p className="ad-hint">
          {tr(
            '所有对话模型共用单价。预算设为 0\n          表示不限。达到预算后将拦截新的对话模型调用，已开始的调用仍可能产生费用。调价会按新单价重新计算累计成本。',
          )}
        </p>
        <p>
          {tr('按新单价估算当前成本')}{' '}
          <b>{complete ? currency(estimate(state.modelUsage || [], values).total) : '—'}</b>
        </p>
        {alert}
        <div className="ad-bottom">
          <button type="button" className="btn" onClick={onClose}>
            {tr('取消')}
          </button>
          <button className="btn primary" aria-busy={busy} disabled={busy || !complete}>
            <Save size={15} />
            {tr('保存设置')}
          </button>
        </div>
      </form>
    </Modal>
  )
}

function WorkspaceForm({ state }: Pick<PageProps, 'state'>) {
  const tr = useT()
  const { workspace, operator, retentionDays } = state.settings
  const [draft, setDraft] = useVisitState<
    Partial<Record<'workspace' | 'operator' | 'retentionDays', string>>
  >('settings.draft', {})
  const { save, busy, alert } = useSettingsSave(state)
  function update(key: 'workspace' | 'operator' | 'retentionDays', value: string) {
    setDraft((previous) => {
      const next = { ...previous, [key]: value }
      if (value === String(state.settings[key])) delete next[key]
      return next
    })
  }
  const values = { workspace, operator, retentionDays, ...draft }
  const days = Number(values.retentionDays)
  // A visit can outlive a concurrent change to an unrelated setting.
  const changes = {
    ...(values.workspace !== workspace && { workspace: values.workspace }),
    ...(values.operator !== operator && { operator: values.operator }),
    ...(days !== retentionDays && { retentionDays: days }),
  }
  const edited = Object.keys(changes).length > 0
  return (
    <form
      className="panel ad-block ad-stack"
      onSubmit={(e) => {
        e.preventDefault()
        save(changes, () => setDraft({}))
      }}
    >
      <h2>
        <Building2 size={17} />
        {tr('工作空间')}
      </h2>
      <label className="field">
        {tr('工作空间名称')}
        <input
          disabled={busy}
          required
          maxLength={100}
          value={values.workspace}
          onChange={(e) => update('workspace', e.target.value)}
        />
      </label>
      <label className="field">
        {tr('操作员名称')}
        <input
          disabled={busy}
          required
          maxLength={100}
          value={values.operator}
          onChange={(e) => update('operator', e.target.value)}
        />
      </label>
      <label className="field">
        {tr('事件留存天数')}
        <input
          disabled={busy}
          type="number"
          min={1}
          max={3650}
          required
          value={values.retentionDays}
          onChange={(e) => update('retentionDays', e.target.value)}
        />
      </label>
      <p className="ad-hint">
        {tr('启动服务或保存设置时清理超期事件，包含运行追踪和配置审计。会话、消息与任务记录单独保留。')}
      </p>
      {alert}
      <div className="ad-bottom">
        <button className="btn" type="button" disabled={busy || !edited} onClick={() => setDraft({})}>
          {tr('重置')}
        </button>
        <button
          className="btn primary"
          aria-busy={busy}
          disabled={
            !edited ||
            busy ||
            !values.workspace.trim() ||
            !values.operator.trim() ||
            !Number.isInteger(days) ||
            days < 1 ||
            days > 3650
          }
        >
          <Save size={15} />
          {tr('保存设置')}
        </button>
      </div>
    </form>
  )
}

function AuditPanel({
  state,
  go,
  dedicated = false,
}: Pick<PageProps, 'state' | 'go'> & { dedicated?: boolean }) {
  const tr = useT()
  const [query, search] = useVisitState('settings.audit.search', '')
  const [page, setPage] = useVisitState(dedicated ? 'settings.audit.page' : 'settings.summary.page', 0)
  const needle = dedicated ? query.trim().toLowerCase() : ''
  const events = state.events
    .filter(
      (e) =>
        (e.type.startsWith('config.') || !e.sessionId) &&
        (!needle ||
          [e.type, e.data.operator || tr('系统'), e.data.key, e.id].some((value) =>
            String(value ?? '')
              .toLowerCase()
              .includes(needle),
          )),
    )
    .reverse()
  const size = dedicated ? 15 : 8
  const pages = Math.ceil(events.length / size)
  const current = Math.min(page, Math.max(0, pages - 1))
  return (
    <section className="panel ad-block">
      <Heading
        title={dedicated ? tr('审计记录') : tr('操作审计')}
        aside={<Link onClick={() => go('trace', 'workspace')}>{tr('工作区追踪')}</Link>}
      />
      {dedicated && (
        <div className="ad-audit-tools">
          <input
            type="search"
            aria-label={tr('搜索事件、操作员或编号')}
            placeholder={tr('搜索事件、操作员或编号')}
            value={query}
            onChange={(e) => {
              search(e.target.value)
              setPage(0)
            }}
          />
          <span className="muted" role="status">
            {tr('匹配记录')} · {events.length}
          </span>
        </div>
      )}
      <div className="ad-records">
        {events.slice(current * size, current * size + size).map((e) => (
          <button className="ad-audit" key={e.id} onClick={() => go('trace', e.id)}>
            <FileClock size={16} />
            <span>
              <code>{e.type}</code>
              <small>
                {String(e.data.operator || tr('系统'))}
                {e.data.key ? ' · ' + String(e.data.key) : ''}
              </small>
            </span>
            <time>{format(e.time)}</time>
          </button>
        ))}
      </div>
      {!events.length && <Empty>{tr(needle ? '没有匹配的审计记录' : '尚无工作空间操作记录')}</Empty>}
      <Pager page={current} onPage={setPage} pages={pages} />
    </section>
  )
}

function SettingsPage({ state, go, user, sub }: PageProps) {
  const tr = useT()
  const section = sub === 'accounts' || sub === 'workspace' || sub === 'audit' ? sub : 'overview'
  const [title, summary] = {
    overview: ['系统设置', '管理本机工作空间、运行配置与事件留存。'],
    accounts: ['账户与角色', '管理登录账户，调整角色和访问权限。'],
    workspace: ['工作空间配置', '设置工作空间名称、操作员名称和事件留存期。'],
    audit: ['操作审计', '查看配置变更和工作空间事件。选择记录可查看对应的链路详情。'],
  }[section]
  return (
    <div className={'page ad ad-settings-' + section}>
      <ReportHeader title={tr(title)} summary={tr(summary)}>
        {section !== 'overview' && <Link onClick={() => go('settings')}>{tr('返回设置总览')}</Link>}
      </ReportHeader>
      <div className="ad-stack">
        {(section === 'overview' || section === 'accounts') && user?.role === 'admin' && (
          <AccountManager userId={user.id} />
        )}
        {section === 'audit' && <AuditPanel state={state} go={go} dedicated />}
        {(section === 'overview' || section === 'workspace') && (
          <div className="ad-grid">
            <div className="ad-stack">
              <WorkspaceForm state={state} />
              {section === 'overview' && <AuditPanel state={state} go={go} />}
            </div>
            <aside className="ad-stack">
              <section className="panel ad-block">
                <h2>
                  <ShieldCheck size={18} />
                  {tr('本地运行环境')}
                </h2>
                <p className="ad-hint ad-pricing">
                  {tr('当前登录账户为')} {user?.name}
                  {tr('，角色为管理员。服务仅监听本机，凭证由服务端加密保存。')}
                </p>
                <div className="ad-quality">
                  <button onClick={() => go('models')}>
                    {tr('已配置模型')}
                    <strong>{state.models.length}</strong>
                  </button>
                  <button onClick={() => go('capabilities')}>
                    {tr('已注册能力')}
                    <strong>{state.capabilities.length}</strong>
                  </button>
                </div>
              </section>
              <section className="panel ad-block">
                <h2>{tr('其他配置')}</h2>
                <div className="ad-nav">
                  <button onClick={() => go('deployment')}>
                    <CloudUpload size={17} />
                    {tr('版本发布')}
                    <ChevronRight size={15} />
                  </button>
                  <button onClick={() => go('billing')}>
                    <CircleDollarSign size={17} />
                    {tr('用量与成本')}
                    <ChevronRight size={15} />
                  </button>
                  <button onClick={() => go('policies')}>
                    <ShieldCheck size={17} />
                    {tr('运行策略')}
                    <ChevronRight size={15} />
                  </button>
                </div>
              </section>
            </aside>
          </div>
        )}
      </div>
    </div>
  )
}
