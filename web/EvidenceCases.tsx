import { ontologyLabels } from './ontologyLabels'
import { useEvidenceEntities, type EntityIndex } from './useEvidenceEntities'
import { Fragment, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, GitCompareArrows, Search, Tags } from 'lucide-react'
import { caseWindow } from './evidenceWindow'
import { pinEvidenceRuns, turnAnchor, type RuleArrival, type RuleReturn } from './evidenceReturn'
import { seedVisitState } from './navigation'
import { EvidenceCaseReview, ReloadComparison, type CaseTarget } from './EvidenceCaseReview'
import { EvidenceQueue, TagSummary } from './EvidenceReviewQueue'
import { reviewFilter, type QueueSelection, type Scope, type TagFilter } from './evidenceQueue'
import { tagKey, type TagCounts } from '../evidenceOntology'
import { staleReport, TagReviewContext } from './evidenceReview'
import { fields, type EvidenceReport, type EvidenceRow, type Sample, type Field } from '../evidence'
import { measures, normalized } from '../evidenceMetrics'
import { judge, type Gate, type RuleVersion } from '../evidenceRules'
import { checkReply, type Finding, type ReplyCheck, type Review } from '../replyChecks'
import { ReplyChecksEditor } from './ReplyChecksEditor'
import { RecordView, sampleTitle } from './EvidenceReport'
import { api, Modal, type PageProps } from './ui'
import { useT } from './i18n'
import './evidence-cases.css'

type Source = {
  report: EvidenceReport
  arrival?: RuleArrival
  go?: PageProps['go']
  checks?: ReplyCheck[]
  gates: Gate[]
  version?: RuleVersion
  example?: boolean
}
type Side = { sample: Sample; finding?: Finding; review?: Review; value?: number }
type Pair = {
  a?: Side
  b?: Side
  reason?: string
  conflict: boolean
  changed: boolean
  regression: boolean
}
type Tr = ReturnType<typeof useT>
function entityCaption(node: NonNullable<RuleReturn['chosen']>, tr: Tr) {
  return [tr(ontologyLabels[node.type]), '#' + node.id.slice(-8), node.name].join(' · ')
}
const labels = { pass: '通过', fail: '未通过', unknown: '待判定', skip: '不适用' }
const num = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 5 })
const sides = ['a', 'b'] as const
const rowKey = (row: Pair) => row.a?.sample.id ?? row.b!.sample.id
type OpenCase = CaseTarget & {
  key: string
  position: number
  trigger: HTMLButtonElement
  fallback?: HTMLButtonElement | null
  top: number
}
type ReturnPoint = Pick<OpenCase, 'sample' | 'side' | 'key' | 'position'> & { message: string }
const formatGate = (g: Gate, tr: Tr) =>
  [
    g.key.startsWith('custom.') ? g.name : tr(g.name),
    g.scope === 'delta' ? 'B − A' : g.scope.toUpperCase(),
    g.stat === 'p95' ? 'P95' : tr('汇总值'),
    (g.op === 'gte' ? '≥ ' : '≤ ') +
      num(g.target) +
      ' ' +
      tr(g.scope === 'delta' && g.unit === '%' ? '百分点' : g.unit),
  ].join(' · ')

export function RuleCases({
  shortcuts,
  onOpen,
  ...source
}: Source & { shortcuts?: boolean; onOpen?: () => void }) {
  const tr = useT()
  const [selected, open] = useState<number | undefined>(source.arrival?.index)
  const [query, search] = useState(source.arrival?.query ?? '')
  const options = [...(source.checks ?? []).map((x) => x.name), ...source.gates.map((g) => formatGate(g, tr))]
  if (!options.length) return null
  return (
    <>
      {shortcuts ? (
        <div className="er-row ec-links">
          <b>{tr('按规则查样本')}</b>
          {options.map((name, i) => (
            <button type="button" className="ev-link" key={i} onClick={() => open(i)}>
              <GitCompareArrows size={14} />
              {name}
            </button>
          ))}
        </div>
      ) : (
        <button
          type="button"
          className="btn sm"
          onClick={() => {
            onOpen?.()
            open(0)
          }}
        >
          <GitCompareArrows size={14} />
          {tr('规则样本对比')}
        </button>
      )}
      {selected != null && (
        <Modal
          title={tr('规则样本对比')}
          width={900}
          onClose={() => {
            open(undefined)
            search('')
          }}
        >
          <div className="ev-stack ec-hub">
            <div className="ec-rule">
              <b>{source.version ? 'V' + source.version.seq : tr('草稿预览')}</b>
              <select
                aria-label={tr('选择对比规则')}
                value={selected}
                onChange={(e) => open(+e.target.value)}
              >
                {options.map((n, i) => (
                  <option key={i} value={i}>
                    {i + 1} · {n}
                  </option>
                ))}
              </select>
            </div>
            <CaseList
              key={[source.report.run.id, source.report.other?.id, source.version?.id].join(':')}
              {...source}
              query={query}
              search={search}
              index={selected}
            />
          </div>
        </Modal>
      )}
    </>
  )
}

// Keep the same gold-label normalization used in measureRuns. Refuse to
// present a pair as a change if the two runs were scored against different labels.
function differentGold(key: keyof EvidenceRow, a: Sample, b: Sample) {
  const left = a.data[key],
    right = b.data[key]
  if (left == null || right == null || left === right) return false
  if (typeof left !== 'string' || typeof right !== 'string') return true
  const norm =
    key === 'reference' || key === 'expectedReply'
      ? normalized
      : (x: string) =>
          x
            .normalize('NFKC')
            .toLowerCase()
            .split(/[,、→>|;]/)
            .map((p) => p.trim())
            .join(',')
  return norm(left) !== norm(right)
}

function casesFor(r: EvidenceReport, check?: ReplyCheck, gate?: Gate, saved?: Map<string, Review>) {
  const metric =
    gate &&
    measures({
      ...r.run,
      samples: r.a,
      custom: r.metrics
        .filter((x) => x.key.startsWith('custom.'))
        .map((x) => ({ key: x.name, layer: x.layer, unit: x.unit, direction: x.direction })),
    }).find((m) => m.key === gate.key && m.unit === gate.unit && m.layer === gate.layer)
  const rows: Pair[] = []
  const side = (sample: Sample): Side => {
    if (!check) return { sample, value: metric?.measure(sample)?.value }
    const review = saved?.get(sample.id)
    const finding = review?.findings.find((f) => f.id === check.id) ?? checkReply([check], sample)[0]
    return { sample, finding, review }
  }
  function add(a?: Side, b?: Side, reason?: string) {
    let changed = false,
      regression = false,
      conflict = false
    if (check) {
      const x = a?.finding,
        y = b?.finding
      if (check.type === 'reference' && a?.sample.data.expectedReply && b?.sample.data.expectedReply) {
        const norm = (s: string) =>
          check.sensitive ? s : s.normalize('NFKC').toLowerCase().replace(/\s+/gu, '')
        conflict = norm(a.sample.data.expectedReply) !== norm(b.sample.data.expectedReply)
      }
      if (!conflict && x && y && ['pass', 'fail'].includes(x.status) && ['pass', 'fail'].includes(y.status)) {
        changed = x.status !== y.status || x.label !== y.label
        regression = x.status === 'pass' && y.status === 'fail'
      }
    } else if (gate && metric) {
      conflict = !!(a && b && metric.gold && differentGold(metric.gold, a.sample, b.sample))
      if (
        gate.scope === 'delta'
          ? conflict || a?.value == null || b?.value == null
          : (gate.scope === 'a' ? a : b)?.value == null
      )
        return
      if (!conflict && a?.value != null && b?.value != null) {
        changed = a.value !== b.value
        regression =
          metric.direction === 'higher'
            ? b.value < a.value
            : metric.direction === 'lower' && b.value > a.value
      }
    } else return
    rows.push({ a, b, reason, conflict, changed, regression })
  }
  // Only server-confirmed matches are comparable. Similarity advice and
  // unrelated samples on the two sides must never be zipped by position.
  const partners = new Map(r.matches.map((m) => [m.a, m]))
  const remaining = new Map(r.b.map((s) => [s.id, s]))
  for (const sample of r.a) {
    const pair = partners.get(sample.id)
    const other = pair && remaining.get(pair.b)
    add(side(sample), other && side(other), pair?.reason)
    if (other) remaining.delete(other.id)
  }
  for (const sample of remaining.values()) add(undefined, side(sample))
  return rows.sort(
    (a, b) => Number(b.regression) - Number(a.regression) || Number(b.changed) - Number(a.changed),
  )
}

type Cases = Source & { index: number; query: string; search: (q: string) => void }

// The same A/B pair can receive new evidence while an operator is reviewing
// it. Retain only their filters, never the old decisions or active queue.
function useCaseFilters(arrival: RuleArrival) {
  const [filter, set] = useState(arrival?.filter ?? 'all')
  const [tagFilter, selectTags] = useState<TagFilter>(arrival?.tagFilter ?? 'all')
  const [scope, restrict] = useState<Scope>(arrival?.scope ?? 'both')
  const { entity } = useContext(TagReviewContext)
  const [chosen, choose] = useState<RuleReturn['chosen']>(arrival ? arrival.chosen : entity)
  return { filter, set, tagFilter, selectTags, scope, restrict, chosen, choose }
}

function CaseList(props: Cases) {
  const filters = useCaseFilters(props.arrival)
  const { run, other } = props.report
  return <CaseSnapshot key={[run.revision, other?.revision].join(':')} {...props} facets={filters} />
}

function CaseSnapshot({
  report: r,
  arrival,
  go,
  version,
  example,
  checks = [],
  gates,
  index,
  query,
  search,
  facets,
}: Cases & { facets: ReturnType<typeof useCaseFilters> }) {
  const tr = useT()
  const check: ReplyCheck | undefined = checks[index]
  const gate: Gate | undefined = gates[index - checks.length]
  const [records, load] = useState<Map<string, Review>>()
  const [error, fail] = useState('')
  const [retry, refresh] = useState(0)
  const { filter, set, tagFilter, selectTags, scope, restrict, chosen, choose } = facets
  const [page, browse] = useState<number | undefined>(arrival?.page)
  const pageMenu = useRef<HTMLSelectElement>(null)
  const [review, edit] = useState<OpenCase>()
  const [last, note] = useState<ReturnPoint | undefined>(arrival?.target)
  const [locate, focus] = useState(arrival?.target.key ?? '')
  function resetPosition() {
    note(undefined)
    focus('')
    browse(undefined)
  }
  const previousRule = useRef(index)
  useEffect(() => {
    if (previousRule.current === index) return
    previousRule.current = index
    set('all')
    resetPosition()
  }, [index])
  const readSaved = !!check && !!version && !example
  useEffect(() => {
    if (!readSaved || records) return
    const c = new AbortController()
    const signal = AbortSignal.any([c.signal, AbortSignal.timeout(15000)])
    const runs = r.other ? [r.run, r.other] : [r.run]
    Promise.all(
      runs.map(async (run) => {
        const reviews = await api<Review[]>(
          '/evidence/reviews?' + new URLSearchParams({ run: run.run }),
          undefined,
          undefined,
          signal,
        )
        return reviews.filter(
          (x) =>
            !x.documentScope && x.run === run.run && x.revision === run.revision && x.version === version?.id,
        )
      }),
    )
      .then((batches) => {
        if (c.signal.aborted) return
        const map = new Map<string, Review>()
        for (const batch of batches)
          for (const item of batch) if (!map.has(item.sample)) map.set(item.sample, item)
        load(map)
      })
      .catch((e) => {
        if (!c.signal.aborted) fail(e.message)
      })
    return () => c.abort()
  }, [r.run, r.other, readSaved, retry, version?.id, records])
  const rows = useMemo(
    () => (readSaved && !records ? [] : casesFor(r, check, gate, records)),
    [r, check, gate, records, readSaved],
  )
  const entities = useEvidenceEntities(r, example)
  const bySample = entities.index?.bySample
  const queue = entities.index?.queue
  const entity = chosen?.id ?? ''
  const needle = query.trim().toLowerCase()
  const tagNeedle = tagKey(query)
  const matchingEntities = useMemo(() => {
    if (!tagNeedle || !entities.index) return
    return new Set(
      entities.index.options
        .filter(
          (n) =>
            n.id === tagNeedle || '#' + n.id.slice(-8) === tagNeedle || tagKey(n.name).includes(tagNeedle),
        )
        .map((n) => n.id),
    )
  }, [entities.index, tagNeedle])
  const selection: QueueSelection = { filter: tagFilter, entity }
  const tagRules = useMemo(
    () => reviewFilter({ bySample, queue }, scope, { filter: tagFilter, entity }),
    [bySample, queue, scope, tagFilter, entity],
  )
  const matches = useMemo(
    () =>
      !needle && !entity && scope === 'both' && tagFilter === 'all'
        ? rows
        : rows.filter((row) => {
            if (!tagRules.matches(row)) return false
            return (
              !needle ||
              sides.some((k) => {
                const s = row[k]
                if (s && bySample?.get(s.sample.id)?.some((n) => matchingEntities?.has(n.id))) return true
                // Stored labels are already normalized by the importer. A
                // pasted label can retain its original spacing or width.
                const tags = s?.sample.data.ontologyTags
                if (
                  tagNeedle &&
                  tagNeedle !== needle &&
                  typeof tags === 'string' &&
                  tags.toLowerCase().includes(tagNeedle)
                )
                  return true
                return (
                  s &&
                  [s.sample.id, ...Object.values(s.sample.data), s.finding?.label, s.finding?.reason].some(
                    (x) => typeof x === 'string' && x.toLowerCase().includes(needle),
                  )
                )
              })
            )
          }),
    [rows, needle, tagNeedle, matchingEntities, entity, bySample, scope, tagFilter, tagRules],
  )
  if (readSaved && error && !records)
    return (
      <p role="alert">
        {tr(error)}{' '}
        <button
          className="ev-link"
          onClick={() => {
            fail('')
            refresh(retry + 1)
          }}
        >
          {tr('重新加载')}
        </button>
      </p>
    )
  if (readSaved && !records) return <p role="status">{tr('正在读取评测数据…')}</p>
  const filters: [string, string, (p: Pair) => boolean][] = [['all', '全部样本', () => true]]
  if (check)
    for (const key of ['fail', 'pass', 'unknown', 'skip'] as const)
      filters.push([key, labels[key], (p) => p.a?.finding?.status === key || p.b?.finding?.status === key])
  if (r.other) {
    filters.push(
      ['changed', check ? '结论变化' : '数值变化', (p) => p.changed],
      ['worse', check ? '通过转未通过' : '指标退步', (p) => p.regression],
    )
    if (gate?.scope !== 'delta') filters.push(['unpaired', '未关联', (p) => !p.a || !p.b])
    if (filter === 'conflict' || rows.some((p) => p.conflict))
      filters.push(['conflict', '标注冲突', (p) => p.conflict])
  }
  const test = filters.find((f) => f[0] === filter) ?? filters[0]
  const items = matches.filter(test[2])
  const reading = gate && judge([gate], r.metrics).results[0]
  const position = last ? items.findIndex((row) => rowKey(row) === last.key) : -1
  const ready = !entities.tagged || !!entities.index
  const missing = last && position === -1 && ready
  const range = caseWindow(items.length, page, position)
  const visible = items.slice(range.start, range.end)
  const returnAt = last && Math.max(0, last.position - range.start)
  function remember(side: 'a' | 'b', sample: Sample, position: number) {
    if (!version || example) return
    const anchor = turnAnchor(r, side, sample)
    if (!anchor) return
    // Pin automatic A/B choices too. A later import can reorder the run list.
    seedVisitState('ev.runs', pinEvidenceRuns(r))
    seedVisitState('ev.ruleReturn', {
      anchor,
      version: version.id,
      index,
      query,
      filter: test[0],
      tagFilter,
      scope,
      chosen: chosen && { id: chosen.id, name: chosen.name, type: chosen.type },
      page: range.page,
      position,
    } satisfies RuleReturn)
  }
  function changePage(next?: number) {
    note(undefined)
    focus('')
    browse(next)
    requestAnimationFrame(() => {
      const menu = pageMenu.current
      if (!menu?.closest('dialog')?.open) return
      menu.focus({ preventScroll: true })
      menu.closest('.ec-hub')?.querySelector('.ec-pair > summary')?.scrollIntoView({ block: 'start' })
    })
  }
  function restoreFilters(point: ReturnPoint) {
    search('')
    choose(undefined)
    selectTags('all')
    restrict('both')
    set('all')
    const i = rows.findIndex((row) => rowKey(row) === point.key)
    browse(caseWindow(rows.length, undefined, i).page)
    focus(point.key)
    note(undefined)
  }
  const fallback = missing && last && <RemovedCase point={last} restore={() => restoreFilters(last)} />
  return (
    <>
      <div className="ec-banner">
        <b>
          A · {r.run.run}
          {r.other && '　 B · ' + r.other.run}
        </b>
        {check ? (
          <>
            {check.whenIntent && (
              <span>
                {tr('适用意图')} · {check.whenIntent}
              </span>
            )}
            <p>
              {tr(
                readSaved
                  ? '优先显示同版本、同批次修订的最近质检。无记录时本地预检，不调用模型。'
                  : '按当前规则本地预检，不调用模型。',
              )}
              {r.other && ' ' + tr('状态筛选包含任一侧命中的样本。')}
            </p>
            <details className="ec-criteria">
              <summary>{tr('查看检查标准')}</summary>
              <ReplyChecksEditor checks={[check]} />
            </details>
          </>
        ) : (
          gate &&
          reading && (
            <>
              <span>
                {tr('批次统计')} ·{' '}
                {reading.value == null
                  ? '—'
                  : num(reading.value) +
                    ' ' +
                    tr(gate.scope === 'delta' && gate.unit === '%' ? '百分点' : gate.unit)}{' '}
                · n={reading.n}
              </span>
              <p>{tr('仅列出计入该统计的样本。门槛针对批次，单条数值不代表是否达标。')}</p>
            </>
          )
        )}
      </div>
      <div className="ec-find">
        {!entities.tagged && chosen && (
          <button
            type="button"
            className="ev-link"
            onClick={() => {
              choose(undefined)
              resetPosition()
            }}
          >
            {tr('清除本体筛选')} · {entityCaption(chosen, tr)}
          </button>
        )}
        {entities.tagged && (
          <div className="ec-entities">
            {entities.error && (
              <span role="alert">
                {tr(entities.error)}{' '}
                {entities.error === staleReport ? (
                  <ReloadComparison />
                ) : (
                  <button type="button" className="ev-link" onClick={entities.retry}>
                    {tr('重试')}
                  </button>
                )}
              </span>
            )}
            {!entities.index ? (
              !entities.error ? (
                <small>{tr('加载中')}</small>
              ) : (
                (chosen || tagFilter !== 'all' || scope !== 'both') && (
                  <button
                    type="button"
                    className="ev-link"
                    onClick={() => {
                      choose(undefined)
                      selectTags('all')
                      restrict('both')
                      resetPosition()
                    }}
                  >
                    {tr('清除本体筛选')}
                    {chosen && ' · ' + chosen.name}
                  </button>
                )
              )
            ) : !entities.index.options.length && !chosen ? (
              <small>{tr('未确认标签不会参与实体筛选。')}</small>
            ) : (
              <>
                <select
                  aria-label={tr('按本体实体筛选')}
                  value={entity}
                  onChange={(e) => {
                    choose(entities.index?.options.find((n) => n.id === e.target.value))
                    resetPosition()
                  }}
                >
                  <option value="">{tr('全部本体实体')}</option>
                  {chosen && !entities.index.options.some((n) => n.id === chosen.id) && (
                    <option value={chosen.id}>{entityCaption(chosen, tr)} · 0</option>
                  )}
                  {entities.index.options.map((n) => (
                    <option value={n.id} key={n.id}>
                      {entityCaption(n, tr)}
                    </option>
                  ))}
                </select>
                {entity && <small>{tr('实体与标签状态须在同侧匹配，门槛仍按完整批次计算。')}</small>}
              </>
            )}
          </div>
        )}
        <label className="ev-search">
          <Search size={15} />
          <input
            type="search"
            aria-label={tr('搜索标识或文本')}
            placeholder={tr('搜索标识或文本')}
            value={query}
            onChange={(e) => {
              search(e.target.value)
              resetPosition()
            }}
          />
        </label>
      </div>
      {entities.tagged && (
        <EvidenceQueue
          entities={entities}
          selection={selection}
          scope={scope}
          both={!!r.other}
          plan={tagRules.plan(items, r)}
          change={(state, side) => {
            selectTags(state)
            restrict(side)
            resetPosition()
          }}
        />
      )}
      <div className="ev-actions">
        {filters.map(([k, name, ok]) => (
          <button
            key={k}
            type="button"
            className="btn sm"
            aria-pressed={test[0] === k}
            onClick={() => {
              set(k)
              resetPosition()
            }}
          >
            {tr(name)} {matches.filter(ok).length}
          </button>
        ))}
      </div>
      {range.pages > 1 && (
        <nav className="ec-pages" aria-label={tr('样本翻页')}>
          {range.page != null && (
            <button
              type="button"
              className="ev-link"
              aria-label={tr('返回首屏')}
              onClick={() => changePage()}
            >
              <span>{tr('返回首屏')}</span>
              <span>{tr('首屏')}</span>
            </button>
          )}
          <div>
            {range.page != null && (
              <button
                className="icon-btn"
                type="button"
                aria-label={tr('上一页')}
                disabled={!range.page}
                onClick={() => changePage((range.page ?? 0) - 1)}
              >
                <ChevronLeft size={16} />
              </button>
            )}
            <select
              ref={pageMenu}
              aria-label={tr('跳至样本范围')}
              value={range.page ?? ''}
              onChange={(e) => changePage(e.target.value === '' ? undefined : Number(e.target.value))}
            >
              <option value="">{tr('首屏')} · 1–20</option>
              {Array.from({ length: range.pages }, (_, i) => (
                <option key={i} value={i}>
                  {i * range.size + 1}–{Math.min(items.length, (i + 1) * range.size)}
                </option>
              ))}
            </select>
            <span>/ {items.length}</span>
            {range.page != null && (
              <button
                className="icon-btn"
                type="button"
                aria-label={tr('下一页')}
                disabled={range.end === items.length}
                onClick={() => changePage((range.page ?? 0) + 1)}
              >
                <ChevronRight size={16} />
              </button>
            )}
          </div>
        </nav>
      )}
      {!items.length && !missing && (ready || !entity) && (
        <div className="ev-note">{tr('没有符合条件的样本')}</div>
      )}
      {visible.map((row, i) => (
        <Fragment key={rowKey(row)}>
          {returnAt === i && fallback}
          <Details
            row={row}
            gate={gate}
            report={r}
            go={go}
            remember={(side, sample) => remember(side, sample, range.start + i)}
            bySample={bySample}
            entity={entity}
            queue={queue}
            summary={queue && tagRules.summary(row)}
            review={
              entities.tagged
                ? (target, trigger) => {
                    focus('')
                    edit({
                      ...target,
                      trigger,
                      fallback: trigger
                        .closest('.ec-detail')
                        ?.querySelector<HTMLButtonElement>('.ec-side button'),
                      key: rowKey(row),
                      position: range.start + i,
                      top: trigger.closest('dialog')?.scrollTop ?? 0,
                    })
                  }
                : undefined
            }
            last={last?.key === rowKey(row) ? last : undefined}
            locate={ready && locate === rowKey(row)}
          />
        </Fragment>
      ))}
      {returnAt != null && returnAt >= visible.length && fallback}
      {range.page == null && items.length > visible.length && (
        <button type="button" className="btn" onClick={() => browse(0)}>
          {tr('加载更多')} · {visible.length}/{items.length}
        </button>
      )}
      {review && (
        <EvidenceCaseReview
          context={review}
          onClose={(read) => {
            // Escape can follow a fresher read than the comparison (including
            // a conflict retry). Supersede any in-flight pre-read index. A
            // successful save already schedules its own refresh in onSaved.
            if (read) {
              const { sample, side, key, position } = review
              const counts = queue?.[sample.id]
              const mapped = bySample?.get(sample.id) ?? []
              if (
                !counts ||
                (Object.keys(read.counts) as (keyof TagCounts)[]).some((k) => read.counts[k] !== counts[k]) ||
                read.nodes.length !== mapped.length ||
                read.nodes.some((n) => !mapped.some((m) => n.id === m.id && n.name === m.name))
              ) {
                note({ sample, side, key, position, message: '已同步最新处置' })
                entities.reviewed(sample.id, read.nodes, read.counts)
              } else entities.retry()
            }
            edit(undefined)
            const { trigger, fallback, top } = review
            requestAnimationFrame(() => {
              // A concurrent edit or the user's own override can remove the
              // last alias. Keep keyboard focus on this side of the same row.
              const control = trigger.isConnected ? trigger : fallback
              const dialog = control?.closest('dialog')
              if (dialog?.open && control?.isConnected && !dialog.inert) {
                control.focus({ preventScroll: true })
                dialog.scrollTop = top
                control.scrollIntoView({ block: 'nearest' })
              }
            })
          }}
          onSaved={({ nodes, counts }, message) => {
            const { sample, side, key, position } = review
            note({ sample, side, key, position, message })
            entities.reviewed(sample.id, nodes, counts)
          }}
          onRefresh={entities.retry}
        />
      )}
    </>
  )
}

function RemovedCase({ point, restore }: { point: ReturnPoint; restore: () => void }) {
  const tr = useT()
  const ref = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    ref.current?.focus()
  }, [])
  return (
    <div className="ec-return" role="status">
      <strong>
        {point.side} · {sampleTitle(point.sample)}
      </strong>
      <span>{tr('此样本已不符合当前筛选。')}</span>
      <button ref={ref} type="button" className="ev-link" onClick={restore}>
        {tr('清除筛选并定位')}
      </button>
    </div>
  )
}

function Details({
  entity,
  bySample,
  queue,
  summary,
  row,
  gate,
  report,
  go,
  remember,
  review,
  last,
  locate,
}: {
  entity: string
  bySample?: EntityIndex
  queue?: Record<string, TagCounts>
  summary?: { label: string; sides: string }
  row: Pair
  gate?: Gate
  report: EvidenceReport
  go?: PageProps['go']
  remember: (side: 'a' | 'b', sample: Sample) => void
  review?: (target: CaseTarget, trigger: HTMLButtonElement) => void
  last?: ReturnPoint
  locate: boolean
}) {
  const tr = useT()
  const [opened, expand] = useState(locate)
  const detail = useRef<HTMLDetailsElement>(null)
  const turnButton = useRef<HTMLButtonElement>(null)
  const pendingFocus = useRef(false)
  useLayoutEffect(() => {
    pendingFocus.current = locate
    if (!locate || !detail.current) return
    detail.current.open = true
    expand(true)
  }, [locate])
  // Measure after both sides mount, including when the last row grows the dialog.
  useLayoutEffect(() => {
    if (!opened || !pendingFocus.current || !detail.current) return
    pendingFocus.current = false
    const summary = detail.current.querySelector('summary')
    const reveal = () => {
      if (!summary?.closest('dialog')?.open) return
      const trigger = turnButton.current
      ;(trigger ?? summary).focus({ preventScroll: true })
      summary.scrollIntoView({ block: 'start' })
      // In a narrow dialog, B is stacked below all of A's fields.
      trigger?.scrollIntoView({ block: 'nearest' })
    }
    // A metric without tags can mount synchronously, before showModal().
    if (summary?.closest('dialog')?.open) return reveal()
    const frame = requestAnimationFrame(reveal)
    return () => cancelAnimationFrame(frame)
  }, [opened, locate])
  const { a, b } = row
  const unit = gate && tr(gate.unit)
  const delta = !row.conflict && a?.value != null && b?.value != null ? b.value - a.value : undefined
  const result = (s?: Side) => {
    const f = s?.finding
    return f ? (
      <b data-status={f.status}>
        {tr(labels[f.status])}
        {f.label && ' · ' + f.label}
        {f.score != null && ' · ' + f.score + '/100'}
      </b>
    ) : s?.value != null ? (
      <b>
        {num(s.value)} {unit}
      </b>
    ) : (
      '—'
    )
  }
  return (
    <details ref={detail} className="ev-details ec-pair" onToggle={(e) => expand(e.currentTarget.open)}>
      <summary>
        <span>{[...new Set([a, b].flatMap((s) => (s ? [sampleTitle(s.sample)] : [])))].join(' / ')}</span>
        <span>
          A {result(a)}
          {report.other && <> → B {result(b)}</>}
        </span>
        {row.conflict ? (
          <b className="ev-worse">{tr('标注冲突')}</b>
        ) : delta != null ? (
          <small className={row.regression ? 'ev-worse' : ''}>
            Δ {delta > 0 ? '+' : ''}
            {num(delta)} {unit === '%' ? tr('百分点') : unit}
          </small>
        ) : report.other && !row.reason ? (
          <small>{tr('未关联')}</small>
        ) : null}
        {summary && (
          <small className="ec-pending">
            {tr(summary.label)} · {summary.sides}
          </small>
        )}
      </summary>
      {opened && (
        <>
          {row.reason && (
            <small>
              {tr('关联依据')} ·{' '}
              {row.reason
                .split('+')
                .map((k) => tr(Object.hasOwn(fields, k) ? fields[k as Field] : k))
                .join(' + ')}
            </small>
          )}
          <div className="ev-duo">
            {sides.map((k) => {
              const side = row[k],
                f = side?.finding,
                manual = side?.review?.manual
              if (!side) return null
              const run = k === 'a' ? report.run : report.other
              // A displayed peer can be reviewed independently. Only bind a
              // manual edit to a mapping actually present on this side.
              const filterId =
                entity && bySample?.get(side.sample.id)?.some((n) => n.id === entity) ? entity : undefined
              return (
                <div className="ec-detail" key={k}>
                  <div className="ec-side">
                    <b>
                      {k.toUpperCase()} · {k === 'a' ? report.run.run : report.other?.run}　{result(side)}
                    </b>
                    {review && run && side.sample.data.ontologyTags && (
                      <button
                        type="button"
                        className="ev-link"
                        onClick={(e) =>
                          review(
                            { sample: side.sample, run, filterId, side: k === 'a' ? 'A' : 'B' },
                            e.currentTarget,
                          )
                        }
                      >
                        <Tags size={14} />
                        {tr('单样本复核')}
                      </button>
                    )}
                  </div>
                  <div className="ec-explanation">
                    {f && (
                      <>
                        <small>
                          {tr(side.review ? '已存质检' : '本地预检')}
                          {side.review &&
                            ' · ' +
                              new Date(side.review.at).toLocaleString(
                                document.documentElement.lang || 'zh-CN',
                              )}
                          {side.review?.model && (f.score != null || f.label) && ' · ' + side.review.model}
                          {f.confidence != null && ' · ' + tr('模型置信度') + ' ' + f.confidence + '%'}
                        </small>
                        <div>
                          {f.reason.startsWith('命中 · ')
                            ? tr('命中') + f.reason.slice(2)
                            : f.reason.startsWith('缺少要点 · ')
                              ? tr('缺少要点') + f.reason.slice(4)
                              : tr(f.reason)}
                        </div>
                      </>
                    )}
                    {manual && (
                      <div>
                        {tr('整条回复人工复核')} · {tr(labels[manual.status])} · {manual.reason}
                      </div>
                    )}
                    <div className="ec-feedback">
                      {entity && !filterId && review && side.sample.data.ontologyTags && (
                        <small>{tr('未命中当前实体，可单独复核')}</small>
                      )}
                      {queue?.[side.sample.id] && <TagSummary counts={queue[side.sample.id]} />}
                      {review && run && bySample?.has(side.sample.id) && (
                        <div className="ec-mapped">
                          {bySample.get(side.sample.id)?.map((n) => (
                            <button
                              type="button"
                              className="tag green"
                              title={n.id}
                              key={n.id}
                              aria-haspopup="dialog"
                              aria-label={tr('查看关联标签') + ' · ' + entityCaption(n, tr)}
                              onClick={(e) =>
                                review(
                                  { sample: side.sample, run, side: k === 'a' ? 'A' : 'B', aliasOf: n },
                                  e.currentTarget,
                                )
                              }
                            >
                              <span>{entityCaption(n, tr)}</span>
                              <ChevronRight size={13} aria-hidden="true" />
                            </button>
                          ))}
                        </div>
                      )}
                      {last?.sample.id === side.sample.id && (
                        <small role="status" className="ec-reviewed">
                          {tr(last.message)}
                        </small>
                      )}
                    </div>
                  </div>
                  <RecordView
                    s={side.sample}
                    turnRef={locate && last?.sample.id === side.sample.id ? turnButton : undefined}
                    go={
                      go &&
                      ((...args) => {
                        remember(k, side.sample)
                        go(...args)
                      })
                    }
                  />
                </div>
              )
            })}
          </div>
        </>
      )}
    </details>
  )
}
