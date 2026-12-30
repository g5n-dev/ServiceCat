import { useContext, useLayoutEffect, useRef } from 'react'
import {
  ArrowLeftRight,
  ArrowUpRight,
  ChevronRight,
  FileCheck2,
  FlaskConical,
  GitCompareArrows,
  History,
  Layers,
  RotateCcw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
} from 'lucide-react'
import { areas, maxVersions, type Area, type WorkspaceVersion } from '../workspaceVersions'
import { Language, useT } from './i18n'
import { useVisitState } from './navigation'
import type { PageProps } from './ui'
import './workspace-history.css'

const labels: Record<Area, string> = {
  agents: '智能体',
  planners: '规划 Agent',
  prompts: '提示词与话术',
  flows: '业务流程',
  rules: '意图规则',
  policy: '运行策略',
  interruption: '打断控制',
  cards: '已发布卡片',
  models: '模型配置',
  capabilities: '能力配置',
  connections: '连接器',
}
const kinds = {
  change: ['配置变更', SlidersHorizontal],
  checkpoint: ['已验证快照', FileCheck2],
  experiment: ['应用实验', FlaskConical],
  release: ['门禁上线', ShieldCheck],
  rollback: ['版本回滚', RotateCcw],
} as const
const normalize = (v: string) => v.normalize('NFKC').trim().toLowerCase()

function Links({ row, state, go }: Pick<PageProps, 'state' | 'go'> & { row: WorkspaceVersion }) {
  const tr = useT()
  const { reportId, requestId, snapshotId, backupId } = row
  if (!reportId && !requestId && !snapshotId && !backupId) return null
  function snapshot(key: string, title: string) {
    return state.versions.some((s) => s.id === key) ? (
      <button className="btn sm" onClick={() => go('deployment', key, 'snapshots')}>
        {tr(title)} <ArrowUpRight size={14} />
      </button>
    ) : (
      <span className="muted">
        {tr(title)} · {tr('记录不可用')}
      </span>
    )
  }
  return (
    <div className="wh-links">
      {reportId && (
        <button className="btn sm" onClick={() => go('quality', reportId, row.ab ? 'ab' : 'policy')}>
          {tr('查看实验')} <ArrowUpRight size={14} />
        </button>
      )}
      {requestId &&
        (state.release?.requests.some((r) => r.id === requestId) ? (
          <button className="btn sm" onClick={() => go('policies', requestId, 'release')}>
            {tr('查看门禁')} <ArrowUpRight size={14} />
          </button>
        ) : (
          <span className="muted">
            {tr('上线申请')} · {tr('记录不可用')}
          </span>
        ))}
      {snapshotId && snapshot(snapshotId, row.kind === 'rollback' ? '查看回滚目标' : '查看快照')}
      {backupId && snapshot(backupId, '查看操作前备份')}
    </div>
  )
}

export default function WorkspaceHistory({ state, go, id }: PageProps) {
  const tr = useT()
  const lang = useContext(Language)
  const rows = state.workspaceHistory ?? []
  const latest = rows[0]
  const [query, search] = useVisitState('wh.query', '')
  const [kind, filterKind] = useVisitState('wh.kind', '')
  const [area, filterArea] = useVisitState('wh.area', '')
  const [selected, select] = useVisitState('wh.selected', id || '')
  const [base, pin] = useVisitState('wh.base', '')
  const detail = useRef<HTMLElement>(null)
  const finder = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const index = selected ? rows.findIndex((v) => String(v.seq) === selected) : 0
  const current = rows[index]
  const previous = base ? rows.find((v) => String(v.seq) === base) : (rows[index + 1] ?? rows[0])
  const dated = new Intl.DateTimeFormat(lang, { dateStyle: 'medium', timeStyle: 'medium', hour12: false })
  const date = (row: WorkspaceVersion) => (row.at ? dated.format(row.at) : tr('未记录'))
  const description = (row: WorkspaceVersion) => tr(kinds[row.kind][0])
  const term = normalize(query)
  const visible = rows.filter(
    (v) =>
      (!kind || v.kind === kind) &&
      (!area || v.changed.some((k) => k === area)) &&
      (!term ||
        normalize(
          [
            `#${v.seq}`,
            'R' + v.policyRevision,
            v.operator,
            v.note,
            description(v),
            date(v),
            ...v.changed.map((k) => tr(labels[k])),
          ].join(' '),
        ).includes(term)),
  )
  function clear() {
    search('')
    filterKind('')
    filterArea('')
  }
  function show(key: string) {
    if (base === key || !previous) pin('')
    select(key)
  }
  function locate(key: string) {
    show(key)
    const el = detail.current
    if (el && el.clientWidth === el.parentElement?.clientWidth) {
      el.focus({ preventScroll: true })
      el.scrollIntoView({ block: 'start' })
    }
  }
  useLayoutEffect(() => {
    const el = list.current
    if (!el) return
    const target = el.querySelector<HTMLElement>('[aria-pressed="true"]')
    if (!target || query || kind || area) el.scrollTop = 0
    if (
      target &&
      (target.offsetTop < el.scrollTop ||
        target.offsetTop + target.offsetHeight > el.scrollTop + el.clientHeight)
    )
      el.scrollTop = target.offsetTop
  }, [current?.seq, query, kind, area])

  const changed: Area[] = [],
    missing: Area[] = []
  if (previous && current)
    for (const key of areas) {
      if (!previous.manifest?.[key] || !current.manifest?.[key]) missing.push(key)
      else if (previous.manifest[key] !== current.manifest[key]) changed.push(key)
    }
  const tags = (keys: Area[], color = '') =>
    keys.map((key) => (
      <span key={key} className={'tag ' + color}>
        {tr(labels[key])}
      </span>
    ))
  const pick = (from: boolean) => {
    const value = from ? previous : current
    const title = tr(from ? '基准版本' : '对比版本')
    return (
      <label className="field">
        {title}
        <select
          aria-label={title}
          value={value?.seq ?? ''}
          onChange={(e) => (from ? pin(e.target.value) : show(e.target.value))}
        >
          {!value && (
            <option value="" disabled>
              {tr('记录不可用')}
            </option>
          )}
          {rows.map((v) => (
            <option key={v.seq} value={v.seq} disabled={from && v === current}>
              #{v.seq} · {description(v)}
            </option>
          ))}
        </select>
      </label>
    )
  }

  return (
    <section className="page wh">
      <header className="page-head">
        <div>
          <h1>{tr('发布版本管理')}</h1>
          <p>{tr('保留最近 {n} 个工作区版本，追溯变更、实验与审批。').replace('{n}', String(maxVersions))}</p>
        </div>
        <div className="wh-links">
          {latest && (
            <button
              className="btn sm wh-current"
              onClick={() => {
                clear()
                pin('')
                locate('')
              }}
            >
              <span aria-hidden="true" />
              {tr('当前版本')} #{latest.seq}
            </button>
          )}
          <button className="btn sm" onClick={() => go('deployment', undefined, 'snapshots')}>
            <History size={15} />
            {tr('快照与回滚')}
          </button>
        </div>
      </header>
      {!latest ? (
        <div className="panel wh-empty" role="status">
          <Layers size={26} />
          <strong>{tr('暂无工作区版本')}</strong>
          <p>{tr('配置生效或保存验证快照后，版本将出现在这里。既有快照仍可查看。')}</p>
        </div>
      ) : (
        <div className="wh-grid">
          <section className="panel wh-timeline" aria-label={tr('版本记录')}>
            <div className="wh-filter">
              <div className="wh-line">
                <h2>
                  <History size={17} />
                  {tr('版本记录')}{' '}
                  <span className="muted">
                    {visible.length} / {rows.length}
                  </span>
                </h2>
                {(query || area || kind) && (
                  <button className="wh-link" onClick={clear}>
                    {tr('清除筛选')}
                  </button>
                )}
              </div>
              <label className="wh-search">
                <Search size={15} />
                <input
                  ref={finder}
                  type="search"
                  aria-label={tr('搜索版本')}
                  placeholder={tr('搜索版本号、操作人或说明')}
                  value={query}
                  onChange={(e) => search(e.target.value)}
                />
              </label>
              <select aria-label={tr('变更类型')} value={kind} onChange={(e) => filterKind(e.target.value)}>
                <option value="">{tr('全部变更类型')}</option>
                {Object.entries(kinds).map(([key, [title]]) => (
                  <option value={key} key={key}>
                    {tr(title)}
                  </option>
                ))}
              </select>
              <select aria-label={tr('变更模块')} value={area} onChange={(e) => filterArea(e.target.value)}>
                <option value="">{tr('全部模块')}</option>
                {areas.map((key) => (
                  <option value={key} key={key}>
                    {tr(labels[key])}
                  </option>
                ))}
              </select>
            </div>
            <div className="wh-scroll" ref={list}>
              {visible.map((row) => {
                const Icon = kinds[row.kind][1]
                return (
                  <button
                    key={row.seq}
                    className="wh-entry"
                    aria-label={tr('查看版本') + ' #' + row.seq}
                    aria-pressed={row === current}
                    onClick={() => locate(String(row.seq))}
                  >
                    <Icon className="wh-symbol" size={16} />
                    <span>
                      <span className="wh-caption">
                        <b className="mono">#{row.seq}</b>
                        <strong>{description(row)}</strong>
                        {row.ab && <span className="tag">A/B</span>}
                        {row === latest && <span className="tag green">{tr('当前版本')}</span>}
                      </span>
                      <small>
                        {row.operator || tr('未记录')} · {date(row)}
                      </small>
                      {(row.note || row.changed.length > 0) && (
                        <span className="wh-excerpt">
                          {row.note || row.changed.map((k) => tr(labels[k])).join(' · ')}
                        </span>
                      )}
                    </span>
                    <ChevronRight size={16} />
                  </button>
                )
              })}
              {!visible.length && (
                <div className="empty" role="status">
                  {tr('没有符合筛选条件的版本')}
                </div>
              )}
            </div>
          </section>
          <section ref={detail} className="wh-detail" tabIndex={-1} aria-label={tr('版本详情')}>
            <div className="panel wh-info">
              <div className="wh-line">
                <h2>
                  <Layers size={17} />
                  {tr('版本详情')}
                  {current && <span className="mono">#{current.seq}</span>}
                </h2>
                <button className="wh-link wh-find" onClick={() => finder.current?.focus()}>
                  <Search size={14} />
                  {tr('查找版本')}
                </button>
              </div>
              {!current ? (
                <div role="status" className="muted">
                  {tr('该版本不在保留范围内，请重新选择。')}
                </div>
              ) : (
                <>
                  <div className="wh-caption">
                    <strong>{description(current)}</strong>
                    {current.ab && <span className="tag">A/B</span>}
                    <span className="tag">
                      {tr('策略修订')} R{current.policyRevision}
                    </span>
                  </div>
                  <p className="wh-meta">
                    {tr('操作人')} · {current.operator || tr('未记录')} <time>{date(current)}</time>
                  </p>
                  {current.note && <p className="wh-note">{current.note}</p>}
                  <div className="wh-caption">
                    {tr('本次变更')}
                    {current.changed.length ? (
                      tags(current.changed, 'green')
                    ) : (
                      <span className="muted">{tr('无模块变更')}</span>
                    )}
                  </div>
                  {!visible.includes(current) && (
                    <span className="muted">{tr('所选版本不在筛选结果中。')}</span>
                  )}
                  <Links row={current} state={state} go={go} />
                </>
              )}
            </div>
            <div className="panel wh-diff">
              <h2>
                <GitCompareArrows size={17} />
                {tr('版本对比')}
              </h2>
              {rows.length < 2 ? (
                <p className="muted">{tr('有两个版本后即可对比模块变更。')}</p>
              ) : (
                <>
                  <div className="wh-pickers">
                    {pick(true)}
                    <button
                      className="icon-btn"
                      aria-label={tr('交换版本')}
                      title={tr('交换版本')}
                      disabled={!current || !previous}
                      onClick={() => {
                        if (!current || !previous) return
                        pin(String(current.seq))
                        select(String(previous.seq))
                      }}
                    >
                      <ArrowLeftRight size={16} />
                    </button>
                    {pick(false)}
                  </div>
                  <div role="status" className="wh-comparison">
                    {current && previous ? (
                      <>
                        <div className="wh-caption">
                          <span className="mono">
                            #{previous.seq} → #{current.seq}
                          </span>
                          <b>
                            {changed.length
                              ? tr('变更模块') + ' · ' + changed.length
                              : tr(missing.length ? '未检测到可确认的变更' : '无模块变更')}
                          </b>
                        </div>
                        {changed.length > 0 && <div className="wh-caption">{tags(changed, 'green')}</div>}
                        {missing.length > 0 && (
                          <div className="wh-caption">
                            {tr('缺少对比数据')}
                            {tags(missing, 'orange')}
                          </div>
                        )}
                      </>
                    ) : (
                      tr('版本已不可用，请重新选择。')
                    )}
                  </div>
                </>
              )}
              <p className="wh-hint">
                {tr('仅对比各模块的生效配置。模型、卡片、能力、连接器和凭据不随快照回滚。')}
              </p>
            </div>
          </section>
        </div>
      )}
    </section>
  )
}
