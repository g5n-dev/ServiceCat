import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ClipboardCheck, GitCompareArrows, Search } from 'lucide-react'
import type { RunInfo, Sample } from '../evidence'
import type { RuleHistory, RuleVersion } from '../evidenceRules'
import type { OntologyNode } from '../ontology'
import { checkReply, isLocalCheck, verdict, type DocumentScope, type Review } from '../replyChecks'
import { api, ApiError, Modal, format } from './ui'
import { useT } from './i18n'
import { sampleTitle } from './EvidenceReport'
import { useReviewRun } from './ReviewRetention'
import { EvidenceDocument } from './EvidenceDocument'
import { ReplyFindings, checkLabels } from './ReplyFindings'
import './evidence-document-checks.css'

type Props = {
  disabled: boolean
  node: OntologyNode
  run: RunInfo
  label: string
  revision: string
  samples: Sample[]
  reload: () => void
}

export function DocumentChecks(props: Props) {
  const tr = useT()
  const [open, show] = useState(false)
  return (
    <>
      <button className="btn sm" disabled={props.disabled} onClick={() => show(true)}>
        <ClipboardCheck size={14} />
        {tr('核查关联回复')}
      </button>
      {open && <ReviewDialog {...props} close={() => show(false)} />}
    </>
  )
}

const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replace(/\s+/gu, '')
const pageSize = 12
const localChecks = (v?: RuleVersion) => v?.checks?.filter(isLocalCheck) ?? []

function ReviewDialog({ node, run, revision, label, samples, reload, close }: Props & { close: () => void }) {
  const tr = useT()
  const scope = useMemo<DocumentScope>(
    () => ({ nodeId: node.id, nodeRevision: node.revision!, label, revision }),
    [node, label, revision],
  )
  const [versions, load] = useState<RuleVersion[]>()
  const [reviews, update] = useState<Review[]>()
  const [attempt, retry] = useState(0)
  const [error, fail] = useState('')
  const [stale, conflict] = useState(false)
  const expire = useCallback((message: string) => {
    conflict(true)
    fail(message)
  }, [])
  const [version, select] = useState('')
  const [item, choose] = useState('')
  const [query, search] = useState('')
  const [failed, onlyFailures] = useState(false)
  const [compare, toggle] = useState(false)
  const [page, move] = useState(0)
  const [count, saved] = useState(0)
  const list = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const c = new AbortController()
    const signal = AbortSignal.any([c.signal, AbortSignal.timeout(15000)])
    Promise.all([
      api<RuleHistory>('/evidence/rules', undefined, 'GET', signal),
      api<Review[]>('/evidence/reviews?' + new URLSearchParams({ run: run.run }), undefined, 'GET', signal),
    ])
      .then(([history, records]) => {
        if (c.signal.aborted) return
        load(history.versions)
        update(records)
      })
      .catch((e) => {
        if (!c.signal.aborted) fail(e.message)
      })
    return () => c.abort()
  }, [run.run, attempt])
  const index = version && versions ? versions.findIndex((v) => v.id === version) : 0
  const active = versions?.[index]
  const previous = active && versions?.[index + 1]
  const checks = useMemo(() => localChecks(active), [active])
  const priorChecks = useMemo(
    () => localChecks(previous).filter((c) => !item || c.id === item),
    [previous, item],
  )
  // Never treat a check from another document, earlier decision, or the
  // general QA queue as a result of this specific document review.
  const rows = useMemo(() => {
    const records = new Map<string, Review>()
    for (const record of reviews ?? []) {
      const doc = record.documentScope
      if (
        record.run === run.run &&
        record.revision === run.revision &&
        record.version === active?.id &&
        doc?.nodeId === scope.nodeId &&
        doc.nodeRevision === scope.nodeRevision &&
        doc.label === scope.label &&
        doc.revision === scope.revision &&
        !records.has(record.sample)
      )
        records.set(record.sample, record)
    }
    return samples
      .filter((s) => s.data.reply?.trim())
      .map((s) => {
        const record = records.get(s.id)
        const findings = record?.findings ?? checkReply(checks, s)
        return { s, record, findings, text: normalize(s.data.reply!) }
      })
  }, [reviews, run, active, scope, samples, checks])
  const needle = normalize(query)
  const matches = useMemo(
    () =>
      rows
        .filter((r) => r.text.includes(needle))
        .map((r) => {
          const findings = item ? r.findings.filter((f) => f.id === item) : r.findings
          return { ...r, findings, status: verdict(findings) }
        }),
    [rows, needle, item],
  )
  const failures = matches.filter((r) => r.status === 'fail')
  const filtered = failed ? failures : matches
  const maxPage = Math.max(0, Math.ceil(filtered.length / pageSize) - 1)
  const current = Math.min(maxPage, page)
  const visible = filtered.slice(current * pageSize, current * pageSize + pageSize)
  const ids = visible
    .filter((r) => !r.record && r.findings.some((f) => f.status === 'pass' || f.status === 'fail'))
    .map((r) => r.s.id)
  function reset() {
    move(0)
    saved(0)
    if (list.current) list.current.scrollTop = 0
  }
  const {
    run: submit,
    busy,
    dialog,
  } = useReviewRun(
    (next, n) => {
      update(next)
      saved(n)
    },
    (e) => {
      if (e instanceof ApiError && e.status === 409) expire(e.message)
      else fail(e instanceof Error ? e.message : '操作失败')
    },
  )
  function save() {
    if (!active || !ids.length || !reviews || busy || error) return
    saved(0)
    return submit({
      run: run.run,
      revision: run.revision,
      version: active.id,
      samples: ids,
      documentScope: scope,
    })
  }
  const configure = () => {
    const trigger = document.querySelector<HTMLButtonElement>('[data-edit-rules]')
    if (!trigger) {
      fail('无法打开规则编辑器，请刷新后重试。')
      return
    }
    close()
    trigger.click()
  }
  return (
    <Modal
      width={900}
      title={tr('核查关联回复')}
      onClose={() => {
        if (!busy) close()
      }}
    >
      <div className="eo edc" aria-busy={busy}>
        <div className="eo-row">
          <strong>{label}</strong>
          <small>
            {tr('批次')} · {run.run}
          </small>
          <small>
            {tr('受影响样本')} {samples.length} · {tr('缺少回复')} {samples.length - rows.length}
          </small>
        </div>
        {!stale && <EvidenceDocument node={node} onStale={expire} />}
        {error && (
          <div className="eo-row eo-hint" role="alert">
            {tr(error)}
            {stale ? (
              <button className="btn sm" onClick={reload}>
                {tr('刷新标签')}
              </button>
            ) : (
              <button
                className="btn sm"
                onClick={() => {
                  fail('')
                  update(undefined)
                  retry((n) => n + 1)
                }}
              >
                {tr('重新读取')}
              </button>
            )}
          </div>
        )}
        {!versions ? (
          !error && <small role="status">{tr('加载中')}</small>
        ) : (
          <>
            <div className="edc-tools">
              {active && (
                <select
                  disabled={busy}
                  aria-label={tr('质检规则版本')}
                  value={active.id}
                  onChange={(e) => {
                    select(e.target.value)
                    choose('')
                    onlyFailures(false)
                    toggle(false)
                    reset()
                  }}
                >
                  {versions.map((v) => (
                    <option key={v.id} value={v.id}>
                      V{v.seq} · {v.note}
                    </option>
                  ))}
                </select>
              )}
              {checks.length > 0 && (
                <select
                  disabled={busy}
                  aria-label={tr('回复检查项')}
                  value={item}
                  onChange={(e) => {
                    choose(e.target.value)
                    onlyFailures(false)
                    reset()
                  }}
                >
                  <option value="">
                    {tr('全部本地检查项')} · {checks.length}
                  </option>
                  {checks.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              )}
              <label>
                <Search size={14} />
                <input
                  type="search"
                  disabled={busy}
                  value={query}
                  maxLength={500}
                  aria-label={tr('搜索回复原文')}
                  placeholder={tr('搜索回复原文')}
                  onChange={(e) => {
                    search(e.target.value)
                    reset()
                  }}
                />
              </label>
            </div>
            {!checks.length && (
              <div className="eo-row eo-hint">
                {tr('此版本没有启用的本地回复检查项')}
                <button className="ev-link" onClick={configure}>
                  {tr('配置质检策略')}
                </button>
              </div>
            )}
            <div className="eo-row">
              <small aria-live="polite">
                {tr('匹配回复')} {filtered.length} / {rows.length}
              </small>
              {!!checks.length && (
                <button
                  disabled={busy}
                  className="btn sm"
                  aria-pressed={failed}
                  onClick={() => {
                    onlyFailures(!failed)
                    reset()
                  }}
                >
                  {tr('仅看未通过')} · {failures.length}
                </button>
              )}
              {previous && !!checks.length && (
                <button
                  disabled={busy}
                  className="btn sm"
                  aria-pressed={compare}
                  onClick={() => toggle(!compare)}
                >
                  <GitCompareArrows size={14} /> {tr('对照上一版')} V{previous.seq}
                </button>
              )}
              {!!checks.length && (
                <button
                  className="btn sm primary"
                  aria-label={tr('记录本页质检')}
                  disabled={busy || !!error || !reviews || !ids.length}
                  onClick={save}
                >
                  <ClipboardCheck size={14} />
                  {tr('记录本页质检')} · {ids.length}
                </button>
              )}
            </div>
            {!!checks.length && (
              <small>
                {tr('按筛选记录本页回复的全部本地检查项。不会确认映射或调用模型。')}
                {compare && previous && ' ' + tr('上一版只作预检。')}
              </small>
            )}
            {!!count && (
              <div className="edc-success" role="status">
                {tr('质检记录已保存')} · {count}
              </div>
            )}
            {!filtered.length && <p>{tr('没有符合条件的样本')}</p>}
            <div ref={list} className="edc-list">
              {visible.map(({ s, record, findings, status }) => {
                const prior = compare && priorChecks.length ? checkReply(priorChecks, s) : undefined
                const priorStatus = prior && verdict(prior)
                return (
                  <article className="edc-case" key={s.id}>
                    <div className="eo-row">
                      <b>{sampleTitle(s)}</b>
                      {checks.length > 0 && (
                        <small>
                          {record
                            ? [tr('已记录'), record.author, format(record.at)].join(' · ')
                            : tr('本地预检')}
                        </small>
                      )}
                    </div>
                    <small>{s.data.userText || s.data.transcript || s.data.reference}</small>
                    <p>{s.data.reply}</p>
                    {active && !!checks.length && (
                      <div className={'edc-verdict' + (previous && compare ? ' edc-compare' : '')}>
                        {previous && compare && (
                          <div>
                            <b data-status={priorStatus}>
                              V{previous.seq} ·{' '}
                              {priorStatus ? tr(checkLabels[priorStatus]) : tr('无对应检查项')}
                            </b>
                            {prior && <ReplyFindings checks={priorChecks} findings={prior} />}
                          </div>
                        )}
                        <div>
                          <b data-status={status}>
                            V{active.seq} · {tr(checkLabels[status])}
                          </b>
                          <ReplyFindings checks={checks} findings={findings} />
                        </div>
                      </div>
                    )}
                  </article>
                )
              })}
            </div>
            {maxPage > 0 && (
              <div className="eo-row edc-pages">
                <button
                  className="btn sm"
                  disabled={busy || !current}
                  onClick={() => {
                    reset()
                    move(current - 1)
                  }}
                >
                  {tr('上一页')}
                </button>
                <small>
                  {current + 1} / {maxPage + 1}
                </small>
                <button
                  className="btn sm"
                  disabled={busy || current === maxPage}
                  onClick={() => {
                    reset()
                    move(current + 1)
                  }}
                >
                  {tr('下一页')}
                </button>
              </div>
            )}
          </>
        )}
      </div>
      {dialog}
    </Modal>
  )
}
