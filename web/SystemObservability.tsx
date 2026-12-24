import { useEffect, useState } from 'react'
import { ArrowUpRight, Database } from 'lucide-react'
import type { EvidenceIndex, EvidenceReport } from '../evidence'
import { SystemApm } from './SystemApm'
import { PerformancePanel } from './PerformancePanel'
import { api, type PageProps } from './ui'
import { useT } from './i18n'
import { seedVisitState, useVisitState } from './navigation'
import './external-calls.css'

function ExternalCalls({ go }: Pick<PageProps, 'go'>) {
  const tr = useT()
  const [index, set] = useState<EvidenceIndex>()
  const [run, choose] = useVisitState('external.run', '')
  const [report, display] = useState<EvidenceReport>()
  const [attempt, retry] = useState(0)
  const [issue, warn] = useState('')
  const [page, more] = useState(0)
  useEffect(() => {
    const request = new AbortController()
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(15000)])
    warn('')
    set(undefined)
    api<EvidenceIndex>('/evidence', undefined, 'GET', signal)
      .then((value) => {
        if (!request.signal.aborted) set(value)
      })
      .catch((e) => {
        if (!request.signal.aborted) warn(e.message)
      })
    return () => request.abort()
  }, [attempt])
  useEffect(() => {
    display(undefined)
    more(0)
    if (!index) return
    warn('')
    if (!run) return
    const request = new AbortController()
    api<EvidenceReport>(
      '/evidence/report?' + new URLSearchParams({ run }),
      undefined,
      'GET',
      AbortSignal.any([request.signal, AbortSignal.timeout(20000)]),
    )
      .then((value) => {
        if (!request.signal.aborted) display(value)
      })
      .catch((e) => {
        if (!request.signal.aborted) warn(e.message)
      })
    return () => request.abort()
  }, [index, run])
  const active = report && report.run.run === run ? report : undefined
  const rows =
    active?.a.filter(
      ({ data: d }) =>
        d.modelName ||
        d.modelCallId ||
        d.modelSuccess != null ||
        d.modelLatencyMs != null ||
        d.inputTokens != null ||
        d.outputTokens != null,
    ) ?? []
  const latency = active?.metrics.find((m) => m.key === 'modelLatencyMs')?.a
  const success = active?.metrics.find((m) => m.key === 'modelSuccess')?.a
  return (
    <section className="panel ex-calls">
      <div className="ex-head">
        <b>
          <Database size={15} />
          {tr('外部模型调用')}
        </b>
        <select
          aria-label={tr('外部调用批次')}
          disabled={!index}
          value={run}
          onChange={(e) => choose(e.target.value)}
        >
          <option value="">{tr('选择已接入批次')}</option>
          {index?.runs.map((item) => (
            <option key={item.id} value={item.run}>
              {item.run}
            </option>
          ))}
        </select>
        <button
          className="btn sm"
          onClick={() => {
            go('evaluations', undefined, 'evidence')
            if (active) seedVisitState('ev.runs', { run, other: '' })
            else seedVisitState('ev.openImport', true)
          }}
        >
          {tr(active ? '评测此批次' : '接入观测数据')}
          <ArrowUpRight size={14} />
        </button>
      </div>
      {issue ? (
        <p role="alert">
          {tr(issue)}{' '}
          <button className="btn sm" onClick={() => retry((i) => i + 1)}>
            {tr('重试')}
          </button>
        </p>
      ) : !run ? (
        <p>{tr('选择从授权接口、日志或 SDK 导入的批次。每条样本展示已采集的模型字段。')}</p>
      ) : !active ? (
        <p role="status">{tr('加载中…')}</p>
      ) : !rows.length ? (
        <p>{tr('此批次没有模型调用字段。录音或总回复耗时无法确定模型用量。')}</p>
      ) : (
        <>
          <div className="ex-head">
            <b>
              {tr('含模型信息的样本')} · {rows.length} / {active.a.length}
            </b>
            <span>
              {tr('调用耗时')} P95 · {latency?.p95 != null ? latency.p95 + ' ms' : '—'} (n={latency?.n ?? 0})
            </span>
            <span>
              {tr('模型调用成功率')} · {success?.value != null ? Number(success.value.toFixed(2)) + '%' : '—'}{' '}
              (n={success?.n ?? 0})
            </span>
          </div>
          {rows.slice(page * 6, page * 6 + 6).map(({ id, data: d }) => (
            <div className="ex-call" key={id}>
              <b>{d.modelName ?? tr('模型未记录')}</b>
              <span>{[d.modelCallId, d.traceId, d.sampleId].filter(Boolean).join(' · ') || id}</span>
              <span>{d.modelSuccess == null ? '—' : tr(d.modelSuccess ? '调用成功' : '调用失败')}</span>
              <span>{d.modelLatencyMs == null ? '—' : d.modelLatencyMs + ' ms'}</span>
              <span>
                {tr('输入 Token')} {d.inputTokens ?? '—'} · {tr('输出 Token')} {d.outputTokens ?? '—'}
              </span>
            </div>
          ))}
          {rows.length > 6 && (
            <div className="ex-head">
              <button className="btn sm" disabled={page === 0} onClick={() => more(page - 1)}>
                {tr('上一页')}
              </button>
              {page + 1} / {Math.ceil(rows.length / 6)}
              <button
                className="btn sm"
                disabled={(page + 1) * 6 >= rows.length}
                onClick={() => more(page + 1)}
              >
                {tr('下一页')}
              </button>
            </div>
          )}
        </>
      )}
    </section>
  )
}
export default function SystemObservability(props: PageProps) {
  return (
    <SystemApm
      {...props}
      external={
        <>
          <PerformancePanel state={props.state} go={props.go} />
          <ExternalCalls go={props.go} />
        </>
      }
    />
  )
}
