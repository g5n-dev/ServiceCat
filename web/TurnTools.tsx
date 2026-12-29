import { useState } from 'react'
import { ChevronDown, ChevronRight, ShieldCheck, Wrench } from 'lucide-react'
import type { TurnSafety } from '../agentPolicy'
import { citedSources, excerpt } from '../ruleCases'
import type { KnowledgeReference } from '../knowledge'
import type { Turn } from '../turns'
import { VoicePath, ModelPath } from './TurnRouting'
import type { TurnCall } from '../routing'
import { type PageProps, Json, Status } from './ui'
import { openKnowledgeHit } from './KnowledgeHit'
import { GraphPath, PassageLocation, RecallRankDetails } from './RecallRankDetails'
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
export function PreparationLog({
  calls,
  dropped = 0,
  compact = false,
}: {
  calls: TurnCall[]
  dropped?: number
  compact?: boolean
}) {
  const tr = useT()
  const [expanded, expand] = useState(false)
  const offset = compact && !expanded ? Math.max(0, calls.length - 2) : 0
  return (
    <div className="tt-reads" data-compact={compact || undefined}>
      {compact && calls.length > 2 && (
        <button
          className="tt-earlier"
          type="button"
          aria-expanded={expanded}
          onClick={() => expand(!expanded)}
        >
          <ChevronDown size={12} aria-hidden />
          {tr(expanded ? '收起早期预取' : '查看早期预取')} · {calls.length - 2}
        </button>
      )}
      {calls.slice(offset).map((c, i) => (
        <div key={i + offset} data-state={c.outcome}>
          <span>
            {tr(phase[c.phase])}
            {c.phase === 'partial' ? ' · v' + c.revision : ''}
            {c.sourceRevision !== undefined && (
              <small>
                {' '}
                · {tr('沿用预取')} v{c.sourceRevision}
              </small>
            )}
          </span>
          <code>{c.capabilityId}</code>
          <b>
            {c.phase === 'partial' && c.replyCandidate === true && <span>{tr('预生成答复')}</span>}
            {tr(outcome[c.outcome])}
          </b>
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

type Props = { turn: Turn } & Pick<PageProps, 'state' | 'go'>

const injectionReasons = {
  override: '覆盖指令',
  disclosure: '索取隐藏指令',
  role: '伪造角色',
  bypass: '绕过权限',
} satisfies Record<NonNullable<TurnSafety['injection']>, string>
const factResults = {
  ok: '未发现冲突',
  unsupported: '缺少依据',
  conflict: '与依据冲突',
  action: '缺少操作回执',
  sensitive: '含敏感信息',
} satisfies Record<NonNullable<TurnSafety['facts']>, string>
const memoryResults = { saved: '已保存', forgotten: '已忘记', used: '本轮已使用' }
const plannerStatus = {
  running: '进行中',
  answered: '已完成',
  limit: '达到上限',
  duplicate: '重复查询已停止',
  denied: '查询未获授权',
  failed: '失败',
  cancelled: '已取消',
} satisfies Record<NonNullable<TurnSafety['planner']>['stop'], string>

function SafetySummary({ value }: { value: TurnSafety }) {
  const tr = useT()
  const { injection, masked, memory, facts, learned, planner } = value
  const details: [string, string | number][] = []
  if (injection && Object.hasOwn(injectionReasons, injection))
    details.push(['已拦截提示注入', tr(injectionReasons[injection])])
  if (masked !== undefined && Number.isSafeInteger(masked)) details.push(['已脱敏消息数', masked])
  if (memory && Object.hasOwn(memoryResults, memory)) details.push(['回复偏好', tr(memoryResults[memory])])
  if (learned !== undefined && Number.isSafeInteger(learned)) details.push(['参考纠错案例数', learned])
  if (
    planner &&
    Number.isSafeInteger(planner.rounds) &&
    Number.isSafeInteger(planner.reads) &&
    Number.isSafeInteger(planner.limit) &&
    Object.hasOwn(plannerStatus, planner.stop)
  )
    details.push(
      ['规划轮数', planner.rounds],
      ['只读查询 / 上限', planner.reads + ' / ' + planner.limit],
      ['规划状态', tr(plannerStatus[planner.stop])],
    )
  if (facts && Object.hasOwn(factResults, facts)) details.push(['事实核验', tr(factResults[facts])])
  if (!details.length) return null
  return (
    <section className="tt-route" aria-label={tr('防护与决策')}>
      <div className="td-heading">
        <h3>
          <ShieldCheck size={16} aria-hidden />
          {tr('防护与决策')}
        </h3>
      </div>
      <dl className="tt-delivery">
        {details.map(([label, result]) => (
          <div key={label}>
            <dt>{tr(label)}</dt>
            <dd>{result}</dd>
          </div>
        ))}
      </dl>
    </section>
  )
}

export function TurnTools(props: Props) {
  const safety = props.turn.input.caseInfo?.safety
  return (
    <>
      {safety && <SafetySummary value={safety} />}
      <VoicePath turn={props.turn} />
      <ModelPath turn={props.turn} />
      <ToolCalls {...props} />
    </>
  )
}

// Historical tool results can lack immutable version stamps. Show their
// origin, but never navigate by title or by a reusable business ID alone.
function TurnSources({ result }: { result: unknown }) {
  const tr = useT()
  const message = (result as { message?: unknown } | undefined)?.message
  const refs = citedSources(result).filter(
    (r): r is KnowledgeReference =>
      r &&
      (r.scope === 'tenant' || r.scope === 'platform') &&
      typeof r.id === 'string' &&
      typeof r.title === 'string',
  )
  if (!refs.length) return null
  return (
    <section className="tt-sources" aria-label={tr('检索时来源')}>
      <b>
        {tr('检索时来源')} · {refs.length}
      </b>
      <small>{tr('打开原文时核对线上版本。')}</small>
      {refs.map((ref, i) => {
        const versioned =
          !!ref.id &&
          [ref.entityId, ref.liveRevision].every((v) => typeof v === 'string' && /^[a-f0-9]{32}$/.test(v))
        const quote = excerpt(message, ref)
        return (
          <div key={i}>
            <button
              type="button"
              disabled={!versioned}
              title={tr(versioned ? '追溯线上原文' : '版本未知')}
              onClick={() => openKnowledgeHit(ref)}
            >
              #{i + 1} · {tr(ref.scope === 'platform' ? '平台知识' : '租户知识')} · {ref.title}{' '}
              {versioned ? '↗' : tr('版本未知')}
            </button>
            <PassageLocation location={ref} />
            {quote && <q>{quote}</q>}
            {ref.graph && Array.isArray(ref.graph.relations) && (
              <div className="kr-rank">
                <GraphPath path={ref.graph} hits={refs} />
              </div>
            )}
          </div>
        )
      })}
    </section>
  )
}

function ToolCalls({ turn, state, go }: Props) {
  const tr = useT()
  const [expanded, set] = useState('')
  const [limit, more] = useState(8)
  const plan = turn.input.caseInfo?.dispatch
  const jobs = turn.jobs
  if (!jobs.length && !plan?.calls?.length) return null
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
                {job.knowledgeRank && <RecallRankDetails rank={job.knowledgeRank} />}
                {job.capabilityId === 'knowledge.query' &&
                  job.status === 'completed' &&
                  job.sessionId === turn.session.id && <TurnSources result={job.result} />}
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
