import { CatMark } from './CatMark'
import { createPortal } from 'react-dom'
import { useContext, useEffect, useRef, useState } from 'react'
import {
  ArrowRight,
  Check,
  ChevronRight,
  Copy,
  CornerDownLeft,
  LoaderCircle,
  Minus,
  RotateCcw,
  Sparkles,
} from 'lucide-react'
import type { TokenCounts } from '../usage'
import type { CopilotProposal } from '../copilot'
import { deliveryEvents, newDeliveryDraft, type DeliveryState } from '../missionDelivery'
import { defaultAutomation } from '../qualityConfig'
import { defaultReleaseConfig } from '../release'
import { Language, useT } from './i18n'
import { navigateHash, seedVisitState } from './navigation'
import { estimateNote, formatCount } from './tokenText'
import { api, ApiError, tenantPrefix, type PageProps } from './ui'
import './ops-assistant.css'

function previewDashboard(changes: CopilotProposal['changes']) {
  navigateHash('overview', false, true)
  seedVisitState('assistant.dashboard', changes)
}

const titles = {
  dashboard: '个人大盘预览',
  release: '上线门禁',
  delivery: '卡片通知',
  quality: '质检自动化',
  policy: '候选策略',
  guide: '操作指引',
}
const labels: Record<string, string> = {
  enabled: '启用上线门禁',
  requireApproval: '需要其他管理员审批',
  minSamples: '最少样本数',
  minImproved: '最少改善数',
  maxAgeHours: '报告有效期（小时）',
  maxOpenCases: '未关闭 Badcase 上限',
  provider: '通知渠道',
  reminderMinutes: '提醒间隔（分钟）',
  assigned: '首次分发',
  reassigned: '任务转派',
  reminder: '待办提醒',
  disputed: '出现分歧',
  completed: '评测完成',
  sampleRate: '抽检比例',
  lookbackHours: '回看小时数',
  intervalMinutes: '执行间隔（分钟）',
  minPassRate: '最低通过率',
  maxRegressions: '最多退化数',
  latencyMs: '慢回复（毫秒）',
  confidence: '质检置信度',
  approval: '审批范围',
  minConfidence: '最低置信度',
  timeoutMs: '超时（毫秒）',
  retries: '重试次数',
  allowInterrupt: '允许打断',
  allowPredict: '允许预测',
  maxConcurrent: '最大并发数',
}
const textValues: Record<string, string> = {
  true: '开启',
  false: '关闭',
  null: '不限制',
  feishu: '飞书',
  wecom: '企业微信',
  all: '全部操作',
  write: '写入操作',
}
function parse(value: string) {
  if (value === 'true' || value === 'false') return value === 'true'
  if (value === 'null') return null
  return Number.isFinite(Number(value)) ? Number(value) : value
}
const examples = [
  '门禁至少评测 50 条，需要其他管理员审批',
  '用企业微信分发评测，60 分钟后提醒',
  '每 20 分钟质检一次，抽检 30%',
  '将策略最低置信度调到 0.85',
]
type Pair = { id: string; expiresAt: number; code: string; cancellation?: 'pending' | 'failed' }
function pairingStatus(pair: Pair, read: boolean, copied: boolean) {
  if (pair.cancellation === 'pending') return '正在取消配对'
  if (pair.cancellation === 'failed') return '取消尚未确认'
  if (read) return '需求已读取，等待建议'
  return copied ? '指令已复制，等待配对' : '等待配对'
}
function command(code: string) {
  const base = location.origin + tenantPrefix + '/api/copilot/bridge'
  const encoded = btoa(JSON.stringify({ base, code }))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '')
  return '/servicecat:configure ' + encoded
}

// Show locally held settings in the diff. The model never receives this data.
function Review({
  state,
  user,
  proposal,
  finish,
}: Pick<PageProps, 'state' | 'user'> & { proposal: CopilotProposal; finish: () => void }) {
  const tr = useT()
  const admin = user?.role === 'admin'
  const { target, changes, summary } = proposal
  const [delivery, receive] = useState<DeliveryState>()
  const [ruleId, select] = useState('')
  const [error, fail] = useState('')
  const [retry, reload] = useState(0)
  useEffect(() => {
    if (target !== 'delivery') return
    const c = new AbortController()
    api<DeliveryState>(
      '/challenges/delivery',
      undefined,
      'GET',
      AbortSignal.any([c.signal, AbortSignal.timeout(10000)]),
    )
      .then((next) => {
        if (!c.signal.aborted) receive(next)
      })
      .catch((e) => {
        if (!c.signal.aborted) fail(e.message)
      })
    return () => c.abort()
  }, [target, retry])
  const values = Object.fromEntries(changes.map(({ key, value }) => [key, parse(value)]))
  const matches = delivery?.rules.filter((r) => !values.provider || r.provider === values.provider) ?? []
  const existing = matches.find((r) => r.id === ruleId)
  const { signed: _, ...rule } = existing || {
    ...newDeliveryDraft(location.protocol === 'https:' ? location.origin : ''),
    signed: false,
  }
  const config = state.qualityAutomation?.config ?? defaultAutomation
  const gate = state.release?.config ?? defaultReleaseConfig
  const original: Record<string, unknown> =
    target === 'release'
      ? gate
      : target === 'policy'
        ? state.policy
        : target === 'quality'
          ? { ...config, ...config.thresholds }
          : { ...rule, ...Object.fromEntries(deliveryEvents.map((e) => [e, rule.events.includes(e)])) }
  const blocked =
    target === 'release' && !admin
      ? '仅管理员可配置上线门禁'
      : target === 'delivery' && delivery && !existing && !admin
        ? matches.length
          ? '请先选择一条通知规则'
          : '请管理员先接入相应的群机器人'
        : ''
  const display = (key: string, value: unknown) =>
    tr(textValues[String(value)] ?? String(value)) +
    (value != null && ['sampleRate', 'minPassRate', 'confidence'].includes(key) ? '%' : '')
  function apply() {
    if (blocked) return
    // A distinct history entry protects the previous visit's unsaved editor.
    if (target === 'release' && admin) {
      navigateHash('policies?tab=release', false, true)
      seedVisitState('assistant.release', { ...gate, ...values })
    } else if (target === 'policy') {
      navigateHash('quality?tab=policy', false, true)
      seedVisitState('quality.candidate', { ...state.policy, ...values })
    } else if (target === 'quality') {
      const { minPassRate, maxRegressions, ...fields } = values
      const thresholds = {
        ...config.thresholds,
        ...(minPassRate === undefined ? {} : { minPassRate }),
        ...(maxRegressions === undefined ? {} : { maxRegressions }),
      }
      navigateHash('quality?tab=automation', false, true)
      seedVisitState('qa.draft', {
        revision: state.qualityAutomation?.revision ?? 0,
        config: { ...config, ...fields, thresholds },
      })
    } else if (target === 'delivery' && delivery) {
      const events = deliveryEvents.filter((k) => values[k] ?? rule.events.includes(k))
      const draft = {
        ...rule,
        events,
        provider: values.provider ?? rule.provider,
        reminderMinutes: values.reminderMinutes ?? rule.reminderMinutes,
      }
      navigateHash('quality?tab=challenges', false, true)
      seedVisitState('assistant.delivery', { draft, version: delivery.version })
    } else return
    finish()
  }
  return (
    <>
      <div className="ops-heading">
        <Sparkles size={15} />
        {tr(titles[target])}
      </div>
      <p className="ops-summary">{summary}</p>
      {target === 'delivery' &&
        (error ? (
          <button
            className="btn"
            onClick={() => {
              fail('')
              reload(retry + 1)
            }}
          >
            {tr(error)} · {tr('重试')}
          </button>
        ) : delivery ? (
          <select aria-label={tr('通知规则')} value={ruleId} onChange={(e) => select(e.target.value)}>
            <option value="">{tr(admin ? '新建规则（默认停用）' : '选择通知规则')}</option>
            {matches.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </select>
        ) : (
          <small>{tr('正在读取通知规则')}</small>
        ))}
      {target !== 'guide' && (
        <>
          <dl>
            {changes.map(({ key, value }) => (
              <div key={key}>
                <dt>{tr(labels[key])}</dt>
                <dd>
                  {!(target === 'delivery' && !existing) &&
                    (original[key] === values[key] ? (
                      <span>{tr('已符合')}</span>
                    ) : (
                      <>
                        <span>{display(key, original[key])}</span>
                        <ArrowRight size={12} />
                      </>
                    ))}
                  <strong>{display(key, value)}</strong>
                </dd>
              </div>
            ))}
          </dl>
          {blocked ? (
            <p className="ops-warn">{tr(blocked)}</p>
          ) : (
            <>
              {target === 'release' && !gate.enabled && values.enabled === undefined && (
                <small>{tr('上线门禁当前关闭，保存这些参数不会启用门禁。')}</small>
              )}
              <small>
                {tr(
                  target === 'policy'
                    ? '将进入策略对比评测，请先验证候选策略。'
                    : '填入后仍需在配置页核对并保存。',
                )}
              </small>
              <button className="btn primary" onClick={apply} disabled={target === 'delivery' && !delivery}>
                {tr('填入草稿')}
                <ArrowRight size={15} />
              </button>
            </>
          )}
        </>
      )}
    </>
  )
}

export function OpsAssistant({ user, state, page, sub, suspended }: PageProps & { suspended: boolean }) {
  const tr = useT()
  const lang = useContext(Language)
  const [open, show] = useState(false)
  const [driver, choose] = useState('token')
  const [prompt, write] = useState('')
  const [pair, pairing] = useState<Pair>()
  const [proposal, suggest] = useState<CopilotProposal>()
  const [usage, setUsage] = useState<TokenCounts>()
  const [source, from] = useState('')
  const [busy, wait] = useState(false)
  const copyAttempt = useRef(0)
  const [copied, setCopied] = useState<boolean>()
  const [read, setRead] = useState(false)
  const [error, fail] = useState('')
  const [remaining, count] = useState(300)
  const trigger = useRef<HTMLButtonElement>(null)
  const controller = useRef<AbortController | null>(null)
  const polling = useRef<AbortController | null>(null)
  const editor = useRef<HTMLTextAreaElement>(null)
  const panel = useRef<HTMLElement>(null)
  const model = state.models.find((m) => m.active && m.kind === 'chat')
  const external = driver === 'token'
  const context =
    page +
    (['automation', 'policy', 'challenges', 'release', 'policies', 'metrics', 'evidence'].includes(sub || '')
      ? ' / ' + sub
      : '')
  const local = driver === 'dashboard'
  const inactive = busy || !prompt.trim() || (!external && !local && !model)
  const sample =
    page === 'trace' || page === 'models'
      ? '大盘只看近24小时模型成功率和模型 P95'
      : page === 'executions'
        ? '大盘只看近7天执行任务、待审批任务和执行失败'
        : page === 'overview' && user?.role === 'admin'
          ? '大盘只看近24小时模型成功率、模型 P95和待审发布'
          : '大盘只看近24小时活跃会话、未承接意图和人工接待占比'
  useEffect(() => {
    function customize() {
      if (!busy && !proposal && !pair) {
        choose('dashboard')
        fail('')
        if (!prompt) write(tr(sample))
      }
      show(true)
    }
    window.addEventListener('servicecat-dashboard-assistant', customize)
    return () => window.removeEventListener('servicecat-dashboard-assistant', customize)
  }, [sample, prompt, pair, proposal, busy, tr])
  function minimize() {
    show(false)
    trigger.current?.focus({ preventScroll: true })
  }
  useEffect(() => {
    if (!open || suspended) return
    const focusTarget = editor.current ?? panel.current
    focusTarget?.focus({ preventScroll: true })
    function key(e: KeyboardEvent) {
      if (e.key === 'Escape' && !e.isComposing && !document.querySelector('dialog[open]')) minimize()
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [open, suspended])
  useEffect(() => () => controller.current?.abort(), [])
  useEffect(() => {
    function openTokenPlan() {
      // Preserve an in-flight request or a proposal that is still under review.
      if (!busy && !pair && !proposal) {
        choose('token')
        fail('')
      }
      show(true)
    }
    window.addEventListener('servicecat-open-token-plan', openTokenPlan)
    return () => window.removeEventListener('servicecat-open-token-plan', openTokenPlan)
  }, [busy, pair, proposal])
  useEffect(() => {
    if (!pair) return
    const { id, expiresAt } = pair
    const c = (polling.current = new AbortController())
    let timer: number
    function tick() {
      count(Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000)))
      if (pair?.cancellation === 'failed' && Date.now() >= expiresAt)
        pairing((current) => (current?.id === id ? undefined : current))
    }
    const clock = window.setInterval(tick, 1000)
    tick()
    async function poll() {
      try {
        const result = await api<{
          status: 'waiting' | 'read' | 'ready'
          proposal?: CopilotProposal
          usage?: TokenCounts
        }>('/copilot/status', { id }, 'POST', AbortSignal.any([c.signal, AbortSignal.timeout(6000)]))
        if (c.signal.aborted) return
        fail('')
        setRead(result.status === 'read')
        if (result.status === 'ready' && result.proposal) {
          setUsage(result.usage)
          suggest(result.proposal)
          pairing(undefined)
          return
        }
      } catch (e) {
        if (c.signal.aborted) return
        if ((e instanceof ApiError && e.status < 500) || Date.now() >= expiresAt) {
          fail((e as Error).message)
          pairing(undefined)
          return
        }
        fail('连接中断，正在重试')
      }
      timer = window.setTimeout(poll, open ? 1400 : 4500)
    }
    if (!pair.cancellation) void poll()
    return () => {
      c.abort()
      polling.current = null
      clearInterval(clock)
      clearTimeout(timer)
    }
  }, [pair, open])
  async function start() {
    if (inactive || controller.current) return
    const c = (controller.current = new AbortController())
    wait(true)
    fail('')
    setRead(false)
    setUsage(undefined)
    ++copyAttempt.current
    setCopied(undefined)
    const input = { prompt: prompt.trim(), lang, context }
    try {
      if (local) {
        const { dashboardSuggestion, dashboardAllowed } = await import('../copilot')
        if (c.signal.aborted) return
        const changes = dashboardSuggestion(prompt.trim())
        if (!changes) throw Error(tr('请明确要展示的指标和时间范围，或选择上方示例。'))
        if (!dashboardAllowed({ target: 'dashboard', changes, summary: 'dashboard' }, user?.role ?? ''))
          throw Error(tr('建议包含当前角色不可用的指标'))
        previewDashboard(changes)
        show(false)
        reset()
      } else if (external) {
        const result = await api<Pair>(
          '/copilot/pair',
          input,
          'POST',
          AbortSignal.any([c.signal, AbortSignal.timeout(10000)]),
        )
        if (c.signal.aborted) return
        pairing(result)
        void copy(result)
      } else if (model) {
        const result = await api<{ proposal: CopilotProposal; model: string; usage?: TokenCounts }>(
          '/copilot/suggest',
          { ...input, modelId: model.id },
          'POST',
          AbortSignal.any([c.signal, AbortSignal.timeout(50000)]),
        )
        setUsage(result.usage)
        from(result.model)
        suggest(result.proposal)
      }
    } catch (e) {
      if (!c.signal.aborted) fail((e as Error).message)
    } finally {
      controller.current = null
      wait(false)
    }
  }
  async function cancel() {
    if (!pair || pair.cancellation === 'pending' || controller.current) return
    // A ready response may already be in transit. Stop consuming proposals
    // immediately, even if the cancellation receipt is delayed or lost.
    polling.current?.abort()
    const c = (controller.current = new AbortController())
    pairing({ ...pair, cancellation: 'pending' })
    fail('')
    try {
      await api(
        '/copilot/cancel',
        { id: pair.id },
        'POST',
        AbortSignal.any([c.signal, AbortSignal.timeout(6000)]),
      )
      pairing((current) => (current?.id === pair.id ? undefined : current))
    } catch (e) {
      if (c.signal.aborted) return
      // Retrying after a lost receipt returns 404 for the already revoked code.
      const gone = e instanceof ApiError && e.status === 404
      pairing((current) =>
        current?.id !== pair.id ? current : gone ? undefined : { ...current, cancellation: 'failed' },
      )
    } finally {
      controller.current = null
    }
  }
  async function copy(request: Pair) {
    const attempt = ++copyAttempt.current
    let success = false
    try {
      await navigator.clipboard.writeText(command(request.code))
      success = true
    } catch {
      // Some browsers require a second click after the network round trip.
    }
    if (attempt === copyAttempt.current) setCopied(success)
  }
  function reset() {
    suggest(undefined)
    fail('')
    write('')
    requestAnimationFrame(() => editor.current?.focus())
  }
  const name = tr('运营助手')
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={'ops-launch' + (proposal ? ' ready' : '')}
        aria-label={name}
        title={name}
        aria-expanded={open}
        aria-controls={open ? 'ops-panel' : undefined}
        onClick={() => (open ? minimize() : show(true))}
      >
        <CatMark />
        {busy || pair ? <LoaderCircle className="ops-spin" size={16} /> : proposal && <Check size={16} />}
      </button>
      {open &&
        createPortal(
          <aside
            id="ops-panel"
            ref={panel}
            inert={suspended}
            role="dialog"
            tabIndex={-1}
            aria-label={name}
            className="ops-panel"
          >
            <header>
              <CatMark />
              <b>{name}</b>
              {(pair || proposal) && <small>{external ? tr('阿里云 Token Plan') : source}</small>}
              <button type="button" className="icon-btn" aria-label={tr('收起助手')} onClick={minimize}>
                <Minus size={18} />
              </button>
            </header>
            <div className="ops-body">
              {proposal || pair ? (
                <p className="ops-prompt">{prompt}</p>
              ) : (
                <>
                  <select
                    aria-label={tr('助手模型')}
                    value={driver}
                    onChange={(e) => {
                      choose(e.target.value)
                      fail('')
                    }}
                    disabled={busy}
                  >
                    <option value="token">{tr('阿里云 Token Plan')}</option>
                    <option value="dashboard">{tr('大盘快捷配置 · 本地解析')}</option>
                    <option value="workspace">
                      {tr('工作台模型')} · {model?.model || tr('未配置')}
                    </option>
                  </select>
                  {external && (
                    <details className="ops-setup">
                      <summary>{tr('如何启动个人会话？')}</summary>
                      <p>
                        {tr(
                          '在 Mac 上双击 scripts/servicecat-assistant.command，或在项目目录运行下方命令。仅首次启动需要输入密钥。',
                        )}
                      </p>
                      <code>bash sdk/servicecat-assistant/start.sh</code>
                      <p>{tr('仅在本机专用配置文件中保存明文密钥，仅本人可读写。')}</p>
                    </details>
                  )}
                  <div className="ops-heading">
                    <Sparkles size={16} />
                    {tr('想调整哪项配置？')}
                  </div>
                  <div className="ops-examples">
                    {(local
                      ? [
                          sample,
                          '大盘只看近24小时活跃会话和人工接待占比',
                          '大盘只看近7天意图完成率和未承接意图',
                        ]
                      : [sample, ...examples]
                    ).map((x) => (
                      <button
                        key={x}
                        disabled={busy}
                        onClick={() => {
                          write(tr(x))
                          editor.current?.focus()
                        }}
                      >
                        {tr(x)}
                        <ChevronRight size={13} />
                      </button>
                    ))}
                  </div>
                  <textarea
                    ref={editor}
                    rows={3}
                    disabled={busy}
                    maxLength={1200}
                    placeholder={tr('描述目标和具体数值，请勿输入密钥或客户信息')}
                    value={prompt}
                    aria-label={tr('配置需求')}
                    onChange={(e) => write(e.target.value)}
                    onKeyDown={(e) => {
                      if (!e.nativeEvent.isComposing && e.key === 'Enter' && (e.ctrlKey || e.metaKey))
                        void start()
                    }}
                  />
                  <small>
                    {tr(
                      local
                        ? '仅在当前浏览器解析，确认保存后生效。'
                        : external
                          ? '请在个人会话中运行配对指令。仅共享本次需求、语言和页面类型。'
                          : '本次输入、语言和页面类型将发送给当前工作台模型。',
                    )}
                  </small>
                  <button className="btn primary" disabled={inactive} onClick={start}>
                    {busy ? <LoaderCircle className="ops-spin" size={15} /> : <CornerDownLeft size={15} />}
                    {tr(
                      busy ? '正在处理' : local ? '预览大盘' : external ? '生成并复制指令' : '生成配置建议',
                    )}
                  </button>
                </>
              )}
              {pair && (
                <>
                  <div className="ops-heading">
                    {read ? <LoaderCircle className="ops-spin" size={15} /> : <Copy size={15} />}
                    <span role="status">{tr(pairingStatus(pair, read, !!copied))}</span>
                    <time>
                      {Math.floor(remaining / 60)}:{String(remaining % 60).padStart(2, '0')}
                    </time>
                  </div>
                  {pair.cancellation ? (
                    pair.cancellation === 'failed' && (
                      <p className="ops-warn" role="alert">
                        {tr('未收到取消确认，请重试取消。已停止接收本次建议。')}
                      </p>
                    )
                  ) : read ? (
                    <p>{tr('请在个人会话中确认提交建议。收到建议后会在这里显示，配置不会自动保存。')}</p>
                  ) : (
                    <>
                      <ol>
                        <li>
                          {tr('如果还没有打开个人会话，请在项目目录运行')}
                          <code>bash sdk/servicecat-assistant/start.sh</code>
                        </li>
                        <li>{tr('将指令粘贴到个人会话，按回车并确认读取需求。')}</li>
                      </ol>
                      <small>{tr('指令含一次性配对码，5 分钟有效。请勿转发。')}</small>
                    </>
                  )}
                  {!pair.cancellation && !read && copied === false && (
                    <>
                      <small>{tr('浏览器未能复制，请手动复制下方指令。')}</small>
                      <textarea
                        aria-label={tr('手动复制指令')}
                        rows={2}
                        readOnly
                        value={command(pair.code)}
                        onFocus={(e) => e.target.select()}
                      />
                    </>
                  )}
                  <div className="ops-actions">
                    <button className="btn" onClick={cancel} disabled={pair.cancellation === 'pending'}>
                      {tr('取消配对')}
                    </button>
                    {!pair.cancellation && !read && (
                      <button
                        className="btn primary"
                        aria-label={tr('复制指令')}
                        onClick={() => void copy(pair)}
                      >
                        {copied ? <Check size={15} /> : <Copy size={15} />}
                        {tr(copied ? '再次复制' : '复制指令')}
                      </button>
                    )}
                  </div>
                </>
              )}
              {proposal && (
                <>
                  <small className="ops-usage">
                    {!usage || (usage.input == null && usage.output == null && usage.total == null)
                      ? tr(external ? '个人配对未返回 Token 用量' : '模型未上报 Token 用量')
                      : [
                          tr('输入 Token') + ' ' + formatCount(usage, 'input'),
                          tr('输出 Token') + ' ' + formatCount(usage, 'output'),
                          tr('总 Token') + ' ' + formatCount(usage, 'total'),
                        ].join(' · ')}
                  </small>
                  {!!usage?.estimated?.length && (
                    <small>
                      {tr(
                        external
                          ? '≈ 仅估算配对时可见的需求与建议，不包含外部会话中的隐藏上下文。'
                          : estimateNote(usage),
                      )}
                    </small>
                  )}
                  {proposal.target === 'dashboard' ? (
                    <>
                      <p className="ops-summary">{proposal.summary}</p>
                      <button
                        className="btn primary"
                        onClick={() => {
                          previewDashboard(proposal.changes)
                          reset()
                          show(false)
                        }}
                      >
                        {tr('预览大盘')}
                        <ArrowRight size={15} />
                      </button>
                    </>
                  ) : (
                    <Review
                      state={state}
                      user={user}
                      proposal={proposal}
                      finish={() => {
                        reset()
                        show(false)
                      }}
                    />
                  )}
                  <div className="ops-actions ops-revise">
                    <button
                      className="btn"
                      onClick={() => {
                        suggest(undefined)
                        requestAnimationFrame(() => editor.current?.focus())
                      }}
                    >
                      {tr('修改需求')}
                    </button>
                    <button className="btn" onClick={reset}>
                      <RotateCcw size={14} />
                      {tr('重新提问')}
                    </button>
                  </div>
                </>
              )}
              {error && (
                <p role="alert" className="ops-warn">
                  {tr(error)}
                </p>
              )}
            </div>
          </aside>,
          document.body,
        )}
    </>
  )
}
