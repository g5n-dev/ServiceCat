import { sourceTurn } from '../evidenceOntology'
import { useEffect, useMemo, useState } from 'react'
import { ClipboardCheck, LoaderCircle, Sparkles } from 'lucide-react'
import { api, Modal, toast, type PageProps } from './ui'
import { useT } from './i18n'
import { checkReply, reviewPayload, verdict, type CheckStatus, type Review } from '../replyChecks'
import type { RuleHistory } from '../evidenceRules'
import type { EvidenceReport, Sample, RunInfo } from '../evidence'
import type { ModelConfig } from '../models'
import { useReviewRun } from './ReviewRetention'
import { ReplyChecksEditor } from './ReplyChecksEditor'
import { ReplyFindings, checkLabels as labels } from './ReplyFindings'
const label = (s: Sample) => s.data.sampleId || s.data.audioId || s.data.traceId || s.data.turnId
type Props = { report: EvidenceReport; history: RuleHistory; model?: ModelConfig; go: PageProps['go'] }
export function ReplyChecks(props: Props) {
  const { report: r } = props
  const [b, set] = useState(!!r.other)
  const useB = b && !!r.other
  const run = useB ? r.other! : r.run
  return (
    <>
      <div className="ev-tools">
        <div className="ev-actions">
          <button aria-pressed={!useB} onClick={() => set(false)}>
            A · {r.run.run}
          </button>
          {r.other && (
            <button aria-pressed={useB} onClick={() => set(true)}>
              B · {r.other.run}
            </button>
          )}
        </div>
      </div>
      <ReplyList
        {...props}
        key={run.revision + props.history.versions[0]?.id + props.model?.id}
        run={run}
        samples={useB ? r.b : r.a}
      />
    </>
  )
}
const pageSize = 25
function ReplyList({ run, samples, go, history, model }: Props & { run: RunInfo; samples: Sample[] }) {
  const tr = useT()
  const head = history.versions[0]
  const [version, select] = useState(head?.id)
  const v = history.versions.find((x) => x.id === version)
  const checks = v?.checks ?? []
  const [records, update] = useState<Review[]>()
  const [error, warn] = useState('')
  const [overriding, wait] = useState(false)
  const [filter, show] = useState('')
  const [page, move] = useState(0)
  const [scan, ask] = useState<Sample>()
  const [accept, agree] = useState(false)
  const [manual, review] = useState<Review>()
  const [result, pick] = useState('fail')
  const [reason, explain] = useState('')
  const [query, search] = useState('')
  const [refresh, retry] = useState(0)
  const base = '/evidence/reviews'
  useEffect(() => {
    const c = new AbortController()
    api<Review[]>(base + '?' + new URLSearchParams({ run: run.run }), undefined, undefined, c.signal)
      .then((data) => {
        if (!c.signal.aborted) {
          update(data)
          warn('')
        }
      })
      .catch((e) => {
        if (!c.signal.aborted) warn(e.message)
      })
    return () => c.abort()
  }, [run.run, refresh])
  const ordinary = useMemo(() => {
    const map = new Map<string, Review[]>()
    for (const rec of records ?? []) {
      if (rec.version !== v?.id) continue
      if (!map.has(rec.sample)) map.set(rec.sample, [])
      map.get(rec.sample)!.push(rec)
    }
    return samples
      .filter((s) => s.data.reply?.trim())
      .map((s) => {
        const prior = map.get(s.id) ?? []
        // Document checks remain in history without replacing general or human decisions.
        const last = prior.find((x) => !x.documentScope && x.revision === run.revision)
        const findings = last?.findings ?? checkReply(v?.checks ?? [], s)
        return { s, prior, last, findings, status: last?.manual?.status ?? verdict(findings) }
      })
  }, [records, samples, run.revision, v])
  // A reply may have been checked for multiple documents. Keep each
  // scoped result distinct, with the ordinary review available for comparison.
  const audited = useMemo(
    () =>
      ordinary
        .flatMap(({ s, prior, last: baseline }) =>
          prior
            .filter((x) => x.documentScope && x.revision === run.revision)
            .map((last) => ({
              s,
              prior: baseline ? [baseline] : [],
              last,
              findings: last.findings,
              status: verdict(last.findings),
            })),
        )
        .sort((a, b) => b.last.at - a.last.at),
    [ordinary, run.revision],
  )
  const [docs, showDocs] = useState(false)
  const all = docs ? audited : ordinary
  const [tag, tagBy] = useState('')
  const counts = new Map<string, number>()
  for (const row of all)
    for (const name of new Set(row.findings.flatMap((f) => (f.label ? [f.label] : []))))
      counts.set(name, (counts.get(name) ?? 0) + 1)
  const visible = all.filter(
    (x) =>
      (!filter || x.status === filter) &&
      (!tag || x.findings.some((f) => f.label === tag)) &&
      (!query.trim() ||
        [
          label(x.s),
          x.s.data.userText,
          x.s.data.reply,
          x.last?.documentScope?.label,
          x.last?.documentScope?.nodeId,
          x.last?.documentScope?.nodeRevision,
        ]
          .join(' ')
          .toLowerCase()
          .includes(query.toLowerCase().trim())),
  )
  const lastPage = Math.max(0, Math.ceil(visible.length / pageSize) - 1)
  const current = Math.min(lastPage, page)
  const items = visible.slice(current * pageSize, (current + 1) * pageSize)
  const batch = items
    .filter(
      (x) =>
        !x.last && x.status !== 'skip' && x.findings.some((f) => f.status === 'pass' || f.status === 'fail'),
    )
    .map((x) => x.s.id)
  const saved = (next: Review[]) => {
    update(next)
    ask(undefined)
    review(undefined)
    explain('')
    agree(false)
    toast(tr('质检记录已保存'))
  }
  const submission = useReviewRun(saved, (e) => {
    agree(false)
    warn(e instanceof Error ? e.message : '操作失败')
  })
  const busy = overriding || submission.busy
  const override = async () => {
    if (!manual || busy) return
    wait(true)
    warn('')
    try {
      saved(await api<Review[]>(base + '/override', { id: manual.id, status: result, reason: reason.trim() }))
    } catch (e) {
      warn((e as Error).message)
    } finally {
      wait(false)
    }
  }
  const execute = (ids: string[], confirm = false) => {
    if (!v || busy) return
    warn('')
    return submission.run({
      run: run.run,
      revision: run.revision,
      version: v.id,
      samples: ids,
      confirm,
      modelId: confirm ? model?.id : undefined,
    })
  }
  const configure = () => document.querySelector<HTMLButtonElement>('[data-edit-rules]')?.click()
  const warnText = error && (
    <div className="ev-note" role="alert">
      {tr(error)}{' '}
      <button
        className="ev-link"
        onClick={() => {
          warn('')
          retry((x) => x + 1)
        }}
      >
        {tr('重新加载')}
      </button>
    </div>
  )
  const ai = scan && reviewPayload(checks, scan)
  return (
    <div className="rc-feed">
      <div className="ev-actions">
        {v && (
          <select
            disabled={busy}
            aria-label={tr('质检版本')}
            value={version}
            onChange={(e) => {
              select(e.target.value)
              if (docs) search('')
              showDocs(false)
              move(0)
              tagBy('')
              show('')
            }}
          >
            {history.versions.map((i) => (
              <option key={i.id} value={i.id}>
                V{i.seq} · {i.note.slice(0, 45)}
              </option>
            ))}
          </select>
        )}
        {(!!audited.length || docs) && (
          <button
            className="btn sm"
            aria-pressed={docs}
            disabled={busy}
            onClick={() => {
              showDocs(!docs)
              search('')
              move(0)
              show('')
              tagBy('')
            }}
          >
            {tr('改版核查记录')} · {audited.length}
          </button>
        )}
        <button className="ev-link" onClick={configure}>
          {tr('配置质检策略')} →
        </button>
        {checks.length > 0 && (
          <details>
            <summary>
              {tr('检查项')} · {checks.length}
            </summary>
            <ReplyChecksEditor checks={checks} />
          </details>
        )}
      </div>
      {!scan && !manual && warnText}
      {!checks.some((c) => c.enabled !== false) ? (
        <div className="ev-note">
          {tr('请在评测规则中添加并启用回复检查项。可配置话术、长度、标准回复或 AI 评分。')}
        </div>
      ) : !all.length ? (
        <div className="ev-note">{tr('当前批次缺少客服回复，请导入 reply 字段或工作台会话。')}</div>
      ) : (
        <>
          <p>
            {tr(
              docs
                ? '只读展示当前批次和规则版本的改版核查记录。每条记录单独计数。'
                : '未保存的结果为本地预检。运行规则会记录本页尚未检查的回复，AI 评分需要逐条授权。',
            )}
          </p>
          <div className="ev-actions">
            <input
              type="search"
              disabled={busy}
              placeholder={tr(docs ? '搜索标签、文档编号或回复' : '搜索回复或原话')}
              value={query}
              onChange={(e) => {
                search(e.target.value)
                move(0)
              }}
            />
            {['', ...Object.keys(labels)].map((key) => (
              <button
                key={key}
                className="btn sm"
                disabled={busy}
                aria-pressed={key === filter}
                onClick={() => {
                  show(key)
                  move(0)
                }}
              >
                {key ? tr(labels[key as CheckStatus]) : tr('全部')}{' '}
                {key ? all.filter((x) => x.status === key).length : all.length}
              </button>
            ))}
            {!docs && (
              <button
                className="btn primary sm"
                disabled={busy || !records || !batch.length}
                onClick={() => execute(batch)}
              >
                <ClipboardCheck size={14} />
                {tr('运行本页规则')} {batch.length}
              </button>
            )}
          </div>
          {(counts.size > 0 || tag) && (
            <div className="ev-actions">
              <b>{tr('AI 标签分布')}</b>
              <button
                className="btn sm"
                disabled={busy}
                aria-pressed={!tag}
                onClick={() => {
                  tagBy('')
                  move(0)
                }}
              >
                {tr('全部标签')}
              </button>
              {[...counts].map(([name, count]) => (
                <button
                  key={name}
                  className="btn sm"
                  disabled={busy}
                  aria-pressed={tag === name}
                  onClick={() => {
                    tagBy(tag === name ? '' : name)
                    move(0)
                  }}
                >
                  {name} {count}
                </button>
              ))}
            </div>
          )}
          {items.map(({ s, status, prior, last, findings }) => (
            <section className="rc-review" key={last?.documentScope ? last.id : s.id}>
              <div className="ev-actions">
                <b>{label(s)}</b>
                <strong data-status={status}>{tr(labels[status])}</strong>
                <small>
                  {last ? (last.manual ? tr('人工复核') : last.model || tr('已记录')) : tr('本地预检')}
                </small>
                {sourceTurn(s) && (
                  <button className="ev-link" onClick={() => go('quality', s.local, 'metrics')}>
                    {tr('查看轮次')} →
                  </button>
                )}
              </div>
              {last?.documentScope && (
                <small>
                  {last.documentScope.label} · #{last.documentScope.nodeId.slice(-8)} · {tr('文档版本')}{' '}
                  {last.documentScope.nodeRevision.slice(-8)}
                  {' · '}
                  {last.author} · {new Date(last.at).toLocaleString()}
                </small>
              )}
              {(s.data.expectedIntent || s.data.intent) && (
                <small>
                  {tr('预期意图')} · {s.data.expectedIntent || '—'}　{tr('意图序列')} · {s.data.intent || '—'}
                </small>
              )}
              <p>{s.data.userText || s.data.transcript || s.data.reference}</p>
              <div>{s.data.reply}</div>
              <ReplyFindings checks={checks} findings={findings} />
              {last?.manual && (
                <p>
                  {last.manual.author} · {last.manual.reason}
                </p>
              )}
              <div className="ev-actions">
                {!docs && !!reviewPayload(checks, s).criteria.length && (
                  <button
                    className="btn sm"
                    disabled={busy || !records}
                    onClick={() => {
                      warn('')
                      agree(false)
                      ask(s)
                    }}
                  >
                    <Sparkles size={13} />
                    {tr('AI 质检')}
                  </button>
                )}
                {!docs && last && !last.manual && (
                  <button
                    className="btn sm"
                    disabled={busy}
                    onClick={() => {
                      warn('')
                      explain('')
                      pick(status === 'fail' ? 'pass' : 'fail')
                      review(last)
                    }}
                  >
                    {tr('人工复核')}
                  </button>
                )}
                {!!prior.length && (
                  <details>
                    <summary>
                      {docs ? (
                        <>
                          {tr('常规质检')} ·{' '}
                          {tr(labels[prior[0].manual?.status ?? verdict(prior[0].findings)])}
                        </>
                      ) : (
                        <>
                          {tr('质检历史')} · {prior.length}
                        </>
                      )}
                    </summary>
                    {prior.map((x) => (
                      <div className="rc-history" key={x.id}>
                        <small>
                          {new Date(x.at).toLocaleString()} · {x.author} · {x.model || tr('规则')}{' '}
                          {x.revision !== run.revision && tr('旧批次数据')}
                          {x.documentScope && (
                            <>
                              {' '}
                              · {tr('文档改版核查')} · {x.documentScope.label} · #
                              {x.documentScope.nodeId.slice(-8)} · {tr('文档版本')}{' '}
                              {x.documentScope.nodeRevision.slice(-8)}
                            </>
                          )}
                        </small>
                        <ReplyFindings checks={checks} findings={x.findings} />
                        {x.manual && (
                          <p>
                            {tr('人工复核')} · {x.manual.author} · {tr(labels[x.manual.status])} ·{' '}
                            {x.manual.reason}
                          </p>
                        )}
                      </div>
                    ))}
                  </details>
                )}
              </div>
            </section>
          ))}
          {!items.length && <p>{tr('没有符合条件的样本')}</p>}
          {lastPage > 0 && (
            <div className="ev-actions">
              <button className="btn sm" disabled={busy || !current} onClick={() => move(current - 1)}>
                {tr('上一页')}
              </button>
              {current + 1} / {lastPage + 1}
              <button
                className="btn sm"
                disabled={busy || current === lastPage}
                onClick={() => move(current + 1)}
              >
                {tr('下一页')}
              </button>
            </div>
          )}
        </>
      )}
      {scan && ai && (
        <Modal
          title={tr('AI 质检')}
          width={600}
          onClose={() => {
            if (!busy) ask(undefined)
          }}
        >
          <div className="ev-stack">
            {model ? (
              <>
                <b>
                  {model.name} · {model.model}
                </b>
                <p>
                  {tr(
                    '下方为实际发送的评分标准、问题、预期回复与客服回复。已遮盖部分敏感内容，仍可能含个人信息，调用可能计费。',
                  )}
                </p>
                <div className="ev-preview">
                  {ai.criteria.map((x) => (
                    <div key={x.index}>
                      {x.intent && <b>{x.intent} · </b>}
                      {x.rubric} {x.labels && <p>{x.labels.join(' / ')}</p>}
                    </div>
                  ))}
                  {ai.question && (
                    <div>
                      {tr('用户原话')} · {ai.question}
                    </div>
                  )}
                  {ai.reference && (
                    <div>
                      {tr('预期回复')} · {ai.reference}
                    </div>
                  )}
                  <div>
                    {tr('实际回复')} · {ai.reply}
                  </div>
                </div>
                <label>
                  <input
                    type="checkbox"
                    checked={accept}
                    disabled={busy}
                    onChange={(e) => agree(e.target.checked)}
                  />{' '}
                  {tr('允许将以上内容发送给当前模型')}
                </label>
                {warnText}
                <button
                  className="btn primary"
                  disabled={!accept || busy}
                  onClick={() => execute([scan.id], true)}
                >
                  {busy && <LoaderCircle size={15} className="spin" />}
                  {tr('确认评分')}
                </button>
              </>
            ) : (
              <button className="btn" onClick={() => go('models', undefined, 'chat')}>
                {tr('请先在模型接入中启用对话模型')}
              </button>
            )}
          </div>
        </Modal>
      )}
      {manual && (
        <Modal
          title={tr('人工复核')}
          onClose={() => {
            if (!busy) review(undefined)
          }}
        >
          <div className="ev-stack">
            <ReplyFindings checks={checks} findings={manual.findings} />
            <select aria-label={tr('复核结论')} value={result} onChange={(e) => pick(e.target.value)}>
              <option value="pass">{tr('通过')}</option>
              <option value="fail">{tr('未通过')}</option>
            </select>
            <textarea
              aria-label={tr('复核理由')}
              placeholder={tr('复核理由')}
              value={reason}
              maxLength={240}
              onChange={(e) => explain(e.target.value)}
            />
            {warnText}
            <button className="btn primary" disabled={busy || !reason.trim()} onClick={override}>
              {tr('保存复核')}
            </button>
          </div>
        </Modal>
      )}
      {submission.dialog}
    </div>
  )
}
