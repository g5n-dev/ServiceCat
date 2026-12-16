import { sourceTurn } from '../evidenceOntology'
import { EvidenceDag } from './EvidenceDag'
import type { RuleVersion } from '../evidenceRules'
import { useEffect, useMemo, useState, type Ref } from 'react'
import {
  ArrowUpRight,
  Check,
  ChevronRight,
  GitCompareArrows,
  Link2,
  LoaderCircle,
  Search,
  Sparkles,
  Undo2,
} from 'lucide-react'
import {
  fields,
  scannable,
  snippets,
  snippetText,
  unpaired,
  type EvidenceReport,
  type Field,
  type MappingAdvice,
  type Match,
  type MetricResult,
  type Sample,
  type Summary,
} from '../evidence'
import { measures } from '../evidenceMetrics'
import { api, failed, Modal, toast, type PageProps } from './ui'
import { useT } from './i18n'
import { useVisitState } from './navigation'
import type { ModelConfig } from '../models'

type Props = { report: EvidenceReport; go: PageProps['go']; onImport: () => void }
type Tr = ReturnType<typeof useT>
const num = (n: number) => Number(n.toFixed(2)).toLocaleString('en-US', { maximumFractionDigits: 2 })
export const sampleTitle = (s: Sample) =>
  s.data.sampleId || s.data.audioId || s.data.traceId || [s.data.sessionId, s.data.turnId].join(' / ')
const grade = { label: '标注', observed: '观测', acoustic: '声学' }
const value = (n: number | undefined, u: string, tr: Tr) =>
  n == null ? '—' : num(n) + (u === '%' ? u : ' ' + tr(u))
function needs(m: MetricResult, tr: Tr) {
  return m.needs
    .map((k, i) =>
      k === '|'
        ? ' ' + tr('或') + ' '
        : (i && m.needs[i - 1] !== '|' ? ' + ' : '') + tr(Object.hasOwn(fields, k) ? fields[k as Field] : k),
    )
    .join('')
}
function Cell({ s, u }: { s: Summary; u: string }) {
  const tr = useT()
  return (
    <span className="ev-val">
      {value(s.value, u, tr)}
      <small>{s.n ? 'n=' + s.n + (s.p95 != null ? ' · P95 ' + num(s.p95) : '') : tr('缺少数据')}</small>
    </span>
  )
}
function Delta({ m }: { m: MetricResult }) {
  const tr = useT()
  const a = m.pairedA.value,
    b = m.pairedB.value
  const d = a == null || b == null ? undefined : b - a
  const color =
    d == null || Math.abs(d) < 0.005 || m.direction === 'neutral'
      ? ''
      : d > 0 === (m.direction === 'higher')
        ? 'ev-better'
        : 'ev-worse'
  return (
    <span className={'ev-val ' + color}>
      {d == null ? '—' : (d >= 0.005 ? '+' : '') + value(d, m.unit === '%' ? '百分点' : m.unit, tr)}
      <small>
        {m.pairedA.n ? tr('配对') + ' ' + m.pairedA.n : tr('无可比样本')}
        {a != null &&
          b != null &&
          (m.a.n !== m.pairedA.n || m.b.n !== m.pairedB.n) &&
          ' · ' + num(a) + (m.unit === '%' ? '%' : '') + ' → ' + num(b) + (m.unit === '%' ? '%' : '')}
        {m.conflicts > 0 && ' · ' + tr('冲突') + ' ' + m.conflicts}
      </small>
    </span>
  )
}
export function Metrics({
  report: r,
  onConnect,
  onImport,
  go,
  rule,
  onQuality,
}: Props & { onConnect: () => void; rule?: RuleVersion; onQuality?: () => void }) {
  const tr = useT()
  const [filter, set] = useVisitState('ev.filter', '')
  const [missing, toggle] = useVisitState('ev.missing', false)
  const [selected, inspect] = useState<MetricResult>()
  const layer = r.metrics.some((m) => m.layer === filter) ? filter : ''
  const inScope = r.metrics.filter((m) => !layer || m.layer === layer)
  const eligible = inScope.filter((m) => !m.a.n && !m.b.n).length
  const gaps = missing && eligible > 0
  const rows = inScope.filter((m) => (gaps ? !m.a.n && !m.b.n : m.a.n || m.b.n))
  const compare = !!r.other
  return (
    <>
      <EvidenceDag
        metrics={r.metrics}
        compare={compare}
        rule={rule}
        selected={layer}
        choose={(name, absent) => {
          set(name)
          toggle(absent)
        }}
      />
      <div className="ev-tools">
        <div className="ev-actions">
          <button
            aria-pressed={!layer && !gaps}
            onClick={() => {
              set('')
              toggle(false)
            }}
          >
            {tr('全部层级')}
          </button>
          {layer && <b>{tr(layer)}</b>}
          <button aria-pressed={!gaps} onClick={() => toggle(false)}>
            {tr('可测指标')} {inScope.length - eligible}
          </button>
          <button disabled={!eligible} aria-pressed={gaps} onClick={() => toggle(!gaps)}>
            {tr('缺失依据')} {eligible}
          </button>
        </div>
        {onQuality && layer === '回复质检' && (
          <button className="ev-link" onClick={onQuality}>
            {tr('回复质检')} →
          </button>
        )}
        {gaps && (
          <button className="ev-link" onClick={onImport}>
            {tr('补充数据')} →
          </button>
        )}
      </div>
      {compare && !r.matches.length && !gaps && (
        <div className="ev-note">
          {tr('两个批次还没有配对，当前只展示各自统计。')}{' '}
          <button className="ev-link" onClick={onConnect}>
            {tr('查看关联建议')} →
          </button>
        </div>
      )}
      <div className={'ev-table' + (compare ? '' : ' ev-single') + (gaps ? ' ev-gaps' : '')}>
        <div className="ev-line ev-thead">
          <span>
            {tr('指标')} · {rows.length}
          </span>
          {gaps ? (
            <span>{tr('所需数据')}</span>
          ) : (
            <>
              <span>A · {tr('基准')}</span>
              {compare && (
                <>
                  <span>B · {tr('对比')}</span>
                  <span>{tr('配对差值')} B − A</span>
                </>
              )}
            </>
          )}
          <span />
        </div>
        {rows.map((m) => (
          <button key={m.key} className="ev-line" onClick={() => inspect(m)}>
            <span className="ev-label">
              <small>
                {tr(m.layer)} · {tr(grade[m.grade])}
              </small>
              <strong>{m.key.startsWith('custom.') ? m.name : tr(m.name)}</strong>
            </span>
            {gaps ? (
              <span>{needs(m, tr)}</span>
            ) : (
              <>
                <Cell s={m.a} u={m.unit} />
                {compare && (
                  <>
                    <Cell s={m.b} u={m.unit} />
                    <Delta m={m} />
                  </>
                )}
              </>
            )}
            <ChevronRight size={14} />
          </button>
        ))}
        {!rows.length && <div className="ev-note">{tr('当前筛选下没有指标')}</div>}
      </div>
      <div className="ev-footer">
        {tr('各列按有效样本统计。差值只比较已配对且标注一致的样本，百分比差值以百分点表示。')}
      </div>
      {selected && (
        <MetricDetail
          m={selected}
          r={r}
          go={go}
          onClose={() => inspect(undefined)}
          onImport={onImport}
          onConnect={onConnect}
        />
      )}
    </>
  )
}

function MetricDetail({
  m,
  r,
  go,
  onClose,
  onImport,
  onConnect,
}: {
  m: MetricResult
  r: EvidenceReport
  go: PageProps['go']
  onClose: () => void
  onImport: () => void
  onConnect: () => void
}) {
  const tr = useT()
  const [side, change] = useState<'a' | 'b'>(m.a.n ? 'a' : 'b')
  const [limit, more] = useState(20)
  const metric = useMemo(
    () =>
      measures({
        ...r.run,
        samples: r.a,
        custom: r.metrics
          .filter((x) => x.key.startsWith('custom.'))
          .map((x) => ({ key: x.name, layer: x.layer, unit: x.unit, direction: x.direction })),
      }).find((x) => x.key === m.key)!,
    [m, r],
  )
  const paired = new Map(r.matches.map((p) => [p[side], p[side === 'a' ? 'b' : 'a']]))
  const other = new Map((side === 'a' ? r.b : r.a).map((s) => [s.id, s]))
  const items = useMemo(
    () =>
      r[side]
        .flatMap((sample) => {
          const x = metric.measure(sample)
          return x ? [{ sample, x }] : []
        })
        .sort((a, b) => (m.direction === 'higher' ? a.x.value - b.x.value : b.x.value - a.x.value)),
    [r, side, metric],
  )
  return (
    <Modal width={760} title={tr(m.name)} onClose={onClose}>
      <div className="ev-stack">
        <p>
          {tr(m.layer)} · {tr(grade[m.grade])} ·{' '}
          {tr(m.direction === 'higher' ? '越高越好' : m.direction === 'lower' ? '越低越好' : '仅作观测')}
        </p>
        <div className="ev-note">
          {tr('所需数据')}　{needs(m, tr)}
          {m.key === 'cer' && <p>{tr('总编辑距离除以人工转写总字数。')}</p>}
          {m.grade === 'acoustic' && <p>{tr('按音频能量测量，无法据此判断意图或实际打断。')}</p>}
        </div>
        {r.other && (
          <div className="ev-actions">
            <b>{tr('配对统计')}</b> A {value(m.pairedA.value, m.unit, tr)} · B{' '}
            {value(m.pairedB.value, m.unit, tr)} · n={m.pairedA.n}
            {!!m.conflicts && (
              <span className="ev-worse">
                {tr('已排除标注冲突')} {m.conflicts}
              </span>
            )}
            <button
              className="ev-link"
              onClick={() => {
                onClose()
                onConnect()
              }}
            >
              {tr('样本关联')} →
            </button>
          </div>
        )}
        <div className="ev-actions">
          {(['a', 'b'] as const)
            .filter((k) => k === 'a' || r.other)
            .map((k) => (
              <button
                key={k}
                aria-pressed={k === side}
                className="btn sm"
                onClick={() => {
                  change(k)
                  more(20)
                }}
              >
                {k.toUpperCase()} · {m[k].n} / {r[k].length}
              </button>
            ))}
          <button
            className="ev-link"
            onClick={() => {
              onClose()
              onImport()
            }}
          >
            {tr('补充数据')}
          </button>
        </div>
        {!items.length && <p>{tr('当前批次缺少可用证据')}</p>}
        {items.slice(0, limit).map(({ sample, x }) => {
          const partner = other.get(paired.get(sample.id) ?? '')
          return (
            <details className="ev-details" key={sample.id}>
              <summary>
                {sampleTitle(sample)}　<b>{value(x.value, m.unit, tr)}</b>
                {partner && ' · ' + tr('另一侧') + ' ' + value(metric.measure(partner)?.value, m.unit, tr)}
              </summary>
              <div className="ev-duo">
                <RecordView s={sample} go={go} />
                {partner && <RecordView s={partner} go={go} />}
              </div>
            </details>
          )
        })}
        {items.length > limit && (
          <button className="btn" onClick={() => more(limit + 30)}>
            {tr('加载更多')}
          </button>
        )}
      </div>
    </Modal>
  )
}
export function RecordView({
  s,
  go,
  turnRef,
}: {
  s: Sample
  go?: PageProps['go']
  turnRef?: Ref<HTMLButtonElement>
}) {
  const tr = useT()
  return (
    <div className="ev-record">
      <b>{sampleTitle(s)}</b>
      <small>{s.sources.map((source) => (source === 'sandbox' ? tr('沙盒') : source)).join(' · ')}</small>
      <dl>
        {Object.entries(s.data)
          .filter(([k]) => k !== 'custom')
          .map(([k, v]) => (
            <div key={k}>
              <dt>{tr(fields[k as Field])}</dt>
              <dd>{typeof v === 'boolean' ? tr(v ? '是' : '否') : String(v)}</dd>
            </div>
          ))}
        {Object.entries({ ...s.voice, ...s.data.custom }).map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{String(v)}</dd>
          </div>
        ))}
      </dl>
      {sourceTurn(s) && !go && (
        <a
          className="ev-link"
          href={'#quality/' + encodeURIComponent(s.local!) + '?tab=metrics'}
          target="_blank"
          rel="noopener noreferrer"
        >
          {tr('在新标签页查看原轮')} <ArrowUpRight size={13} />
        </a>
      )}
      {sourceTurn(s) && go && (
        <button className="ev-link" ref={turnRef} onClick={() => go('quality', s.local, 'metrics')}>
          {tr('查看轮次')}
          <ArrowUpRight size={13} />
        </button>
      )}
    </div>
  )
}

type Results = { model: string; suggestions: MappingAdvice[] }
type ConnectProps = Props & {
  model?: ModelConfig
  example: boolean
  onUpdate: (next: EvidenceReport) => void
  assistant: boolean
  onClose: () => void
}
export function Connections({
  report: r,
  go,
  model,
  example,
  onUpdate,
  assistant,
  onClose,
  onImport,
}: ConnectProps) {
  const tr = useT()
  const [ai, set] = useState<Results>()
  const [q, search] = useState('')
  const [limit, more] = useState(25)
  const [detail, inspect] = useState<Sample[]>()
  const [choice, choose] = useState({ a: '', b: '' })
  const [busy, wait] = useState(false)
  const [tab, filter] = useState(r.advice.length ? 'pending' : 'all')
  const used = new Set(r.matches.flatMap((x) => [x.a, x.b]))
  const map = new Map([...r.a, ...r.b].map((s) => [s.id, s]))
  const advice = [
    ...(ai?.suggestions ?? []),
    ...r.advice.filter((m) => !ai?.suggestions.some((x) => x.a === m.a && x.b === m.b)),
  ].filter((m) => !used.has(m.a) && !used.has(m.b))
  const [scan, request] = useState(assistant)
  const active = scan && !!r.other && !example
  useEffect(() => {
    if (assistant) request(true)
  }, [assistant])
  const close = () => {
    request(false)
    onClose()
  }
  const payload = { run: r.run.run, other: r.other?.run, revA: r.run.revision, revB: r.other?.revision }
  const link = async (pair: Pick<Match, 'a' | 'b'>, remove = false) => {
    wait(true)
    try {
      const next = await api<EvidenceReport>('/evidence/link', { ...payload, a: pair.a, b: pair.b, remove })
      onUpdate(next)
      choose({ a: '', b: '' })
      toast(tr(remove ? '已撤销关联' : '已确认关联，指标已重算'))
      if (!remove && tab === 'pending' && advice.length <= 1) filter('all')
    } catch (e) {
      failed(e)
    } finally {
      wait(false)
    }
  }
  const freeA = unpaired(r, 'a'),
    freeB = unpaired(r, 'b')
  const dropdown = (k: 'a' | 'b', list: Sample[]) => (
    <select
      aria-label={tr('未关联样本') + ' ' + k.toUpperCase()}
      value={choice[k]}
      onChange={(e) => choose({ ...choice, [k]: e.target.value })}
    >
      <option value="">
        {k.toUpperCase()} · {tr('未关联样本')} ({list.length})
      </option>
      {list.map((s) => (
        <option key={s.id} value={s.id}>
          {sampleTitle(s)} · {snippetText(s).slice(0, 40)}
        </option>
      ))}
    </select>
  )
  const matches = [...r.matches].sort(
    (a, b) => Number(b.reason === '人工确认') - Number(a.reason === '人工确认'),
  )
  const both = freeA.length > 0 && freeB.length > 0
  const loose = [
    ...freeA.map((s) => ({ a: s.id, b: '', reason: '未关联' })),
    ...freeB.map((s) => ({ a: '', b: s.id, reason: '未关联' })),
  ]
  const rows: (Match | MappingAdvice)[] = (
    tab === 'pending' ? advice : tab === 'unlinked' ? loose : [...matches, ...loose]
  ).filter(
    (m) =>
      !q.trim() ||
      [m.a, m.b].some((id) => {
        const s = map.get(id)
        return s && Object.values(s.data).join(' ').toLowerCase().includes(q.trim().toLowerCase())
      }),
  )
  const side = (s?: Sample) =>
    s ? (
      <span>
        <strong>{sampleTitle(s)}</strong>
        <small>{snippetText(s).slice(0, 135) || s.data.intent || s.sources.join(', ')}</small>
      </span>
    ) : (
      <span>—</span>
    )
  return (
    <>
      <div className="ev-tools">
        <div className="ev-actions">
          {[
            ['all', tr('全部样本')],
            ['pending', tr('待确认') + ' ' + advice.length],
            ['unlinked', tr('未关联') + ' ' + loose.length],
          ].map(([k, v]) => (
            <button
              key={k}
              aria-pressed={tab === k}
              onClick={() => {
                filter(k)
                more(25)
              }}
            >
              {v}
            </button>
          ))}
        </div>
        <label className="ev-search">
          <Search size={15} />
          <input
            type="search"
            value={q}
            placeholder={tr('搜索标识或文本')}
            onChange={(e) => search(e.target.value)}
          />
        </label>
      </div>
      {both && !example && (
        <div className="ev-manual">
          {dropdown('a', freeA)}
          {dropdown('b', freeB)}
          <button className="btn sm" disabled={busy || !choice.a || !choice.b} onClick={() => link(choice)}>
            <Link2 size={13} />
            {tr('手动关联')}
          </button>
        </div>
      )}
      <div className="ev-note">
        {ai && (
          <strong>
            {ai.model} · {tr('AI 建议')}{' '}
            {ai.suggestions.filter((m) => !used.has(m.a) && !used.has(m.b)).length}　
          </strong>
        )}
        {tr(
          r.other
            ? '相同标识自动配对。相似度只用于筛选，确认后才计入配对差值。'
            : '选择或导入第二个批次后即可配对。',
        )}
        {!r.other && (
          <button className="ev-link" onClick={onImport}>
            {tr('导入数据')}
          </button>
        )}
      </div>
      <div className="ev-line ev-pairs ev-thead">
        <span>A · {tr('基准')}</span>
        <span>B · {tr('对比')}</span>
        <span>{tr('关联依据')}</span>
        <span />
      </div>
      {rows.slice(0, limit).map((m) => {
        const a = map.get(m.a),
          b = map.get(m.b),
          pending = 'similarity' in m
        return (
          <div key={m.a + '-' + m.b} className="ev-line ev-pairs">
            <button onClick={() => inspect([a, b].filter((s): s is Sample => !!s))}>
              {side(a)}
              {side(b)}
            </button>
            <span>
              {tr(m.reason)}
              {pending && <small>{m.ai ?? tr('文本相似度') + ' ' + m.similarity + '%'}</small>}
            </span>
            <span>
              {!example && pending ? (
                <button className="btn sm primary" disabled={busy} onClick={() => link(m)}>
                  <Check size={13} />
                  {tr('确认关联')}
                </button>
              ) : m.reason === '人工确认' ? (
                <button className="btn sm" disabled={busy} onClick={() => link(m, true)}>
                  <Undo2 size={13} />
                  {tr('撤销关联')}
                </button>
              ) : (
                <button className="ev-link" onClick={() => inspect([a, b].filter((s): s is Sample => !!s))}>
                  {tr('查看数据')}
                </button>
              )}
            </span>
          </div>
        )
      })}
      {!rows.length && <div className="ev-footer">{tr('没有符合条件的样本')}</div>}
      {rows.length > limit && (
        <div className="ev-footer">
          <button className="btn" onClick={() => more(limit + 50)}>
            {tr('加载更多')}
          </button>
        </div>
      )}
      {detail && (
        <Modal title={tr('查看数据')} width={780} onClose={() => inspect(undefined)}>
          <div className="ev-duo">
            {detail.map((s) => (
              <RecordView key={s.id} s={s} go={go} />
            ))}
          </div>
        </Modal>
      )}
      {active && (
        <Assistant
          key={model?.id}
          report={r}
          model={model}
          go={go}
          close={close}
          submit={(result) => {
            set(result)
            filter('pending')
            search('')
            close()
          }}
        />
      )}
    </>
  )
}
function Assistant({
  report: r,
  model,
  go,
  close,
  submit,
}: Pick<ConnectProps, 'go' | 'report' | 'model'> & { close: () => void; submit: (x: Results) => void }) {
  const tr = useT()
  const [agree, consent] = useState(false)
  const [a, setA] = useState(0),
    [b, setB] = useState(0)
  const [busy, wait] = useState(false)
  const [error, warn] = useState('')
  const controller = useMemo(() => new AbortController(), [])
  useEffect(() => () => controller.abort(), [controller])
  const left = scannable(r, 'a'),
    right = scannable(r, 'b')
  const preview = (side: string, all: Sample[], n: number, move: (n: number) => void) => (
    <div>
      <div className="ev-actions">
        <b>
          {side} · {all.length}
        </b>
        {all.length > 20 && (
          <select
            disabled={busy}
            aria-label={tr('扫描范围') + ' ' + side}
            value={n}
            onChange={(e) => {
              move(+e.target.value)
              consent(false)
            }}
          >
            {Array.from({ length: Math.ceil(all.length / 20) }, (_, i) => (
              <option key={i} value={i * 20}>
                {i * 20 + 1} – {Math.min(all.length, (i + 1) * 20)}
              </option>
            ))}
          </select>
        )}
      </div>
      <div className="ev-preview">
        {snippets(all.slice(n, n + 20)).map((x) => (
          <div key={x.index}>
            {x.text} <small>{x.intent}</small>
          </div>
        ))}
      </div>
    </div>
  )
  const scan = async () => {
    wait(true)
    warn('')
    try {
      const ids = (all: Sample[], n: number) => all.slice(n, n + 20).map((s) => s.id)
      const answer = await api<Results>(
        '/evidence/scan',
        {
          run: r.run.run,
          other: r.other!.run,
          revA: r.run.revision,
          revB: r.other!.revision,
          idsA: ids(left, a),
          idsB: ids(right, b),
          confirm: true,
          modelId: model?.id,
        },
        'POST',
        controller.signal,
      )
      if (answer.suggestions.length) submit(answer)
      else warn('模型没有给出可靠建议，请检查所选范围或手动关联')
    } catch (e) {
      warn((e as Error).message)
    } finally {
      wait(false)
    }
  }
  return (
    <Modal title={tr('AI 小助手')} onClose={close} width={735}>
      <div className="ev-stack">
        <div className="ev-actions">
          <Sparkles size={17} />
          <b>{tr('跨批次语义关联')}</b>
          {model?.name} {model?.model}
        </div>
        {!left.length || !right.length ? (
          <p>{tr('双方都需要有未关联的文本样本')}</p>
        ) : !model ? (
          <button className="btn" onClick={() => go('models', undefined, 'chat')}>
            {tr('请先在模型接入中启用对话模型')}
          </button>
        ) : (
          <>
            <p>
              {tr(
                '每侧最多 20 条，发送下方文本片段与意图。已遮盖邮箱、长数字和部分密钥，仍可能包含个人信息。模型调用可能计费。',
              )}
            </p>
            <div className="ev-duo">
              {preview('A', left, a, setA)}
              {preview('B', right, b, setB)}
            </div>
            <label className="ev-actions">
              <input
                type="checkbox"
                disabled={busy}
                checked={agree}
                onChange={(e) => consent(e.target.checked)}
              />
              {tr('允许将以上片段发送给当前模型')}
            </label>
            {error && <p role="alert">{tr(error)}</p>}
            <button className="btn primary" disabled={busy || !agree} onClick={scan}>
              {busy ? <LoaderCircle size={15} className="spin" /> : <GitCompareArrows size={15} />}
              {tr('扫描关联')}
            </button>
          </>
        )}
        <button className="ev-link" onClick={close}>
          {tr('查看本地候选')}
        </button>
      </div>
    </Modal>
  )
}
