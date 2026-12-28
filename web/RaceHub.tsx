import { useEffect, useState } from 'react'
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
  models: { modelId: string; provider: string; model: string; casesOk: number; casesTotal: number; avgContract: number; passed: boolean }[]
}

type RegressionResult = {
  badcase: { id: string; passed?: boolean; actual?: string; race?: Record<string, unknown>; rerunReportId?: string }
  evaluation: { id: string; passed?: boolean; origin: { kind: string } }
  rerun: { status: string; text: string }
  rerunReportId?: string
  link: string
}

const providerLabel: Record<string, string> = {
  openai: 'OpenAI 兼容',
  ollama: 'Ollama',
  anthropic: 'Anthropic',
  dashscope: 'DashScope',
  vertex: 'Vertex Gemini',
}

function statusLabel(status: string) {
  if (status === 'ok') return '成功'
  if (status === 'timeout') return '超时'
  if (status === 'abort') return '已取消'
  return '失败'
}

export function RaceHub({ state, go }: PageProps) {
  const tr = useT()
  const chatModels = state.models.filter((m) => m.kind === 'chat')
  const [selected, setSelected] = useState<string[]>(chatModels.map((m) => m.id))
  const [mode, setMode] = useState<'offline' | 'live'>('offline')
  const [text, setText] = useState('')
  const [keywords, setKeywords] = useState('')
  const [report, setReport] = useState<RaceReport | null>(null)
  const [reports, setReports] = useState<RaceReport[]>([])
  const [gate, setGate] = useState<GateSummary | null>(null)
  const [busy, setBusy] = useState(false)
  const [openTranscript, setOpenTranscript] = useState<string>('')
  const [regressions, setRegressions] = useState<Record<string, RegressionResult>>({})

  const refresh = async () => {
    const list = await api<RaceReport[]>('/race/reports')
    setReports(list)
  }

  const openReport = async (id: string) => {
    try {
      const next = await api<RaceReport>('/race/reports/' + id)
      setReport(next)
      setRegressions({})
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
    setBusy(true)
    try {
      const next = await api<RaceReport>('/race/run', {
        text,
        expected: { keywords: keywords.split(/[,，\s]+/).filter(Boolean) },
        modelIds: selected,
        mode,
      })
      setReport(next)
      setRegressions({})
      await refresh()
    } catch (error) {
      failed(error)
    } finally {
      setBusy(false)
    }
  }

  const replay = async (id: string) => {
    try {
      const next = await api<RaceReport>('/race/replay/' + id, {}, 'POST')
      setReport(next)
      toast(tr('回放密封 transcript'))
    } catch (error) {
      failed(error)
    }
  }

  const runGate = async () => {
    setBusy(true)
    try {
      const summary = await api<GateSummary>('/race/gate', { modelIds: selected })
      setGate(summary)
    } catch (error) {
      failed(error)
    } finally {
      setBusy(false)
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
    <section className="race-hub" aria-labelledby="race-hub-title">
      <header className="race-head">
        <div>
          <h2 id="race-hub-title">{tr('多模型竞跑')}</h2>
          <p>{tr('同一任务并行调用所选模型，名次来自可机读评分（契约匹配 / 完整度 / 成本 / 延迟）；离线夹具不访问云服务，也不产生业务写。')}</p>
        </div>
      </header>

      <div className="race-panel panel">
        <div className="race-mode" role="group" aria-label={tr('参与竞跑的模型')}>
          <label className="race-mode-option">
            <input type="radio" checked={mode === 'offline'} onChange={() => setMode('offline')} />
            <span>{tr('离线夹具')}</span>
          </label>
          <label className="race-mode-option">
            <input type="radio" checked={mode === 'live'} onChange={() => setMode('live')} />
            <span>{tr('实时')}</span>
          </label>
          {mode === 'live' && <em>{tr('实时模式复用已配置模型与密钥，会访问所选供应商。')}</em>}
        </div>

        <div className="race-models" role="group" aria-label={tr('参与竞跑的模型')}>
          {chatModels.map((model) => (
            <label key={model.id} className="race-model">
              <input type="checkbox" checked={selected.includes(model.id)} onChange={() => toggle(model.id)} />
              <span>{providerLabel[model.provider] ?? model.provider}</span>
              <em>{model.model}</em>
            </label>
          ))}
          {chatModels.length === 0 && <p className="race-empty">{tr('尚未配置对话模型，可在「模型接入」中添加。')}</p>}
        </div>

        <label className="race-field">
          <span>{tr('任务内容')}</span>
          <textarea value={text} onChange={(e) => setText(e.target.value)} rows={3} placeholder="查一下订单 SC20260519 的退款进度" />
        </label>
        <label className="race-field">
          <span>{tr('期望关键词（逗号分隔，用于契约匹配）')}</span>
          <input value={keywords} onChange={(e) => setKeywords(e.target.value)} placeholder="订单, 退款" />
        </label>

        <div className="race-actions">
          <button type="button" className="btn" disabled={busy} onClick={run}>
            {busy ? tr('运行中…') : tr('运行竞跑')}
          </button>
          <button type="button" className="btn sm" disabled={busy} onClick={runGate}>
            {tr('离线门禁')}
          </button>
        </div>
        <p className="race-note">{tr('密封报告已持久化，重启后可在历史报告中回放；离线夹具不访问云服务。')}</p>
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

      {report && (
        <article className="race-report panel">
          <header className="between">
            <div>
              <h3>{tr('竞跑报告')}</h3>
              <p className="race-meta">
                {tr('密封')} · v{report.schemaVersion ?? '—'} · {tr('输入哈希')} {report.inputHash.slice(0, 12)} · {tr('传输')} {report.transport === 'sealed' ? tr('密封回放') : report.live ? tr('实时') : tr('离线夹具')}
                {report.replayOf ? ` · ${tr('密封回放')} ${report.replayOf.slice(0, 8)}` : ''}
                {report.originReportId ? ` · ${tr('原始报告')} ${report.originReportId.slice(0, 8)}` : ''}
                {report.rerunOf ? ` · ${tr('回归重跑')} ${report.rerunOf.reportId.slice(0, 8)}` : ''}
              </p>
            </div>
            <button type="button" className="btn sm" onClick={() => replay(report.reportId)}>
              {tr('回放密封 transcript')}
            </button>
          </header>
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
                    <span className={'race-status ' + entry.status}>{statusLabel(entry.status)}</span>
                    <span className="race-score">得分 {entry.score.toFixed(2)}</span>
                    <span className="race-duration">{entry.durationMs}ms</span>
                  </div>
                  <div className="race-dims">
                    {Object.entries(entry.dimensionScores).map(([key, value]) => (
                      <span key={key}>
                        {key} {value.toFixed(2)}
                      </span>
                    ))}
                  </div>
                  {outcome?.error && <p className="race-error">{outcome.error}</p>}
                  {outcome?.text && <p className="race-text">{outcome.text}</p>}
                  {outcome && entry.status !== 'ok' && (
                    <button type="button" className="race-promote" onClick={() => promote(outcome)}>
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
                        <button type="button" className="race-link" onClick={() => openReport(regression.rerunReportId!)}>
                          {tr('查看重跑报告')}
                        </button>
                      )}
                    </div>
                  )}
                  {outcome && (
                    <button type="button" className="race-transcript-toggle" onClick={() => setOpenTranscript(open ? '' : entry.modelId)}>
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
            <button key={item.reportId} type="button" onClick={() => openReport(item.reportId)}>
              <span>{item.gate.code} · {item.ranking.length} {tr('个模型')}</span>
              {item.replayOf ? <em>{tr('密封回放')} {item.replayOf.slice(0, 8)}</em> : ''}
              {item.rerunOf ? <em>{tr('回归重跑')} {item.rerunOf.reportId.slice(0, 8)}</em> : ''}
            </button>
          ))}
        </div>
      )}
    </section>
  )
}
