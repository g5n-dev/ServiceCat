import { ShareBar } from './ShareBar'
import { ButtonGroup } from './ButtonGroup'
import { useEffect, useRef, useState } from 'react'
import { ArrowRight, ArrowUpRight, ChevronLeft, ChevronRight, RefreshCw, Search } from 'lucide-react'
import {
  frequencyChannels,
  frequencyPageSize,
  frequencyKinds,
  type FrequencyKind,
  type FrequencyQuery,
  type FrequencyReport,
  type FrequencyRow,
} from '../frequency'
import { api, ChannelIcon, channels, format, type PageProps } from './ui'
import { useVisitState } from './navigation'
import { useT } from './i18n'
import './frequency.css'

const names: Record<FrequencyKind, string> = {
  question: '高频问题',
  tool: '工具调用',
  intent: '意图',
  prefetch: '预取',
  model: '模型',
  knowledge: '知识引用',
  agent: '智能体',
}
const notes: Record<FrequencyKind, string> = {
  question: '相似问法按规则合并，每轮最多计一次。略过纯编号、附和及无法安全归类的问法。',
  tool: '按任务执行尝试计数，含重试。待批未执行、预取和派发事件不重复计入。',
  intent: '按识别出的意图条数统计，排除临时假设与已撤销意图。一轮可有多个意图。',
  prefetch: '统计留存的临时与正式预取记录，包括沿用和未命中。参数预绑定与正式派发另计。',
  model:
    '统计对话模型记录及提供已采用转写或原生语音的模型，不含落选候选、独立转写复核和 TTS。计费以服务商账单为准。',
  knowledge: '按回复和任务回执中注明的知识来源统计，同一范围内的同名资料合并。',
  agent: '按智能体接收的用户轮次统计。',
}
const units: Record<FrequencyKind, string> = {
  question: '提问轮次',
  tool: '执行次数',
  intent: '识别次数',
  prefetch: '预取记录',
  model: '模型记录',
  knowledge: '引用次数',
  agent: '接待轮次',
}
const periods = [
  [1, '近 24 小时'],
  [7, '近 7 天'],
  [30, '近 30 天'],
  [0, '全部时间'],
] as const

function Name({ kind, row }: { kind: FrequencyKind; row: FrequencyRow }) {
  const tr = useT()
  return (
    <span className="fq-name">
      <strong>{kind === 'intent' && row.key === 'unknown' ? tr('未匹配') : row.label}</strong>
      {['tool', 'prefetch', 'intent'].includes(kind) && row.key !== row.label && row.key !== 'unknown' && (
        <code>{row.key}</code>
      )}
      {kind === 'knowledge' && <small>{tr(row.key.startsWith('platform/') ? '平台知识' : '租户知识')}</small>}
    </span>
  )
}

function Details({
  report,
  kind,
  pivot,
  drill,
  open,
}: {
  report: FrequencyReport
  kind: FrequencyKind
  pivot: (kind: FrequencyKind, key: string) => void
  drill?: (dimension: FrequencyKind) => void
  open: (id: string) => void
}) {
  const tr = useT()
  const row = report.selected!
  const metrics = [
    [units[kind], row.count],
    ...(kind === 'question' || kind === 'agent'
      ? [['轮次占比', ((100 * row.turns) / report.totals.turns).toFixed(1) + '%']]
      : [['涉及轮次', row.turns]]),
    ['会话数', row.sessions],
    ...(kind === 'tool'
      ? [
          ['任务数', row.tasks],
          ['已完成', row.completed],
          ['失败', row.failed],
          ['待核实', row.uncertain],
        ]
      : [
          ['未匹配轮次', row.unmatched],
          ['工具执行次数', row.attempts],
        ]),
    ...(kind === 'prefetch'
      ? [
          ['已复用', row.reused],
          ['沿用早期预取', row.carried],
        ]
      : []),
    ...(row.previous !== undefined ? [['上一等长时段', row.previous]] : []),
  ] as [string, number | string][]
  return (
    <aside className="fq-card fq-detail" tabIndex={-1} aria-label={tr('关联明细')}>
      <small className="fq-eyebrow">
        {tr('关联明细')} / {tr(names[kind])}
      </small>
      <h2>
        <Name kind={kind} row={row} />
      </h2>
      <dl>
        {metrics.map(([name, n]) => (
          <div key={name}>
            <dt>{tr(name)}</dt>
            <dd>{n.toLocaleString()}</dd>
          </div>
        ))}
      </dl>
      {drill &&
        (kind === 'question' ? report.related.tool.length > 0 : report.related.question.length > 0) && (
          <button className="fq-drill" onClick={() => drill(kind === 'question' ? 'tool' : 'question')}>
            {tr(kind === 'question' ? '查看全部关联工具' : '查看全部相关问题')}
            <ArrowRight size={15} />
          </button>
        )}
      <p className="fq-hint">{tr('同轮关联，展示各项前五名。点击任一项可切换排行反查。')}</p>
      {frequencyKinds.map((other) => {
        if (other === kind) return null
        const entries = report.related[other]
        if (!entries.length && other !== 'tool' && other !== 'question') return null
        return (
          <section key={other}>
            <h3>
              {tr(names[other])}
              <small>{tr(units[other])}</small>
            </h3>
            {!entries.length && (
              <small>{tr(other === 'question' ? '暂无可归类问法' : '本组没有工具执行记录')}</small>
            )}
            {entries.map((item) => (
              <button
                className="fq-relation"
                data-kind={other}
                key={item.key}
                onClick={() => pivot(other, item.key)}
              >
                <Name row={item} kind={other} />
                <b>{item.count.toLocaleString()}</b>
                <ArrowRight size={14} />
              </button>
            ))}
          </section>
        )
      })}
      <section>
        <h3>
          {tr('最近原轮')}
          <small>{tr('最多 6 条')}</small>
        </h3>
        {report.samples.map((s) => (
          <button className="fq-sample" key={s.id} onClick={() => open(s.id)}>
            <ChannelIcon channel={s.channel} size={15} />
            <span>
              {s.question ?? tr('查看原轮')}
              <small>
                {format(s.at)} · {tr(channels[s.channel])} · #{s.ordinal}
                {s.unmatched ? ' · ' + tr('未匹配') : ''}
              </small>
            </span>
            <ArrowUpRight size={15} />
          </button>
        ))}
      </section>
    </aside>
  )
}

export default function Frequency({ state, go }: PageProps) {
  const tr = useT()
  const [query, set] = useVisitState<FrequencyQuery>('frequency.filters', {
    dimension: 'question',
    source: 'live',
    days: 7,
  })
  const [scopeName, setScopeName] = useVisitState('frequency.scopeName', '')
  const [version, refresh] = useState(0)
  const [result, show] = useState<{ query: FrequencyQuery; report?: FrequencyReport; error?: boolean }>()
  const area = useRef<HTMLDivElement>(null)
  const focus = useRef(false)
  const kind = query.dimension
  // Keep the list mounted while switching between rows, never show a
  // previous group's details as the answer to a new selection.
  const sameList =
    result &&
    query.selected &&
    result.query.dimension === kind &&
    result.query.query === query.query &&
    result.query.days === query.days &&
    result.query.source === query.source &&
    result.query.channel === query.channel &&
    result.query.agentId === query.agentId &&
    result.query.unmatchedOnly === query.unmatchedOnly &&
    result.query.within === query.within
  const report = result && (result.query === query || sameList) ? result.report : undefined
  const error = result?.query === query && result.error
  useEffect(() => {
    const controller = new AbortController()
    const timer = setTimeout(
      () => {
        api<FrequencyReport>('/quality/frequency', query, 'POST', controller.signal)
          .then((data) => {
            if (!controller.signal.aborted) show({ query, report: data })
          })
          .catch(() => {
            if (!controller.signal.aborted) show({ query, error: true })
          })
      },
      query.query && !query.selected ? 200 : 0,
    )
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [query, version])
  useEffect(() => {
    if (!report || result?.query !== query || !focus.current) return
    focus.current = false
    if (area.current && getComputedStyle(area.current).gridTemplateColumns.split(' ').length === 1) {
      const detail = area.current.querySelector<HTMLElement>('.fq-detail')
      detail?.focus({ preventScroll: true })
      detail?.scrollIntoView({ block: 'start' })
    }
  }, [report, query, result])
  const change = (patch: Partial<FrequencyQuery>) => set({ ...query, selected: undefined, page: 0, ...patch })
  const pivot = (dimension: FrequencyKind, selected?: string) => {
    focus.current = !!selected
    change({ dimension, selected, query: '' })
  }
  const drill = (dimension: FrequencyKind) => {
    const current = report?.selected
    if (!current) return
    setScopeName(current.label)
    change({ dimension, query: '', within: { dimension: kind, key: current.key } })
    area.current?.closest('.page')?.scrollTo({ top: 0 })
  }
  const rows = report?.rows ?? []
  const totals = report?.totals
  return (
    <div className="page fq">
      <header className="page-head">
        <div>
          <h1>{tr('问题与调用排行')}</h1>
          <p>{tr('按提问时间统计。选择问题查看调用，选择工具反查问题。')}</p>
        </div>
        <div className="fq-actions">
          {report && (
            <small>
              {tr('截至')} {format(report.at)}
            </small>
          )}
          <button
            className="btn"
            onClick={() => {
              show(undefined)
              refresh((n) => n + 1)
            }}
          >
            <RefreshCw size={14} />
            {tr('刷新')}
          </button>
          <button className="btn" onClick={() => go('insights', undefined, 'discovery')}>
            {tr('高频意图')}
            <ArrowUpRight size={14} />
          </button>
        </div>
      </header>
      <div className="fq-controls">
        <select
          aria-label={tr('时间范围')}
          value={query.days}
          onChange={(e) => change({ days: Number(e.target.value) as FrequencyQuery['days'] })}
        >
          {periods.map(([days, label]) => (
            <option key={days} value={days}>
              {tr(label)}
            </option>
          ))}
        </select>
        <select
          aria-label={tr('数据来源')}
          value={query.source}
          onChange={(e) => change({ source: e.target.value as FrequencyQuery['source'] })}
        >
          <option value="live">{tr('正式会话')}</option>
          <option value="demo">{tr('示例会话')}</option>
          <option value="sandbox">{tr('沙盒与模拟')}</option>
        </select>
        <select
          aria-label={tr('智能体筛选')}
          value={query.agentId ?? ''}
          onChange={(e) => change({ agentId: e.target.value || undefined })}
        >
          <option value="">{tr('全部智能体')}</option>
          {state.agents.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
        </select>
        <select
          aria-label={tr('渠道筛选')}
          value={query.channel ?? ''}
          onChange={(e) => change({ channel: (e.target.value || undefined) as FrequencyQuery['channel'] })}
        >
          <option value="">{tr('全部渠道')}</option>
          {frequencyChannels.map((ch) => (
            <option key={ch} value={ch}>
              {tr(channels[ch])}
            </option>
          ))}
        </select>
        <label>
          <input
            type="checkbox"
            checked={!!query.unmatchedOnly}
            onChange={(e) => change({ unmatchedOnly: e.target.checked })}
          />
          {tr('仅未匹配')}
        </label>
      </div>
      {query.within && (
        <div className="fq-scope">
          <span>
            {tr('只看关联轮次')} · {tr(names[query.within.dimension])} / <strong>{scopeName}</strong>
          </span>
          <button onClick={() => change({ within: undefined, query: '' })}>{tr('取消限定')}</button>
        </div>
      )}
      <dl className="fq-kpi fq-card">
        {(
          [
            ['用户轮次', totals?.turns],
            ['会话数', totals?.sessions],
            ['工具执行次数', totals?.attempts],
            ['未匹配轮次', totals?.unmatched],
          ] as const
        ).map(([name, n]) => (
          <div key={name}>
            <dt>{tr(name)}</dt>
            <dd>{n?.toLocaleString() ?? '—'}</dd>
          </div>
        ))}
      </dl>
      <ButtonGroup variant="chip" className="fq-tabs" aria-label={tr('排行维度')}>
        {frequencyKinds.map((k) => (
          <button key={k} aria-pressed={kind === k} onClick={() => pivot(k)}>
            {tr(names[k])}
          </button>
        ))}
      </ButtonGroup>
      <div className="fq-grid" ref={area}>
        <div className="fq-card fq-ranking">
          <div className="fq-title">
            <h2>
              {tr(names[kind])} {report && <small>· {report.groups}</small>}
            </h2>
            <label>
              <Search size={15} />
              <input
                type="search"
                aria-label={tr('搜索当前排行')}
                placeholder={tr('搜索当前排行')}
                value={query.query ?? ''}
                maxLength={96}
                onChange={(e) => change({ query: e.target.value })}
              />
            </label>
          </div>
          <p className="fq-hint">{tr(notes[kind])}</p>
          {kind === 'prefetch' && !!totals?.omitted && (
            <p className="fq-warn">{tr('部分轮次的早期调用已省略，预取次数可能偏低。')}</p>
          )}
          {!!rows.length && report && (
            <>
              <div className="fq-cols">
                <span>#</span>
                <span>{tr('名称')}</span>
                <span>{tr(units[kind])}</span>
                <span>{tr('会话数')}</span>
                {!!query.days && <span title={tr('较上一等长时段的次数变化')}>{tr('增减')}</span>}
              </div>
              {rows.map((row, i) => {
                const delta = row.count - (row.previous ?? 0)
                return (
                  <button
                    key={row.key}
                    className="fq-row"
                    aria-pressed={row.key === report.selected?.key}
                    onClick={() => {
                      focus.current = true
                      change({ selected: row.key })
                    }}
                  >
                    <small>{report.page * frequencyPageSize + i + 1}</small>
                    <span>
                      <Name kind={kind} row={row} />
                      <ShareBar value={row.count} total={rows[0].count} />
                    </span>
                    <b>{row.count.toLocaleString()}</b>
                    <span>{row.sessions.toLocaleString()}</span>
                    {row.previous !== undefined && (
                      <span className={delta > 0 ? 'fq-up' : delta < 0 ? 'fq-down' : ''}>
                        {delta > 0 ? '+' : ''}
                        {delta.toLocaleString()}
                      </span>
                    )}
                  </button>
                )
              })}
              {report.pages > 1 && (
                <footer>
                  <button
                    className="icon-btn"
                    aria-label={tr('上一页')}
                    disabled={!report.page}
                    onClick={() => change({ page: report.page - 1 })}
                  >
                    <ChevronLeft size={16} />
                  </button>
                  {report.page + 1} / {report.pages}
                  <button
                    className="icon-btn"
                    aria-label={tr('下一页')}
                    disabled={report.page + 1 >= report.pages}
                    onClick={() => change({ page: report.page + 1 })}
                  >
                    <ChevronRight size={16} />
                  </button>
                </footer>
              )}
              {!!query.days && (
                <p className="fq-note">{tr('增减对比上一等长时段，仅使用当前保留的数据。')}</p>
              )}
            </>
          )}
          {!rows.length && (
            <div className="fq-empty" role="status">
              {tr(
                error
                  ? '排行加载失败，请刷新重试'
                  : !report
                    ? '正在加载'
                    : query.query
                      ? '未找到匹配项'
                      : '当前范围暂无记录',
              )}
              {(query.query || query.unmatchedOnly || query.agentId || query.channel) && (
                <button
                  className="btn"
                  onClick={() =>
                    change({
                      query: '',
                      agentId: undefined,
                      channel: undefined,
                      unmatchedOnly: false,
                      within: undefined,
                    })
                  }
                >
                  {tr('清除筛选')}
                </button>
              )}
            </div>
          )}
        </div>
        {report?.selected && result?.query === query && (
          <Details
            report={report}
            kind={kind}
            pivot={pivot}
            drill={query.within ? undefined : drill}
            open={(id) => go('quality', id, 'metrics')}
          />
        )}
      </div>
    </div>
  )
}
