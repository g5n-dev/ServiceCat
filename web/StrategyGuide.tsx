import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowRight, ChevronDown, ChevronRight, SlidersHorizontal } from 'lucide-react'
import {
  defaultStrategyGuide,
  guideTracks,
  optionalSteps,
  type GuideTrack,
  type StrategyGuide,
  type OptionalStep,
} from '../strategyGuide'
import type { Policy } from '../shared'
import type { PolicyReport } from '../quality'
import { useT } from './i18n'
import { api, Modal, toast, type PageProps } from './ui'
import { currentDraft, navigateHash, seedVisitState, useVisitState } from './navigation'
import { promptTab } from './phraseScenes'
import './strategy-guide.css'

const tracks = {
  policy: ['运行策略', 'policies'],
  interruption: ['打断策略', 'voice?tab=interruptions'],
  phrases: ['提示词与话术', 'quality?tab=phrase.waiting'],
  cards: ['卡片设计', 'cards'],
  intents: ['意图管理', 'intents'],
  quality: ['质检自动化', 'quality?tab=automation'],
  avatar: ['虚拟形象设置', 'policies?tab=avatar'],
} as const
const labels = {
  train: '偏好训练',
  invoke: '调用调试',
  configure: '策略配置',
  validate: '验证评测',
  publish: '发布上线',
  observe: '指标观测',
  experiment: 'A/B 实验',
}
type Step = keyof typeof labels
const steps = Object.keys(labels) as Step[]
type Context = {
  track: GuideTrack
  step: Step
  editor?: string
  distance?: number
  candidate?: Policy
  reportId?: string
  releaseDistance?: number
}
function initial({ page, sub }: PageProps): Context | undefined {
  if (page === 'policies' && sub === 'release') return { track: 'policy', step: 'publish' }
  if (page === 'quality' && sub === 'ab') return { track: 'policy', step: 'experiment' }
  if (page === 'quality' && sub === 'policy') return { track: 'policy', step: 'validate' }
  if (page === 'quality' && sub === 'metrics') return { track: 'policy', step: 'observe' }
  if (page === 'deployment') return { track: 'policy', step: 'publish' }
  const track =
    page === 'policies'
      ? sub === 'avatar'
        ? 'avatar'
        : 'policy'
      : page === 'voice' && sub === 'interruptions'
        ? 'interruption'
        : page === 'quality' && promptTab(sub)
          ? 'phrases'
          : page === 'quality' && sub === 'automation'
            ? 'quality'
            : page === 'cards' || page === 'intents'
              ? page
              : undefined
  return track ? { track, step: 'configure', editor: location.hash.slice(1), distance: 0 } : undefined
}
const checks = {
  interruption: [
    '核对打断试验和独立验证。保护开启时，新增退步会阻止保存。',
    '保存设置后在当前工作空间生效。可通过版本快照恢复打断设置。',
  ],
  phrases: [
    '对照线上与草稿，检查变量、垫词和回复。模型对比可能产生费用。',
    '先保存草稿，再确认发布。可从话术历史恢复。',
  ],
  cards: ['在预览中切换样例和宽度，核对字段与按钮。', '保存草稿后确认发布卡片。已发出的消息保持原样。'],
  intents: ['在测试评估中核对路由和优先级。', '编辑意图并确认保存后生效。建议先创建版本快照。'],
  quality: ['先预览命中范围，再核对质检规则。', '保存质检配置后生效。执行质检需要单独确认。'],
  avatar: ['在预览区检查形象和配色。', '选择目标智能体并保存形象。'],
} as const
const previewSelectors = {
  interruption: '.ip-decision',
  phrases: '.ps-preview',
  cards: '.cd-preview',
  quality: '.qa-preview',
  avatar: '.avatar-preview',
  intents: '.st-list',
}
function Settings({ config, track, close }: { config: StrategyGuide; track: GuideTrack; close: () => void }) {
  const tr = useT()
  const [draft, set] = useState(config)
  const [busy, lock] = useState(false)
  const [error, fail] = useState('')
  const hidden = draft.hidden[track] ?? []
  const stale = config.version !== draft.version
  function toggle(step: OptionalStep) {
    const next = hidden.includes(step) ? hidden.filter((key) => key !== step) : [...hidden, step]
    const entries = { ...draft.hidden }
    if (next.length) entries[track] = next
    else delete entries[track]
    set({ ...draft, hidden: entries })
  }
  async function save() {
    if (stale || busy) return
    lock(true)
    try {
      await api('/quality/release/guide', draft, 'POST', AbortSignal.timeout(12000))
      toast(tr('流程指引已保存'))
      close()
    } catch (e) {
      fail((e as Error).message)
    } finally {
      lock(false)
    }
  }
  return (
    <Modal title={tr('配置流程指引')} onClose={() => !busy && close()}>
      <div className="sg-dialog">
        <b>
          {tr(tracks[track][0])} · v{draft.version}
        </b>
        <p>
          {tr('设置当前工作空间中此类策略的可见步骤。配置、验证和上线始终保留。此处不会修改门禁或审批。')}
        </p>
        <div className="sg-options">
          {optionalSteps.map((key) => (
            <label key={key}>
              <input
                type="checkbox"
                checked={!hidden.includes(key)}
                disabled={busy || stale}
                onChange={() => toggle(key)}
              />
              {tr(labels[key])}
            </label>
          ))}
        </div>
        {(stale || error) && <p role="alert">{tr(stale ? '流程指引已更新，请刷新后重试' : error)}</p>}
        <footer>
          <button className="btn" onClick={close} disabled={busy}>
            {tr('取消')}
          </button>
          <button
            className="btn primary"
            disabled={
              stale ||
              busy ||
              optionalSteps.every(
                (key) => hidden.includes(key) === (config.hidden[track] ?? []).includes(key),
              )
            }
            onClick={save}
          >
            {tr('保存指引')}
          </button>
        </footer>
      </div>
    </Modal>
  )
}

export function ProcessGuide(props: PageProps) {
  const tr = useT()
  const [entry] = useVisitState<Context | undefined>('guide.context', () => initial(props))
  const [modal, open] = useState<'choose' | 'settings' | 'validate' | 'publish'>()
  const rail = useRef<HTMLDivElement>(null)
  const config = props.state.strategyGuide ?? defaultStrategyGuide
  useLayoutEffect(() => {
    const area = rail.current
    const item = area?.querySelector<HTMLElement>('[aria-current=location]')
    if (!area || !item) return
    const center = () => {
      area.scrollLeft = item.offsetLeft - (area.clientWidth - item.offsetWidth) / 2
    }
    center()
    const observer = new ResizeObserver(center)
    observer.observe(area)
    return () => observer.disconnect()
  }, [entry, config.version])
  if (!entry) return null
  const context = entry
  const { track, step } = entry
  const hidden: readonly Step[] = config.hidden[track] ?? []
  const visible = steps.filter((s) => !hidden.includes(s))
  const close = () => open(undefined)
  const editor = context.editor ?? tracks[track][1]
  const inEditor = location.hash.slice(1) === editor
  function edit() {
    if (inEditor) return
    if (context.distance && context.editor) history.go(-context.distance)
    else navigateHash(editor)
  }
  function go(next: Step) {
    if (next === 'configure') return edit()
    if (next === step && props.page !== 'deployment') return
    // Go back to the actual request and its drafts. The same report may
    // already have been resubmitted as a different release request.
    if (next === 'publish' && context.releaseDistance) return history.go(-context.releaseDistance)
    if (track !== 'policy' && (next === 'publish' || (next === 'validate' && track !== 'intents'))) {
      open(next)
      return
    }
    const report =
      props.page === 'quality' && props.sub === 'policy'
        ? currentDraft<PolicyReport>('quality.report')
        : undefined
    const reportId =
      report?.id ??
      (props.page === 'quality' && (props.sub === 'policy' || props.sub === 'ab')
        ? props.id
        : context.reportId)
    const releasing = props.page === 'policies' && props.sub === 'release'
    const inspecting = next === 'observe' || next === 'invoke' || next === 'train'
    const candidate =
      track === 'policy' && inEditor
        ? (currentDraft<Policy>('policy') ?? props.state.policy)
        : props.page === 'quality' && props.sub === 'policy'
          ? (currentDraft<Policy>('quality.candidate') ?? report?.candidate)
          : context.candidate
    const target = {
      train: 'evaluations?tab=evidence',
      invoke: track === 'avatar' ? 'simulator?tab=avatar' : 'simulator?tab=phone',
      validate: track === 'intents' ? 'evaluations' : 'quality?tab=policy',
      publish: 'policies' + (reportId ? '/' + encodeURIComponent(reportId) : '') + '?tab=release',
      observe: 'quality?tab=metrics',
      experiment: 'quality?tab=ab',
    }[next]
    navigateHash(target, false, true)
    seedVisitState('guide.context', {
      ...context,
      candidate,
      reportId,
      releaseDistance:
        inspecting && (releasing || context.releaseDistance) ? (context.releaseDistance ?? 0) + 1 : undefined,
      step: next,
      distance: context.editor ? (context.distance ?? 0) + 1 : undefined,
    } satisfies Context)
    if (next === 'train') seedVisitState('ev.view', 'preference')
    if (next === 'experiment' && candidate) seedVisitState('ab.candidate', candidate)
    if (candidate && next === 'validate') seedVisitState('quality.candidate', candidate)
  }
  const dialog =
    modal === 'settings' ? (
      <Settings config={config} track={track} close={close} />
    ) : modal === 'choose' ? (
      <Modal title={tr('切换策略流程')} onClose={close}>
        <div className="sg-dialog">
          <p>{tr('选择要配置的策略。训练使用人工偏好样本，观测显示实际轮次，实验比较运行策略。')}</p>
          <div className="sg-options">
            {guideTracks.map((key) => (
              <button
                className="btn"
                key={key}
                aria-pressed={key === track}
                onClick={() => {
                  close()
                  if (key === track) edit()
                  else navigateHash(tracks[key][1])
                }}
              >
                {tr(tracks[key][0])}
              </button>
            ))}
          </div>
        </div>
      </Modal>
    ) : modal && track !== 'policy' ? (
      <Modal title={tr(labels[modal])} onClose={close}>
        <div className="sg-dialog">
          <b>{tr(tracks[track][0])}</b>
          <p>{tr(checks[track][modal === 'validate' ? 0 : 1])}</p>
          <footer>
            <button className="btn" onClick={close}>
              {tr('取消')}
            </button>
            <button
              className="btn primary"
              onClick={() => {
                close()
                if (!inEditor) return edit()
                const selector =
                  modal === 'validate'
                    ? previewSelectors[track]
                    : track === 'cards'
                      ? '.cd-bar .btn.primary'
                      : '.page-head .btn.primary'
                const element = document.querySelector<HTMLElement>('.content ' + selector)
                requestAnimationFrame(() => {
                  element?.scrollIntoView({ block: 'center' })
                  element?.focus({ preventScroll: true })
                })
              }}
            >
              {tr(!inEditor ? '返回策略配置' : modal === 'validate' ? '定位验证区域' : '定位发布操作')}
              <ArrowRight size={14} />
            </button>
          </footer>
        </div>
      </Modal>
    ) : null
  return (
    <nav className="sg-bar" aria-label={tr('策略流程指引')}>
      <button
        className="sg-track"
        aria-label={tr('切换策略流程')}
        aria-haspopup="dialog"
        onClick={() => open('choose')}
      >
        <span>{tr(tracks[track][0])}</span>
        <ChevronDown size={13} />
      </button>
      <div className="sg-steps" ref={rail}>
        {visible.map((s, i) => (
          <div key={s}>
            {i > 0 && <ChevronRight size={12} />}
            <button
              aria-label={tr('前往流程') + ' · ' + tr(labels[s])}
              aria-current={step === s ? 'location' : undefined}
              aria-disabled={step === s && props.page !== 'deployment'}
              onClick={() => go(s)}
            >
              <span>{i + 1}</span>
              {tr(labels[s])}
            </button>
          </div>
        ))}
      </div>
      {props.user?.role === 'admin' && (
        <button
          className="sg-settings"
          aria-label={tr('配置流程指引')}
          title={tr('配置流程指引')}
          onClick={() => open('settings')}
        >
          <SlidersHorizontal size={15} />
        </button>
      )}
      {dialog && createPortal(dialog, document.body)}
    </nav>
  )
}
