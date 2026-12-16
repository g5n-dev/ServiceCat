import { useEffect, useRef, useState } from 'react'
import { AlertTriangle, LoaderCircle } from 'lucide-react'
import type { DocumentScope, Review, ReviewCapacity } from '../replyChecks'
import { api, Modal } from './ui'
import { useT } from './i18n'
import './review-retention.css'

type Request = {
  run: string
  revision: string
  version: string
  samples: string[]
  documentScope?: DocumentScope
  confirm?: boolean
  modelId?: string
}
type Pending = { input: Request; impact: ReviewCapacity }

const categories = [
  ['manual', '人工复核'],
  ['voted', '偏好关联'],
  ['documents', '文档核查'],
  ['ai', 'AI 评分'],
] as const

function Confirmation({
  plan,
  busy,
  cancel,
  approve,
}: {
  plan: Pending
  busy: boolean
  cancel: () => void
  approve: () => void
}) {
  const tr = useT()
  const { input, impact: p } = plan
  return (
    <Modal
      width={670}
      title={tr('确认质检留存影响')}
      onClose={() => {
        if (!busy) cancel()
      }}
    >
      <div className="rr" aria-busy={busy}>
        <div className="rr-head">
          <AlertTriangle size={18} />
          <div>
            <strong>
              {tr('将移除最早的质检记录')} · {p.evict}
            </strong>
            <p>{tr('移除后无法恢复。取消可保留现有记录。')}</p>
          </div>
        </div>
        <div className="rr-counts">
          <span>
            {tr('租户已用')}{' '}
            <b>
              {p.used} / {p.limit}
            </b>
          </span>
          <span>
            {tr('本次新增')} <b>{p.incoming}</b> · {input.run}
          </span>
        </div>
        <div className="rr-summary">
          {categories.map(([key, label]) => (
            <span key={key}>
              {tr(label)} <b>{p[key]}</b>
            </span>
          ))}
        </div>
        <small>
          {tr('同一条记录可以属于多类。')}{' '}
          {p.votes > 0 && (
            <>
              {tr('关联偏好票')} {p.votes} · {tr('保留投票，重新训练时可用的质检依据可能变化。')}
            </>
          )}
        </small>
        <h3>{tr('受影响的批次和规则版本')}</h3>
        <div className="rr-scroll" role="region" tabIndex={0} aria-label={tr('受影响的批次和规则版本')}>
          {p.groups.map((g) => (
            <div className="rr-item" key={JSON.stringify([g.run, g.version])}>
              <div>
                <b>{g.run}</b> <span>V{g.version}</span>{' '}
                <strong>
                  {tr('将移除')} {g.count}
                </strong>
              </div>
              <small>
                {categories
                  .filter(([key]) => g[key])
                  .map(([key, label]) => tr(label) + ' ' + g[key])
                  .join(' · ') || tr('常规质检')}
              </small>
            </div>
          ))}
        </div>
        {input.confirm && (
          <p className="rr-paid">
            {tr('确认后才会调用模型。评分期间若留存范围改变，结果不会写入，模型调用仍可能计费。')}
          </p>
        )}
        <div className="rr-buttons">
          <button type="button" className="btn" disabled={busy} onClick={cancel}>
            {tr('取消')}
          </button>
          <button type="button" className="btn primary" disabled={busy} onClick={approve}>
            {busy && <LoaderCircle size={14} className="spin" />}
            {tr('确认替换并记录')}
          </button>
        </div>
      </div>
    </Modal>
  )
}

// Only the frozen, previewed input may be submitted from a confirmation.
// Closing or switching batches during a slow preview must not start a write.
export function useReviewRun(
  accept: (records: Review[], count: number) => void,
  reject: (error: unknown) => void,
) {
  const [plan, show] = useState<Pending>()
  const [busy, wait] = useState(false)
  const pending = useRef<AbortController | null>(null)
  useEffect(() => () => pending.current?.abort(), [])
  async function run(input: Request, revision?: string) {
    if (pending.current || (plan && !revision)) return
    const controller = (pending.current = new AbortController())
    const signal = (ms: number) => AbortSignal.any([controller.signal, AbortSignal.timeout(ms)])
    wait(true)
    try {
      if (!revision) {
        const impact = await api<ReviewCapacity>('/evidence/reviews/preview', input, 'POST', signal(15000))
        if (controller.signal.aborted) return
        if (impact.evict) {
          show({ input, impact })
          return
        }
      }
      const next = await api<Review[]>(
        '/evidence/reviews/run',
        revision ? { ...input, retentionRevision: revision } : input,
        'POST',
        signal(input.confirm ? 120000 : 15000),
      )
      if (controller.signal.aborted) return
      show(undefined)
      accept(next, input.samples.length)
    } catch (error) {
      if (controller.signal.aborted) return
      show(undefined)
      reject(error)
    } finally {
      if (!controller.signal.aborted) {
        pending.current = null
        wait(false)
      }
    }
  }
  const dialog = plan && (
    <Confirmation
      plan={plan}
      busy={busy}
      cancel={() => show(undefined)}
      approve={() => run(plan.input, plan.impact.revision)}
    />
  )
  return { run, busy, dialog }
}
