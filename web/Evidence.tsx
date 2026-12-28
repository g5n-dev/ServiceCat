import { ButtonGroup } from './ButtonGroup'
import { Regression } from './Regression'
import { CopyButton } from './CopyButton'
import { PreferenceLab } from './PreferenceLab'
import { ReplyChecks } from './ReplyChecks'
import { EvidenceRules } from './EvidenceRules'
import type { RuleHistory } from '../evidenceRules'
import { useEffect, useMemo, useState } from 'react'
import {
  ArrowLeftRight,
  AudioLines,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Database,
  FileUp,
  Link2,
  MessagesSquare,
  RefreshCw,
  Sparkles,
  Trash2,
} from 'lucide-react'
import type { EvidenceIndex, EvidenceReport, RunInfo } from '../evidence'
import { api, failed, Modal, toast, type PageProps } from './ui'
import { seedVisitState, useVisitState, visit } from './navigation'
import {
  changeLink,
  entityFilter,
  linkedReport,
  linkedRuns,
  type EntityFilter,
  type GraphLink,
} from './evidenceLinks'
import { useT } from './i18n'
import { EvidenceImport } from './EvidenceImport'
import { EvidenceOntology, focusChangedSamples, focusEntitySamples } from './EvidenceOntology'
import { TagReviewContext } from './evidenceReview'
import { exampleReport } from './evidenceExample'
import { Metrics, Connections } from './EvidenceReport'
import './evidence.css'

type Selection = { run: string; other: string }

function RunName({ name, peer }: { name: string; peer: string }) {
  const chars = Array.from(name)
  const other = Array.from(peer)
  const split = chars.findIndex((char, i) => char !== other[i])
  if (split < Math.max(4, chars.length / 2)) return name
  return (
    <>
      {chars.slice(0, split).join('')}
      <mark>{chars.slice(split).join('')}</mark>
    </>
  )
}

export default function Evidence({ go, state, user, id }: PageProps) {
  const tr = useT()
  const admin = user?.role === 'admin'
  const [idx, index] = useState<EvidenceIndex>()
  const [choice, select] = useVisitState<Selection | undefined>('ev.runs', undefined)
  const [version, bump] = useState(0)
  const [tagVersion, tagsChanged] = useState(0)
  const [rules, onRules] = useState<RuleHistory>()
  const [report, display] = useState<EvidenceReport>()
  const [fail, error] = useState('')
  const [savedView, show] = useVisitState('ev.view', 'metrics')
  const [node, filterNode] = useVisitState<EntityFilter | undefined>('ev.node', undefined)
  const [origin, setOrigin] = useVisitState<GraphLink | undefined>('ev.link.origin', undefined)
  const [invalidLink, invalidate] = useState<GraphLink>()
  const [importRequested, requestImport] = useVisitState('ev.openImport', false)
  const [modal, open] = useState(importRequested ? 'import' : '')
  useEffect(() => {
    if (importRequested) requestImport(false)
  }, [importRequested])
  const [target, setTarget] = useState('')
  const [picked, pick] = useVisitState('ev.picked', () => !id)
  const [remove, ask] = useState<RunInfo>()
  const refresh = () => bump((i) => i + 1)
  const demo = useMemo(() => exampleReport(), [])
  const model = state.models.find((m) => m.kind === 'chat' && m.active)
  const runs = idx?.runs
  const { run, other } = useMemo(() => {
    if (!runs?.length) return { run: '', other: '' }
    if (origin) return linkedRuns(origin, runs)
    if (choice && runs.some((x) => x.run === choice.run))
      return { run: choice.run, other: runs.some((x) => x.run === choice.other) ? choice.other : '' }
    return { run: (runs[1] ?? runs[0]).run, other: runs.length > 1 ? runs[0].run : '' }
  }, [runs, choice, origin])
  useEffect(() => {
    const c = new AbortController()
    error('')
    api<EvidenceIndex>('/evidence', undefined, undefined, c.signal)
      .then((data) => {
        if (!c.signal.aborted) index(data)
      })
      .catch((e) => {
        if (!c.signal.aborted) error(e.message)
      })
    return () => c.abort()
  }, [version])
  useEffect(() => {
    const c = new AbortController()
    display(undefined)
    if (!run) return
    error('')
    api<EvidenceReport>(
      '/evidence/report?' + new URLSearchParams(other ? { run, other } : { run }),
      undefined,
      undefined,
      c.signal,
    )
      .then((data) => {
        if (!c.signal.aborted) {
          if (origin && !linkedReport(origin, data)) invalidate(origin)
          else display(data)
        }
      })
      .catch((e) => {
        if (!c.signal.aborted) error(e.message)
      })
    return () => c.abort()
  }, [run, other, runs, origin])
  const example = !!runs && !runs.length
  const view = example && savedView === 'ontology' ? 'metrics' : savedView
  const data = example
    ? demo
    : report?.run.run === run && (report.other?.run ?? '') === other
      ? report
      : undefined
  const change = (run: string, other: string) => {
    setOrigin(undefined)
    select({ run, other })
    filterNode(undefined)
    if (view !== 'ontology') show('metrics')
  }
  const chooseRuns = (run: string, other: string) => {
    const next = origin && changeLink(origin, run, other, runs ?? [])
    if ((origin && !next) || (!origin && view !== 'ontology')) return change(run, other)
    const a = runs?.find((x) => x.run === run)
    const b = runs?.find((x) => x.run === other)
    if (node && a) focusEntitySamples(a.id, b?.id)
    setOrigin(next)
    select({ run, other })
  }
  const backToGraph = () => {
    if (visit()?.previous === '#knowledge?tab=ontology') return history.back()
    go('knowledge', undefined, 'ontology')
    if (origin) {
      seedVisitState('kb.star.history', [origin.nodeId])
      seedVisitState('kb.linked.evidence', origin.nodeId)
    }
  }
  if (origin && runs && (!run || invalidLink === origin)) {
    return (
      <div className="page ev-page">
        <div className="page-head">
          <h1>{tr('分层评测')}</h1>
        </div>
        <div className="panel ev-note">
          <span role="alert">{tr('本体关联的批次已被删除或更新，请重新选择。')}</span>
          <div className="ev-actions">
            <button className="btn sm" onClick={backToGraph}>
              {tr('返回知识星图')}
            </button>
            <button
              className="btn sm"
              onClick={() => {
                change('', '')
                show('metrics')
                refresh()
              }}
            >
              {tr('查看现有批次')}
            </button>
          </div>
        </div>
      </div>
    )
  }
  const saved = (key: string, review?: RunInfo) => {
    open('')
    const selected = key === run || key === other
    const left = run || key,
      right = selected ? other : run ? key : ''
    // Freeze the current A/B order while fetching the new revisions. An
    // explicit import supersedes a revision-bound graph link in this visit.
    change(left, right)
    if (review) {
      const find = (name: string) => (name === key ? review.id : runs?.find((r) => r.run === name)?.id)
      focusChangedSamples(find(left) ?? review.id, find(right), key)
      display(undefined)
      show('ontology')
    } else if (selected) show('metrics')
    refresh()
  }
  const load = (name = '') => {
    setTarget(name)
    open('import')
  }
  const close = () => {
    open('')
    pick(true)
  }
  // An explicit refresh inside rule comparison must not unmount the editor
  // (including an unpublished draft) or switch to a same-name replacement.
  const reloadReport = async (signal: AbortSignal) => {
    const next = await api<EvidenceReport>(
      '/evidence/report?' + new URLSearchParams(other ? { run, other } : { run }),
      undefined,
      'GET',
      signal,
    )
    if (signal.aborted) return
    if (next.run.id !== data?.run.id || next.other?.id !== data.other?.id)
      throw Error('批次已重建，请关闭对比后重新选择。')
    display(next)
  }
  const displayedRuns = runs?.map((x) =>
    x.id === data?.run.id ? data.run : x.id === data?.other?.id ? data.other : x,
  )
  const pickRun = (side: 'A' | 'B', value: string) => {
    const current = displayedRuns?.find((r) => r.run === value)
    const count = (row: RunInfo) =>
      (row.sources.includes('sandbox') ? tr('沙盒') + ' · ' : '') +
      (row.count === 1 ? tr('1 条样本') : row.count + ' ' + tr('条样本'))
    return (
      <div className="ev-select">
        <b>{side}</b>
        <div className="ev-run-picker">
          <select
            value={value}
            aria-label={tr(side === 'A' ? '基准批次' : '对比批次')}
            onChange={(e) =>
              side === 'A'
                ? chooseRuns(e.target.value, other === e.target.value ? '' : other)
                : chooseRuns(run, e.target.value)
            }
          >
            {side === 'B' && <option value="">{tr('仅分析基准批次')}</option>}
            {displayedRuns?.map((x) => (
              <option key={x.id} value={x.run} disabled={side === 'B' && x.run === run}>
                {x.run} · {count(x)}
              </option>
            ))}
          </select>
          <span className="ev-run-caption" aria-hidden="true">
            <span>
              {current ? (
                <>
                  <span className="ev-run-name">
                    <RunName name={current.run} peer={side === 'A' ? other : run} />
                  </span>{' '}
                  <small>· {count(current)}</small>
                </>
              ) : (
                tr('仅分析基准批次')
              )}
            </span>
            <ChevronDown size={14} />
          </span>
        </div>
        {admin && value && (
          <button className="icon-btn" title={tr('删除批次') + ' ' + value} onClick={() => ask(current)}>
            <Trash2 size={14} />
          </button>
        )}
      </div>
    )
  }
  return (
    <div className="page ev-page">
      <div className="page-head">
        <div>
          <h1>{tr('分层评测')}</h1>
          <p>{tr('按可用数据计算指标，逐轮核对两个版本的差异。')}</p>
        </div>
        <div className="ev-actions">
          {origin && (
            <button className="btn sm" onClick={backToGraph}>
              {tr('返回知识星图')}
            </button>
          )}
          <button className="icon-btn" title={tr('刷新')} onClick={refresh}>
            <RefreshCw size={15} />
          </button>
          {admin && (
            <button className="btn" disabled={!idx} onClick={() => open('key')}>
              <Database size={15} />
              {tr('数据接入')}
            </button>
          )}
          <button className="btn" disabled={!idx} onClick={() => open('sessions')}>
            <MessagesSquare size={15} />
            {tr('工作台会话')}
          </button>
          {data && !example && (
            <Regression
              state={state}
              go={go}
              groups={[
                {
                  source: { kind: 'evidence', run: data.run.run, revision: data.run.revision },
                  samples: data.a,
                  title: 'A · ' + data.run.run,
                },
                ...(data.other
                  ? [
                      {
                        source: {
                          kind: 'evidence' as const,
                          run: data.other.run,
                          revision: data.other.revision,
                        },
                        samples: data.b,
                        title: 'B · ' + data.other.run,
                      },
                    ]
                  : []),
              ]}
            />
          )}
          <button className="btn primary" disabled={!idx} onClick={() => load()}>
            <FileUp size={15} />
            {tr('导入数据')}
          </button>
        </div>
      </div>
      <div className="ev-stack">
        {fail && (
          <div className="panel ev-note" role="alert">
            {tr(fail)}{' '}
            <button className="btn sm" onClick={refresh}>
              {tr('重试')}
            </button>
          </div>
        )}
        {example ? (
          <div className="panel ev-welcome">
            <AudioLines size={25} />
            <div>
              <strong>{tr('只读示例 · 未写入工作区')}</strong>
              <p>{tr('导入录音可测声学表现。补充事件日志、意图和人工标注后，可逐层比较准确率与耗时。')}</p>
            </div>
            <button className="btn sm" onClick={() => open('guide')}>
              <Sparkles size={14} />
              {tr('AI 小助手')}
            </button>
          </div>
        ) : runs?.length ? (
          <div className="panel ev-runs">
            {pickRun('A', run)}
            <button
              className="icon-btn"
              title={tr('交换基准与对比')}
              disabled={!other}
              onClick={() => chooseRuns(other, run)}
            >
              <ArrowLeftRight size={16} />
            </button>
            {pickRun('B', other)}
            <button className="btn ev-ai" onClick={() => (other ? show('assistant') : open('guide'))}>
              <Sparkles size={16} />
              {tr('AI 小助手')}
            </button>
          </div>
        ) : null}
        {data && (
          <TagReviewContext.Provider
            value={{
              entity: !example && view === 'ontology' ? node : undefined,
              changed: () => tagsChanged((v) => v + 1),
              reload: origin ? undefined : reloadReport,
            }}
          >
            <EvidenceRules go={go} example={example} report={data} onChange={onRules} />
          </TagReviewContext.Provider>
        )}
        {data ? (
          <section className="panel ev-body">
            <ButtonGroup as="nav" variant="underline" className="ev-tabs">
              <button aria-pressed={view === 'metrics'} onClick={() => show('metrics')}>
                {tr('指标对比')}
                <small>{data.metrics.filter((m) => m.a.n || m.b.n).length}</small>
              </button>
              <button
                aria-pressed={view === 'samples' || view === 'assistant'}
                onClick={() => show('samples')}
              >
                <Link2 size={14} />
                {tr('样本关联')}
                <small>{data.matches.length}</small>
              </button>
              <button aria-pressed={view === 'replies'} onClick={() => show('replies')}>
                {tr('回复质检')}
              </button>
              <button aria-pressed={view === 'preference'} onClick={() => show('preference')}>
                {tr('偏好对齐')}
              </button>
              {!example && (
                <button
                  aria-pressed={view === 'ontology'}
                  onClick={() => {
                    // A concurrent update reorders the index. Keep both sides fixed during review.
                    select({ run, other })
                    show('ontology')
                  }}
                >
                  {tr('本体标签')}
                </button>
              )}
              <div>
                {tr('样本')} A {data.a.length}
                {data.other && (
                  <>
                    {' '}
                    · B {data.b.length} · {tr('已配对')} {data.matches.length}
                  </>
                )}
              </div>
            </ButtonGroup>
            {(view === 'replies' || view === 'preference') && example ? (
              <div className="ev-tools">
                <p>
                  {tr(
                    view === 'replies'
                      ? '导入带回复的批次后即可质检，或先配置意图答案与打标规则。'
                      : '请导入两个批次，用相同问题、不同回答的配对样本学习人工偏好。',
                  )}
                </p>
                <div className="ev-actions">
                  <button
                    className="btn sm"
                    onClick={() => document.querySelector<HTMLButtonElement>('[data-edit-rules]')?.click()}
                  >
                    {tr('配置质检策略')}
                  </button>
                  <button className="btn sm primary" onClick={() => load()}>
                    {tr('导入首个批次')}
                  </button>
                </div>
              </div>
            ) : view === 'ontology' ? (
              <EvidenceOntology
                tagVersion={tagVersion}
                key={JSON.stringify([run, data.run.revision, other, data.other?.revision])}
                report={data}
                go={go}
                node={node?.id ?? ''}
                filterNode={(n) => filterNode(n && entityFilter(n))}
                refresh={refresh}
                onImport={() => load(run)}
              />
            ) : view === 'preference' ? (
              <PreferenceLab
                key={data.run.revision + data.other?.revision + rules?.versions[0]?.id}
                report={data}
                admin={admin}
                history={rules}
                connect={() => show('samples')}
                importMore={() => load()}
              />
            ) : view === 'replies' ? (
              rules ? (
                <ReplyChecks go={go} model={model} report={data} history={rules} />
              ) : (
                <p className="ev-note">{tr('正在读取评测数据…')}</p>
              )
            ) : view === 'metrics' ? (
              <Metrics
                onQuality={() => show('replies')}
                rule={example ? undefined : rules?.versions[0]}
                key={data.run.id + data.other?.id}
                report={data}
                go={go}
                onConnect={() => show('samples')}
                onImport={() => load(example ? '' : other || run)}
              />
            ) : (
              <Connections
                key={data.run.revision + data.other?.revision}
                report={data}
                model={model}
                go={go}
                example={example}
                onUpdate={display}
                assistant={view === 'assistant'}
                onClose={() => show('samples')}
                onImport={() => load()}
              />
            )}
          </section>
        ) : !fail ? (
          <div className="panel ev-note">{tr('正在读取评测数据…')}</div>
        ) : null}
        {runs?.length ? (
          <div className="ev-usage">
            {runs.length} / 32 {tr('批次')} · {(idx!.used / 1048576).toFixed(2)} / {idx!.limit / 1048576} MiB
          </div>
        ) : null}
      </div>
      {modal === 'guide' && (
        <Modal title={tr('AI 小助手')} onClose={close} width={530}>
          <div className="ev-stack">
            <b>{tr('用 AI 辅助映射')}</b>
            <p>{tr('粘贴 CSV、JSON 或日志，点击预览解析。小助手可根据列名与类型建议字段，勾选后生效。')}</p>
            {!example && data && (
              <div className="ev-note">
                <b>
                  {tr('当前批次')} · {run}
                </b>
                <p>
                  {tr('已有观测')}　
                  {[...new Set(data.metrics.filter((m) => m.a.n).map((m) => tr(m.layer)))].join(' · ') || '—'}
                </p>
                <p>
                  {tr('缺失依据')}　{data.metrics.filter((m) => !m.a.n).length}
                </p>
                <button className="ev-link" onClick={() => load(run)}>
                  {tr('补充数据')} →
                </button>
              </div>
            )}
            <b>{tr('跨批次语义关联')}</b>
            <p>{tr('使用不同批次名分别导入两组数据。优先按标识配对，剩余文本可授权模型扫描。')}</p>
            <button className="btn primary" onClick={() => load()}>
              {tr('导入数据')}
            </button>
          </div>
        </Modal>
      )}
      {idx && modal === 'import' && (
        <EvidenceImport
          state={state}
          activeModel={model}
          admin={admin}
          initialRun={target}
          profiles={idx.profiles}
          onClose={close}
          onSaved={saved}
          refresh={refresh}
        />
      )}
      {idx && (modal === 'sessions' || !picked) && (
        <SessionImport
          state={state}
          id={id}
          onClose={close}
          onSaved={(key) => {
            pick(true)
            saved(key)
          }}
        />
      )}
      {idx && admin && modal === 'key' && <Access idx={idx} refresh={refresh} close={close} />}
      {remove && (
        <Modal title={tr('删除批次')} onClose={() => ask(undefined)}>
          <div className="ev-stack">
            <b>
              {remove.run} · {remove.count} {tr('条样本')}
            </b>
            <p>{tr('该批次的样本及人工关联会永久删除，原始会话不受影响。')}</p>
            <div className="ev-actions">
              <button className="btn" onClick={() => ask(undefined)}>
                {tr('取消')}
              </button>
              <button
                className="btn danger"
                onClick={async () => {
                  try {
                    await api('/evidence/remove', { run: remove.run, revision: remove.revision })
                    ask(undefined)
                    setOrigin(undefined)
                    filterNode(undefined)
                    select(undefined)
                    show('metrics')
                    refresh()
                  } catch (e) {
                    failed(e)
                  }
                }}
              >
                {tr('确认删除')}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  )
}
function SessionImport({
  state,
  id,
  onClose,
  onSaved,
}: Pick<PageProps, 'state' | 'id'> & { onClose: () => void; onSaved: (key: string) => void }) {
  const tr = useT()
  const ids = id?.split(',') ?? []
  const sessions = state.sessions
    .filter((s) => s.messages.some((m) => m.role === 'user'))
    .sort((a, b) => Number(ids.includes(b.id)) - Number(ids.includes(a.id)))
  const [sessionId, set] = useState(sessions[0]?.id || '')
  const [name, change] = useState(sessionId)
  const [busy, wait] = useState(false)
  const [error, warn] = useState('')
  return (
    <Modal title={tr('工作台会话')} onClose={onClose}>
      <form
        className="ev-stack"
        onSubmit={async (e) => {
          e.preventDefault()
          wait(true)
          warn('')
          try {
            await api('/evidence/sessions', { sessionId, run: name.trim() })
            onSaved(name.trim())
            toast(tr('导入成功'))
          } catch (e) {
            warn((e as Error).message)
          } finally {
            wait(false)
          }
        }}
      >
        <p>{tr('按轮次提取已记录的事件、用户原话和回复。原话只用于关联，不充当人工转写。')}</p>
        <label className="field">
          {tr('选择会话')}
          <select
            required
            value={sessionId}
            onChange={(e) => {
              set(e.target.value)
              change(e.target.value)
            }}
          >
            {sessions.map((s) => (
              <option key={s.id} value={s.id}>
                {ids.includes(s.id) ? '★ ' : ''}
                {s.sandbox || s.simulation?.sandbox ? tr('沙盒') + ' · ' : ''}
                {s.name} · {s.id}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          {tr('评测批次')}
          <input required maxLength={64} value={name} onChange={(e) => change(e.target.value)} />
        </label>
        {!sessions.length && <p>{tr('暂无可导入会话')}</p>}
        {error && <p role="alert">{tr(error)}</p>}
        <button className="btn primary" disabled={busy || !sessionId || !name.trim()}>
          {tr('确认导入')}
          <ChevronRight size={15} />
        </button>
      </form>
    </Modal>
  )
}
function Access({ idx, refresh, close }: { idx: EvidenceIndex; refresh: () => void; close: () => void }) {
  const tr = useT()
  const [key, set] = useState('')
  const [action, ask] = useState('')
  const [busy, wait] = useState(false)
  const [err, warn] = useState('')
  const update = async (action: string) => {
    wait(true)
    warn('')
    try {
      const result = await api('/evidence/key', { action })
      set(result.key || '')
      ask('')
      refresh()
    } catch (e) {
      warn((e as Error).message)
    } finally {
      wait(false)
    }
  }
  const line = (value: string, label: string) => (
    <div className="ev-code">
      <code>{value}</code>
      <CopyButton className="icon-btn" title={tr('复制')} aria-label={tr(label)} text={value}>
        <Copy size={14} />
      </CopyButton>
    </div>
  )
  return (
    <Modal
      title={tr('数据接入')}
      onClose={() => {
        if (!busy) close()
      }}
      width={650}
    >
      <div className="ev-stack">
        <div className="ev-actions">
          <b>{idx.enabled ? tr('写入已启用') : tr('写入未启用')}</b>
          <button
            className="btn sm"
            disabled={busy}
            onClick={() => (idx.enabled ? ask('rotate') : update('rotate'))}
          >
            {tr(idx.enabled ? '轮换密钥' : '生成写入密钥')}
          </button>
          {idx.enabled && (
            <button className="btn sm danger" disabled={busy} onClick={() => ask('disable')}>
              {tr('停用写入')}
            </button>
          )}
        </div>
        {action && (
          <div className="ev-note">
            <p>{tr('旧密钥将立即失效，已接入的探针会停止写入。')}</p>
            <button className="btn sm danger" disabled={busy} onClick={() => update(action)}>
              {tr('确认操作')}
            </button>{' '}
            <button className="btn sm" onClick={() => ask('')}>
              {tr('取消')}
            </button>
          </div>
        )}
        {key && (
          <div>
            <p>
              <Check size={14} /> {tr('密钥仅显示一次，请保存至受保护的文件。')}
            </p>
            {line(key, '复制访问密钥')}
          </div>
        )}
        {err && <p role="alert">{tr(err)}</p>}
        <b>HTTP POST · Authorization: Bearer &lt;token&gt;</b>
        {line(idx.url + '/ingest', '复制地址')}
        {line(
          JSON.stringify({ version: 1, run: 'A', rows: [{ sampleId: '001', intent: 'order.query' }] }),
          '复制示例',
        )}
        <b>{tr('日志旁路接入')}</b>
        {line(
          'node sdk/evidence.mjs --base-url ' +
            idx.url +
            ' --token-file /path/to/key --run A --file events.jsonl',
          '复制接入命令',
        )}
        <p>{tr('地址适用于服务所在主机。远程接入请使用受控的 HTTPS 网关。密钥只允许向当前租户写入。')}</p>
        {idx.profiles.length > 0 && (
          <>
            <b>{tr('映射方案')} · profileId</b>
            {idx.profiles.map((p) => (
              <div key={p.id}>
                {p.name}
                {line(p.id, '复制映射方案编号')}
              </div>
            ))}
          </>
        )}
      </div>
    </Modal>
  )
}
