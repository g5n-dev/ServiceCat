import { ButtonGroup } from './ButtonGroup'
import { TurnOrchestration } from './TurnOrchestration'
import { TurnDecisions } from './TurnDecisions'
import { TurnTuning } from './TurnTuning'
import { TurnTools } from './TurnTools'
import { orderFlowOutcome } from '../execution'
import { inquiryTaskLabel, OrderInquiry, InquiryStatus } from './OrderInquiry'
import { OrderFlowOutcome } from './OrderFlowOutcome'
import { useRef } from 'react'
import { ArrowUpRight, ChevronRight, CornerDownRight, GitBranch, ListFilter, Route, X } from 'lucide-react'
import { continuationIntents } from '../conversation'
import type { Intent, EventRecord } from '../shared'
import { manualSynthesis, type Turn } from '../turns'
import { requestConditions } from './ApprovalRequest'
import { requestSource, requestHistory } from './requestEvidence'
import { eventLabels } from './eventLabels'
import { useT } from './i18n'
import { useVisitState, navigateHash } from './navigation'
import { type PageProps, Status } from './ui'
import { duration, intentName, messageText, ordered, stage } from './turnView'
import { TopicDiagnosis } from './TopicControl'

type Props = { turn: Turn; related: Turn[]; move: (to: Turn) => void } & Pick<PageProps, 'go' | 'state'>

// Old records identify only the source turn. Never guess a sibling by its
// order or wording, or display partial matches from stale references.
function continuedIntents(turn: Turn, source?: Turn) {
  if (!source) return []
  const ids = turn.input.caseInfo?.continuedIntentIds
  if (ids === undefined) return source.intents.length === 1 ? source.intents : []
  return continuationIntents(turn.input.caseInfo, ordered(source))
}

// Preserve all failures and manual decisions. Repeated speech fragments and
// intermediate scheduling steps are available in the full timeline.
const keyEvent = (e: EventRecord) =>
  /^(planning\.|voice\.|sim\.|message\.|interaction\.|runtime\.|audio\.speech\.started|asr\.(completed|clarification)|intent\.(recognized|corrected|stopped)|execution\.(dispatched|completed|cancelled|waiting_approval|approved|paused|uncertain|reconciled)|model\.(first_token|arbitrated)|response\.|tts\.completed)/.test(
    e.type,
  ) ||
  e.type.endsWith('.failed') ||
  e.data.status === 'blocked'

export function TurnEvidence({ turn, related, state, go, move }: Props) {
  const tr = useT()
  const timeline = useRef<HTMLDivElement>(null)
  const [scoped, scope] = useVisitState('turn.scope.' + turn.input.id, '')
  const [all, toggle] = useVisitState('turn.allEvents', false)
  const [limit, more] = useVisitState('turn.eventLimit.' + turn.input.id, 60)
  const items = ordered(turn)
  const byIntent = new Map<string, Turn['jobs']>()
  for (const j of turn.jobs) {
    const jobs = byIntent.get(j.intentId) ?? []
    jobs.push(j)
    byIntent.set(j.intentId, jobs)
  }
  const positions = new Map(items.map((i, n) => [i.id, i.rank ?? n + 1]))
  const local = new Map(items.map((i) => [i.id, i]))
  const depth = new Map<string, number>()
  const origins = new Map<string, { intent: Intent; target: Turn }>()
  const followups = new Map<string, { label: string; target: Turn; intent: Intent }[]>()
  const continuedFrom = turn.input.caseInfo?.continuedFrom
  let source: Turn | undefined
  const continuations: Turn[] = []
  for (const intent of items)
    depth.set(intent.id, intent.parentIntentId ? 1 + (depth.get(intent.parentIntentId) ?? 0) : 0)
  for (const target of related) {
    if (target.session.id !== turn.session.id) continue
    if (target.input.id === continuedFrom && target.ordinal < turn.ordinal) source = target
    if (target.input.caseInfo?.continuedFrom === turn.input.id && target.ordinal > turn.ordinal)
      continuations.push(target)
    for (const intent of target.intents) {
      origins.set(intent.id, { intent, target })
      for (const [id, label] of [
        [intent.resumesId, '在后续轮次恢复'],
        [intent.interruptedId, '后续插入诉求'],
      ] as const) {
        if (!id || !local.has(id) || (id === intent.resumesId && !requestHistory(turn.session, intent)))
          continue
        const list = followups.get(id) ?? []
        list.push({ label, target, intent })
        followups.set(id, list)
      }
    }
  }
  function continuationLink(label: string, target: Turn) {
    return (
      <button
        key={target.input.id}
        data-anchor={'linked-' + target.input.id}
        className="tm-related"
        onClick={() => move(target)}
      >
        <span className="ellipsis">
          {tr(label)} · {tr('轮次')} {target.ordinal} · {messageText(target.input)}
        </span>
        <ArrowUpRight size={13} />
      </button>
    )
  }
  function relation(label: string, id?: string, intent?: Intent) {
    if (!id) return null
    const ref = origins.get(id)
    if (!ref || ref.target === turn || (intent && !requestHistory(turn.session, intent)))
      return (
        <small>
          {tr(label)} · {tr('关联轮次未保留')}
        </small>
      )
    return (
      <button className="tm-related" onClick={() => move(ref.target)}>
        {tr(label)} · {tr('轮次')} {ref.target.ordinal} · {intentName(state, ref.intent)}
        <ArrowUpRight size={13} />
      </button>
    )
  }
  const focus = local.get(scoped)
  const start =
    turn.events.find((e) => ['message.received', 'message.user', 'interaction.backchannel'].includes(e.type))
      ?.time ?? turn.input.createdAt
  const tasks = new Map(turn.jobs.map((j) => [j.id, j.intentId]))
  const owner = (e: EventRecord) => e.intentId || (e.taskId && tasks.get(e.taskId))
  const events = turn.events.filter((e) => !focus || owner(e) === focus.id)
  const key = events.filter(keyEvent)
  const displayed = all || !key.length ? events : key
  function select(id: string) {
    scope(id)
    requestAnimationFrame(() => timeline.current?.scrollIntoView({ block: 'center' }))
  }
  return (
    <>
      <TurnTuning
        turn={turn}
        go={go}
        timeline={() => {
          toggle(true)
          select('')
        }}
      />
      <TurnOrchestration turn={turn} />
      <TurnDecisions turn={turn} />
      <TurnTools turn={turn} state={state} go={go} />
      {(continuedFrom || !!continuations.length) && (
        <section
          className="td-case"
          style={{ marginBottom: 18, gridTemplateColumns: 'minmax(0,1fr)' }}
          aria-label={tr('跨轮衔接')}
        >
          <div className="td-heading">
            <h3>
              <GitBranch size={16} />
              {tr('跨轮衔接')}
            </h3>
          </div>
          {source
            ? continuationLink('查看原轮', source)
            : continuedFrom && <small>{tr('关联轮次未保留')}</small>}
          {source &&
            continuedIntents(turn, source).map((intent) => {
              const jobs = source.jobs.filter((j) => j.intentId === intent.id)
              const origin =
                intent.resumesId && jobs.length ? requestSource(jobs[0], source.session) : undefined
              return (
                <div className="tm-meta" key={intent.id}>
                  <span>
                    {tr('续接意图')} · <b>{intentName(state, intent)}</b> {intent.entities.orderId}
                  </span>
                  {requestConditions(intent.entities).map((condition) => (
                    <b key={condition}>{tr(condition)}</b>
                  ))}
                  {jobs.map((job) => jobButton(job, jobs.length > 1))}
                  {origin?.prior.map((item, index) => {
                    const original = related.find(
                      (t) =>
                        t.session.id === turn.session.id &&
                        t.input.id === item.messageId &&
                        t.ordinal < source.ordinal,
                    )
                    return original && continuationLink(index ? '查看补充发言' : '查看原始请求', original)
                  })}
                </div>
              )
            })}
          {continuations.map((t) => continuationLink('查看续接', t))}
        </section>
      )}
      {!!items.length && (
        <section className="tm-sequence">
          <div className="td-heading">
            <h3>
              <GitBranch size={16} />
              {tr('意图计划顺序')}
              <span>{items.length}</span>
            </h3>
            <small>
              {items.some((i) => !i.rank) ? tr('该轮未保存顺序，按记录显示。') : tr('点击意图筛选事件')}
            </small>
          </div>
          <ol>
            {items.map((intent) => {
              const parent = intent.parentIntentId && local.get(intent.parentIntentId)
              const jobs = (byIntent.get(intent.id) ?? []).toSorted((a, b) => a.createdAt - b.createdAt)
              const name = intentName(state, intent)
              return (
                <li
                  key={intent.id}
                  id={'tm-intent-' + intent.id}
                  className="tm-node"
                  tabIndex={-1}
                  data-child={parent ? Math.min(3, depth.get(intent.id)!) : undefined}
                  data-active={focus === intent}
                >
                  <span className="tm-rank">{positions.get(intent.id)}</span>
                  <div className="tm-node-content">
                    {parent ? (
                      <button
                        className="tm-parent"
                        onClick={() => document.getElementById('tm-intent-' + parent.id)?.focus()}
                      >
                        <CornerDownRight size={12} />
                        {tr('父意图')} #{positions.get(parent.id)} · {intentName(state, parent)}
                      </button>
                    ) : intent.parentIntentId ? (
                      <small>{tr('父意图未保留')}</small>
                    ) : null}
                    <div className="td-node-head">
                      <button
                        className="td-select"
                        aria-pressed={focus === intent}
                        onClick={() => select(focus === intent ? '' : intent.id)}
                        title={tr('点击意图筛选事件')}
                      >
                        <b>{name}</b>
                        {name !== intent.type && <code>{intent.type}</code>}
                        <ListFilter size={13} />
                      </button>
                      {(jobs.length !== 1 || intent.inquiryResult) && (
                        <InquiryStatus
                          intent={intent}
                          fallback={jobs.some((j) => j.status === 'uncertain') ? 'uncertain' : intent.status}
                        />
                      )}
                      {jobs.length === 1 && jobButton(jobs[0], false)}
                    </div>
                    <div className="tm-meta">
                      {intent.entities.orderId && (
                        <span>
                          {tr('订单号')} <b>{intent.entities.orderId}</b>
                        </span>
                      )}
                      {requestConditions(intent.entities).map((condition) => (
                        <b key={condition}>{tr(condition)}</b>
                      ))}
                      <span>
                        {tr('优先级')} <b>{intent.priority ?? '—'}</b>
                      </span>
                      <span>
                        {tr('置信度')} <b>{Math.round(intent.confidence * 100)}%</b>
                      </span>
                      {intent.ruleId && state.rules.some((r) => r.id === intent.ruleId) && (
                        <button
                          data-anchor={intent.id}
                          className="tm-related"
                          onClick={() => go('intents', intent.ruleId)}
                        >
                          {tr('查看意图规则')}
                          <ArrowUpRight size={12} />
                        </button>
                      )}
                    </div>
                    <TopicDiagnosis intent={intent} rules={state.rules} />
                    {intent.reason && (
                      <p className="tm-reason">{intent.reason.split(' · ').map(tr).join(' · ')}</p>
                    )}
                    {relation('恢复先前诉求', intent.resumesId, intent)}
                    {relation('暂挂先前诉求', intent.interruptedId)}
                    {followups.get(intent.id)?.map(({ label, target, intent: i }) => (
                      <button key={label + i.id} className="tm-related" onClick={() => move(target)}>
                        {tr(label)} · {tr('轮次')} {target.ordinal} · {intentName(state, i)}
                        <ArrowUpRight size={13} />
                      </button>
                    ))}
                    <OrderInquiry
                      session={turn.session}
                      intent={intent}
                      state={state}
                      open={(id) => go('executions', id)}
                    />
                    <OrderFlowOutcome
                      flow={orderFlowOutcome(jobs, intent.id, turn.session.id)}
                      open={(id) => go('executions', id)}
                    />
                    {jobs.length > 1 && jobs.slice(0, 4).map((job) => jobButton(job, true))}
                    {jobs.length > 4 && (
                      <small>
                        +{jobs.length - 4} · {tr('工具与预取')}
                      </small>
                    )}
                  </div>
                </li>
              )
            })}
          </ol>
        </section>
      )}
      <section className="td-trace">
        <div className="td-heading" ref={timeline}>
          <h3>
            <Route size={16} />
            {tr('轮次时间线')}
            <span>{displayed.length}</span>
          </h3>
          {key.length > 0 && key.length < events.length && (
            <ButtonGroup variant="segment" className="td-toggle">
              <button aria-pressed={!all} onClick={() => toggle(false)}>
                {tr('关键事件')}
              </button>
              <button aria-pressed={all} onClick={() => toggle(true)}>
                {tr('全部事件')} {events.length}
              </button>
            </ButtonGroup>
          )}
        </div>
        {focus && (
          <button className="td-scope" onClick={() => scope('')}>
            <ListFilter size={13} />
            {intentName(state, focus)} · {tr('清除筛选')} <X size={13} />
          </button>
        )}
        <div className="tm-timeline">
          {displayed.slice(0, limit).map((e) => {
            const delta = e.time - start
            const time = e.data.durationMs ?? e.data.latencyMs
            const item = local.get(owner(e) || '')
            const label =
              e.type === 'voice.playback'
                ? tr(e.data.manual === true ? '手动重听' : '自动播报') +
                  ' · ' +
                  tr(
                    e.data.phase === 'ended'
                      ? '播放完成'
                      : e.data.phase === 'interrupted'
                        ? '播放已打断'
                        : e.data.phase === 'failed'
                          ? '播放失败'
                          : '正在播放',
                  )
                : manualSynthesis(e)
                  ? tr('手动重听')
                  : typeof e.data.capabilityId === 'string'
                    ? e.data.capabilityId
                    : e.type === 'intent.recognized'
                      ? String(e.data.type || '')
                      : item && items.length > 1
                        ? intentName(state, item)
                        : ''
            return (
              <button
                key={e.id}
                className="tm-step"
                data-anchor={e.id}
                data-stage={stage(e.type)}
                data-warning={
                  e.type.endsWith('.failed') ||
                  e.type === 'execution.uncertain' ||
                  e.data.status === 'blocked'
                }
                onClick={() => go('trace', e.id)}
              >
                <code>
                  {delta > 0 ? '+' : ''}
                  {delta} ms
                </code>
                <i />
                <span>
                  {tr(eventLabels[e.type] || e.type)}{' '}
                  {label && (
                    <small>
                      {item && items.length > 1 ? '#' + positions.get(item.id) + ' · ' : ''}
                      {label}
                    </small>
                  )}
                </span>
                <small>{typeof time === 'number' ? duration(time) : ''}</small>
                <ChevronRight size={13} />
              </button>
            )
          })}
          {displayed.length > limit && (
            <button className="btn sm" onClick={() => more(limit + 60)}>
              {tr('加载更多')} · {displayed.length - limit}
            </button>
          )}
          {!displayed.length && (
            <p>
              {tr(
                focus
                  ? '该意图没有保留事件，可清除筛选查看其他阶段。'
                  : '未保留该轮的事件明细，仍可查看原话。',
              )}
            </p>
          )}
        </div>
        <div className="td-trace-note">
          <small>{tr('以收到用户消息为零点，点击事件查看详情')}</small>
          <button
            className="tm-related"
            onClick={() =>
              navigateHash(
                'trace/' +
                  encodeURIComponent(turn.session.id) +
                  '?view=apm&turn=' +
                  encodeURIComponent(turn.input.id),
              )
            }
          >
            {tr('会话 APM')}
            <ArrowUpRight size={12} />
          </button>
          {turn.traceId && (
            <button className="tm-related" data-anchor="trace" onClick={() => go('trace', turn.traceId)}>
              {tr('查看链路')}
              <ArrowUpRight size={13} />
            </button>
          )}
        </div>
      </section>
    </>
  )
  function jobButton(job: Turn['jobs'][number], showName: boolean) {
    const caption =
      inquiryTaskLabel(job, turn.session, tr) ||
      state.capabilities.find((c) => c.id === job.capabilityId)?.name ||
      job.capabilityId
    return (
      <button
        key={job.id}
        data-anchor={job.id}
        className="tm-job"
        title={tr('执行任务') + ' · ' + caption}
        onClick={() => go('executions', job.id)}
      >
        <span className="ellipsis">{showName ? caption : tr('任务详情')}</span>
        <Status value={job.status} />
        <ChevronRight size={13} />
      </button>
    )
  }
}
