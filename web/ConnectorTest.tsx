import { needsApproval } from '../capabilityRules.ts'
import { lookupQuery } from '../sqlLookup.ts'
import { useRef, useState } from 'react'
import { CheckCircle2, CircleAlert, LoaderCircle, Send } from 'lucide-react'
import { SandboxPanel, parseSandbox, type SandboxDraft } from './Sandbox'
import type { Capability, Connection } from '../shared'
import { useT } from './i18n'
import { api, Modal } from './ui'
import { useMutation } from './StudioControls'

type Trial = { sandbox?: boolean; result: unknown; elapsedMs: number }
type Props = {
  capability: Capability & { clearSecret: boolean }
  connection?: Connection
  confirmAll: boolean
  onClose: () => void
  onReplyPath: (path: string) => void
}

// Bound traversal on external responses. Show field names only and keep
// complex objects out of the reply picker.
function scalarPaths(raw: unknown) {
  const paths: string[] = []
  let budget = 250
  function inspect(value: unknown, parent: string, depth: number) {
    if (value === null || typeof value !== 'object' || depth > 8) return
    for (const [key, child] of Object.entries(value)) {
      if (--budget < 0 || paths.length >= 40) break
      if (!/^[\w-]+$/.test(key)) continue
      const path = parent ? parent + '.' + key : key
      if (path.length > 256) continue
      if (typeof child === 'number' || (typeof child === 'string' && child.trim())) paths.push(path)
      else inspect(child, path, depth + 1)
    }
  }
  inspect(raw, '', 0)
  return paths
}

function sample(cap: Capability, tr: (s: string) => string) {
  const values: Record<string, string> = {
    orderId: 'TEST-001',
    text: tr('这是一条测试消息'),
    address: tr('示例地址'),
    intent: 'test.query',
  }
  const variables = new Set(
    Array.from(((cap.url || '') + ' ' + (cap.body || '')).matchAll(/\{\{\s*([\w.-]+)\s*\}\}/g), (m) => m[1]),
  )
  if (!cap.body?.trim()) {
    if (cap.kind === 'sql') {
      for (const key of lookupQuery(cap.query).params) variables.add(key)
    } else variables.add('text')
  }
  return JSON.stringify(
    Object.fromEntries([...variables].map((key) => [key, Object.hasOwn(values, key) ? values[key] : ''])),
    null,
    2,
  )
}

export function ConnectorTest({ capability: cap, connection, confirmAll, onClose, onReplyPath }: Props) {
  const tr = useT()
  const [text, setText] = useState(() => sample(cap, tr))
  const [sandbox, setSandbox] = useState<SandboxDraft>()
  const [issue, setIssue] = useState<Error>()
  const [confirm, setConfirm] = useState(false)
  const [serverCheck, requireCheck] = useState(false)
  const [response, setResponse] = useState<Trial>()
  const { busy, run, alert, setError } = useMutation()
  const locked = useRef(false)
  const method =
    cap.kind === 'sql'
      ? 'SQL · ' + cap.source
      : cap.kind === 'http'
        ? cap.method
        : cap.kind === 'a2a'
          ? 'A2A ' + (cap.a2aVersion || '1.0')
          : 'MCP · ' + cap.tool
  const mustCheck = !sandbox && (serverCheck || confirmAll || needsApproval(cap))
  function send() {
    if (locked.current || busy || (mustCheck && !confirm)) return
    locked.current = true
    setResponse(undefined)
    run(async () => {
      let input: unknown
      try {
        input = JSON.parse(text)
        if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error()
      } catch {
        throw Error('测试输入必须是 JSON 对象')
      }
      if (new TextEncoder().encode(JSON.stringify(input)).length > 65536)
        throw Error('试调用参数不能超过 64 KiB')
      // The server may classify a GET as a write based on its tool ID or a
      // changed policy. Never manufacture consent or replay that request.
      setConfirm(false)
      try {
        const simulation = parseSandbox(sandbox)
        const result = await api<Trial>(
          '/capabilities/test',
          {
            capability: simulation ? { ...cap, secret: undefined } : cap,
            input,
            confirm,
            sandbox: simulation,
          },
          'POST',
          AbortSignal.timeout(cap.timeoutMs + 10000),
        )
        if (simulation && !result.sandbox) throw Error('服务端未启用沙盒，已停止发送。')
        setResponse(result)
      } catch (error) {
        if (sandbox && error instanceof Error) setIssue(error)
        if (error instanceof Error && error.message === '请先确认本次真实调用') requireCheck(true)
        throw error
      }
    }).finally(() => {
      locked.current = false
    })
  }
  const mapping = cap.replyPath
    ? (response?.result as { raw?: unknown; mappingError?: unknown } | undefined)
    : undefined
  const paths =
    response && (cap.kind === 'sql' || cap.kind === 'http')
      ? scalarPaths(mapping ? mapping.raw : response.result)
      : []
  const output = response ? (JSON.stringify(response.result, null, 2) ?? 'null') : ''
  return (
    <Modal title={tr('能力试调')} width={585} onClose={() => !locked.current && onClose()}>
      <div className="st st-stack connector-trial" aria-busy={busy}>
        <div className="connector-target">
          <b>{method}</b>
          <code>
            {connection
              ? connection.name +
                ' · ' +
                (cap.url && !cap.url.startsWith('?')
                  ? connection.url.replace(/\/$/, '') + '/' + cap.url.replace(/^\//, '')
                  : connection.url + (cap.url ?? ''))
              : cap.kind === 'sql'
                ? cap.query
                : cap.url}
          </code>
        </div>
        <label className="field">
          {tr('测试输入')}
          <textarea
            aria-label={tr('测试输入')}
            className="mono"
            rows={5}
            value={text}
            disabled={busy}
            spellCheck={false}
            onChange={(e) => {
              setText(e.target.value)
              setResponse(undefined)
              setConfirm(false)
              setError('')
            }}
          />
          <small className="st-muted">{tr('使用 JSON 对象提供模板变量。仅本次试调使用，不保存输入。')}</small>
        </label>
        <SandboxPanel
          toolsOnly
          capabilities={[cap]}
          value={sandbox}
          issue={issue}
          disabled={busy}
          onChange={(value) => {
            setSandbox(value)
            setIssue(undefined)
            setResponse(undefined)
            setConfirm(false)
            setError('')
          }}
        />
        {!sandbox && (
          <div className="connector-warning">
            <CircleAlert size={16} />
            <p>
              {cap.kind === 'sql'
                ? tr('将对本租户的数据源执行只读查询。')
                : tr('这会使用当前配置向目标服务发送真实请求。请使用测试数据，避免重复操作。')}
            </p>
            {mustCheck && (
              <label>
                <input
                  type="checkbox"
                  disabled={busy}
                  checked={confirm}
                  onChange={(e) => setConfirm(e.target.checked)}
                />
                {tr('确认执行真实调用')}
              </label>
            )}
          </div>
        )}
        {alert}
        {response && (
          <section className="connector-result" role="status">
            <h4>
              <CheckCircle2 size={16} />
              {tr(response.sandbox ? '沙盒模拟成功' : '调用成功')}
              <small>{response.elapsedMs} ms</small>
            </h4>
            {!!mapping?.mappingError && <p className="connector-caution">{tr('未找到可用的回复字段')}</p>}
            {paths.length > 0 && (
              <label className="field">
                {tr('选为回复并返回草稿')}
                <select className="mono" defaultValue="" onChange={(e) => onReplyPath(e.target.value)}>
                  <option disabled value="">
                    {tr('选择返回字段')}
                  </option>
                  {paths.map((path) => (
                    <option key={path} value={path}>
                      {path}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <pre className="json mono">{cap.secret ? output.replaceAll(cap.secret, '••••••') : output}</pre>
          </section>
        )}
        <footer className="st-submit">
          <button type="button" className="btn" disabled={busy} onClick={onClose}>
            {tr('返回配置')}
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={busy || (mustCheck && !confirm) || !text.trim()}
            onClick={(e) => {
              if (e.detail < 2) send()
            }}
          >
            {busy ? <LoaderCircle className="spin" size={15} /> : <Send size={15} />}
            {tr(busy ? '正在试调…' : sandbox ? '运行沙盒试调' : '发送测试请求')}
          </button>
        </footer>
      </div>
    </Modal>
  )
}
