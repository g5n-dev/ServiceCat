import { ButtonGroup } from './ButtonGroup'
import { lazy, useEffect, useMemo, useState } from 'react'
import {
  ChartColumn,
  BellRing,
  ArrowLeft,
  ArrowUpRight,
  ArrowRight,
  Columns2,
  Flag,
  Play,
  RefreshCw,
  Send,
  Target,
  Trophy,
  UsersRound,
} from 'lucide-react'
import type { Mission, MissionSummary } from '../challenges'
import { buildTurns, problemTurn, type Turn } from '../turns'
import { api, format, type PageProps } from './ui'
import { useT } from './i18n'
import { seedVisitState, useVisitState, visit } from './navigation'
import { pendingReviews, useChallengeHub } from './challengeHub'
import { DispatchDialog, eligible } from './DispatchDialog'
import { ChallengePlay } from './ChallengePlay'
import { ChallengeDetail } from './ChallengeDetail'
import { DeliveryDialog } from './MissionDelivery'
import { messageText } from './turnView'
import './challenges.css'

const AnnotationStats = lazy(() => import('./AnnotationStats').then((m) => ({ default: m.AnnotationStats })))
const ongoing = (m: MissionSummary) => !m.closed && m.decided < m.total
const status = (m: MissionSummary) =>
  m.closed ? '已终止' : m.decided === m.total ? '已完成' : m.disputed ? '待裁决' : '进行中'
function Level({ missions }: { missions: MissionSummary[] }) {
  const tr = useT()
  const score = missions.reduce((n, m) => n + m.points, 0)
  const done = missions.reduce((n, m) => n + m.done, 0)
  const left = missions.reduce((n, m) => n + pendingReviews(m), 0)
  const grade = Math.floor(score / 100) + 1
  return (
    <section className="ch-level panel">
      <div className="ch-medal" aria-hidden="true">
        <Trophy size={29} />
      </div>
      <div className="ch-level-main">
        <div className="between">
          <h3>
            {tr('评审等级')} <b>Lv. {grade}</b>
          </h3>
          <span>
            {score} / {grade * 100} {tr('积分')}
          </span>
        </div>
        <progress value={score % 100} max={100} aria-label={tr('升级进度')} />
        <small>{tr('判断及问题类型与最终结论一致得 10 分，待复核不计分。')}</small>
      </div>
      <div className="ch-stats">
        {[
          [tr('我的待评'), left],
          [tr('已提交'), done],
          [tr('累计积分'), score],
        ].map(([label, n]) => (
          <div key={label}>
            <small>{label}</small>
            <b>{n}</b>
          </div>
        ))}
      </div>
    </section>
  )
}

function Lobby({ state, go, user }: PageProps) {
  const tr = useT()
  const { data, error, refresh } = useChallengeHub()
  const manage = user?.role !== 'agent'
  const missions = data?.missions || []
  const [selection, select] = useState<Turn[]>()
  const [prefill, clearPrefill] = useVisitState<import('./MissionDelivery').DeliveryPrefill | undefined>(
    'assistant.delivery',
    undefined,
  )
  const [delivery, showDelivery] = useState(!!prefill)
  const [tab, switchTab] = useVisitState('challenge.tab', 'all')
  const [q, search] = useVisitState('challenge.search', '')
  const turns = useMemo(
    () => (manage ? buildTurns(state).filter(eligible) : []),
    [manage, state.sessions, state.tasks, state.events, state.badCases],
  )
  const problems = turns.filter(problemTurn)
  const tabs = [
    { key: 'all', label: '全部挑战', items: missions },
    { key: 'mine', label: '我的待评', items: missions.filter((m) => pendingReviews(m)) },
    ...(manage
      ? [{ key: 'review', label: '待裁决', items: missions.filter((m) => m.disputed && ongoing(m)) }]
      : []),
    { key: 'history', label: '已结束', items: missions.filter((m) => !ongoing(m)) },
  ]
  const rows = (tabs.find((t) => t.key === tab)?.items || []).filter((m) =>
    m.title.toLowerCase().includes(q.trim().toLowerCase()),
  )
  const open = (id: string, play = false) => {
    go('quality', id, 'challenges')
    if (play) seedVisitState('challenge.start', true)
  }
  return (
    <div className="page ch-page">
      <header className="page-head">
        <div>
          <h1>{tr('评测挑战')}</h1>
          <p>
            {tr(manage ? '按轮次分发评测，跟进评审进度和分歧。' : '完成分给你的评测，查看积分和最终结论。')}
          </p>
        </div>
        <div className="ch-actions">
          <button className="icon-btn" title={tr('刷新')} aria-label={tr('刷新')} onClick={refresh}>
            <RefreshCw size={16} />
          </button>
          <button className="btn" onClick={() => go('quality', undefined, 'annotations')}>
            <ChartColumn size={15} />
            {tr(manage ? '标注统计' : '我的统计')}
          </button>
          {manage && (
            <>
              <button className="btn" onClick={() => go('quality', undefined, 'training')}>
                <Target size={15} /> {tr('训练标注')}
              </button>
              <button className="btn" onClick={() => showDelivery(true)}>
                <BellRing size={15} />
                {tr('卡片通知')}
              </button>
              <button className="btn" onClick={() => go('sessions', undefined, 'compare')}>
                <Columns2 size={15} />
                {tr('会话对比')}
              </button>
              <button className="btn primary" disabled={!turns.length} onClick={() => select(turns)}>
                <Send size={15} />
                {tr('分发评测')}
              </button>
            </>
          )}
        </div>
      </header>
      {manage && delivery && (
        <DeliveryDialog
          admin={user?.role === 'admin'}
          staff={data?.staff || []}
          prefill={prefill}
          onClose={() => {
            clearPrefill(undefined)
            showDelivery(false)
          }}
          onOpen={(id) => {
            clearPrefill(undefined)
            showDelivery(false)
            open(id)
          }}
        />
      )}
      {error && (
        <p className="danger" role="alert">
          {tr(error)}
        </p>
      )}
      {data && (
        <>
          <Level missions={missions} />
          {missions.length ? (
            <>
              <div className="ch-filter">
                <ButtonGroup variant="underline" className="ch-tabs">
                  {tabs.map((t) => (
                    <button key={t.key} aria-pressed={t.key === tab} onClick={() => switchTab(t.key)}>
                      {tr(t.label)} <span>{t.items.length}</span>
                    </button>
                  ))}
                </ButtonGroup>
                <input
                  type="search"
                  placeholder={tr('搜索挑战')}
                  aria-label={tr('搜索挑战')}
                  value={q}
                  onChange={(e) => search(e.target.value)}
                />
              </div>
              <section className="ch-list panel">
                {rows.map((m) => (
                  <article className="ch-run" key={m.id}>
                    <button className="ch-title" onClick={() => open(m.id)}>
                      <b>
                        {m.title}
                        <ArrowUpRight size={14} />
                      </b>
                      <small>
                        {format(m.createdAt)} · {tr(m.copies === 1 ? '单人评测' : '双人盲评')}
                      </small>
                    </button>
                    <span className={'tag ' + (m.closed ? '' : m.disputed ? 'orange' : 'green')}>
                      {tr(status(m))}
                      {m.disputed && !m.closed ? ' ' + m.disputed : ''}
                    </span>
                    <div className="ch-pace">
                      <small>
                        {tr('已定论')}{' '}
                        <b>
                          {m.decided} / {m.total}
                        </b>
                      </small>
                      <progress value={m.decided} max={m.total} aria-label={tr('已定论')} />
                    </div>
                    <div className="ch-my">
                      <small>{tr('我的进度')}</small>
                      <div>
                        {m.mine ? m.done + ' / ' + m.mine : '—'} {m.points > 0 && <b>+{m.points}</b>}
                      </div>
                    </div>
                    {pendingReviews(m) ? (
                      <button className="btn primary sm" onClick={() => open(m.id, true)}>
                        <Play size={13} />
                        {tr(m.done ? '继续挑战' : '开始挑战')}
                      </button>
                    ) : (
                      <button className="btn sm" onClick={() => open(m.id)}>
                        {tr(manage && m.disputed && !m.closed ? '处理分歧' : '查看详情')}
                        <ArrowRight size={14} />
                      </button>
                    )}
                  </article>
                ))}
                {!rows.length && <p className="empty">{tr('暂无匹配的挑战')}</p>}
              </section>
            </>
          ) : manage && turns.length ? (
            <section className="panel ch-start">
              <div className="ch-start-copy">
                <Target size={26} />
                <h2>{tr('发起第一次评测')}</h2>
                <p>{tr('选择一组轮次，分给自己或团队。两人独立评测时，交卷前互相看不到结论。')}</p>
                <button
                  className="btn primary"
                  onClick={() => select(problems.length ? problems : turns.slice(0, 10))}
                >
                  {tr(problems.length ? '分发需关注轮次' : '选择最近轮次')}
                  <ArrowRight size={15} />
                </button>
              </div>
              <div className="ch-sample">
                <h3>
                  <Flag size={15} />
                  {tr(problems.length ? '需关注' : '最近轮次')} ·{' '}
                  {problems.length || Math.min(turns.length, 10)}
                </h3>
                {(problems.length ? problems : turns).slice(0, 4).map((t) => (
                  <button key={t.input.id} onClick={() => go('quality', t.input.id, 'metrics')}>
                    <span className="ellipsis">{messageText(t.input)}</span>
                    <small className="ellipsis">{t.session.name}</small>
                    <ArrowUpRight size={14} />
                  </button>
                ))}
              </div>
            </section>
          ) : (
            <section className="panel empty">
              <UsersRound size={28} />
              <h2>{tr(manage ? '暂无可评轮次' : '还没有分给你的挑战')}</h2>
              <p>{tr(manage ? '有客户发言后，就可以创建评测。' : '收到新任务时会在这里显示。')}</p>
            </section>
          )}
        </>
      )}
      {selection && (
        <DispatchDialog
          canAddStaff={user?.role === 'admin'}
          turns={selection}
          onClose={() => select(undefined)}
          onCreated={(id) => {
            refresh()
            open(id)
          }}
        />
      )}
    </div>
  )
}

export function Challenges(props: PageProps) {
  if (props.sub === 'annotations') return <AnnotationStats {...props} />
  return props.id ? <Run {...props} id={props.id} /> : <Lobby {...props} />
}
function Run(props: PageProps & { id: string }) {
  const { id, user, go } = props
  const tr = useT()
  const { data, refresh } = useChallengeHub()
  const [mission, set] = useState<Mission>()
  const [error, fail] = useState('')
  const [play, start] = useVisitState('challenge.start', false)
  const [busy, lock] = useState(false)
  const nextMission = data?.missions.find((m) => m.id !== id && pendingReviews(m) > 0)
  const visible = play && !!mission
  useEffect(() => {
    if (visible || busy) return
    const c = new AbortController()
    const path = '/challenges/' + encodeURIComponent(id)
    api<Mission>(path, undefined, 'GET', AbortSignal.any([c.signal, AbortSignal.timeout(12000)]))
      .then((next) => {
        if (c.signal.aborted) return
        if (!pendingReviews(next)) start(false)
        set(next)
        fail('')
      })
      .catch((e) => {
        if (!c.signal.aborted) {
          set(undefined)
          fail(e.message)
        }
      })
    return () => c.abort()
  }, [id, data, visible, busy])
  const back = () => {
    if (visit()?.previous === '#quality?tab=challenges') history.back()
    else go('quality', undefined, 'challenges')
  }
  return (
    <div className="page ch-page">
      <header className="page-head">
        <div>
          <h1>{mission?.title || tr('评测挑战')}</h1>
          {mission && (
            <p>
              {tr(mission.copies === 1 ? '单人评测' : '双人盲评')} · {format(mission.createdAt)} ·{' '}
              {tr(status(mission))}
            </p>
          )}
        </div>
        <div className="ch-actions">
          <button className="btn" onClick={back}>
            <ArrowLeft size={15} />
            {tr('全部挑战')}
          </button>
          {mission && (
            <button className="btn" onClick={() => go('quality', id, 'annotations')}>
              <ChartColumn size={15} />
              {tr(user?.role === 'agent' ? '我的统计' : '标注统计')}
            </button>
          )}
          {mission && pendingReviews(mission) > 0 && (
            <button className="btn primary" onClick={() => start(true)}>
              <Play size={15} />
              {tr(mission.done ? '继续挑战' : '开始挑战')} · {pendingReviews(mission)}
            </button>
          )}
        </div>
      </header>
      {error && (
        <p className="danger" role="alert">
          {tr(error)}{' '}
          <button className="btn sm" onClick={refresh}>
            {tr('重试')}
          </button>
        </p>
      )}
      {mission && (
        <ChallengeDetail
          {...props}
          mission={mission}
          staff={data?.staff || []}
          onUpdate={set}
          onBusy={lock}
        />
      )}
      {visible && (
        <ChallengePlay
          sessions={props.state.sessions}
          mission={mission}
          userId={user!.id}
          onUpdate={set}
          onNext={
            nextMission
              ? () => {
                  start(false)
                  go('quality', nextMission.id, 'challenges')
                  seedVisitState('challenge.start', true)
                }
              : undefined
          }
          onClose={() => {
            start(false)
            refresh()
          }}
        />
      )}
    </div>
  )
}
