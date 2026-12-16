import { useEffect, useState } from 'react'
import { ChevronDown, History, RefreshCw } from 'lucide-react'
import { fields, type Field, type Sample } from '../evidence'
import type { OriginEntry, TagTrace } from '../evidenceOntology'
import { splitEvidenceTags } from '../evidenceTags'
import { useT } from './i18n'
import { api, ApiError, format } from './ui'

const reasons: Record<TagTrace['reason'], string> = {
  'new-sample': '新增样本',
  'new-label': '此样本新增了该标签',
  changed: '样本有补录字段',
  entity: '关联实体已变更或删除',
  unknown: '历史依据不足',
  current: '复核结果有效',
  unreviewed: '尚未处置',
}
const actions = { confirm: '确认映射', ignore: '忽略标签', reset: '撤销处置', accept: '沿用默认映射' }

function source(value: string, tr: ReturnType<typeof useT>) {
  if (value === 'studio') return tr('工作台')
  if (value === 'sandbox') return tr('沙盒')
  if (value === 'audio') return tr('录音')
  if (value === 'probe') return tr('探针')
  if (value === 'sidecar') return 'Sidecar'
  return value.toUpperCase()
}

// Origins carry positions, never historical text. Read only the fields attributed
// to each entry, from the same revision of the sample as the trace request.
function fieldValue(
  field: string,
  origin: OriginEntry,
  sample: Sample,
  tags: string[],
  tr: ReturnType<typeof useT>,
) {
  if (field === 'voice') return [tr('录音'), sample.voice ? sample.voice.durationMs + ' ms' : '—']
  if (field === 'local') return [tr('工作台轮次'), sample.local ?? '—']
  if (field === 'ontologyTags')
    return [
      tr(fields.ontologyTags),
      origin.tags
        ?.map((i) => tags[i])
        .filter(Boolean)
        .join(' · ') || '—',
    ]
  if (field.startsWith('custom.')) {
    const key = field.slice(7)
    return [key, String(sample.data.custom?.[key] ?? '—')]
  }
  if (!Object.hasOwn(fields, field)) return [field, '—']
  const value = sample.data[field as Field]
  return [
    tr(fields[field as Field]),
    typeof value === 'boolean'
      ? tr(value ? '是' : '否')
      : typeof value === 'number' && field.endsWith('Ms')
        ? value + ' ms'
        : String(value ?? '—'),
  ]
}

function TraceDetails({ data, sample }: { data: TagTrace; sample: Sample }) {
  const tr = useT()
  const [tab, show] = useState<'fields' | 'history'>()
  const tags = splitEvidenceTags(sample.data.ontologyTags)
  const items = data.origins.flatMap((origin) => origin.fields.map((field) => ({ origin, field })))
  const changed = items.filter(({ origin }) => origin.changed)
  const priority = (field: string) => {
    if (field === 'ontologyTags' && data.reason === 'new-label') return 0
    return /Id$/.test(field) ? 2 : 1
  }
  const visible =
    tab === 'fields' ? items : changed.sort((a, b) => priority(a.field) - priority(b.field)).slice(0, 2)
  return (
    <>
      <div className="eo-row eo-trace-heading">
        <strong>{tr(reasons[data.reason])}</strong>
        <button
          type="button"
          className="ev-link"
          aria-expanded={tab === 'fields'}
          onClick={() => show(tab === 'fields' ? undefined : 'fields')}
        >
          {tr('字段来源')}
          <ChevronDown size={13} />
        </button>
        <button
          type="button"
          className="ev-link"
          aria-expanded={tab === 'history'}
          onClick={() => show(tab === 'history' ? undefined : 'history')}
        >
          <History size={13} />
          {tr('复核轨迹')}
          <ChevronDown size={13} />
        </button>
      </div>
      {tab === 'history' ? (
        <div className="eo-trace-list">
          {!data.history.length ? (
            <small>{tr('暂无可追溯的复核记录')}</small>
          ) : (
            <>
              <small>{tr('最近的批次默认值调整与本样本处置，批次记录不代表已复核此样本。')}</small>
              {data.history.map((event, i) => (
                <div className="eo-trace-event" key={i}>
                  <div className="eo-row">
                    <b>{event.by}</b>
                    <span>
                      {tr(event.scope === 'default' ? '批次默认值' : '单样本')} ·{' '}
                      {tr(
                        event.action === 'accept' && !event.nodeId ? '沿用默认忽略' : actions[event.action],
                      )}
                    </span>
                    <small>{format(event.at)}</small>
                  </div>
                  {event.nodeId && (
                    <small>
                      {tr('实体 ID')} · {event.nodeId}
                    </small>
                  )}
                </div>
              ))}
            </>
          )}
        </div>
      ) : (
        <>
          {!!visible.length && (
            <div className={tab === 'fields' ? 'eo-trace-list' : undefined}>
              {visible.map(({ origin, field }) => {
                const [name, value] = fieldValue(field, origin, sample, tags, tr)
                return (
                  <div key={origin.seq + '-' + field} className="eo-trace-field">
                    <div>
                      <b>{name}</b>
                      {origin.changed && tab === 'fields' && <em>{tr('新补录')}</em>}
                      <small>
                        {source(origin.source, tr)} · {format(origin.at)}
                      </small>
                    </div>
                    <span>
                      {tab === 'fields' || value.length <= 80
                        ? value
                        : Array.from(value).slice(0, 78).join('') + '…'}
                    </span>
                  </div>
                )
              })}
            </div>
          )}
          {tab === 'fields' && (
            <small>{tr(items.length ? '仅展示有来源记录的字段及当前值。' : '暂无可追溯的字段来源')}</small>
          )}
          {!tab && changed.length > visible.length && (
            <small>
              {tr('新增字段')} · {changed.length} · {tr('展开字段来源查看全部')}
            </small>
          )}
        </>
      )}
    </>
  )
}

// The parent keys this panel by sample, tag and both revisions. Switching
// tags drops the prior result immediately, including errors and expanded rows.
export function EvidenceTrace({ query, sample }: { query: string; sample: Sample }) {
  const tr = useT()
  const [data, setData] = useState<TagTrace>()
  const [error, fail] = useState<'stale' | 'retry'>()
  const [attempt, retry] = useState(0)
  useEffect(() => {
    const c = new AbortController()
    api<TagTrace>(
      '/evidence/ontology/trace?' + query,
      undefined,
      'GET',
      AbortSignal.any([c.signal, AbortSignal.timeout(12000)]),
    )
      .then((result) => {
        if (c.signal.aborted) return
        if (
          !Object.hasOwn(reasons, result.reason) ||
          !Array.isArray(result.origins) ||
          !Array.isArray(result.history) ||
          result.origins.some(
            (o) =>
              typeof o.source !== 'string' ||
              !o.fields.every((f) => typeof f === 'string') ||
              (o.tags !== undefined && !Array.isArray(o.tags)),
          ) ||
          result.history.some(
            (e) =>
              !Object.hasOwn(actions, e.action) ||
              typeof e.by !== 'string' ||
              (e.nodeId !== undefined && typeof e.nodeId !== 'string'),
          )
        )
          fail('retry')
        else setData(result)
      })
      .catch((err) => {
        if (!c.signal.aborted)
          fail(err instanceof ApiError && [404, 409].includes(err.status) ? 'stale' : 'retry')
      })
    return () => c.abort()
  }, [query, attempt])
  return (
    <section className="eo-trace" aria-label={tr('复核依据')}>
      {data ? (
        <TraceDetails data={data} sample={sample} />
      ) : error ? (
        <div className="eo-row" role="alert">
          {error === 'stale' ? (
            tr('复核依据已过期，请关闭弹窗并刷新标签。')
          ) : (
            <>
              {tr('复核依据加载失败')}
              <button
                type="button"
                className="ev-link"
                onClick={() => {
                  fail(undefined)
                  retry((n) => n + 1)
                }}
              >
                <RefreshCw size={13} />
                {tr('重新读取')}
              </button>
            </>
          )}
        </div>
      ) : (
        <small role="status">{tr('正在读取复核依据…')}</small>
      )}
    </section>
  )
}
