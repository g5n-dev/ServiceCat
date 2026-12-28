import { useEffect, useState } from 'react'
import { ArrowUpRight, LoaderCircle, Play } from 'lucide-react'
import { ShareBar } from './ShareBar'
import { api, failed, toast, type PageProps } from './ui'
import { useT } from './i18n'
import './race.css'

type Outcome = {
  outcomeId: string
  modelId: string
  provider: string
  model: string
  status: 'ok' | 'error' | 'timeout' | 'abort'
  text: string
  error?: string
  startedAt: number
  finishedAt: number
  durationMs: number
  tokens: { input: number | null; output: number | null; total: number | null } | null
  transcript: { role: string; content: string }[]
  scores: Record<string, number>
  lineage: { reportId: string; outcomeId: string; inputHash: string; caseKey?: string }
}

type RankingEntry = {
  modelId: string
  provider: string
  model: string
  status: string
  score: number
  passed: boolean
  dimensionScores: Record<string, number>
  durationMs: number
}

type RaceReport = {
  reportId: string
  createdAt: number
  caseKey?: string
  inputText: string
  inputHash: string
  expected: { keywords?: string[] }
  outcomes: Outcome[]
  ranking: RankingEntry[]
  gate: { code: string; reason: string; counts: Record<string, number>; gateDimensions: string[] }
  transport: 'live' | 'fixture' | 'sealed'
  live: boolean
  schemaVersion?: number
  persisted?: boolean
  replayOf?: string
  originReportId?: string
  rerunOf?: { reportId: string; outcomeId: string }
  replayedAt?: number
}

type GateSummary = {
  exitCode: 0 | 1 | 2 | 3
  passed: boolean
  reason: string
  models: {
    modelId: string
    provider: string
    model: string
    casesOk: number
    casesTotal: number
    avgContract: number
    passed: boolean
  }[]
}

type RegressionResult = {
  badcase: {
    id: string
    passed?: boolean
    actual?: string
    race?: Record<string, unknown>
    rerunReportId?: string
  }
  evaluation: { id: string; passed?: boolean; origin: { kind: string } }
  rerun: { status: string; text: string }
  rerunReportId?: string
  link: string
}

// Persisted association graph read from /race/reports/:id/links. The link row
// only carries IDs and a persisted `passed` flag; rerun status/text is not
// mirrored here, so the reopened view must not invent any.
type RaceLink = {
  badcaseId: string
  originReportId: string
  originOutcomeId: string
  originModelId: string
  evaluationId: string | null
  rerunReportId: string
  passed: boolean
  rerunAvailable: boolean
}

const providerLabel: Record<string, string> = {
  openai: 'OpenAI 兼容',
  ollama: 'Ollama',
  anthropic: 'Anthropic',
  dashscope: 'DashScope',
  vertex: 'Vertex Gemini',
}

const dimensions: Record<string, string> = {
  contract: '契约匹配',
  completeness: '完整度',
  cost: '成本',
  latency: '延迟',
}

function statusLabel(status: string) {
  if (status === 'ok') return '成功'
  if (status === 'timeout') return '超时'
  if (status === 'abort') return '已取消'
  return '失败'
}

export function RaceHub({ state, go }: PageProps) {
  const tr = useT('race')
  const chatModels = state.models.filter((m) => m.kind === 'chat')
  const [selected, setSelected] = useState<string[]>(chatModels.map((m) => m.id))
  const [mode, setMode] = useState<'offline' | 'live'>('offline')
  const [text, setText] = useState('')
  const [keywords, setKeywords] = useState('')
  const [report, setReport] = useState<RaceReport | null>(null)
  const [reports, setReports] = useState<RaceReport[]>([])
  const [gate, setGate] = useState<GateSummary | null>(null)
  const [busy, setBusy] = useState<'gate' | 'run' | null>(null)
  const [openTranscript, setOpenTranscript] = useState<string>('')
  const [regressions, setRegressions] = useState<Record<string, RegressionResult>>({})
  const [links, setLinks] = useState<RaceLink[]>([])
  const [linksError, setLinksError] = useState<string | null>(null)
  const [historyError, setHistoryError] = useState<string | null>(null)

  const refresh = async () => {
    try {
      const list = await api<RaceReport[]>('/race/reports')
      setReports(list)
      setHistoryError(null)
    } catch (error) {
      setHistoryError(error instanceof Error ? error.message : String(error))
      throw error
    }
  }

  // Walk replay/rerun metadata back to the sealed original. The regression link
  // is keyed on the original report, so a replay or rerun view resolves it too.
  const rootOriginId = (report: RaceReport) =>
    report.originReportId ?? report.replayOf ?? report.rerunOf?.reportId ?? report.reportId

  const loadLinks = async (report: RaceReport) => {
    try {
      const ids = [...new Set([report.reportId, rootOriginId(report)])]
      const collected: RaceLink[] = []
      for (const id of ids) {
        const rows = await api<RaceLink[]>('/race/reports/' + id + '/links')
        collected.push(...rows)
      }
      const seen = new Set<string>()
      setLinks(collected.filter((l) => (seen.has(l.badcaseId) ? false : seen.add(l.badcaseId))))
      setLinksError(null)
    } catch (error) {
      setLinksError(error instanceof Error ? error.message : '关联加载失败')
      failed(error)
    }
  }

  const openReport = async (id: string) => {
    try {
      const next = await api<RaceReport>('/race/reports/' + id)
      setReport(next)
      setOpenTranscript('')
      setRegressions({})
      await loadLinks(next)
    } catch (error) {
      failed(error)
    }
  }

  useEffect(() => {
    refresh().catch(failed)
  }, [])

  const toggle = (id: string) =>
    setSelected((current) => (current.includes(id) ? current.filter((x) => x !== id) : [...current, id]))

  const run = async () => {
    if (!text.trim() || !selected.length) {
      toast(tr('请填写任务内容并至少选择一个模型'), true)
      return
    }
    setBusy('run')
    try {
      const next = await api<RaceReport>('/race/run', {
        text,
        expected: { keywords: keywords.split(/[,，\s]+/).filter(Boolean) },
        modelIds: selected,
        mode,
      })
      setReport(next)
      setOpenTranscript('')
      setRegressions({})
      setLinks([])
      setLinksError(null)
      await refresh()
    } catch (error) {
      failed(error)
    } finally {
      setBusy(null)
    }
  }

  const replay = async (id: string) => {
    try {
      const next = await api<RaceReport>('/race/replay/' + id, {}, 'POST')
      setReport(next)
      setOpenTranscript('')
      setRegressions({})
      setLinks([])
      setLinksError(null)
      await loadLinks(next)
      toast(tr('回放密封 transcript'))
    } catch (error) {
      failed(error)
    }
  }

  const runGate = async () => {
    setBusy('gate')
    try {
      const summary = await api<GateSummary>('/race/gate', { modelIds: selected })
      setGate(summary)
    } catch (error) {
      failed(error)
    } finally {
      setBusy(null)
    }
  }

  const promote = async (outcome: Outcome) => {
    try {
      // The outcome lineage stays bound to the sealed original report even when
      // the current view is a replay; promote the original, not the replay copy.
      const sourceReportId = outcome.lineage.reportId ?? report!.reportId
      const result = await api<RegressionResult>(
        `/race/reports/${sourceReportId}/outcomes/${outcome.outcomeId}/regression`,
        {},
        'POST',
      )
      setRegressions((current) => ({ ...current, [outcome.outcomeId]: result }))
      // Re-read the persisted association graph so the reopened original keeps
      // the badcase/evaluation/rerun link instead of relying on the in-memory copy.
      await loadLinks(report!)
      toast(tr('回归已收录'))
    } catch (error) {
      failed(error)
    }
  }

  const openRegression = (result: RegressionResult) => {
    const id = result.badcase.id
    go('quality', id, 'cases')
  }

  return (
    <section className="page race-hub" aria-labelledby="race-hub-title">
      <header className="page-head race-head">
        <div>
          <h1 id="race-hub-title">{tr('多模型竞跑')}</h1>
          <p>
            {tr(
              '同一任务并行调用所选模型，名次来自可机读评分（契约匹配 / 完整度 / 成本 / 延迟）；离线夹具不访问云服务，也不产生业务写。',
            )}
          </p>
        </div>
      </header>

      <div className="race-panel panel">
        <div className="race-mode" role="radiogroup" aria-label={tr('竞跑模式')}>
          <label className="race-mode-option">
            <input
              type="radio"
              name="race-mode"
              checked={mode === 'offline'}
              onChange={() => setMode('offline')}
            />
            <span>{tr('离线夹具')}</span>
          </label>
          <label className="race-mode-option">
            <input type="radio" name="race-mode" checked={mode === 'live'} onChange={() => setMode('live')} />
            <span>{tr('实时')}</span>
          </label>
          {mode === 'live' && <em>{tr('实时模式复用已配置模型与密钥，会访问所选供应商。')}</em>}
        </div>

        <div className="race-models" role="group" aria-label={tr('参与竞跑的模型')}>
          {chatModels.map((model) => (
            <label key={model.id} className="race-model">
              <input
                type="checkbox"
                checked={selected.includes(model.id)}
                onChange={() => toggle(model.id)}
              />
              <span>{providerLabel[model.provider] ?? model.provider}</span>
              <em>{model.model}</em>
            </label>
          ))}
          {chatModels.length === 0 && (
            <p className="race-empty">
              {tr('尚未配置对话模型，可在「模型接入」中添加。')}{' '}
              <button type="button" className="btn sm" onClick={() => go('models')}>
                {tr('前往模型接入')}
                <ArrowUpRight size={14} aria-hidden />
              </button>
            </p>
          )}
        </div>

        <label className="race-field">
          <span>{tr('任务内容')}</span>
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={3}
            placeholder={tr('查一下订单 SC20260519 的退款进度')}
          />
        </label>
        <label className="race-field">
          <span>{tr('期望关键词（逗号分隔，用于契约匹配）')}</span>
          <input
            value={keywords}
            onChange={(e) => setKeywords(e.target.value)}
            placeholder={tr('订单, 退款')}
          />
        </label>

        <div className="race-actions">
          <button type="button" className="btn primary" disabled={!!busy} onClick={run}>
            {busy === 'run' ? (
              <LoaderCircle className="spin" size={15} aria-hidden />
            ) : (
              <Play size={15} aria-hidden />
            )}
            {busy === 'run' ? tr('运行中…') : tr('运行竞跑')}
          </button>
          <button type="button" className="btn" disabled={!!busy} onClick={runGate}>
            {busy === 'gate' && <LoaderCircle className="spin" size={15} aria-hidden />}
            {tr('离线门禁')}
          </button>
        </div>
        <p className="race-note">
          {tr('密封报告已持久化，重启后可在历史报告中回放；离线夹具不访问云服务。')}
        </p>
      </div>

      {gate && (
        <div className="race-gate panel">
          <h3>
            {tr('门禁结论')}：{gate.passed ? tr('达标') : tr('未达标')}（exit {gate.exitCode}）
          </h3>
          <p>{gate.reason}</p>
          <table>
            <thead>
              <tr>
                <th>{tr('模型')}</th>
                <th>{tr('成功用例')}</th>
                <th>{tr('平均契约')}</th>
                <th>{tr('结论')}</th>
              </tr>
            </thead>
            <tbody>
              {gate.models.map((row) => (
                <tr key={row.modelId}>
                  <td>
                    {providerLabel[row.provider] ?? row.provider} · {row.model}
                  </td>
                  <td>
                    {row.casesOk}/{row.casesTotal}
                  </td>
                  <td>{row.avgContract.toFixed(2)}</td>
                  <td className={row.passed ? 'ok' : 'bad'}>{row.passed ? tr('达标') : tr('未达标')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {historyError && (
        <p className="race-history-error race-links-error" role="alert">
          {tr('历史报告加载失败')}：{historyError}
        </p>
      )}

      {report && (
        <article className="race-report panel">
          <header className="between">
            <div>
              <h3>{tr('竞跑报告')}</h3>
              <p className="race-meta">
                {tr('密封')} · v{report.schemaVersion ?? '—'} · {tr('输入哈希')}{' '}
                {report.inputHash.slice(0, 12)} · {tr('传输')}{' '}
                {report.transport === 'sealed' ? tr('密封回放') : report.live ? tr('实时') : tr('离线夹具')}
                {report.replayOf ? ` · ${tr('密封回放')} ${report.replayOf.slice(0, 8)}` : ''}
                {report.originReportId ? ` · ${tr('原始报告')} ${report.originReportId.slice(0, 8)}` : ''}
                {report.rerunOf ? ` · ${tr('回归重跑')} ${report.rerunOf.reportId.slice(0, 8)}` : ''}
              </p>
            </div>
            <button type="button" className="btn sm" onClick={() => replay(report.reportId)}>
              {tr('回放密封 transcript')}
            </button>
          </header>
          {linksError && (
            <p className="race-links-error" role="alert">
              {tr('关联加载失败')}：{linksError}
            </p>
          )}
          {!linksError && links.length > 0 && (
            <div className="race-links">
              <h4>{tr('关联链路')}</h4>
              {links.map((link) => (
                <div key={link.badcaseId} className="race-link-row">
                  <span className="race-link-origin">
                    {tr('原件')} {link.originReportId.slice(0, 8)}
                  </span>
                  {link.evaluationId && (
                    <span className="race-link-eval">
                      {tr('评估')} {link.evaluationId.slice(0, 8)}
                    </span>
                  )}
                  <button
                    type="button"
                    className="race-link"
                    onClick={() => go('quality', link.badcaseId, 'cases')}
                  >
                    {tr('查看回归')}
                  </button>
                  {link.rerunAvailable && (
                    <>
                      <span className="race-link-rerun">
                        {tr('重跑')} {link.rerunReportId.slice(0, 8)}
                      </span>
                      <button
                        type="button"
                        className="race-link"
                        onClick={() => openReport(link.rerunReportId)}
                      >
                        {tr('查看重跑报告')}
                      </button>
                    </>
                  )}
                  <span className={link.passed ? 'ok' : 'bad'}>
                    {link.passed ? tr('通过') : tr('未通过')}
                  </span>
                </div>
              ))}
            </div>
          )}
          <ol className="race-ranking">
            {report.ranking.map((entry, index) => {
              const outcome = report.outcomes.find((o) => o.modelId === entry.modelId)
              const open = openTranscript === entry.modelId
              const regression = outcome ? regressions[outcome.outcomeId] : undefined
              return (
                <li key={entry.modelId} className={'race-entry ' + entry.status}>
                  <div className="race-entry-main">
                    <span className="race-rank">#{index + 1}</span>
                    <span className="race-model-name">
                      {providerLabel[entry.provider] ?? entry.provider} · {entry.model}
                    </span>
                    <span className={'race-status ' + entry.status}>{tr(statusLabel(entry.status))}</span>
                    <span className="race-score">
                      {tr('得分')} {entry.score.toFixed(2)}
                    </span>
                    <span className="race-duration">{entry.durationMs}ms</span>
                  </div>
                  <div className="race-dims">
                    {Object.entries(entry.dimensionScores).map(([key, value]) => (
                      <span key={key}>
                        <span>{tr(dimensions[key] ?? key)}</span>
                        <b>{value.toFixed(2)}</b>
                        <ShareBar value={value} />
                      </span>
                    ))}
                  </div>
                  {outcome?.error && <p className="race-error">{outcome.error}</p>}
                  {outcome?.text && <p className="race-text">{outcome.text}</p>}
                  {outcome && entry.status !== 'ok' && (
                    <button type="button" className="btn sm race-promote" onClick={() => promote(outcome)}>
                      {tr('提升为回归')}
                    </button>
                  )}
                  {regression && (
                    <div className="race-regression">
                      <span className={regression.badcase.passed ? 'ok' : 'bad'}>
                        {tr('回归已收录')} · {tr('重跑结果')}：{regression.rerun.status}
                      </span>
                      <button type="button" className="race-link" onClick={() => openRegression(regression)}>
                        {tr('查看回归')}
                      </button>
                      {regression.rerunReportId && (
                        <button
                          type="button"
                          className="race-link"
                          onClick={() => openReport(regression.rerunReportId!)}
                        >
                          {tr('查看重跑报告')}
                        </button>
                      )}
                    </div>
                  )}
                  {outcome && (
                    <button
                      type="button"
                      className="race-transcript-toggle"
                      aria-expanded={open}
                      onClick={() => setOpenTranscript(open ? '' : entry.modelId)}
                    >
                      {open ? tr('收起 transcript') : tr('查看 transcript')}
                    </button>
                  )}
                  {open && outcome && (
                    <ul className="race-transcript">
                      {outcome.transcript.map((msg, i) => (
                        <li key={i}>
                          <b>{msg.role}</b>
                          <span>{msg.content}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              )
            })}
          </ol>
        </article>
      )}

      {reports.length > 0 && !report && (
        <div className="race-history">
          <h3>{tr('历史报告')}</h3>
          {reports.map((item) => (
            <button
              key={item.reportId}
              type="button"
              data-report-id={item.reportId}
              onClick={() => openReport(item.reportId)}
            >
              <span>
                {item.gate.code} · {item.ranking.length} {tr('个模型')}
              </span>
              {item.replayOf ? (
                <em>
                  {tr('密封回放')} {item.replayOf.slice(0, 8)}
                </em>
              ) : (
                ''
              )}
              {item.rerunOf ? (
                <em>
                  {tr('回归重跑')} {item.rerunOf.reportId.slice(0, 8)}
                </em>
              ) : (
                ''
              )}
            </button>
          ))}
        </div>
      )}
    </section>
  )
}
