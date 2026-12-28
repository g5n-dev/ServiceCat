import { ButtonGroup } from './ButtonGroup'
import { handlesPolicy } from './workspaceIdentity'
import { FeeStatus } from './FeeQuote'
import { inquiryTaskLabel, InquiryStatus } from './OrderInquiry'
import { useVisitState } from './navigation'
import { useT } from './i18n'
import { threadKey, type SessionMemory } from './sessionMemory'
import { lazy, Suspense, useLayoutEffect, useRef } from 'react'
import { phoneSummary, waitingForCall } from './phoneView'
import { ArrowUpRight, ClipboardList, Headset, Workflow } from 'lucide-react'
import { channels, Empty, format, statuses, type PageProps } from './ui'
import { IntentInfo, Timeline, type Inspection } from './SessionInspection'

const PolicyCandidate = lazy(() => import('./PolicyCandidate'))
export function SessionSidebar({
  session: s,
  state,
  go,
  memory,
  focus,
  messageId,
  user,
  onBranch,
}: Inspection & { memory: SessionMemory; onBranch: (id: string) => void } & Pick<
    PageProps,
    'user' | 'messageId'
  >) {
  const tr = useT()
  const policyAccess = handlesPolicy(user)
  const [tab, select] = useVisitState(
    messageId ? 'inspector.focus.tab' : 'inspector.tab',
    messageId || (!policyAccess && memory.inspectorTab === 2) ? 0 : memory.inspectorTab,
  )
  const panel = useRef<HTMLDivElement>(null)
  const key = threadKey(s) + ':inspector:' + tab + (messageId ? ':' + messageId : '')
  useLayoutEffect(() => {
    if (panel.current) panel.current.scrollTop = memory.positions.get(key) || 0
    if (!messageId) memory.inspectorTab = tab
  }, [key, memory, tab, messageId])
  const a = state.agents.find((a) => a.id === s.agentId)
  const model = state.models.find((m) => (a?.modelId ? m.id === a.modelId : m.active && m.kind === 'chat'))
  const jobs = state.tasks.filter((t) => t.sessionId === s.id)
  const review = new Set(jobs.filter((t) => t.status === 'uncertain').map((t) => t.intentId))
  return (
    <>
      <ButtonGroup variant="underline" className={policyAccess ? 'ins-tabs sb-tabs' : 'ins-tabs'}>
        {[tr('运行状态'), tr('会话信息'), ...(policyAccess ? [tr('候选策略')] : [])].map((name, i) => (
          <button
            key={i}
            aria-pressed={i === tab}
            onClick={() => select(i)}
            className={i === tab ? 'chosen' : ''}
          >
            {name}
          </button>
        ))}
      </ButtonGroup>
      <div
        className="ins-scroll"
        ref={panel}
        onScroll={(e) => memory.positions.set(key, e.currentTarget.scrollTop)}
      >
        {tab === 2 && policyAccess ? (
          <Suspense fallback={<p>{tr('正在加载')}</p>}>
            <PolicyCandidate key={s.id} state={state} session={s} onBranch={onBranch} />
          </Suspense>
        ) : tab === 0 ? (
          <>
            <IntentInfo session={s} state={state} go={go} focus={focus} />
            <Timeline state={state} session={s} go={go} focus={focus} />
          </>
        ) : (
          <>
            <section>
              <h3>
                <Headset size={16} /> {tr('接待详情')}
              </h3>
              {Object.entries({
                客户: s.name,
                会话编号: s.id,
                接入渠道: tr(channels[s.channel]),
                ...(s.phone && { 通话状态: phoneSummary(s, tr) }),
                ...(s.phone?.purpose && { 呼出目的: s.phone.purpose }),
                ...(s.phone?.connectedAt && { 接通时间: format(s.phone.connectedAt) }),
                创建时间: format(s.createdAt),
                ...(!waitingForCall(s) && { 接待方式: tr(statuses[s.status]) }),
                智能体: a?.name,
                配置模型: model?.model || tr('本地规则'),
                数据来源: s.demo
                  ? tr('示例会话')
                  : s.simulation?.sandbox
                    ? tr('沙盒')
                    : s.simulation
                      ? tr('仿真会话')
                      : tr('本地工作空间'),
              }).map(([k, v]) => (
                <div className="kv" key={k}>
                  <span>{tr(k)}</span>
                  {v}
                </div>
              ))}
              <button className="btn sm" onClick={() => go('agents', s.agentId)}>
                {tr('查看智能体')} <ArrowUpRight size={13} />
              </button>
            </section>
            <section>
              <h3>
                <Workflow size={16} /> {tr('意图历史')}
              </h3>
              {[...s.intents].reverse().map((i) => (
                <div key={i.id} className="kv">
                  <code>{i.type}</code>
                  <InquiryStatus intent={i} fallback={review.has(i.id) ? 'uncertain' : i.status} />
                </div>
              ))}
              {!s.intents.length && <Empty>{tr('暂无记录')}</Empty>}
            </section>
            <section>
              <h3>
                <ClipboardList size={16} /> {tr('关联任务')}
              </h3>
              {jobs.map((job) => (
                <button className="kv" key={job.id} onClick={() => go('executions', job.id)}>
                  {inquiryTaskLabel(job, s, tr) ||
                    state.capabilities.find((c) => c.id === job.capabilityId)?.name}
                  <FeeStatus task={job} />
                </button>
              ))}
              {!jobs.length && <Empty>{tr('暂无任务')}</Empty>}
            </section>
          </>
        )}
      </div>
    </>
  )
}
