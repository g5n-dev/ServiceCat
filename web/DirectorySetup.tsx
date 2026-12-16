import { useEffect, useState } from 'react'
import { Copy, ShieldCheck, Cable, RefreshCw } from 'lucide-react'
import { api, apiRoot, Modal, toast } from './ui'
import { useT } from './i18n'
import './directory.css'

type Config = {
  version: number
  enabled: boolean
  role: 'agent' | 'operator'
  count: number
  lastSync?: number
  token?: string
}
const url = location.origin + apiRoot + '/scim/v2'

export function DirectorySetup({ close }: { close: () => void }) {
  const tr = useT()
  const [cfg, set] = useState<Config>()
  const [role, choose] = useState<Config['role']>('agent')
  const [error, fail] = useState('')
  const [message, status] = useState('')
  const [busy, lock] = useState(false)
  const [attempt, retry] = useState(0)
  const [stale, block] = useState(false)
  useEffect(() => {
    const request = new AbortController()
    fail('')
    api<Config>(
      '/auth/directory',
      undefined,
      'GET',
      AbortSignal.any([request.signal, AbortSignal.timeout(12000)]),
    )
      .then((data) => {
        if (!request.signal.aborted) {
          set(data)
          choose(data.role)
          block(false)
        }
      })
      .catch((e) => {
        if (!request.signal.aborted) fail(e.message)
      })
    return () => request.abort()
  }, [attempt])
  async function copy(value: string) {
    try {
      await navigator.clipboard.writeText(value)
      toast(tr('已复制'))
    } catch {
      fail(tr('请手动复制所选内容'))
    }
  }
  async function run(action: 'rotate' | 'disable' | 'test') {
    if (!cfg || busy || stale) return
    if (action === 'disable' && !confirm(tr('停止同步并废止令牌？现有员工账户保持原状。'))) return
    if (
      action === 'rotate' &&
      (cfg.enabled || cfg.count > 0) &&
      !confirm(tr('原令牌将失效。所选角色将应用到所有受管员工，角色变化的员工需要重新登录。'))
    )
      return
    lock(true)
    fail('')
    status('')
    try {
      if (action === 'test') {
        if (!cfg.token) return
        const result = await fetch(apiRoot + '/scim/v2/Users?count=1', {
          headers: { Authorization: 'Bearer ' + cfg.token, Accept: 'application/scim+json' },
          credentials: 'omit',
          redirect: 'error',
          cache: 'no-store',
          signal: AbortSignal.timeout(10000),
        })
        if (!result.ok) throw Error(tr('读取目录失败，请核对令牌状态'))
        const listing = await result.json()
        if (!Array.isArray(listing.Resources) || !Number.isSafeInteger(listing.totalResults))
          throw Error(tr('目录响应格式不正确'))
        status(tr('本机只读验证通过') + ' · ' + listing.totalResults + ' ' + tr('名受管员工'))
      } else {
        const next = await api<Config>(
          '/auth/directory',
          { version: cfg.version, action, role: action === 'disable' ? cfg.role : role },
          'POST',
          AbortSignal.timeout(12000),
        )
        set(next)
        choose(next.role)
        if (action === 'disable') status(tr('同步已停止'))
      }
    } catch (e) {
      fail((e as Error).message)
      if (action !== 'test') block(true)
    } finally {
      lock(false)
    }
  }
  return (
    <Modal title={tr('企业目录接入')} onClose={() => !busy && close()} width={575}>
      <section className="sc-directory">
        <div className="dir-line">
          <strong>
            <Cable size={16} /> SCIM 2.0 · Users
          </strong>
          {cfg && (
            <span className={'tag' + (cfg.enabled ? ' green' : '')}>
              {tr(cfg.enabled ? '同步已启用' : '未启用')}
            </span>
          )}
        </div>
        {!cfg && !error && <p role="status">{tr('加载中…')}</p>}
        {cfg && (
          <>
            <p>
              {cfg.count} {tr('名受管员工')}{' '}
              {cfg.lastSync ? ' · ' + tr('上次同步') + ' ' + new Date(cfg.lastSync).toLocaleString() : ''}
            </p>
            <label className="dir-field">
              {tr('1 · 同步后的员工角色')}
              <select
                disabled={busy || stale}
                value={role}
                onChange={(e) => choose(e.target.value as Config['role'])}
              >
                <option value="agent">{tr('坐席')}</option>
                <option value="operator">{tr('运营')}</option>
              </select>
            </label>
            <p>{tr('企业目录负责员工启停。新员工需由管理员设置本地密码后登录。')}</p>
            {cfg.count > 0 && role !== cfg.role && (
              <p className="dir-warn">{tr('重新生成令牌将同时更改全部受管员工的角色。')}</p>
            )}
            <div className="dir-field">
              <b>{tr('2 · 复制到企业目录的自动预配设置')}</b>
              <div className="dir-line">
                <input aria-label={tr('租户地址')} value={url} readOnly onFocus={(e) => e.target.select()} />
                <button className="btn sm" onClick={() => copy(url)}>
                  <Copy size={14} />
                  {tr('复制地址')}
                </button>
              </div>
              {location.protocol === 'http:' && (
                <p>{tr('本机地址仅供调试。远程同步请使用企业网关的 HTTPS 地址，保留租户路径。')}</p>
              )}
              {cfg.token && (
                <>
                  <div className="dir-line">
                    <input
                      type="password"
                      autoComplete="off"
                      aria-label={tr('目录令牌')}
                      readOnly
                      value={cfg.token}
                      onFocus={(e) => e.target.select()}
                    />
                    <button className="btn sm" onClick={() => copy(cfg.token!)}>
                      <Copy size={14} />
                      {tr('复制令牌')}
                    </button>
                  </div>
                  <p className="dir-warn">{tr('令牌仅本次可见，请在关闭前妥善保存。')}</p>
                </>
              )}
              <div className="dir-buttons">
                <button
                  className={'btn sm' + (!cfg.token ? ' primary' : '')}
                  disabled={busy || stale}
                  onClick={() => run('rotate')}
                >
                  <RefreshCw size={14} />
                  {tr(cfg.enabled ? '重新生成令牌' : '启用并生成令牌')}
                </button>
                {cfg.enabled && (
                  <button className="btn sm danger" disabled={busy || stale} onClick={() => run('disable')}>
                    {tr('停止同步')}
                  </button>
                )}
              </div>
            </div>
            <div className="dir-field">
              <b>{tr('3 · 验证连接并试同步一名员工')}</b>
              <p>{tr('映射登录名、员工编号、显示名和在职状态。先在企业目录测试连接，再刷新账户列表。')}</p>
              <code>userName · externalId · displayName · active</code>
              {cfg.token && (
                <div>
                  <button className="btn primary sm" disabled={busy || stale} onClick={() => run('test')}>
                    <ShieldCheck size={14} />
                    {tr('只读验证连接')}
                  </button>
                </div>
              )}
            </div>
            <details>
              <summary>{tr('通过 LDAP、AD 或 Microsoft Graph 导出文件同步')}</summary>
              <p>{tr('用同步工具预览 LDIF 或 Graph JSON 文件，核对差异后才执行写入。')}</p>
              <code>sdk/directory-sync.mjs · sdk/directory-sync.md</code>
            </details>
          </>
        )}
        {message && (
          <div role="status" className="dir-ok">
            {message}
          </div>
        )}
        {error && (
          <div role="alert" className="ad-error">
            {error}{' '}
            {(stale || !cfg) && (
              <button
                className="btn sm"
                disabled={busy}
                onClick={() => {
                  set(undefined)
                  retry((n) => n + 1)
                }}
              >
                {tr('重新加载')}
              </button>
            )}
          </div>
        )}
        <div className="dir-buttons">
          <button className="btn sm" disabled={busy} onClick={close}>
            {tr('返回账户列表')}
          </button>
        </div>
      </section>
    </Modal>
  )
}
