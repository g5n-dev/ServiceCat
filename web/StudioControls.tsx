import { useT } from './i18n'
import { Fragment, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { navigateHash, visit } from './navigation'
import {
  ArrowUpRight,
  CircleAlert,
  FlaskConical,
  Play,
  AudioLines,
  Square,
  Search,
  Trash2,
} from 'lucide-react'
import type { Flow, Intent, State } from '../shared.ts'
import type { FlowTrace } from '../flowRules'
import { api, Status, toast, type PageProps } from './ui'

export type StudioProps = PageProps & { id?: string }
export function dismissStudioDetail(props: Pick<StudioProps, 'page' | 'id' | 'sub'>) {
  if (!props.id) return
  const list = props.page + (props.sub ? '?tab=' + encodeURIComponent(props.sub) : '')
  const previous = visit()?.previous
  // Reuse an existing list visit where possible, preserving its searches and scroll.
  if (
    (props.page === 'intents' && previous?.startsWith('#quality/') && previous.endsWith('?tab=metrics')) ||
    (props.page === 'intents' &&
      previous?.startsWith('#evaluations') &&
      previous.endsWith('?tab=evidence')) ||
    (props.page === 'intents' && previous === '#insights?tab=discovery') ||
    previous === '#' + list ||
    (!props.sub && previous?.startsWith('#' + props.page + '?tab='))
  )
    history.back()
  else navigateHash(list, true)
}

export const uid = (prefix: string) => prefix + '_' + crypto.randomUUID().slice(0, 12)
export const riskLabels = { low: '低风险', medium: '中风险', high: '高风险' }
export function Risk({ value }: { value: keyof typeof riskLabels }) {
  const tr = useT()
  return <span className={'st-risk st-risk-' + value}>{tr(riskLabels[value])}</span>
}

export function Toggle({
  checked,
  disabled,
  describedBy,
  onChange,
  children,
}: {
  checked: boolean
  disabled?: boolean
  describedBy?: string
  onChange: (v: boolean) => void
  children: ReactNode
}) {
  return (
    <button
      type="button"
      className="st-toggle"
      role="switch"
      aria-describedby={describedBy}
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <i aria-hidden="true" className="switch-track" />
      {children}
    </button>
  )
}

export function SearchField({
  value,
  onChange,
  placeholder,
}: {
  value: string
  onChange: (value: string) => void
  placeholder: string
}) {
  return (
    <label className="st-search">
      <Search size={15} />
      <input
        type="search"
        aria-label={placeholder}
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  )
}

export function useMutation() {
  const tr = useT()
  // A committed request can outlive its editor. Its receipt must not close a
  // replacement dialog, seed drafts or navigate a different browser entry.
  const mounted = useRef(false)
  const key = visit()?.key
  useLayoutEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const isCurrent = () => mounted.current && visit()?.key === key
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  async function run(action: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await action()
    } catch (err) {
      setError(err instanceof Error ? err.message : '操作失败，请稍后重试。')
    } finally {
      setBusy(false)
    }
  }
  const alert = error && (
    <div className="st-error" role="alert">
      <CircleAlert size={16} />
      {tr(error)}
    </div>
  )
  return { busy, run, alert, setError, isCurrent }
}

interface PreviewResult {
  intents: Intent[]
  traces: FlowTrace[]
}
export function Preview({
  state,
  flow,
  initialText,
  initialAgent,
  onPath,
  onLocate,
  onInput,
}: {
  state: State
  flow?: Flow
  initialText?: string
  initialAgent?: string
  onPath?: (trace?: FlowTrace) => void
  onLocate?: (id: string) => void
  onInput?: (text: string, agent: string) => void
}) {
  const tr = useT()

  const [text, setText] = useState(
    initialText ?? (flow ? '帮我查一下昨天的订单' : '帮我查一下昨天的订单，如果还没发货就取消'),
  )
  const [agentId, setAgent] = useState(initialAgent || state.agents.find((a) => a.enabled)?.id || '')
  const [result, setResult] = useState<PreviewResult>()
  const [selection, select] = useState('')
  const group = useId()
  const output = useRef<HTMLDivElement>(null)
  const [revisions, setRevisions] = useState<{ text: string; intents: Intent[] }[]>([])
  const [mode, setMode] = useState<'once' | 'stream'>()
  const [error, setError] = useState('')
  const request = useRef<AbortController | undefined>(undefined)
  const busy = !!mode
  const playing = mode === 'stream'
  const intent = result?.intents.find((i) => i.id === selection) ?? result?.intents[0]
  const trace = result?.traces.find((t) => t.intentId === intent?.id)
  const agent = state.agents.find((a) => a.id === agentId)
  const disabled = !text.trim() || !agent?.enabled
  // Reject late receipts even if a user edits the draft and then undoes the edit.
  const signature = JSON.stringify([
    flow ?? state.flows.find((f) => f.id === agent?.flowId),
    state.rules,
    state.capabilities,
    state.connections,
    state.policy,
    state.interruption,
    agent,
    text,
    agentId,
  ])

  function clearResult() {
    setResult(undefined)
    select('')
    setRevisions((rows) => (rows.length ? [] : rows))
    setError('')
  }
  function stop() {
    request.current?.abort()
    clearResult()
    setMode(undefined)
  }
  useLayoutEffect(() => {
    clearResult()
    setMode(undefined)
    return () => request.current?.abort()
  }, [signature])
  useLayoutEffect(() => {
    onPath?.(trace)
    return () => onPath?.(undefined)
  }, [trace, onPath])
  useLayoutEffect(() => {
    if (onPath && window.matchMedia('(max-width: 700px)').matches)
      output.current?.scrollIntoView({ block: 'nearest' })
  }, [result, onPath])

  async function simulate(stream: boolean) {
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    const { signal } = controller
    setMode(stream ? 'stream' : 'once')
    clearResult()
    const chars = Array.from(text.trim())
    const step = stream ? Math.max(2, Math.ceil(chars.length / 6)) : chars.length
    try {
      for (let end = step; !signal.aborted; end += step) {
        const input = chars.slice(0, end).join('')
        const next = await api<PreviewResult>(
          '/preview',
          { agentId, text: input, flow },
          'POST',
          AbortSignal.any([signal, AbortSignal.timeout(15000)]),
        )
        if (signal.aborted) return
        if (
          !next.intents?.length ||
          !next.intents.every((i) => next.traces?.some((t) => t.intentId === i.id))
        )
          throw Error('预览缺少意图路径，请刷新后重试。')
        setResult(next)
        if (stream) setRevisions((rows) => [...rows, { text: input, intents: next.intents }])
        if (end >= chars.length) break
        await new Promise((resolve) => setTimeout(resolve, 470))
      }
    } catch (err) {
      if (signal.aborted) return
      setResult(undefined)
      setError(err instanceof Error ? err.message : '操作失败，请稍后重试。')
    } finally {
      if (!signal.aborted) setMode(undefined)
    }
  }
  return (
    <section className="st-preview">
      <h3>
        <FlaskConical size={17} /> {flow ? tr('流程调试') : tr('意图试跑')}
      </h3>
      <label>
        {tr('模拟智能体')}
        <select
          value={agentId}
          onChange={(e) => {
            setAgent(e.target.value)
            onInput?.(text, e.target.value)
          }}
        >
          {state.agents.map((a) => (
            <option key={a.id} value={a.id} disabled={!a.enabled}>
              {a.name}
              {a.enabled ? '' : tr('（已停用）')}
            </option>
          ))}
        </select>
      </label>
      <label>
        {tr('用户输入')}
        <textarea
          rows={3}
          value={text}
          onChange={(e) => {
            setText(e.target.value)
            onInput?.(e.target.value, agentId)
          }}
        />
      </label>
      <div className="st-preview-actions">
        <button
          type="button"
          className="btn primary"
          aria-busy={busy && !playing}
          disabled={busy || disabled}
          onClick={() => simulate(false)}
        >
          <Play size={14} />
          {busy && !playing ? tr('分析中…') : tr('运行预览')}
        </button>
        {!flow && (
          <button
            type="button"
            className="btn"
            disabled={!playing && (busy || disabled)}
            onClick={() => (playing ? stop() : simulate(true))}
          >
            {playing ? (
              <>
                <Square size={14} />
                {tr('停止')}
              </>
            ) : (
              <>
                <AudioLines size={14} />
                {tr('分段模拟')}
              </>
            )}
          </button>
        )}
      </div>
      <p className="st-muted">
        {tr('使用')}
        {flow ? tr('当前画布') : tr('已保存的规则')}
        {tr('推演路径，不调用模型或业务接口。百分比为规则得分。')}
      </p>
      {error && (
        <div role="alert" className="st-error">
          {tr(error)}
        </div>
      )}
      {result && intent && trace && (
        <div ref={output} className="st-result">
          {result.intents.length > 1 && (
            <fieldset className="st-path-picker">
              <legend>{tr('切换意图路径')}</legend>
              {result.intents.map((item, index) => (
                <label key={item.id}>
                  <input
                    type="radio"
                    name={group}
                    value={item.id}
                    checked={intent.id === item.id}
                    onChange={() => select(item.id)}
                  />
                  <code>
                    {index + 1}. {item.type}
                    {item.entities.orderId &&
                    result.intents.some((i) => i.type === item.type && i.id !== item.id)
                      ? ' · ' + item.entities.orderId
                      : ''}
                  </code>
                  <Status value={item.status} />
                </label>
              ))}
            </fieldset>
          )}
          <TraceDetail intent={intent} trace={trace} flow={flow} onLocate={onLocate} />
          {revisions.length > 0 && (
            <div className="st-revisions">
              <b>{tr('分段识别')}</b>
              {revisions.map((item, index) => (
                <div key={index}>
                  <span className="st-muted">{item.text}</span>
                  {item.intents.map((i) => (
                    <div key={i.id} className="st-line">
                      <code>{i.type}</code>
                      <small>{Math.round(i.confidence * 100)}%</small>
                    </div>
                  ))}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  )
}

type TraceProps = { intent: Intent; trace: FlowTrace; flow?: Flow; onLocate?: (id: string) => void }

function ReplyNotice({ intent, trace, flow, onLocate }: TraceProps) {
  const tr = useT()
  const policy = trace.replyPolicy
  if (!policy) return null
  // A flow may contain several reply nodes. The compiler uses the last
  // reply on the selected path. A stale or off-path ID must never open a
  // different branch, even when its node has the same label.
  const nodes = new Map(flow?.nodes.map((n) => [n.id, n]))
  const target = (id: string) => {
    const type = nodes.get(id)?.type
    if (policy === 'guard') return type === 'model'
    return policy === 'handoff'
      ? type === 'handoff'
      : type === 'reply' || (policy === 'clarify' && type === 'model')
  }
  const id = trace.replyNodeId ?? trace.nodeIds.findLast(target)
  const node = id && trace.nodeIds.includes(id) && target(id) ? nodes.get(id) : undefined
  const title =
    policy === 'guard'
      ? '模型回复受限'
      : policy === 'receipt'
        ? '改用实际回执'
        : policy === 'handoff'
          ? trace.calls.length
            ? '末步成功后转接'
            : '仅发送转接确认'
          : '改为请客户核实'
  const help =
    policy === 'guard'
      ? '未查询订单，模型仅可补问或引导转人工。'
      : policy === 'receipt'
        ? '模板中的办理结果无法核实。用 {{result}} 引用工具返回的结果。'
        : policy === 'handoff'
          ? '转接文案中的订单结果无法核实。请只说明已转人工。'
          : '此分支未调用订单能力。请先连接相应能力，再用 {{result}} 引用结果。'
  return (
    <section className="st-reply-policy" aria-label={tr('客户将收到的回复')}>
      <strong>
        <CircleAlert size={15} />
        {tr(title)}
      </strong>
      {policy === 'clarify' && intent.reason && <span>{tr(intent.reason)}</span>}
      <span>{tr(help)}</span>
      {node && onLocate && (
        <button type="button" onClick={() => onLocate(node.id)}>
          <span>
            {tr(
              node.type === 'handoff'
                ? '定位转人工节点'
                : node.type === 'model'
                  ? '定位模型节点'
                  : '定位回复节点',
            )}{' '}
            · {node.label}
          </span>
          <ArrowUpRight size={14} />
        </button>
      )}
    </section>
  )
}

function TraceDetail({ intent, trace, flow, onLocate }: TraceProps) {
  const tr = useT()
  const step = (text: string) =>
    text
      .split(' · ')
      .map((t) => tr(t === '识别' ? '意图识别' : t))
      .join(' · ')
  return (
    <section className="st-trace-detail" aria-live="polite">
      <div className="st-line">
        <code>{intent.type}</code>
        <strong>{Math.round(100 * intent.confidence)}%</strong>
      </div>
      <div className="st-actions">
        <Status value={intent.status} />
        {trace.conditions.some((item) => item.evaluatedRisk) && (
          <span className="st-muted">{tr('最终风险')}</span>
        )}
        <Risk value={intent.risk} />
      </div>
      <ReplyNotice intent={intent} trace={trace} flow={flow} onLocate={onLocate} />
      {intent.reason && trace.replyPolicy !== 'clarify' && (
        <div className={intent.status === 'blocked' ? 'st-error' : 'st-note'}>{step(intent.reason)}</div>
      )}
      {Object.entries(intent.entities).map(([key, val]) => (
        <div className="st-line st-muted" key={key}>
          {key}
          <code>{val}</code>
        </div>
      ))}
      {trace.conditions.length > 0 && (
        <>
          <h4>{tr('条件分支')}</h4>
          {trace.conditions.map((item) => (
            <Fragment key={item.nodeId}>
              <div className="st-line">
                <code>{item.expression}</code>
                <span>{tr(item.branch === 'yes' ? '是' : '否')}</span>
              </div>
              {item.evaluatedRisk && (
                <div className="st-line st-muted">
                  {tr('判断时风险')}
                  <Risk value={item.evaluatedRisk} />
                </div>
              )}
            </Fragment>
          ))}
        </>
      )}
      {trace.calls.length > 0 && (
        <>
          <h4>{tr('计划调用')}</h4>
          {trace.calls.map((call, index) => (
            <div className="st-line" key={index}>
              <code>
                {call.id}
                {call.waitMs ? ' · ' + call.waitMs + ' ms' : ''}
              </code>
              <span>{tr(call.approval ? '需审批' : '免审批')}</span>
            </div>
          ))}
        </>
      )}
      {trace.waitMs > 0 && (
        <div className="st-line st-muted">
          {tr('回复前等待')}
          <code>{trace.waitMs} ms</code>
        </div>
      )}
      <details open={!trace.conditions.length && !trace.calls.length}>
        <summary>{tr('执行计划')}</summary>
        <ol>
          {trace.steps.map((item, index) => (
            <li key={index}>{step(item)}</li>
          ))}
        </ol>
      </details>
    </section>
  )
}

export function Remove({
  name,
  path,
  onClose,
  disabled,
  ownerIsCurrent,
}: {
  name: string
  path: string
  onClose: () => void
  disabled?: boolean
  // A list update may unmount just the button before DELETE resolves.
  // Let a longer-lived editor validate the visit and the target instead.
  ownerIsCurrent?: () => boolean
}) {
  const tr = useT()

  const { busy, run, alert, isCurrent } = useMutation()
  return (
    <div className="st-remove">
      {alert}
      <button
        type="button"
        className="btn danger"
        disabled={busy || disabled}
        onClick={() => {
          if (confirm(tr('确定删除「') + name + tr('」吗？')))
            run(async () => {
              await api(path, undefined, 'DELETE')
              if (!(ownerIsCurrent ?? isCurrent)()) return
              toast('已删除「' + name + '」')
              onClose()
            })
        }}
      >
        <Trash2 size={14} />
        {tr('删除')}
      </button>
    </div>
  )
}
