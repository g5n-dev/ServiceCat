import { ButtonGroup } from './ButtonGroup'
import { useT } from './i18n'
import { useEffect, useState, type FormEvent } from 'react'
import {
  ArrowUpRight,
  Building2,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Copy,
  Eye,
  EyeOff,
  LoaderCircle,
  LockKeyhole,
  Pencil,
  Plus,
  Power,
  RefreshCw,
  Search,
  ShieldCheck,
  Users,
} from 'lucide-react'
import { api, Modal, tenantPrefix, toast, type PageProps } from './ui'
import './tenants.css'

interface Tenant {
  slug: string
  name: string
  enabled: boolean
  nameSyncPending?: boolean
  closeFailed?: boolean
  createdAt: number
  users: number
  sessions: number
}
type Action = { kind: 'create' } | { kind: 'rename' | 'toggle'; tenant: Tenant }
type Filter = 'all' | 'enabled' | 'disabled'
const validSlug = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/
const pageSize = 12
const date = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' })
const numbers = new Intl.NumberFormat('zh-CN')

function path(slug: string, type: 'studio' | 'chat') {
  return (slug === 'default' ? '' : '/t/' + slug) + '/' + type
}

function TenantEditor({
  action,
  existing,
  onClose,
  onSave,
}: {
  action: Action
  existing: Tenant[]
  onClose: () => void
  onSave: (tenant: Tenant) => void
}) {
  const tr = useT()

  const tenant = action.kind === 'create' ? undefined : action.tenant
  const [name, setName] = useState(tenant?.name ?? '')
  const [slug, setSlug] = useState(tenant?.slug ?? '')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [reveal, setReveal] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const title =
    action.kind === 'create'
      ? '新建租户'
      : action.kind === 'rename'
        ? '重命名租户'
        : tenant?.enabled
          ? '停用租户'
          : '启用租户'
  const slugError =
    slug === 'default'
      ? 'default 是系统保留标识'
      : !validSlug.test(slug)
        ? '请输入 3 至 32 位小写字母、数字或连字符，以字母开头且不能以连字符结尾。'
        : existing.some((row) => row.slug === slug)
          ? '该租户标识已被使用'
          : ''

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy) return
    if (action.kind !== 'toggle' && !name.trim()) return setError('请填写租户名称')
    if (!tenant) {
      if (slugError) return setError(slugError)
      if (password.length < 8 || password.length > 128) return setError('管理员密码长度应为 8 至 128 位')
      if (password !== confirm) return setError('两次输入的密码不一致')
    }
    setError('')
    setBusy(true)
    try {
      const row = tenant
        ? await api<Tenant>(
            '/tenants/' + slug,
            action.kind === 'rename' ? { name: name.trim() } : { enabled: !tenant.enabled },
            'PATCH',
          )
        : await api<Tenant>('/tenants', { name: name.trim(), slug, password })
      onSave(row)
      if (row.closeFailed) return toast('租户已停用，关闭工作区时保存失败。请核对最后一次操作。', 'warning')
      if (row.nameSyncPending) return toast('平台已保存，工作空间名称待同步。可重新保存名称以重试', 'warning')
      toast(
        action.kind === 'create'
          ? '租户已创建'
          : action.kind === 'rename'
            ? '租户名称已更新'
            : row.enabled
              ? '租户已启用'
              : '租户已停用',
      )
    } catch (e) {
      setError(e instanceof Error ? e.message : '操作未完成，请重试')
      setBusy(false)
    }
  }
  return (
    <Modal
      title={tr(title)}
      width={action.kind === 'toggle' ? 420 : 508}
      onClose={() => {
        if (!busy) onClose()
      }}
    >
      <form className="form tn-form" onSubmit={submit} onChange={() => setError('')} noValidate>
        {action.kind === 'toggle' ? (
          <div className="tn-confirm">
            <p>
              {tr(tenant?.enabled ? '确认停用「' : '确认启用「')}
              {tenant?.name}
              {tr('」？')}
            </p>
            <small>
              {tenant?.enabled
                ? tr('停用后，员工和客户将暂时无法访问此租户。')
                : tr('启用后，员工和客户可重新访问此租户。')}
            </small>
          </div>
        ) : (
          <>
            <label className="field">
              {tr('租户名称')}
              <input
                data-initial-focus
                required
                disabled={busy}
                maxLength={64}
                placeholder={tr('企业或团队名称')}
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            {tenant ? (
              <div className="tn-fixed">
                <LockKeyhole size={14} />
                {tr('租户标识保持不变')} <code>{slug}</code>
              </div>
            ) : (
              <>
                <div className="field">
                  <label htmlFor="tn-slug">{tr('租户标识')}</label>
                  <input
                    id="tn-slug"
                    required
                    className="mono"
                    maxLength={32}
                    autoCapitalize="none"
                    spellCheck={false}
                    value={slug}
                    onChange={(event) => setSlug(event.target.value.trim())}
                    disabled={busy}
                    aria-describedby="tn-slug-hint"
                    placeholder={tr('例如 cloud-store')}
                  />
                  <small id="tn-slug-hint" className={slug && slugError ? 'danger' : ''}>
                    {slug && slugError ? tr(slugError) : tr('仅支持小写字母、数字和连字符，创建后无法更改。')}
                  </small>
                </div>
                <div className="tn-preview">
                  <span>
                    {tr('工作台')} <code>{path(slugError ? '…' : slug, 'studio')}</code>
                  </span>
                  <span>
                    {tr('客户入口')} <code>{path(slugError ? '…' : slug, 'chat')}</code>
                  </span>
                </div>
                <div className="tn-credentials">
                  <div className="tn-admin">
                    <ShieldCheck size={16} />
                    {tr('管理员账户')} <code>admin</code>
                  </div>
                  <label className="field" htmlFor="tn-pwd">
                    {tr('初始密码')}
                  </label>
                  <div className="tn-password">
                    <input
                      id="tn-pwd"
                      type={reveal ? 'text' : 'password'}
                      required
                      autoComplete="new-password"
                      maxLength={128}
                      placeholder={tr('8 至 128 位')}
                      disabled={busy}
                      value={password}
                      onChange={(event) => setPassword(event.target.value)}
                    />
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={reveal ? tr('隐藏密码') : tr('显示密码')}
                      onClick={() => setReveal(!reveal)}
                    >
                      {reveal ? <EyeOff size={16} /> : <Eye size={16} />}
                    </button>
                  </div>
                  <label className="field" htmlFor="tn-confirm">
                    {tr('确认密码')}
                  </label>
                  <input
                    id="tn-confirm"
                    type="password"
                    required
                    autoComplete="new-password"
                    maxLength={128}
                    placeholder={tr('再次输入初始密码')}
                    disabled={busy}
                    value={confirm}
                    onChange={(event) => setConfirm(event.target.value)}
                  />
                  <small>{tr('创建后无法查看初始密码，请妥善保存。')}</small>
                </div>
              </>
            )}
          </>
        )}
        {error && (
          <div className="tn-error" role="alert">
            <CircleAlert size={15} />
            {tr(error)}
          </div>
        )}
        <div className="foot">
          <button type="button" className="btn" disabled={busy} onClick={onClose}>
            {tr('取消')}
          </button>
          <button
            type="submit"
            className={'btn ' + (action.kind === 'toggle' && tenant?.enabled ? 'danger' : 'primary')}
            disabled={
              busy || (action.kind === 'rename' && name.trim() === tenant?.name && !tenant.nameSyncPending)
            }
          >
            {busy && <LoaderCircle className="spin" size={15} />}
            {action.kind === 'create'
              ? tr('创建租户')
              : action.kind === 'rename'
                ? tr('保存名称')
                : tr('确认' + title)}
          </button>
        </div>
      </form>
    </Modal>
  )
}

function TenantLinks({ tenant, onFallback }: { tenant: Tenant; onFallback: (url: string) => void }) {
  const tr = useT()

  async function copy(link: string, name: string) {
    const url = location.origin + link
    try {
      await navigator.clipboard.writeText(url)
      toast(name + tr('链接已复制'))
    } catch {
      onFallback(url)
    }
  }
  return (
    <div className="tn-links">
      {(['studio', 'chat'] as const).map((type) => {
        const name = type === 'studio' ? tr('工作台') : tr('客户入口')
        const href = path(tenant.slug, type)
        return (
          <div key={type}>
            {tenant.enabled ? (
              <a href={href} target="_blank" rel="noopener noreferrer" title={href}>
                {name}
                <ArrowUpRight size={13} />
              </a>
            ) : (
              <span>{name}</span>
            )}
            <button
              type="button"
              aria-label={tr('复制') + name + tr('链接')}
              title={tr('复制 ') + href}
              onClick={() => copy(href, name)}
            >
              <Copy size={13} />
            </button>
          </div>
        )
      })}
    </div>
  )
}

export function Tenants({ user }: PageProps) {
  const tr = useT()

  const [tenants, setTenants] = useState<Tenant[]>([])
  const [action, setAction] = useState<Action>()
  const [link, setLink] = useState('')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const [index, setIndex] = useState(0)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [revision, setRevision] = useState(0)
  const allowed = user?.role === 'admin' && !tenantPrefix
  useEffect(() => {
    if (!allowed) return
    let alive = true
    setLoading(true)
    setError('')
    api<Tenant[]>('/tenants')
      .then((rows) => {
        if (alive) setTenants(rows)
      })
      .catch((e) => {
        if (alive) setError(e instanceof Error ? e.message : '租户列表加载失败')
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [revision, allowed])
  if (!allowed) return <div className="splash">{tr('仅默认租户的管理员可以访问此页面')}</div>

  const enabled = tenants.filter((row) => row.enabled).length
  const filters: [Filter, string, number][] = [
    ['all', '全部', tenants.length],
    ['enabled', '已启用', enabled],
    ['disabled', '已停用', tenants.length - enabled],
  ]
  const search = query.trim().toLowerCase()
  const rows = tenants
    .filter(
      (row) =>
        (filter === 'all' || row.enabled === (filter === 'enabled')) &&
        (row.name.toLowerCase().includes(search) || row.slug.includes(search)),
    )
    .sort((a, b) => Number(b.slug === 'default') - Number(a.slug === 'default') || b.createdAt - a.createdAt)
  const last = Math.max(0, Math.ceil(rows.length / pageSize) - 1)
  const page = Math.min(index, last)
  const visible = rows.slice(page * pageSize, (page + 1) * pageSize)
  function reset() {
    setIndex(0)
    setQuery('')
    setFilter('all')
  }
  function saved(row: Tenant) {
    setTenants((old) => [...old.filter((t) => t.slug !== row.slug), row])
    if (action?.kind === 'create') reset()
    else if (filter !== 'all' && row.enabled !== (filter === 'enabled')) setFilter('all')
    else if (search && !row.name.toLowerCase().includes(search) && !row.slug.includes(search)) setQuery('')
    setAction(undefined)
  }
  return (
    <div className="page tn-page">
      <div className="page-head">
        <div>
          <h1>{tr('租户管理')}</h1>
          <p>{tr('为各个企业管理独立的工作台、员工账户和客户入口。')}</p>
        </div>
        <button className="btn primary" disabled={loading} onClick={() => setAction({ kind: 'create' })}>
          <Plus size={16} />
          {tr('新建租户')}
        </button>
      </div>
      <div className="tn-tools">
        <ButtonGroup variant="chip" className="tn-tabs" aria-label={tr('租户状态')}>
          {filters.map(([key, label, count]) => (
            <button
              key={key}
              aria-pressed={filter === key}
              onClick={() => {
                setFilter(key)
                setIndex(0)
              }}
            >
              {tr(label)}
              <span>{count}</span>
            </button>
          ))}
        </ButtonGroup>
        <div className="tn-search">
          <label>
            <Search size={15} />
            <input
              type="search"
              placeholder={tr('搜索租户名称或标识')}
              aria-label={tr('搜索租户')}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value)
                setIndex(0)
              }}
            />
          </label>
          <button
            className="btn"
            disabled={loading}
            aria-label={tr('刷新租户')}
            title={tr('刷新租户')}
            onClick={() => setRevision((v) => v + 1)}
          >
            <RefreshCw size={15} className={loading ? 'spin' : ''} />
          </button>
        </div>
      </div>
      {error && (
        <div className="tn-error" role="alert">
          <CircleAlert size={15} />
          {tr(error)}
          <button className="btn sm" onClick={() => setRevision((v) => v + 1)}>
            {tr('重试')}
          </button>
        </div>
      )}
      <section className="panel tn-list" aria-label={tr('租户列表')} aria-busy={loading}>
        <div className="tn-grid tn-head" aria-hidden="true">
          <span>{tr('租户')}</span>
          <span>{tr('状态')}</span>
          <span>{tr('账户')}</span>
          <span>{tr('会话')}</span>
          <span>{tr('创建日期')}</span>
          <span>{tr('访问入口')}</span>
          <span>{tr('操作')}</span>
        </div>
        {visible.map((row) => {
          const main = row.slug === 'default'
          return (
            <article key={row.slug} aria-label={row.name} className="tn-grid tn-row" data-slug={row.slug}>
              <div className="tn-identity">
                <span className={'tn-mark' + (main ? ' main' : '')}>
                  {main ? <Building2 size={18} /> : Array.from(row.name)[0]}
                </span>
                <div>
                  <b title={row.name}>{row.name}</b>
                  <code>{row.slug}</code>
                  {row.nameSyncPending && <small>{tr('工作空间名称待同步')}</small>}
                </div>
              </div>
              <div>
                <span className={'tag' + (row.enabled ? ' green' : '')}>
                  <i />
                  {row.enabled ? tr('已启用') : tr('已停用')}
                </span>
              </div>
              <span className="tn-number">
                <small>{tr('账户')}</small>
                {numbers.format(row.users)}
              </span>
              <span className="tn-number">
                <small>{tr('会话')}</small>
                {numbers.format(row.sessions)}
              </span>
              <time className="tn-date" dateTime={new Date(row.createdAt).toISOString()}>
                <small>{tr('创建于')}</small>
                {date.format(row.createdAt)}
              </time>
              <TenantLinks tenant={row} onFallback={setLink} />
              <div className="tn-actions">
                {main ? (
                  <span className="tn-fixed">
                    <LockKeyhole size={13} />
                    {tr('默认租户')}
                  </span>
                ) : (
                  <>
                    <button disabled={loading} onClick={() => setAction({ kind: 'rename', tenant: row })}>
                      <Pencil size={13} />
                      {tr('重命名')}
                    </button>
                    <button
                      disabled={loading}
                      className={row.enabled ? 'danger' : 'tn-enable'}
                      onClick={() => setAction({ kind: 'toggle', tenant: row })}
                    >
                      <Power size={14} />
                      {row.enabled ? tr('停用') : tr('启用')}
                    </button>
                  </>
                )}
              </div>
            </article>
          )
        })}
        {!error && !visible.length && (
          <div className="tn-empty">
            {loading ? (
              <>
                <LoaderCircle className="spin" size={20} />
                {tr('正在加载租户')}
              </>
            ) : (
              <>
                <Users size={22} />
                {tr('未找到匹配的租户')}
                <button className="btn sm" onClick={reset}>
                  {tr('清除筛选')}
                </button>
              </>
            )}
          </div>
        )}
      </section>
      {last > 0 && (
        <div className="tn-pager">
          <span>
            {tr('共')} {rows.length} {tr('个租户')}
          </span>
          <button
            className="icon-btn"
            aria-label={tr('上一页')}
            disabled={page === 0}
            onClick={() => setIndex(page - 1)}
          >
            <ChevronLeft size={16} />
          </button>
          <span>
            {page + 1} / {last + 1}
          </span>
          <button
            className="icon-btn"
            aria-label={tr('下一页')}
            disabled={page === last}
            onClick={() => setIndex(page + 1)}
          >
            <ChevronRight size={16} />
          </button>
        </div>
      )}
      {action && (
        <TenantEditor
          action={action}
          existing={tenants}
          onClose={() => setAction(undefined)}
          onSave={saved}
        />
      )}
      {link && (
        <Modal title={tr('复制访问链接')} onClose={() => setLink('')}>
          <label className="field">
            {tr('浏览器未允许复制，请手动复制下方链接')}
            <input
              data-initial-focus
              readOnly
              className="mono"
              value={link}
              onFocus={(event) => event.target.select()}
            />
          </label>
        </Modal>
      )}
    </div>
  )
}
