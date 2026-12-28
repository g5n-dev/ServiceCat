import { ArrowUpRight, Bot, Funnel } from 'lucide-react'
import { useT } from './i18n'
import { PeriodSelect } from './DateFields'
import { ReportHeader } from './ReportControls'
import type { useReport } from './useReport'
import type { Source } from './adminData'
import { durations, type Range } from './overviewData'

const sources = { all: '全部数据', production: '排除示例与沙盒', demo: '仅示例', sandbox: '仅沙盒' }

export function ReportFilters({
  filters,
  demoCount,
}: {
  filters: ReturnType<typeof useReport>['filters']
  demoCount: number
}) {
  const tr = useT()
  const { overview, agent, agents, range, source, setSource, setRange, setAgent, go } = filters
  return (
    <ReportHeader
      title={overview ? tr('运营概览') : tr('意图洞察')}
      summary={
        tr(overview ? '按最近活动时间统计会话' : '按意图产生时间统计，排除已撤销和临时假设') +
        (demoCount ? tr(' · 含 ') + demoCount + tr(' 条示例') : '')
      }
    >
      <div className="ad-filters">
        <label>
          <Funnel size={14} />
          <select
            value={source}
            aria-label={tr('数据来源')}
            onChange={(e) => setSource(e.target.value as Source)}
          >
            {Object.entries(sources).map(([key, label]) => (
              <option key={key} value={key}>
                {tr(label)}
              </option>
            ))}
          </select>
        </label>
        <label>
          <Bot size={15} />
          <select value={agent} aria-label={tr('智能体筛选')} onChange={(e) => setAgent(e.target.value)}>
            <option value="">{tr('全部智能体')}</option>
            {agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </label>
        <PeriodSelect
          value={range}
          aria-label={tr('时间范围')}
          onChange={(e) => setRange(e.target.value as Range)}
        >
          {Object.entries(durations).map(([key, label]) => (
            <option key={key} value={key}>
              {tr(label)}
            </option>
          ))}
        </PeriodSelect>
        {!overview && (
          <button className="btn" onClick={() => go('insights', undefined, 'frequency')}>
            {tr('问题与调用排行')} <ArrowUpRight size={14} />
          </button>
        )}
        {!overview && (
          <button className="btn" onClick={() => go('insights', undefined, 'discovery')}>
            {tr('高频意图')} <ArrowUpRight size={14} />
          </button>
        )}
      </div>
    </ReportHeader>
  )
}
