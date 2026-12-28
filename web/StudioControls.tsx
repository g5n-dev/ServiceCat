import { useT } from './i18n'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { navigateHash, visit } from './navigation'
import { CircleAlert, FlaskConical, Play, AudioLines, Square, Search, Trash2 } from 'lucide-react'
import type { Flow, Intent, State } from '../shared.ts'
import { api, toast, type PageProps } from './ui'

export type StudioProps = PageProps & { id?: string }
export function dismissStudioDetail(props: Pick<StudioProps, 'page' | 'id' | 'sub'>) {
  if (!props.id) return
  const list = props.page + (props.sub ? '?tab=' + encodeURIComponent(props.sub) : '')
  const previous = visit()?.previous
  // Reuse an existing list visit where possible, preserving its searches and scroll.
  if (
    (props.page === 'intents' && previous?.startsWith('#quality/') && previous.endsWith('?tab=metrics')) ||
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
  intent: Intent
  steps: string[]
  nodeIds?: string[]
}
export function Preview({
  state,
  flow,
  initialText,
  initialAgent,
  onPath,
}: {
  state: State
  flow?: Flow
  initialText?: string
  initialAgent?: string
  onPath?: (ids: string[]) => void
}) {
  const tr = useT()

  const [text, setText] = useState(
    initialText || (flow ? '帮我查一下昨天的订单' : '帮我查一下昨天的订单，如果还没发货就取消'),
  )
  const [agentId, setAgent] = useState(initialAgent || state.agents.find((a) => a.enabled)?.id || '')
  const [result, setResult] = useState<PreviewResult>()
  const [revisions, setRevisions] = useState<{ text: string; type: string; score: number }[]>([])
  const [playing, setPlaying] = useState(false)
  const { busy, run, alert } = useMutation()
  const cancel = useRef(false)
  // A result applies only to the exact draft that produced it.
  const signature = JSON.stringify([
    flow,
    state.rules,
    state.capabilities,
    state.policy,
    state.agents,
    text,
    agentId,
  ])
  const last = useRef('')
  const current = last.current === signature ? result : undefined
  const disabled = !text.trim() || !state.agents.some((a) => a.enabled && a.id === agentId)
  useEffect(
    () => () => {
      cancel.current = true
    },
    [signature],
  )
  useEffect(() => {
    if (!onPath) return
    onPath(current?.nodeIds || [])
    return () => onPath([])
  }, [current, onPath])

  function simulate(stream: boolean) {
    run(async () => {
      cancel.current = false
      setPlaying(stream)
      setResult(undefined)
      setRevisions([])
      last.current = signature
      const chars = Array.from(text.trim())
      const step = stream ? Math.max(2, Math.ceil(chars.length / 6)) : chars.length
      try {
        for (let end = step; !cancel.current; end += step) {
          const input = chars.slice(0, end).join('')
          const next = await api<PreviewResult>('/preview', { agentId, text: input, flow })
          if (cancel.current) break
          setResult(next)
          if (stream)
            setRevisions((rows) => [
              ...rows,
              {
                text: input,
                type: next.intent.type,
                score: Math.round(next.intent.confidence * 100),
              },
            ])
          if (end >= chars.length) break
          await new Promise((resolve) => setTimeout(resolve, 470))
        }
      } finally {
        setPlaying(false)
      }
    })
  }
  return (
    <section className="st-preview">
      <h3>
        <FlaskConical size={17} /> {flow ? tr('流程调试') : tr('意图试跑')}
      </h3>
      <label>
        {tr('模拟智能体')}
        <select value={agentId} onChange={(e) => setAgent(e.target.value)}>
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
        <textarea rows={3} value={text} onChange={(e) => setText(e.target.value)} />
      </label>
      <div className="st-preview-actions">
        <button
          type="button"
          className="btn primary"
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
            onClick={() => (playing ? (cancel.current = true) : simulate(true))}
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
      {alert}
      {current && (
        <div aria-live="polite" className="st-result">
          <div className="st-line">
            <code>{current.intent.type}</code>
            <strong>{Math.round(100 * current.intent.confidence)}%</strong>
          </div>
          {Object.entries(current.intent.entities).map(([key, val]) => (
            <div className="st-line st-muted" key={key}>
              {key}
              <code>{val}</code>
            </div>
          ))}
          {revisions.length > 0 && (
            <div className="st-revisions">
              <b>{tr('分段识别')}</b>
              {revisions.map((item, index) => (
                <div key={index}>
                  <span className="st-muted">{item.text}</span>
                  <div className="st-line">
                    <code>{item.type}</code>
                    <small>{item.score}%</small>
                  </div>
                </div>
              ))}
            </div>
          )}
          <ol>
            {current.steps.map((step, index) => (
              <li key={index}>{step}</li>
            ))}
          </ol>
        </div>
      )}
    </section>
  )
}

export function Remove({ name, path, onClose }: { name: string; path: string; onClose: () => void }) {
  const tr = useT()

  const { busy, run, alert, isCurrent } = useMutation()
  return (
    <div className="st-remove">
      {alert}
      <button
        type="button"
        className="btn danger"
        disabled={busy}
        onClick={() => {
          if (confirm(tr('确定删除「') + name + tr('」吗？')))
            run(async () => {
              await api(path, undefined, 'DELETE')
              if (!isCurrent()) return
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
