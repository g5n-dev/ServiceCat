import { CirclePlus, KeyRound, Pencil, Plug, Save } from 'lucide-react'
import { useState } from 'react'
import type { Connection, State } from '../shared'
import { useT } from './i18n'
import { Remove, Toggle, uid, useMutation } from './StudioControls'
import { api, Modal, navigateHash, toast } from './ui'
import './connections.css'

const protocols = {
  http: ['HTTP 基地址', 'https://example.org/api'],
  mcp: ['MCP 服务地址', 'https://example.org/mcp'],
  a2a: ['A2A 服务地址', 'https://example.org/rpc'],
}
const authNames = { none: '无需认证', bearer: 'Bearer', basic: 'Basic', header: '自定义请求头' }
const secretNames = { bearer: 'Bearer 令牌', basic: '密码', header: '请求头值' }

export function Connections({ state, direct }: { state: State; direct: boolean }) {
  const tr = useT()
  const [screen, show] = useState<'list' | 'new' | Connection | undefined>(direct ? 'list' : undefined)
  const connections = state.connections ?? []
  const linked = (id: string) => state.capabilities.filter((cap) => cap.connectionId === id)
  return (
    <>
      <button className="btn" onClick={() => show('list')}>
        <Plug size={15} />
        {tr('管理连接器')}
      </button>
      {screen === 'list' && (
        <Modal
          title={tr('管理连接器')}
          width={680}
          onClose={() => (direct ? navigateHash('capabilities', true) : show(undefined))}
        >
          <section className="st connections">
            <div className="st-toolbar">
              <p className="st-muted">{tr('多个能力可以共用服务地址和认证凭据。')}</p>
              <button className="btn primary" onClick={() => show('new')}>
                <CirclePlus size={15} />
                {tr('新增连接器')}
              </button>
            </div>
            {!connections.length && <p className="st-empty">{tr('暂无连接器')}</p>}
            {connections.map((item) => (
              <article className="st-line" key={item.id}>
                <div>
                  <div className="st-actions">
                    <strong>{item.name}</strong>
                    <span className={'tag' + (item.enabled ? ' green' : '')}>
                      {item.enabled ? tr('已启用') : tr('已停用')}
                    </span>
                  </div>
                  <code>{item.url}</code>
                  <div className="st-actions st-muted">
                    <span>{item.kind.toUpperCase()}</span>
                    <span>{tr(authNames[item.auth])}</span>
                    {item.hasSecret && (
                      <span className="row">
                        <KeyRound size={13} />
                        {tr('已配置凭证')}
                      </span>
                    )}
                    <span>
                      {tr('关联能力')} {linked(item.id).length}
                    </span>
                  </div>
                </div>
                <button
                  className="btn sm"
                  aria-label={tr('编辑') + ' ' + item.name}
                  onClick={() => show(item)}
                >
                  <Pencil size={13} />
                  {tr('编辑')}
                </button>
              </article>
            ))}
          </section>
        </Modal>
      )}
      {screen && screen !== 'list' && (
        <ConnectionForm
          original={screen === 'new' ? undefined : screen}
          linked={screen === 'new' ? [] : linked(screen.id).map((cap) => cap.name)}
          back={() => show('list')}
        />
      )}
    </>
  )
}

export function ConnectionForm({
  original,
  linked,
  back,
  protocol,
  onSaved,
}: {
  original?: Connection
  linked: string[]
  back: () => void
  protocol?: Connection['kind']
  onSaved?: (id: string) => void
}) {
  const tr = useT()
  const { busy, run, alert, setError } = useMutation()
  const [draft, set] = useState<Connection>(
    () =>
      original ?? {
        id: uid('conn'),
        kind: protocol ?? 'http',
        name: '',
        url: '',
        auth: 'none',
        enabled: true,
      },
  )
  const [secret, setSecret] = useState('')
  const { id, kind, name, auth, enabled } = draft
  const url = draft.url.trim()
  const username = auth === 'basic' ? draft.username?.trim() : undefined
  const header = auth === 'header' ? draft.header?.trim() : undefined
  const clear = original?.hasSecret && auth === 'none'
  const retain =
    original?.hasSecret &&
    original.kind === kind &&
    original.url === url &&
    original.auth === auth &&
    original.username === username &&
    original.header === header
  const [label, example] = protocols[kind]

  function changeTarget(patch: Partial<Connection>) {
    setSecret('')
    set({ ...draft, ...patch })
  }
  function save() {
    run(async () => {
      await api('/connections', {
        id,
        kind,
        name: name.trim(),
        enabled,
        url,
        auth,
        username,
        header,
        secret: auth !== 'none' && secret ? secret : undefined,
        clearSecret: clear || undefined,
      })
      toast(tr('连接器已保存'))
      onSaved?.(id)
      back()
    })
  }

  return (
    <Modal title={original ? tr('编辑连接器') : tr('新增连接器')} width={620} onClose={() => !busy && back()}>
      <form
        className="st st-form connection-form"
        inert={busy}
        aria-busy={busy}
        onChange={() => setError('')}
        onSubmit={(e) => {
          e.preventDefault()
          save()
        }}
      >
        <div className="st-pair">
          <label className="field">
            {tr('连接器名称')}
            <input
              required
              data-initial-focus
              maxLength={100}
              value={name}
              onChange={(e) => set({ ...draft, name: e.target.value })}
            />
          </label>
          <label className="field">
            {tr('连接协议')}
            <select
              disabled={!!protocol || !!linked.length}
              value={kind}
              onChange={(e) => changeTarget({ kind: e.target.value as Connection['kind'] })}
            >
              {Object.keys(protocols).map((key) => (
                <option key={key} value={key}>
                  {key.toUpperCase()}
                </option>
              ))}
            </select>
          </label>
        </div>
        <label className="field">
          {tr(label)}
          <input
            className="mono"
            required
            type="url"
            maxLength={4096}
            placeholder={example}
            value={draft.url}
            onChange={(e) => changeTarget({ url: e.target.value })}
          />
        </label>
        <p className="st-muted">
          {kind === 'http'
            ? tr('在能力中填写相对路径。请勿在地址中填写凭据。')
            : tr('填写完整的服务端点地址。请勿在地址中填写凭据。')}
        </p>
        <div className="st-pair">
          <label className="field">
            {tr('认证方式')}
            <select
              value={auth}
              onChange={(e) => changeTarget({ auth: e.target.value as Connection['auth'] })}
            >
              {Object.entries(authNames).map(([key, label]) => (
                <option key={key} value={key}>
                  {tr(label)}
                </option>
              ))}
            </select>
          </label>
          {auth === 'basic' && (
            <label className="field">
              {tr('用户名')}
              <input
                required
                maxLength={256}
                autoComplete="off"
                value={draft.username ?? ''}
                onChange={(e) => changeTarget({ username: e.target.value })}
              />
            </label>
          )}
          {auth === 'header' && (
            <label className="field">
              {tr('请求头名称')}
              <input
                required
                maxLength={128}
                className="mono"
                placeholder="X-API-Key"
                value={draft.header ?? ''}
                onChange={(e) => changeTarget({ header: e.target.value })}
              />
            </label>
          )}
        </div>
        {auth !== 'none' && (
          <label className="field">
            {tr(secretNames[auth])}
            <input
              required={!retain}
              type="password"
              autoComplete="new-password"
              maxLength={4096}
              value={secret}
              placeholder={retain ? tr('留空保留现有凭据，输入新值即可替换') : undefined}
              onChange={(e) => setSecret(e.target.value)}
            />
          </label>
        )}
        {!!original?.hasSecret && (
          <Toggle
            checked={!!clear}
            onChange={(value) => changeTarget({ auth: value ? 'none' : original.auth })}
          >
            {tr('清除已存凭据')}
          </Toggle>
        )}
        {clear ? (
          <p className="st-warning">{tr('保存后将移除凭据并停用认证。')}</p>
        ) : (
          original?.hasSecret &&
          !retain &&
          !secret && <p className="st-warning">{tr('服务地址或认证配置已更改，请重新填写凭据。')}</p>
        )}
        <Toggle checked={enabled} onChange={(enabled) => set({ ...draft, enabled })}>
          {tr('启用连接器')}
        </Toggle>
        {!!linked.length && (
          <div className="st-note">
            <h4>
              {tr('关联能力')} {linked.length}
            </h4>
            <p>{linked.join(' · ')}</p>
            <p>{tr('停用后，关联能力将无法调用。解除全部关联后才能更改协议或删除连接器。')}</p>
          </div>
        )}
        {alert}
        <div className="st-submit">
          {original && !linked.length && (
            <Remove name={original.name} path={'/connections/' + encodeURIComponent(id)} onClose={back} />
          )}
          <button className="btn" type="button" onClick={back}>
            {tr('取消')}
          </button>
          <button
            className="btn primary"
            type="submit"
            disabled={busy || !name.trim() || !url || (auth !== 'none' && !retain && !secret.trim())}
          >
            <Save size={15} />
            {tr('保存连接器')}
          </button>
        </div>
      </form>
    </Modal>
  )
}
