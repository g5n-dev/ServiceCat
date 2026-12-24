import { useState } from 'react'
import { ChevronDown, ChevronRight, Wrench } from 'lucide-react'
import type { Turn } from '../turns'
import type { TurnCall } from '../routing'
import { type PageProps, Json, Status } from './ui'
import { ToolResult } from './ToolResult'
import { useT } from './i18n'
import './turn-tools.css'

const phase = { partial: '临时预取', final: '正式预取', binding: '参数预绑定', direct: '直接调度' }
const outcome = {
  prepared: '已准备',
  reused: '已复用',
  discarded: '已丢弃',
  stale: '已失效',
  dispatched: '已调度',
  miss: '未命中',
}
const reasons: Record<string, string> = {
  human: '人工接管',
  configured: '按设备配置',
  policy: '业务规则优先',
  greeting: '问候语一致',
  disagreement: '识别不一致',
  unavailable: '端到端不可用',
  timeout: '仲裁超时',
}

export function PreparationLog({ calls, dropped = 0 }: { calls: TurnCall[]; dropped?: number }) {
  const tr = useT()
  return (
    <div className="tt-reads">
      {calls.map((c, i) => (
        <div key={i} data-state={c.outcome}>
          <span>
            {tr(phase[c.phase])}
            {c.phase === 'partial' ? ' · v' + c.revision : ''}
          </span>
          <code>{c.capabilityId}</code>
          <b>{tr(outcome[c.outcome])}</b>
          <small title={c.phase === 'direct' ? tr('从规划开始到首次调度') : tr('准备耗时')}>
            {c.durationMs} ms
          </small>
        </div>
      ))}
      {!!dropped && (
        <small>
          {tr('更早的调用摘要已省略')} · {dropped}
        </small>
      )}
    </div>
  )
}

export function TurnTools({ turn, state, go }: { turn: Turn } & Pick<PageProps, 'state' | 'go'>) {
  const tr = useT()
  const [expanded, set] = useState('')
  const [limit, more] = useState(8)
  const plan = turn.input.caseInfo?.dispatch
  const jobs = turn.jobs
  const decision = turn.events.find((e) => e.type === 'voice.arbitrated')?.data
  if (!decision && !jobs.length && !plan?.calls?.length) return null
  const counts = plan?.calls?.filter((c) => c.phase !== 'direct').length || 0
  return (
    <section className="tt-panel">
      <div className="td-heading">
        <h3>
          <Wrench size={16} />
          {tr('工具与预取')}
        </h3>
        <small>
          {tr('任务')} {jobs.length} · {tr('预处理')} {counts}
        </small>
      </div>
      {decision && (
        <p className="tt-route">
          {tr('语音仲裁')} · {tr(decision.engine === 'realtime' ? '端到端' : '级联')} ·{' '}
          {String(decision.provider)} · {tr(reasons[String(decision.reason)] ?? String(decision.reason))}
        </p>
      )}
      {!!plan?.calls?.length && <PreparationLog calls={plan.calls} dropped={plan.dropped} />}
      {jobs.slice(0, limit).map((job) => {
        const open = job.id === expanded
        const cap = state.capabilities.find((c) => c.id === job.capabilityId)
        const dep = typeof job.dependsOn === 'string' ? job.dependsOn : undefined
        const duration = ['completed', 'failed', 'cancelled', 'uncertain'].includes(job.status)
          ? Math.max(0, job.updatedAt - job.createdAt)
          : undefined
        return (
          <div key={job.id} className="tt-job">
            <button className="tt-row" aria-expanded={open} onClick={() => set(open ? '' : job.id)}>
              {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
              <span>
                <b>{cap?.name || job.capabilityId}</b>
                <code>{job.capabilityId}</code>
              </span>
              <Status value={job.status} />
              <small title={tr('创建至结束，含等待')}>
                {duration === undefined ? '—' : duration + ' ms'}
              </small>
            </button>
            {open && (
              <div className="tt-data">
                <div>
                  <b>
                    {tr('尝试次数')} · {job.attempts}
                  </b>{' '}
                  <button
                    className="tm-related"
                    data-anchor={'job-' + job.id}
                    onClick={() => go('executions', job.id)}
                  >
                    {tr('查看任务')} ↗
                  </button>
                </div>
                <code>{job.id}</code>
                {dep && (
                  <button className="tm-related" onClick={() => go('executions', dep)}>
                    {tr('前置任务')} · {dep}
                  </button>
                )}
                {job.error && (
                  <p role="alert" className="danger">
                    {job.error}
                  </p>
                )}
                <small>{tr('输入参数')}</small>
                <Json value={job.input} />
                {(job.resultDeferred === true || job.result !== undefined) && (
                  <>
                    <small>{tr('返回结果')}</small>
                    {job.resultDeferred === true ? <ToolResult id={job.id} /> : <Json value={job.result} />}
                  </>
                )}
              </div>
            )}
          </div>
        )
      })}
      {jobs.length > limit && (
        <button className="btn sm" onClick={() => more(limit + 8)}>
          {tr('加载更多')} · {jobs.length - limit}
        </button>
      )}
    </section>
  )
}
