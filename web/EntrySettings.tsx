import { ButtonGroup } from './ButtonGroup'
import { useEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  Check,
  CircleAlert,
  Copy,
  KeyRound,
  LoaderCircle,
  Power,
  RefreshCw,
  Server,
} from 'lucide-react'
import type { Agent } from '../shared'
import { useT } from './i18n'
import { api, Modal } from './ui'
import './entry-settings.css'

type Settings = {
  enabled: boolean
  agentId: string
  updatedAt?: number
  baseUrl: string
  usage: { sessions: number; turns: number }
  limits: { sessions: number; turns: number; concurrent: number; perMinute: number }
}
type Action = 'enable' | 'rotate' | 'disable'
const commands = {
  enable: ['启用服务', '确认启用'],
  rotate: ['更换密钥', '确认更换'],
  disable: ['关闭服务', '确认关闭'],
}
function CopyValue({ label, value, block = false }: { label: string; value: string; block?: boolean }) {
  const tr = useT()
  const [status, setStatus] = useState<'copied' | 'error'>()
  const node = useRef<HTMLElement>(null)
  useEffect(() => {
    setStatus(undefined)
  }, [value])
  useEffect(() => {
    if (!status) return
    const timer = setTimeout(() => setStatus(undefined), 2400)
    return () => clearTimeout(timer)
  }, [status])
  async function copy() {
    try {
      await navigator.clipboard.writeText(value)
      setStatus('copied')
    } catch {
      if (node.current) window.getSelection()?.selectAllChildren(node.current)
      setStatus('error')
    }
  }
  return (
    <div className={'entry-copy' + (block ? ' entry-sample' : '')}>
      <code ref={node} tabIndex={0}>
        {value}
      </code>
      <button type="button" className="icon-btn" aria-label={tr(label)} title={tr(label)} onClick={copy}>
        {status === 'copied' ? <Check size={15} /> : <Copy size={15} />}
      </button>
      {status && <small role="status">{tr(status === 'copied' ? '已复制' : '请手动复制所选内容')}</small>}
    </div>
  )
}

const protocols = ['HTTP', 'MCP', 'A2A', 'OpenAI'] as const
type Protocol = (typeof protocols)[number]
const quoted = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'"
function examples(protocol: Protocol, base: string, agentId: string, text: string, messageId: string) {
  const request = (url: string, body: object) =>
    [
      'curl ' + quoted(url),
      '  -H "Authorization: Bearer $SERVICECAT_KEY"',
      "  -H 'Content-Type: application/json'",
      '  -d ' + quoted(JSON.stringify(body)),
    ].join(' \\\n')
  switch (protocol) {
    case 'HTTP': {
      const url = base + '/messages'
      return {
        url,
        description:
          '发送 text，返回 sessionId 和 reply。续聊时传入 sessionId，同一请求重试可复用 requestId。审批结果可从 GET /sessions/{sessionId}/messages 读取。',
        sample: request(url, { text }),
      }
    }
    case 'MCP':
      return {
        url: base + '/mcp',
        description: '连接后先完成初始化，再以 tools/call 调用 servicecat_ask。以下是工具参数。',
        sample: JSON.stringify({ name: 'servicecat_ask', arguments: { text } }, null, 2),
      }
    case 'A2A': {
      const url = base + '/a2a'
      return {
        url,
        card: base + '/.well-known/agent-card.json',
        description:
          '使用 A2A 1.0 JSON-RPC。读取 Agent Card 也需要密钥。每条新消息使用唯一的 messageId，重试时保持不变。',
        sample: request(url, {
          jsonrpc: '2.0',
          id: 1,
          method: 'SendMessage',
          params: { message: { messageId, role: 'ROLE_USER', parts: [{ text }] } },
        }),
      }
    }
    case 'OpenAI': {
      const url = base + '/v1'
      return {
        url,
        description:
          '模型填入绑定的智能体标识。只处理最新的用户文本，默认新建会话。通过 X-ServiceCat-Session 续聊，不支持 system 或 tools。',
        sample: request(url + '/chat/completions', {
          model: agentId,
          messages: [{ role: 'user', content: text }],
        }),
      }
    }
  }
}

function Instructions({ settings, agentId }: { settings: Settings; agentId: string }) {
  const tr = useT()
  const [protocol, select] = useState<Protocol>('HTTP')
  const [messageId] = useState(() => crypto.randomUUID())
  const model = settings.enabled ? settings.agentId : agentId || '<agentId>'
  const { url, description, sample, card } = examples(
    protocol,
    settings.baseUrl,
    model,
    tr('你好，请介绍一下服务'),
    messageId,
  )
  return (
    <section className="entry-docs">
      <h3>{tr('调用示例')}</h3>
      <ButtonGroup variant="segment" className="st-tabs" aria-label={tr('调用协议')}>
        {protocols.map((name) => (
          <button type="button" key={name} aria-pressed={name === protocol} onClick={() => select(name)}>
            {name}
          </button>
        ))}
      </ButtonGroup>
      <div className="entry-line">
        <b>{protocol === 'OpenAI' ? 'Base URL' : protocol}</b>
        <CopyValue label="复制服务地址" value={url} />
      </div>
      {card && (
        <div className="entry-line">
          <b>Agent Card</b>
          <CopyValue label="复制 Agent Card 地址" value={card} />
        </div>
      )}
      {protocol === 'OpenAI' && (
        <div className="entry-line">
          <b>Model</b>
          <CopyValue label="复制模型标识" value={model} />
        </div>
      )}
      <p className="st-muted">{tr(description)}</p>
      <CopyValue label="复制示例" block value={sample} />
      <p className="st-muted">
        {tr('所有请求均需 Bearer 密钥。请在调用方设置 SERVICECAT_KEY。重试时可复用同一 Idempotency-Key。')}
      </p>
    </section>
  )
}

export function EntrySettings({ agents, onClose }: { agents: Agent[]; onClose: () => void }) {
  const tr = useT()
  const [settings, setSettings] = useState<Settings>()
  const [selected, select] = useState('')
  const [revision, reload] = useState(0)
  const [action, ask] = useState<Action>()
  const [busy, lock] = useState(false)
  const [error, fail] = useState('')
  const [notice, notify] = useState('')
  const [issued, show] = useState('')
  const reveal = useRef<HTMLDivElement>(null)
  const saving = useRef(false)
  const enabled = agents.filter((a) => a.enabled)
  const current = agents.find((a) => a.id === settings?.agentId)
  const choice =
    enabled.find((a) => a.id === (selected || settings?.agentId)) ?? (!selected ? enabled[0] : undefined)
  const next = settings?.enabled ? 'rotate' : 'enable'
  useEffect(() => {
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12000)])
    fail('')
    api<Settings>('/entry-settings', undefined, 'GET', signal)
      .then((data) => {
        if (!controller.signal.aborted) setSettings(data)
      })
      .catch((e) => {
        if (!controller.signal.aborted) fail(e.message)
      })
    return () => controller.abort()
  }, [revision])
  useEffect(() => {
    if (issued) reveal.current?.scrollIntoView({ block: 'nearest' })
  }, [issued])
  const bound = choice ?? current
  async function apply() {
    if (!action || saving.current || (!choice && action !== 'disable')) return
    saving.current = true
    lock(true)
    fail('')
    notify('')
    show('')
    try {
      const payload = action === 'disable' ? { action } : { action: 'rotate', agentId: choice!.id }
      const { key, ...next } = await api<Settings & { key?: string }>(
        '/entry-settings',
        payload,
        'POST',
        AbortSignal.timeout(15000),
      )
      setSettings(next)
      select(next.agentId)
      if (key && next.enabled) show(key)
      else notify(next.enabled ? '未收到新密钥，请核对状态后再更换。' : '服务已关闭，原密钥已失效。')
    } catch (e) {
      setSettings(undefined)
      select('')
      fail((e as Error).message)
      notify('未能确认操作结果，请重新加载当前配置。')
    } finally {
      saving.current = false
      lock(false)
      ask(undefined)
    }
  }
  return (
    <Modal title={tr('对外服务')} width={680} onClose={() => !saving.current && onClose()}>
      <div className="st entry-settings">
        {notice && (
          <p className="entry-notice" role="status">
            {tr(notice)}
          </p>
        )}
        {error ? (
          <div className="st-error" role="alert">
            <CircleAlert size={16} />
            {tr(error)}
            <button
              type="button"
              className="btn sm"
              onClick={() => {
                notify('')
                reload((n) => n + 1)
              }}
            >
              {tr('重新加载')}
            </button>
          </div>
        ) : !settings ? (
          <p role="status">
            <LoaderCircle size={16} className="spin" /> {tr('正在加载…')}
          </p>
        ) : (
          <>
            <section className="entry-overview">
              <div className="entry-status">
                <Server size={18} />
                <b>{tr('本租户服务')}</b>
                <span className={settings.enabled ? 'tag green' : 'tag'}>
                  {tr(settings.enabled ? '已启用' : '未启用')}
                </span>
                {settings.updatedAt && (
                  <small>
                    {tr('最近更新')} {new Date(settings.updatedAt).toLocaleString()}
                  </small>
                )}
              </div>
              {settings.enabled && (
                <p>
                  {tr('当前绑定')} <b>{current?.name || settings.agentId}</b>{' '}
                  <span className="mono">{settings.agentId}</span>
                  {!current?.enabled && <span className="tag orange">{tr('智能体不可用')}</span>}
                </p>
              )}
              <p className="st-muted">
                {tr(
                  '仅供本机服务间联调。外部调用会创建真实会话，可能产生费用。授权与审批沿用智能体和工作区配置。',
                )}
              </p>
              {settings.usage && settings.limits && (
                <section className="entry-quota" aria-label={tr('调用限额')}>
                  {(['sessions', 'turns'] as const).map((k) => (
                    <label key={k}>
                      <span>
                        {tr(k === 'sessions' ? '接入会话' : '接入轮次')}{' '}
                        <b>
                          {settings.usage[k]} / {settings.limits[k]}
                        </b>
                      </span>
                      <progress value={settings.usage[k]} max={settings.limits[k]} />
                    </label>
                  ))}
                  <div>
                    <span>
                      {tr('并发上限')} {settings.limits.concurrent} · {tr('每分钟补充')}{' '}
                      {settings.limits.perMinute} · {tr('更换密钥不会重置累计用量。')}
                    </span>
                    {!issued && (
                      <button
                        type="button"
                        className="icon-btn"
                        title={tr('刷新用量')}
                        aria-label={tr('刷新用量')}
                        onClick={() => {
                          setSettings(undefined)
                          select('')
                          notify('')
                          reload((n) => n + 1)
                        }}
                      >
                        <RefreshCw size={14} />
                      </button>
                    )}
                  </div>
                </section>
              )}
            </section>
            {issued && (
              <div className="entry-key" ref={reveal}>
                <h4>
                  <KeyRound size={16} />
                  {tr('访问密钥')}
                </h4>
                <p>{tr('只展示这一次。请妥善保存，离开后无法再次查看。')}</p>
                <CopyValue label="复制访问密钥" value={issued} />
                <button type="button" className="btn sm" onClick={() => show('')}>
                  {tr('我已保存')}
                </button>
              </div>
            )}
            <div className="entry-setup">
              <label className="field">
                {tr('选择智能体')}
                <select
                  aria-label={tr('选择智能体')}
                  value={choice?.id || ''}
                  onChange={(e) => select(e.target.value)}
                  disabled={!enabled.length}
                >
                  {!choice && <option value="">{tr('请选择已启用的智能体')}</option>}
                  {enabled.map((a) => (
                    <option value={a.id} key={a.id}>
                      {a.name} · {a.id}
                    </option>
                  ))}
                </select>
              </label>
              <button type="button" className="btn primary" disabled={!choice} onClick={() => ask(next)}>
                <KeyRound size={15} />
                {tr(commands[next][0])}
              </button>
              {settings.enabled && (
                <button type="button" className="btn danger" onClick={() => ask('disable')}>
                  <Power size={15} />
                  {tr('关闭服务')}
                </button>
              )}
            </div>
            {!enabled.length ? (
              <p className="entry-warning">{tr('请先启用一个智能体。')}</p>
            ) : (
              settings.enabled &&
              choice?.id !== settings.agentId && (
                <p className="entry-warning">{tr('更换密钥后才会切换绑定的智能体。')}</p>
              )
            )}
            <Instructions settings={settings} agentId={bound?.id || ''} />
            {action && (
              <Modal
                title={tr(commands[action][0])}
                width={445}
                onClose={() => !saving.current && ask(undefined)}
              >
                <div className="st st-stack entry-confirm">
                  {action !== 'disable' && (
                    <h4>
                      <KeyRound size={16} />
                      {choice?.name} · {choice?.id}
                    </h4>
                  )}
                  <div className="entry-warning">
                    <AlertTriangle size={16} />
                    <p>
                      {tr(
                        action === 'disable'
                          ? '关闭后本租户全部服务入口将停止接受请求，原密钥立即失效。'
                          : action === 'rotate'
                            ? '新密钥将替换本租户唯一的访问密钥。原密钥立即失效，所有调用方都需要更新。新密钥无法续接旧会话。'
                            : '启用后，持有密钥的本机服务可调用所选智能体，产生真实会话和可能的费用。',
                      )}
                    </p>
                  </div>
                  <footer className="st-submit">
                    <button className="btn" type="button" disabled={busy} onClick={() => ask(undefined)}>
                      {tr('取消')}
                    </button>
                    <button
                      className={action === 'disable' ? 'btn danger' : 'btn primary'}
                      type="button"
                      disabled={busy || (!choice && action !== 'disable')}
                      onClick={apply}
                    >
                      {busy && <RefreshCw className="spin" size={15} />}
                      {tr(commands[action][1])}
                    </button>
                  </footer>
                </div>
              </Modal>
            )}
          </>
        )}
      </div>
    </Modal>
  )
}
