import { ShareBar } from './ShareBar'
import { useMemo, useState } from 'react'
import { ArrowRight, ChartPie, X } from 'lucide-react'
import type { Channel, Session } from '../shared'
import { DataRing, type Tone } from './DataRing'
import type { ReportFilter } from './DashboardFilter'
import { Dashboard } from './Dashboard'
import { OverviewQueue } from './OverviewQueue'
import { share } from './adminData'
import { useT } from './i18n'
import { useVisitState } from './navigation'
import { activity, type Range, type Focus } from './overviewData'
import { Trend, interval } from './OverviewTrend'
import { useReport } from './useReport'
import { ReportFilters } from './ReportFilters'
import { ChannelIcon, channels, Empty, type PageProps } from './ui'
import './overview.css'

const tones: Record<Channel, Tone> = {
  chat: 'jade',
  phone: 'ocean',
  wechat: 'amber',
  voice: 'iris',
  sim: 'rose',
  avatar: 'sky',
  webhook: 'slate',
}
type ChartProps = {
  filter: ReportFilter
  sessions: Session[]
  scope: string
  range: Range
  cutoff: number
} & Pick<PageProps, 'state' | 'go' | 'user'>
type Selection = Focus & { scope: string }
type Plot = ReturnType<typeof activity>

function Breakdown({
  groups,
  total,
  channel,
  choose,
}: {
  groups: Plot['channels']
  total: number
  channel?: Channel
  choose: (channel?: Channel) => void
}) {
  const tr = useT()
  const [hover, highlight] = useState<Channel>()
  const current = groups.find(([key]) => key === (hover ?? channel))
  return (
    <section className="panel ad-block ov-channels">
      <div className="ad-between">
        <h2>
          <ChartPie size={17} />
          {tr('会话渠道')}
        </h2>
        {channel ? (
          <button className="ad-link" onClick={() => choose()}>
            {tr('清除渠道')}
            <X size={14} />
          </button>
        ) : (
          <span className="ad-hint">{tr('{n} 个渠道').replace('{n}', String(groups.length))}</span>
        )}
      </div>
      {total ? (
        <div className="ov-breakdown">
          <div className="ov-ring" aria-hidden="true">
            <DataRing
              segments={groups.map(([key, size]) => ({ key, size, tone: tones[key] }))}
              active={current?.[0]}
              point={highlight}
              choose={(key) => choose(key === channel ? undefined : key)}
            />
            <div className="ov-ring-center">
              <strong>{current ? share(current[1], total) : total}</strong>
              <small>{current ? tr(channels[current[0]]) : tr('会话总量')}</small>
            </div>
          </div>
          <div className="ov-legend">
            {groups.map(([key, n]) => (
              <button
                key={key}
                data-chart-tone={tones[key]}
                aria-pressed={channel === key}
                onFocus={() => highlight(key)}
                onBlur={() => highlight(undefined)}
                onMouseEnter={() => highlight(key)}
                onMouseLeave={() => highlight(undefined)}
                onClick={() => choose(key === channel ? undefined : key)}
              >
                <i>
                  <ChannelIcon channel={key} size={15} />
                </i>
                <span>{tr(channels[key])}</span>
                <b>{n}</b>
                <small>{share(n, total)}</small>
                <ShareBar className="ov-meter" value={n} total={total} />
              </button>
            ))}
          </div>
        </div>
      ) : (
        <Empty icon={ChartPie}>{tr('暂无渠道数据')}</Empty>
      )}
    </section>
  )
}

function OverviewBody({ filter, sessions, range, scope, cutoff, state, go, user }: ChartProps) {
  const tr = useT()
  const [selection, select] = useVisitState<Selection>('report.chart', { scope })
  const { channel, slot, series }: Focus = selection.scope === scope ? selection : {}
  const plot = useMemo(
    () => activity(sessions, cutoff, range, { channel, slot, series }),
    [sessions, cutoff, range, channel, slot, series],
  )
  const bin = slot === undefined ? undefined : plot.bins[slot]
  const pick = (next: Omit<Selection, 'scope'>) => select({ scope, ...next })
  return (
    <div className="ad-stack">
      <div className="ad-grid ov-charts">
        <Trend
          key={scope}
          range={range}
          bins={plot.bins}
          totals={plot.totals}
          slot={slot}
          series={series}
          source={tr(channel ? channels[channel] : '全部渠道')}
          choose={(slot, series) => pick({ channel, slot, series })}
        />
        <Breakdown
          groups={plot.channels}
          total={sessions.length}
          channel={channel}
          choose={(channel) => pick({ channel, slot, series })}
        />
      </div>
      {(channel || slot !== undefined) && (
        <div className="ov-filter">
          {channel && (
            <span>
              <ChannelIcon channel={channel} />
              {tr(channels[channel])}
            </span>
          )}
          {slot !== undefined && (
            <span>
              {tr(
                series === 'created' ? '新增会话' : series === 'messages' ? '客户消息' : '新增会话或客户消息',
              )}{' '}
              · {interval(plot.bins[slot], range)}
            </span>
          )}
          <ArrowRight size={14} />
          <b>
            {tr('筛选结果 · ')}
            {plot.visible.length}
          </b>
          <button className="ad-link" onClick={() => pick({})}>
            <X size={14} />
            {tr('清除筛选')}
          </button>
        </div>
      )}
      <OverviewQueue
        filter={{
          ...filter,
          channel,
          interval: bin && {
            from: bin.start,
            to: bin.end + (slot === plot.bins.length - 1 ? 1 : 0),
            name: interval(bin, range),
            series,
          },
        }}
        sessions={plot.visible}
        state={state}
        go={go}
        admin={user?.role === 'admin'}
        cutoff={cutoff}
        scope={JSON.stringify([scope, channel, slot, series])}
      />
    </div>
  )
}

export default function Overview(props: PageProps) {
  const { state, user, go } = props
  const { matching, cutoff, range, filters, openInsights, setRange, setDefault, now, all, scope } =
    useReport(props)
  const filter = { range, source: filters.source, agent: filters.agent }
  const sessions = useMemo(
    () => matching.filter((s) => s.updatedAt >= cutoff).sort((a, b) => b.updatedAt - a.updatedAt),
    [matching, cutoff],
  )
  return (
    <div className="page ad overview">
      <ReportFilters filters={filters} demoCount={sessions.filter((s) => s.demo).length} />
      <Dashboard
        {...{ state, user, go, matching, range, now, all, openInsights }}
        filter={filter}
        change={setRange}
        onDefault={setDefault}
      />
      <OverviewBody {...{ filter, sessions, range, scope, cutoff, state, go, user }} />
    </div>
  )
}
