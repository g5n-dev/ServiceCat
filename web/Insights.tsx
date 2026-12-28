import { ShareBar } from './ShareBar'
import { ButtonGroup } from './ButtonGroup'
import { DataRing } from './DataRing'
import { useMemo } from 'react'
import { ArrowUpRight, Plus, Search } from 'lucide-react'
import { useT } from './i18n'
import { Avatar, Empty, format, Status, type PageProps } from './ui'
import { buckets, grouped, intentRows, question, reasonFor, share, type Bucket } from './adminData'
import { Heading, Pager, Link } from './ReportControls'
import { useVisitState, openMessage } from './navigation'
import { useReport } from './useReport'
import { ReportFilters } from './ReportFilters'

const statuses: Record<Bucket, string> = {
  completed: '已完成',
  active: '处理中',
  failed: '执行失败',
  missed: '未承接',
  interrupted: '已打断',
  partial: '部分完成',
  uncertain: '待核实',
}

export default function InsightsPage(props: PageProps) {
  const { matching, cutoff, scope, filters } = useReport(props)
  const rows = useMemo(() => intentRows(matching, cutoff), [matching, cutoff])
  return (
    <div className="page ad">
      <ReportFilters filters={filters} demoCount={rows.filter((r) => r.session.demo).length} />
      <Insights key={scope} scope={scope} rows={rows} state={props.state} go={props.go} />
    </div>
  )
}

type ReportProps = Pick<PageProps, 'go' | 'state'> & { scope: string; rows: ReturnType<typeof intentRows> }
function Insights({ state, rows, go, scope }: ReportProps) {
  const tr = useT()

  const [filter, setFilter] = useVisitState<Bucket | 'all'>('insights.filter.' + scope, 'missed')
  const [cause, setCause] = useVisitState('insights.cause.' + scope, '')
  const [q, setQ] = useVisitState('insights.q.' + scope, '')
  const [page, setPage] = useVisitState('insights.page.' + scope, 0)
  const missed = rows.filter((r) => r.bucket === 'missed')
  const causes = grouped(missed, (r) => reasonFor(r.intent))
  const totals = buckets.map((key, i) => ({
    key,
    label: tr(statuses[key]),
    size: rows.filter((r) => r.bucket === key).length,
    tone: (['jade', 'ocean', 'rose', 'amber', 'iris', 'sky', 'slate'] as const)[i],
  }))
  const complete = totals[0].size
  const query = q.trim().toLowerCase()
  const list = rows.filter(
    (r) =>
      (filter === 'all' || r.bucket === filter) &&
      (!cause || reasonFor(r.intent) === cause) &&
      (!query ||
        [r.session.name, r.intent.type, question(r.session, r.intent), r.intent.reason]
          .join(' ')
          .toLowerCase()
          .includes(query)),
  )
  const current = Math.min(page, Math.max(0, Math.ceil(list.length / 8) - 1))
  function choose(key: Bucket | 'all', reason = '') {
    setFilter(key)
    setCause(reason)
    setPage(0)
  }
  return (
    <div className="ad-stack">
      <div className="ad-grid ad-insight-grid">
        <section className="panel ad-block">
          <Heading
            title={tr('意图承接')}
            aside={
              <span className="ad-hint">
                {tr('共')} {rows.length} {tr('条')}
              </span>
            }
          />
          <div className="ad-ring-layout">
            <div className="ad-ring">
              <DataRing segments={totals} choose={(key) => choose(key === filter ? 'all' : key)} />
              <button aria-label={tr('查看全部意图')} onClick={() => choose('all')}>
                <b>{tr(share(rows.length - missed.length, rows.length))}</b>
                <small>{tr('承接率')}</small>
              </button>
            </div>
            <div className="ad-insight-legend">
              {totals.map((t) => (
                <button key={t.key} aria-pressed={filter === t.key} onClick={() => choose(t.key)}>
                  <i data-chart-tone={t.tone} />
                  {t.label}
                  <b>{t.size}</b>
                  <small>{tr(share(t.size, rows.length))}</small>
                </button>
              ))}
            </div>
          </div>
          <p className="ad-hint">
            {tr('已承接包括处理中、待核实、已打断、部分完成、已完成和执行失败。全部意图完成率为')}{' '}
            {tr(share(complete, rows.length))}
            {tr('。')}
          </p>
        </section>
        <section className="panel ad-block">
          <Heading
            title={tr('未承接归因')}
            aside={
              <span className="ad-hint">
                {missed.length} {tr('条')}
              </span>
            }
          />
          <div className="ad-causes" data-chart-tone="amber">
            {causes.map(([name, items]) => (
              <button
                key={tr(name)}
                aria-pressed={cause === name}
                onClick={() => choose('missed', cause === name ? '' : name)}
              >
                <span>
                  {tr(name)}
                  <b>
                    {items.length} {tr('条')}
                  </b>
                  <small>{share(items.length, missed.length)}</small>
                </span>
                <ShareBar value={items.length} total={missed.length} />
              </button>
            ))}
          </div>
          {!causes.length && <Empty>{tr('暂无未承接意图')}</Empty>}
        </section>
      </div>
      <section className="panel ad-block">
        <Heading
          title={tr(cause || '意图明细')}
          aside={
            <span className="row">
              <Link onClick={() => go('quality', undefined, 'metrics')}>{tr('轮次观测')}</Link>
              <Link onClick={() => go('intents')}>{tr('管理意图')}</Link>
            </span>
          }
        />
        <div className="ad-tools">
          <ButtonGroup variant="segment" className="ad-tabs">
            <button aria-pressed={filter === 'all'} onClick={() => choose('all')}>
              {tr('全部')}
            </button>
            {totals.map((t) => (
              <button aria-pressed={filter === t.key} key={t.key} onClick={() => choose(t.key)}>
                {t.label}
              </button>
            ))}
          </ButtonGroup>
          <label>
            <Search size={15} />
            <input
              type="search"
              placeholder={tr('搜索客户、意图或原话')}
              value={q}
              onChange={(e) => {
                setQ(e.target.value)
                setPage(0)
              }}
            />
          </label>
        </div>
        <div className="ad-records">
          {list.slice(current * 8, current * 8 + 8).map(({ intent, session }) => {
            const mapped = state.rules.find((r) => r.type === intent.type)
            const message = session.messages.find((m) => m.id === intent.messageId)?.id
            return (
              <article key={intent.id} className="ad-intent">
                <button
                  className="ad-person"
                  title={tr(message ? '定位原话' : '查看会话')}
                  onClick={() => (message ? openMessage(session.id, message) : go('sessions', session.id))}
                >
                  <Avatar s={session} size={31} />
                  <span>
                    <b>
                      {session.name}
                      {(session.sandbox || session.simulation?.sandbox) && ' · ' + tr('沙盒')}
                      {session.demo && tr(' · 示例')}
                    </b>
                    <small>{format(intent.createdAt)}</small>
                  </span>
                </button>
                <button
                  className="ad-question"
                  title={tr(message ? '查看轮次' : '查看链路')}
                  onClick={() => (message ? go('quality', message, 'metrics') : go('trace', session.id))}
                >
                  <span>{question(session, intent) || tr('无文字输入')}</span>
                  <small>
                    {mapped?.name || intent.type} ·{' '}
                    {(intent.reason && tr(intent.reason)) ||
                      (['blocked', 'missing', 'failed', 'unknown'].includes(intent.status)
                        ? tr(reasonFor(intent))
                        : intent.type)}
                  </small>
                </button>
                <span>
                  <Status value={intent.status} />
                </span>
                <button className="btn sm" onClick={() => go('intents', mapped?.id || 'new.' + intent.id)}>
                  {mapped ? (
                    <>
                      <ArrowUpRight size={13} />
                      {tr('查看规则')}
                    </>
                  ) : (
                    <>
                      <Plus size={13} />
                      {tr('新建规则')}
                    </>
                  )}
                </button>
              </article>
            )
          })}
        </div>
        {!list.length && <Empty>{tr('没有符合条件的意图')}</Empty>}
        <Pager page={current} onPage={setPage} pages={Math.ceil(list.length / 8)} />
      </section>
    </div>
  )
}
