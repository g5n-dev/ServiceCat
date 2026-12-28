import { ShareBar } from './ShareBar'
import { ButtonGroup } from './ButtonGroup'
import { useMemo } from 'react'
import {
  Activity,
  ArrowUpRight,
  Coins,
  Cpu,
  ListChecks,
  UserRound,
  Files,
  CheckCheck,
  ChevronRight,
  Inbox,
} from 'lucide-react'
import type { Session, Task } from '../shared'
import { count, share, tokenLabel } from './adminData'
import { useT } from './i18n'
import { seedVisitState, useVisitState } from './navigation'
import { carryFilter, type ChartFilter } from './DashboardFilter'
import { workQueues } from './overviewData'
import { Link, Pager } from './ReportControls'
import { Avatar, ChannelIcon, channels, format, stamp, Status, type PageProps } from './ui'

type QueueProps = Pick<PageProps, 'state' | 'go'> & {
  sessions: Session[]
  filter: ChartFilter
  cutoff: number
  scope: string
  admin: boolean
}
const groups = [
  ['recent', '最近会话', '没有符合筛选条件的会话'],
  ['waiting', '待回复', '暂无待回复会话'],
  ['approval', '待审批', '暂无待审批任务'],
  ['issues', '异常', '暂无异常任务'],
] as const
type Group = (typeof groups)[number][0]
type Cursor = { scope: string; group: Group; page: number }
const size = 6

function WorkRow({
  session: s,
  task,
  detail,
  time,
  open,
}: {
  session: Session
  task?: Task
  detail: string
  time: number
  open: () => void
}) {
  const tr = useT()
  return (
    <button className={task ? 'ov-row ov-task' : 'ov-row ad-session'} onClick={open}>
      <Avatar s={s} size={34} />
      <span className="ov-description">
        <span>
          <b className="ellipsis">{s.name}</b>
          {(s.sandbox || s.simulation?.sandbox || task?.sandbox) && (
            <small className="tag orange">{tr('沙盒')}</small>
          )}
          {s.demo && <small className="tag">{tr('示例')}</small>}
          {!task && !!s.unread && <em>{s.unread}</em>}
        </span>
        <small className="ellipsis" title={detail}>
          {detail}
        </small>
      </span>
      <span className="ov-source">
        <ChannelIcon channel={s.channel} />
        {tr(channels[s.channel])}
      </span>
      <Status value={task?.status ?? s.status} />
      <time title={format(time)} dateTime={new Date(time).toISOString()}>
        {stamp(time)}
      </time>
      <ChevronRight size={14} />
    </button>
  )
}

export function OverviewQueue({ sessions, state, scope, cutoff, go, admin, filter }: QueueProps) {
  const tr = useT()
  const [cursor, set] = useVisitState<Cursor>('report.queue', { scope, group: 'recent', page: 0 })
  const { group, page } = cursor.scope === scope ? cursor : { group: 'recent' as const, page: 0 }
  const { byId, waiting, approval, issues, total, handed, completed } = useMemo(
    () => workQueues(sessions, state.tasks, cutoff),
    [sessions, state.tasks, cutoff],
  )
  const calls = useMemo(
    () =>
      state.events.filter(
        (e) =>
          e.type === 'model.completed' &&
          e.time >= cutoff &&
          byId.has(e.sessionId) &&
          !e.data.personalPlan &&
          !e.data.sandbox,
      ),
    [state.events, byId, cutoff],
  )
  const names = useMemo(() => new Map(state.capabilities.map((c) => [c.id, c.name])), [state.capabilities])
  const counts = {
    recent: sessions.length,
    waiting: waiting.length,
    approval: approval.length,
    issues: issues.length,
  }
  const pages = Math.ceil(counts[group] / size)
  const current = Math.min(page, Math.max(0, pages - 1))
  const start = current * size
  const empty = groups.find(([key]) => key === group)![2]
  function openTasks(id?: string, group?: string) {
    go('executions', id, group)
    carryFilter({
      ...filter,
      metric: 'tasks',
      label: group === 'approval' ? '待审批' : group === 'issues' ? '异常' : '任务成功率',
    })
  }
  function openCalls(label: string) {
    go('trace', undefined, 'system')
    carryFilter({ ...filter, metric: 'sessionCalls', label })
  }
  function openInbox(id?: string, waitingOnly = false, human = false) {
    go('sessions', id, waitingOnly || human ? 'human' : '')
    carryFilter({
      ...filter,
      channel: undefined,
      metric: human ? 'handoff' : 'recent',
      label: human ? '人工接待占比' : waitingOnly ? '待回复' : '最近会话',
    })
    seedVisitState('inbox.q', '')
    seedVisitState('inbox.channel', filter.channel ?? '')
    seedVisitState('inbox.queue', waitingOnly ? 'waiting' : '')
  }
  const tasks = group === 'approval' || group === 'issues'
  return (
    <div className="ad-grid ov-work">
      <section className="panel ad-block ov-queue" aria-label={tr('会话与待办')}>
        <div className="ad-between">
          <h2>
            <Inbox size={17} />
            {tr('会话与待办')}
          </h2>
          <Link
            onClick={() => (tasks ? openTasks(undefined, group) : openInbox(undefined, group === 'waiting'))}
          >
            {tr(tasks ? '业务操作' : '实时会话')}
          </Link>
        </div>
        <ButtonGroup variant="chip" className="ov-tabs" aria-label={tr('筛选待办')}>
          {groups.map(([key, label]) => (
            <button
              key={key}
              aria-pressed={key === group}
              onClick={() => set({ scope, group: key, page: 0 })}
            >
              {tr(label)}
              <span data-pending={(key !== 'recent' && !!counts[key]) || undefined}>{counts[key]}</span>
            </button>
          ))}
        </ButtonGroup>
        <div className="ov-rows" key={group}>
          {tasks
            ? (group === 'approval' ? approval : issues)
                .slice(start, start + size)
                .map((task) => (
                  <WorkRow
                    key={task.id}
                    task={task}
                    session={byId.get(task.sessionId)!}
                    detail={(names.get(task.capabilityId) ?? task.capabilityId) + ' · ' + task.id}
                    time={group === 'approval' ? task.createdAt : task.updatedAt}
                    open={() => openTasks(task.id, group)}
                  />
                ))
            : group === 'waiting'
              ? waiting
                  .slice(start, start + size)
                  .map(({ session, since }) => (
                    <WorkRow
                      key={session.id}
                      session={session}
                      time={since}
                      detail={session.messages.findLast((m) => m.role === 'user')?.text || tr('待回复')}
                      open={() => openInbox(session.id, true)}
                    />
                  ))
              : sessions
                  .slice(start, start + size)
                  .map((s) => (
                    <WorkRow
                      key={s.id}
                      session={s}
                      time={s.updatedAt}
                      detail={
                        s.messages.at(-1)?.text ||
                        s.messages.at(-1)?.attachments?.[0]?.name ||
                        tr('等待输入…')
                      }
                      open={() => openInbox(s.id)}
                    />
                  ))}
          {!counts[group] && (
            <div className="empty" role="status">
              <CheckCheck size={26} className="empty-icon" aria-hidden="true" />
              {tr(empty)}
            </div>
          )}
        </div>
        <Pager page={current} pages={pages} onPage={(page) => set({ scope, group, page })} />
      </section>
      <section className="panel ad-block ov-quality">
        <div className="ad-between">
          <h2>
            <Activity size={17} />
            {tr('服务质量')}
          </h2>
          <Link onClick={() => go('trace')}>{tr('查看追踪')}</Link>
        </div>
        <div className="ad-quality">
          <button className="ov-rate" data-chart-tone="jade" onClick={() => openTasks()}>
            <ListChecks size={16} />
            {tr('任务成功率')}
            <small>
              {completed} / {total}
            </small>
            <strong>{tr(share(completed, total))}</strong>
            <ArrowUpRight size={14} />
            <ShareBar className="ov-meter" value={completed} total={total} />
          </button>
          <button
            className="ov-rate"
            data-chart-tone="ocean"
            onClick={() => openInbox(sessions.find((s) => s.status === 'human')?.id, false, true)}
          >
            <UserRound size={16} />
            {tr('人工接待占比')}
            <small>
              {handed} / {sessions.length}
            </small>
            <strong>{tr(share(handed, sessions.length))}</strong>
            <ArrowUpRight size={14} />
            <ShareBar className="ov-meter" value={handed} total={sessions.length} />
          </button>
          <button onClick={() => openCalls('会话内成功调用')}>
            <Cpu size={16} />
            {tr('会话内成功调用')}
            <strong>
              {count(calls.length)} {tr('次')}
            </strong>
            <ArrowUpRight size={14} />
          </button>
          {admin ? (
            <button onClick={() => openCalls('会话内 Token 用量')}>
              <Coins size={16} />
              {tr('会话内 Token 用量')}
              <strong>{calls.length ? tokenLabel(calls) : '—'}</strong>
              <ArrowUpRight size={14} />
            </button>
          ) : (
            <button onClick={() => go('quality', undefined, 'cases')}>
              <Files size={16} />
              {tr('未关闭 Badcase')}
              <strong>{(state.badCases ?? []).filter((b) => b.status !== 'closed').length}</strong>
              <ArrowUpRight size={14} />
            </button>
          )}
        </div>
        <p className="ad-hint">
          {tr('任务成功率按所选会话内、本时段更新过的全部任务计算，包含未结束的任务。')}
        </p>
      </section>
    </div>
  )
}
