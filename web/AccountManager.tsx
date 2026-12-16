import { DirectorySetup } from './DirectorySetup'
import { useT } from './i18n'
import { useEffect, useState } from 'react'
import { ArrowUpRight, Check, KeyRound, RefreshCw, ShieldCheck, UserPlus, Users } from 'lucide-react'
import { tenantPrefix, api, Modal, toast } from './ui'
import type { Role } from '../workspaceContracts'
import './account-roles.css'

const roles = {
  admin: {
    name: '管理员',
    hint: tenantPrefix
      ? '管理本企业的员工账户、模型凭证、工作空间设置和审批。'
      : '管理租户、员工账户、模型凭证、工作空间设置和审批。',
  },
  operator: { name: '运营', hint: '配置智能体、意图、模型选择、流程与策略，发布版本和查看运营数据。' },
  agent: { name: '坐席', hint: '接管客服会话，查看业务任务。' },
  customer: { name: '客户', hint: '在客户入口发起咨询，查看自己的会话。' },
} satisfies Record<Role, { name: string; hint: string }>
const lastAdminHint = '至少保留一位已启用的管理员'
export interface Account {
  directory?: boolean
  directoryRemoved?: boolean
  displayName?: string
  externalId?: string
  id: string
  name: string
  role: Role
  enabled: boolean
}
type Action = { kind: 'new' } | { kind: 'password' | 'enabled' | 'role'; account: Account }

export function AccountManager({ userId }: { userId: string }) {
  const tr = useT()

  const [accounts, setAccounts] = useState<Account[]>([])
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const [directory, openDirectory] = useState(false)
  const [action, setAction] = useState<Action>()
  const [query, setQuery] = useState('')
  const [refresh, setRefresh] = useState(0)
  useEffect(() => {
    let mounted = true
    setBusy(true)
    setError('')
    api<Account[]>('/auth/users')
      .then((list) => {
        if (mounted) setAccounts(list)
      })
      .catch((err) => {
        if (mounted) setError(err instanceof Error ? err.message : '无法读取账户')
      })
      .finally(() => {
        if (mounted) setBusy(false)
      })
    return () => {
      mounted = false
    }
  }, [refresh])
  const list = accounts.filter((a) =>
    [a.name, a.displayName, a.externalId, a.directory ? 'SCIM' : '', tr(roles[a.role].name)]
      .join(' ')
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  )
  const soleAdmin = accounts.filter((a) => a.role === 'admin' && a.enabled).length === 1
  return (
    <section className="panel ad-block account-manager">
      <div className="ad-between">
        <h2>
          <Users size={18} />
          {tr('账户管理')}
        </h2>
        <div className="ad-bottom">
          <button
            className="icon-btn"
            disabled={busy}
            aria-label={tr('刷新账户')}
            title={tr('刷新账户')}
            onClick={() => setRefresh((n) => n + 1)}
          >
            <RefreshCw size={15} />
          </button>
          <button className="btn sm" disabled={busy} onClick={() => openDirectory(true)}>
            {tr('企业目录接入')}
          </button>
          <button className="btn primary sm" disabled={busy} onClick={() => setAction({ kind: 'new' })}>
            <UserPlus size={15} />
            {tr('新建账户')}
          </button>
        </div>
      </div>
      <div className="ad-roles">
        {Object.entries(roles).map(([key, item]) => (
          <div key={key}>
            <b>{tr(item.name)}</b>
            <p>{tr(item.hint)}</p>
          </div>
        ))}
      </div>
      <div className="ad-between ad-account-tools">
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={tr('搜索账户或角色')}
          aria-label={tr('搜索账户或角色')}
        />
        <div className="ad-bottom">
          <a className="ad-link" href={tenantPrefix + '/studio'} target="_blank" rel="noreferrer">
            {tr('员工入口')}
            <ArrowUpRight size={14} />
          </a>
          <a className="ad-link" href={tenantPrefix + '/chat'} target="_blank" rel="noreferrer">
            {tr('客户入口')}
            <ArrowUpRight size={14} />
          </a>
        </div>
      </div>
      {error && (
        <p className="ad-error" role="alert">
          {tr(error)}
        </p>
      )}
      <div className="ad-accounts">
        {list.map((account) => {
          const protectedAdmin = soleAdmin && account.role === 'admin' && account.enabled
          return (
            <div className="ad-account" key={account.id}>
              <span className="ad-account-name">
                <b>{account.name}</b>
                {account.directory && (
                  <small>SCIM{account.displayName ? ' · ' + account.displayName : ''}</small>
                )}
                {account.id === userId && <small>{tr('当前登录')}</small>}
              </span>
              <span>{tr(roles[account.role].name)}</span>
              <span>
                <span className={'tag' + (account.enabled ? ' green' : '')}>
                  {account.enabled ? tr('已启用') : tr('已停用')}
                </span>
              </span>
              <div className="ad-bottom">
                {!account.directory && account.role !== 'customer' && (
                  <button
                    className="btn sm"
                    disabled={busy || protectedAdmin}
                    title={protectedAdmin ? tr(lastAdminHint) : undefined}
                    onClick={() => setAction({ kind: 'role', account })}
                  >
                    <ShieldCheck size={14} />
                    {tr('调整角色')}
                  </button>
                )}
                {!account.directoryRemoved && (
                  <button
                    className="btn sm"
                    disabled={busy}
                    onClick={() => setAction({ kind: 'password', account })}
                  >
                    <KeyRound size={13} />
                    {tr('修改密码')}
                  </button>
                )}
                {account.directory ? (
                  <small>{tr(account.directoryRemoved ? '已从企业目录移除' : '企业目录管理')}</small>
                ) : (
                  <button
                    disabled={busy || protectedAdmin}
                    title={protectedAdmin ? tr(lastAdminHint) : undefined}
                    className={'btn sm' + (account.enabled ? ' danger' : '')}
                    onClick={() => setAction({ kind: 'enabled', account })}
                  >
                    {account.enabled ? tr('停用') : tr('启用')}
                  </button>
                )}
              </div>
              {protectedAdmin && (
                <small className="account-protection">
                  {tr(lastAdminHint)}
                  {tr('，暂不能停用或调整此账户的角色。')}
                </small>
              )}
            </div>
          )
        })}
        {!list.length && !error && (
          <div className="empty">{busy ? tr('正在读取账户') : tr('没有符合条件的账户')}</div>
        )}
      </div>
      {directory && (
        <DirectorySetup
          close={() => {
            openDirectory(false)
            setRefresh((n) => n + 1)
          }}
        />
      )}
      {action && (
        <AccountDialog
          action={action}
          self={action.kind !== 'new' && action.account.id === userId}
          onClose={() => setAction(undefined)}
          onSaved={() => {
            if (action.kind !== 'new' && action.account.id === userId) window.location.reload()
            else {
              setAction(undefined)
              setQuery('')
              setRefresh((n) => n + 1)
            }
          }}
        />
      )}
    </section>
  )
}

function AccountDialog({
  action,
  self,
  onClose,
  onSaved,
}: {
  action: Action
  self: boolean
  onClose: () => void
  onSaved: () => void
}) {
  const tr = useT()

  const [name, setName] = useState('')
  const [role, setRole] = useState<Role>(action.kind === 'role' ? action.account.role : 'customer')
  const needsPassword = action.kind === 'new' || action.kind === 'password'
  const [password, setPassword] = useState('')
  const [repeat, setRepeat] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const title =
    action.kind === 'new'
      ? '新建账户'
      : action.kind === 'password'
        ? '修改密码'
        : action.kind === 'role'
          ? '调整角色'
          : action.account.enabled
            ? '停用账户'
            : '启用账户'
  async function save() {
    if (busy || (action.kind === 'role' && role === action.account.role)) return
    setBusy(true)
    setError('')
    try {
      if (needsPassword && password !== repeat) throw Error('两次输入的密码不一致')
      if (action.kind === 'new') await api('/auth/users', { name: name.trim(), password, role })
      else
        await api(
          '/auth/users/' + encodeURIComponent(action.account.id),
          action.kind === 'password'
            ? { password }
            : action.kind === 'role'
              ? { role }
              : { enabled: !action.account.enabled },
          'PUT',
        )
      toast(
        action.kind === 'new'
          ? '已创建账户'
          : action.kind === 'password'
            ? '已更新密码'
            : action.kind === 'role'
              ? tr('已将「') + action.account.name + tr('」调整为') + tr(roles[role].name)
              : action.account.enabled
                ? '已停用账户'
                : '已启用账户',
      )
      onSaved()
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败')
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal
      title={tr(title)}
      width={445}
      onClose={() => {
        if (!busy) onClose()
      }}
    >
      <form
        className="ad ad-stack"
        onSubmit={(e) => {
          e.preventDefault()
          save()
        }}
      >
        {action.kind === 'new' && (
          <label className="field">
            {tr('账户名')}
            <input
              data-initial-focus
              required
              autoComplete="off"
              maxLength={64}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
        )}
        {action.kind === 'role' && (
          <p className="account-change">
            {tr('账户「')}
            <b>{action.account.name}</b>
            {tr('」当前角色为')}
            {tr(roles[action.account.role].name)}
            {tr('。')}
          </p>
        )}
        {(action.kind === 'new' || action.kind === 'role') && (
          <label className="field">
            {tr('角色')}
            <select
              aria-label={tr('角色')}
              disabled={busy}
              value={role}
              onChange={(e) => setRole(e.target.value as Role)}
            >
              {(Object.keys(roles) as Role[])
                .filter((key) => action.kind === 'new' || key !== 'customer')
                .map((key) => (
                  <option key={key} value={key}>
                    {tr(roles[key].name)}
                  </option>
                ))}
            </select>
            <small>{tr(roles[role].hint)}</small>
          </label>
        )}
        {(action.kind === 'enabled' || action.kind === 'password') && (
          <p className="account-change">
            {action.kind === 'enabled'
              ? tr(action.account.enabled ? '确认停用账户「' : '确认启用账户「') +
                action.account.name +
                tr('」吗？')
              : tr('为「') + action.account.name + tr('」设置新密码。')}
          </p>
        )}
        {needsPassword && (
          <>
            <label className="field">
              {tr('新密码')}
              <input
                required
                type="password"
                autoComplete="new-password"
                minLength={8}
                maxLength={128}
                placeholder={tr('8 至 128 位')}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </label>
            <label className="field">
              {tr('确认密码')}
              <input
                required
                type="password"
                autoComplete="new-password"
                minLength={8}
                maxLength={128}
                value={repeat}
                onChange={(e) => setRepeat(e.target.value)}
              />
            </label>
          </>
        )}
        {action.kind === 'role' && action.account.enabled && (
          <p className={self ? 'danger' : 'ad-hint'}>
            {self
              ? tr('调整后你将失去管理员权限并立即退出，所有设备均需重新登录。')
              : tr('调整后，该账户会在所有设备上退出，重新登录后按新角色使用工作台。')}
          </p>
        )}
        {action.kind === 'role' && !action.account.enabled && (
          <p className="ad-hint">{tr('调整角色后该账户仍为停用状态。')}</p>
        )}
        {action.kind === 'enabled' && action.account.enabled && (
          <p className={self ? 'danger' : 'ad-hint'}>
            {self
              ? tr('停用后你将立即退出，需要其他管理员重新启用此账户。')
              : tr('停用后，该账户会在所有设备上退出。')}
          </p>
        )}
        {action.kind === 'password' && (
          <p className="ad-hint">{tr('修改后，该账户在所有设备上都需要重新登录。')}</p>
        )}
        {error && (
          <p className="ad-error" role="alert">
            {tr(error)}
          </p>
        )}
        <div className="ad-bottom">
          <button type="button" className="btn" disabled={busy} onClick={onClose}>
            {tr('取消')}
          </button>
          <button
            className={'btn ' + (action.kind === 'enabled' && action.account.enabled ? 'danger' : 'primary')}
            disabled={
              busy ||
              (action.kind === 'new' && !name.trim()) ||
              (action.kind === 'role' && role === action.account.role)
            }
          >
            <Check size={15} />
            {tr('确认' + title)}
          </button>
        </div>
      </form>
    </Modal>
  )
}
