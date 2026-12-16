import { useState, useEffect, useMemo } from 'react'
import {
  ArrowLeft,
  ArrowUpRight,
  ChevronRight,
  Database,
  Download,
  Info,
  RefreshCw,
  Search,
  UsersRound,
} from 'lucide-react'
import { reviewLimits, type ReviewerReport, type ReviewerRow, type ChallengeCapacity } from '../challenges'
import { useChallengeHub } from './challengeHub'
import { useT } from './i18n'
import { PeriodSelect } from './DateFields'
import { useVisitState, seedVisitState, visit } from './navigation'
import { api, format, Modal, type PageProps } from './ui'
import './annotation-stats.css'

const roleLabels = { admin: '管理员', operator: '运营', agent: '坐席' }
const windowLabels = [
  ['0', '全部时间'],
  ['1', '最近 24 小时'],
  ['7', '最近 7 天'],
  ['30', '最近 30 天'],
  ['90', '最近 90 天'],
]
type StaffRow = ReviewerRow & { name: string; role: string }
const quota = (n: number, d: number) => (d ? Math.round((1000 * n) / d) / 10 + '%' : '—')
const seconds = (n: number) => (n / 1000).toFixed(1) + ' s'
const mean = (r: ReviewerRow) => (r.timed ? seconds(r.activeMs / r.timed) : '—')
const completion = (r: ReviewerRow) => quota(r.submitted, r.submitted + r.pending)
const empty = (id: string): ReviewerRow => ({
  id,
  assigned: 0,
  submitted: 0,
  pending: 0,
  cancelled: 0,
  sealed: 0,
  pass: 0,
  fail: 0,
  unsure: 0,
  solo: 0,
  paired: 0,
  agreed: 0,
  disputed: 0,
  adjudicated: 0,
  upheld: 0,
  timed: 0,
  activeMs: 0,
  points: 0,
})
const sortOptions = {
  submitted: '已提交',
  pending: '待标注',
  disputed: '涉及裁决',
  lastAt: '最近提交',
  points: '积分',
}
function useReport(days: string, mission: string, owner: string) {
  const { data } = useChallengeHub()
  const [result, finish] = useState<{ path: string; report?: ReviewerReport; error?: string }>()
  const [counter, retry] = useState(0)
  const params = new URLSearchParams({ days })
  if (mission) params.set('missionId', mission)
  if (owner) params.set('reviewerId', owner)
  const path = '/challenges/stats?' + params
  useEffect(() => {
    const controller = new AbortController()
    api<ReviewerReport>(
      path,
      undefined,
      'GET',
      AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
    )
      .then((report) => {
        if (!controller.signal.aborted) finish({ path, report })
      })
      .catch((e) => {
        if (!controller.signal.aborted) finish({ path, error: e.message })
      })
    return () => controller.abort()
  }, [data, path, counter])
  return {
    report: result?.path === path ? result.report : undefined,
    error: result?.path === path ? result.error : '',
    refresh: () => retry((n) => n + 1),
  }
}

function Capacity({ value }: { value: ChallengeCapacity }) {
  const tr = useT()
  return (
    <details className="an-cap panel">
      <summary>
        <Database size={15} />
        {tr('租户标注用量')}{' '}
        <span>
          {tr('挑战数')} {value.missions} · {tr('题目数')} {value.questions}
        </span>
      </summary>
      <div>
        {(['missions', 'questions', 'bytes'] as const).map((k) => (
          <label key={k}>
            <span>{tr({ missions: '挑战数', questions: '题目数', bytes: '题目快照' }[k])}</span>
            <b>
              {k === 'bytes'
                ? (value[k] / 1048576).toFixed(2) + ' / ' + reviewLimits[k] / 1048576 + ' MiB'
                : value[k] + ' / ' + reviewLimits[k]}
            </b>
            <progress value={Math.min(value[k], reviewLimits[k])} max={reviewLimits[k]} />
          </label>
        ))}
      </div>
      <p>{tr('用量覆盖本租户全部挑战。到达上限会阻止新分发，不删除历史，也不影响已有任务交卷。')}</p>
    </details>
  )
}

function Breakdown({ row: r }: { row: ReviewerRow }) {
  const tr = useT()
  const fields = [
    ['派题量', r.assigned],
    ['已提交', r.submitted],
    ['待标注', r.pending],
    ['终止未交', r.cancelled],
    ['通过', r.pass],
    ['有问题', r.fail],
    ['待复核', r.unsure],
    ['盲评未齐', r.sealed],
    ['单人已交', r.solo],
    ['双评一致', r.agreed + ' / ' + r.paired],
    ['涉及裁决', r.disputed],
    ['独立裁决采纳', r.upheld + ' / ' + r.adjudicated],
    ['计时样本', r.timed],
    ['平均用时', mean(r)],
    ['活跃用时', r.timed ? seconds(r.activeMs) : '—'],
    ['积分', r.points],
  ]
  return (
    <dl className="an-breakdown">
      {fields.map(([label, value]) => (
        <div key={label}>
          <dt>{tr(String(label))}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  )
}

function download(rows: StaffRow[], tr: (s: string) => string, range: string, mission: string) {
  const headers = [
    '标注员',
    '角色',
    '分发时间',
    '评测挑战',
    '派题量',
    '已提交',
    '待标注',
    '终止未交',
    '通过',
    '有问题',
    '待复核',
    '盲评未齐',
    '单人已交',
    '双评一致数',
    '双评样本',
    '涉及裁决',
    '独立裁决采纳数',
    '独立裁决样本',
    '计时样本',
    '活跃用时（毫秒）',
    '积分',
    '最近提交',
  ]
  const values = rows.map((r) => [
    r.name,
    r.role,
    range,
    mission,
    r.assigned,
    r.submitted,
    r.pending,
    r.cancelled,
    r.pass,
    r.fail,
    r.unsure,
    r.sealed,
    r.solo,
    r.agreed,
    r.paired,
    r.disputed,
    r.upheld,
    r.adjudicated,
    r.timed,
    r.timed ? r.activeMs : '',
    r.points,
    r.lastAt ? new Date(r.lastAt).toISOString() : '',
  ])
  const quote = (value: string | number) => {
    const text = String(value)
    return '"' + (/^[\s\u0000-\u001f]*[=+@-]/.test(text) ? "'" : '') + text.replaceAll('"', '""') + '"'
  }
  const csv = [headers.map(tr), ...values].map((line) => line.map(quote).join(',')).join('\r\n')
  const url = URL.createObjectURL(new Blob(['\uFEFF', csv], { type: 'text/csv;charset=utf-8' }))
  const a = document.createElement('a')
  a.href = url
  a.download = 'servicecat-reviews-' + new Date().toISOString().slice(0, 10) + '.csv'
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function Ledger({ rows, open }: { rows: ReviewerRow[]; open: (id: string) => void }) {
  const tr = useT()
  const { data } = useChallengeHub()
  const missions = useMemo(() => new Map(data?.missions.map((m) => [m.id, m])), [data])
  const [count, more] = useState(30)
  return (
    <div className="an-ledger">
      <h3>
        {tr('按挑战查看')} · {rows.length}
      </h3>
      {rows.slice(0, count).map((r) => {
        const m = missions.get(r.id)
        return (
          <button key={r.id} onClick={() => open(r.id)}>
            <span>
              <b>{m?.title || r.id.slice(0, 8)}</b>
              <small>
                {m && format(m.createdAt)} · {tr('已提交')} {r.submitted} / {r.assigned} · {tr('涉及裁决')}{' '}
                {r.disputed}
              </small>
            </span>
            <strong>
              {tr('查看题目')}
              <ArrowUpRight size={14} />
            </strong>
          </button>
        )
      })}
      {rows.length > count && (
        <button className="btn sm" onClick={() => more(count + 30)}>
          {tr('加载更多')}
        </button>
      )}
    </div>
  )
}

function StaffDetail({
  person,
  mission,
  days,
  onClose,
  open,
}: {
  person: StaffRow
  mission: string
  days: string
  onClose: () => void
  open: (id: string) => void
}) {
  const tr = useT()
  const { report, error, refresh } = useReport(days, mission, person.id)
  const r = report?.reviewers[0] || person
  return (
    <Modal title={tr('标注明细')} onClose={onClose} width={680}>
      <div className="an-detail">
        <h2>
          {person.name}
          <small>{person.role}</small>
        </h2>
        <p>
          {tr('最近提交')} · {r.lastAt ? format(r.lastAt) : '—'}
        </p>
        <Breakdown row={r} />
        {r.sealed > 0 && <p>{tr('未交齐的双评只统计工作量和用时，双方交齐后再展示判断分布。')}</p>}
        {error ? (
          <p role="alert">
            {tr(error)} <button onClick={refresh}>{tr('重试')}</button>
          </p>
        ) : (
          report && <Ledger rows={report.byMission || []} open={open} />
        )}
      </div>
    </Modal>
  )
}

export function AnnotationStats({ id, user, go }: PageProps) {
  const tr = useT()
  const manager = user?.role !== 'agent'
  const { data, error: hubError, refresh: reload } = useChallengeHub()
  const [filters, change] = useVisitState('annotations.filters', {
    days: '0',
    mission: id || '',
    q: '',
    sort: 'submitted' as keyof typeof sortOptions,
    idle: false,
  })
  const { days, mission, q, sort, idle } = filters
  const [focus, select] = useVisitState('annotations.focus', '')
  const [count, more] = useState(40)
  function patch(v: Partial<typeof filters>) {
    change((old) => ({ ...old, ...v }))
    more(40)
  }
  const { report, error, refresh } = useReport(days, mission, manager ? '' : user!.id)
  const missions = data?.missions || []
  const label = missions.find((m) => m.id === mission)?.title || tr('全部挑战')
  const rows = useMemo(() => {
    const byId = new Map(data?.staff.map((x) => [x.id, x]))
    const found = new Map(report?.reviewers.map((r) => [r.id, r]))
    if (manager && idle) for (const [key] of byId) if (!found.has(key)) found.set(key, empty(key))
    const result: StaffRow[] = []
    for (const r of found.values()) {
      const p = byId.get(r.id) ?? (r.id === user?.id ? user : undefined)
      const name = p?.name || tr('已停用成员') + ' · ' + r.id.slice(0, 8)
      const role = p && p.role !== 'customer' ? tr(roleLabels[p.role]) : tr('已停用')
      if ((name + ' ' + role).toLowerCase().includes(q.toLowerCase().trim()))
        result.push({ ...r, name, role })
    }
    return result.sort((a, b) => (b[sort] ?? 0) - (a[sort] ?? 0) || a.name.localeCompare(b.name))
  }, [data, manager, report, q, sort, tr, user, idle])
  const person = rows.find((r) => r.id === focus)
  const sum = (key: 'submitted' | 'pending' | 'activeMs' | 'timed' | 'cancelled' | 'assigned') =>
    rows.reduce((n, r) => n + r[key], 0)
  const submitted = sum('submitted'),
    pending = sum('pending'),
    timed = sum('timed')
  const current = rows[0]
  function open(key: string) {
    go('quality', key, 'challenges')
    if (manager && person) seedVisitState('challenge.person', person.id)
  }
  const close = () => {
    if (visit()?.previous?.endsWith('?tab=challenges')) history.back()
    else go('quality', id, 'challenges')
  }
  return (
    <div className="page an-page">
      <header className="page-head">
        <div>
          <h1>{tr(manager ? '标注统计' : '我的统计')}</h1>
          <p>{tr('按挑战分发时间统计。每人每题记一次，转派后计入接手人。')}</p>
        </div>
        <div className="an-buttons">
          <button className="btn" onClick={close}>
            <ArrowLeft size={15} />
            {tr('评测挑战')}
          </button>
          {manager && (
            <button
              className="btn"
              disabled={!rows.length || !report}
              onClick={() => download(rows, tr, tr(windowLabels.find((a) => a[0] === days)![1]), label)}
            >
              <Download size={15} />
              {tr('导出统计')}
            </button>
          )}
        </div>
      </header>
      <div className="an-tools">
        <PeriodSelect
          aria-label={tr('分发时间')}
          value={days}
          onChange={(e) => patch({ days: e.target.value })}
        >
          {windowLabels.map(([v, text]) => (
            <option key={v} value={v}>
              {tr(text)}
            </option>
          ))}
        </PeriodSelect>
        <select
          aria-label={tr('筛选挑战')}
          value={mission}
          onChange={(e) => patch({ mission: e.target.value })}
        >
          <option value="">{tr('全部挑战')}</option>
          {mission && !missions.some((m) => m.id === mission) && (
            <option value={mission}>{tr('当前挑战')}</option>
          )}
          {missions.map((m) => (
            <option key={m.id} value={m.id}>
              {m.title} · {format(m.createdAt)}
            </option>
          ))}
        </select>
        {manager && (
          <label className="an-search">
            <Search size={15} />
            <input
              type="search"
              aria-label={tr('搜索标注员')}
              placeholder={tr('搜索标注员或角色')}
              value={q}
              onChange={(e) => patch({ q: e.target.value })}
            />
          </label>
        )}
        <button
          className="icon-btn"
          title={tr('刷新统计')}
          aria-label={tr('刷新统计')}
          onClick={() => {
            refresh()
            reload()
          }}
        >
          <RefreshCw size={16} />
        </button>
      </div>
      {error || hubError ? (
        <p className="danger" role="alert">
          {tr(error || hubError)}{' '}
          <button
            className="btn"
            onClick={() => {
              refresh()
              reload()
            }}
          >
            {tr('重试')}
          </button>
        </p>
      ) : !report || !data ? (
        <p className="empty">{tr('正在加载')}</p>
      ) : (
        <>
          <section className="an-totals panel">
            <div className="an-progress">
              <div className="between">
                <h3>{tr('标注进度')}</h3>
                <b>{quota(submitted, submitted + pending)}</b>
              </div>
              <progress max={submitted + pending || 1} value={submitted} aria-label={tr('标注进度')} />
              <small>
                {tr('派题量')} {sum('assigned')} · {tr('终止未交')} {sum('cancelled')}
              </small>
            </div>
            <div>
              <small>{tr('已提交')}</small>
              <strong>{submitted}</strong>
            </div>
            <div>
              <small>{tr('待标注')}</small>
              <strong>{pending}</strong>
            </div>
            <div>
              <small>{tr('平均用时')}</small>
              <strong>{timed ? seconds(sum('activeMs') / timed) : '—'}</strong>
              <small>
                {tr('计时样本')} {timed}
              </small>
            </div>
          </section>
          {manager && (
            <div className="an-list-head">
              <h2>
                <UsersRound size={16} /> {tr('标注员')} <small>{rows.length}</small>
              </h2>
              <label>
                <input type="checkbox" checked={idle} onChange={(e) => patch({ idle: e.target.checked })} />
                {tr('含未派题员工')}
              </label>
              <select
                aria-label={tr('排序方式')}
                value={sort}
                onChange={(e) => patch({ sort: e.target.value as typeof sort })}
              >
                {Object.entries(sortOptions).map(([k, v]) => (
                  <option key={k} value={k}>
                    {tr(v)} ↓
                  </option>
                ))}
              </select>
            </div>
          )}
          {!rows.length ? (
            <div className="panel empty">
              <p>{tr(q ? '未找到匹配的标注员' : '当前范围没有派题记录')}</p>
              <button
                className="btn sm"
                onClick={() =>
                  q || mission || days !== '0'
                    ? patch({ q: '', days: '0', mission: '' })
                    : go('quality', undefined, 'challenges')
                }
              >
                {tr(q || mission || days !== '0' ? '清除筛选' : '前往评测挑战')}
              </button>
            </div>
          ) : manager ? (
            <section className="an-grid panel">
              <div className="an-row an-head">
                {[
                  '标注员',
                  '提交 / 应交',
                  '待标注',
                  '判断分布',
                  '双评一致',
                  '涉及裁决',
                  '平均用时',
                  '积分',
                ].map((k) => (
                  <span key={k}>{tr(k)}</span>
                ))}
              </div>
              {rows.slice(0, count).map((r) => (
                <button
                  key={r.id}
                  className="an-row"
                  onClick={() => select(r.id)}
                  aria-label={tr('查看明细') + ' · ' + r.name}
                >
                  <span className="an-name">
                    <b>{r.name}</b>
                    <small>{r.role}</small>
                  </span>
                  <span data-label={tr('提交 / 应交')}>
                    <b>
                      {r.submitted} / {r.submitted + r.pending}
                    </b>
                    <small>{completion(r)}</small>
                  </span>
                  <span data-label={tr('待标注')} className={r.pending ? 'an-warn' : ''}>
                    {r.pending}
                  </span>
                  <span data-label={tr('判断分布')} className="an-split">
                    <span aria-hidden="true">
                      {[r.pass, r.fail, r.unsure, r.sealed].map((v, i) => (
                        <i key={i} style={{ flex: v }} />
                      ))}
                    </span>
                    <small>
                      {r.pass} / {r.fail} / {r.unsure} / {r.sealed}
                    </small>
                  </span>
                  <span data-label={tr('双评一致')}>
                    {quota(r.agreed, r.paired)}
                    <small>
                      {r.agreed} / {r.paired}
                    </small>
                  </span>
                  <span data-label={tr('涉及裁决')}>{r.disputed}</span>
                  <span data-label={tr('平均用时')}>
                    {mean(r)}
                    <small>
                      {tr('样本')} {r.timed}
                    </small>
                  </span>
                  <span data-label={tr('积分')}>{r.points}</span>
                  <ChevronRight size={15} />
                </button>
              ))}
              {rows.length > count && (
                <button className="btn sm" onClick={() => more(count + 40)}>
                  {tr('加载更多')}
                </button>
              )}
              <div className="an-legend">
                {['通过', '有问题', '待复核', '盲评未齐'].map((k) => (
                  <span key={k}>
                    <i />
                    {tr(k)}
                  </span>
                ))}
              </div>
            </section>
          ) : (
            <section className="panel an-personal">
              <Breakdown row={current} />
              <Ledger rows={report.byMission || []} open={open} />
            </section>
          )}
          <details className="an-notes">
            <summary>
              <Info size={15} /> {tr('统计口径')}
            </summary>
            {[
              '应交为已交和待标注之和，不含终止时未交的任务。双人题每人各计一份。',
              '双评一致仅统计双方都明确判断且结论和问题类型相同的比例。单人和待复核不参与。',
              '涉及裁决包含尚未处理和已处理的分歧及复核请求。独立裁决采纳只比较本人明确判断和第三方裁决。',
              '平均用时只计算本次答题期间有活跃计时的提交，切走窗口或长时间闲置时暂停。旧记录不补零。',
              '未交齐的双评只统计工作量和用时，双方交齐后再展示判断分布。',
            ].map((line) => (
              <p key={line}>{tr(line)}</p>
            ))}
          </details>
          {manager && report.capacity && <Capacity value={report.capacity} />}
          {manager && person && (
            <StaffDetail
              key={person.id}
              person={person}
              days={days}
              mission={mission}
              onClose={() => select('')}
              open={open}
            />
          )}
        </>
      )}
    </div>
  )
}
