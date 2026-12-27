import { useEffect, useState } from 'react'
import { api, failed, toast, Modal, type PageProps } from './ui'
import { useT } from './i18n'
import './leaderboard.css'

type DomainScore = {
  pass_1: number | null
  pass_2: number | null
  pass_3: number | null
  pass_4: number | null
  cost: number | null
}

type Lineage = {
  benchmarkVersion: string | null
  evaluationDate: string | null
  submissionDate: string | null
  userSimulator: string | null
  trials: number | null
  seed: number | null
  agentReasoningEffort: string | null
  notes: string | null
}

type Adapter = {
  family: string
  protocol: string
  knownApiModel: string | null
  modelIdStatus: 'known' | 'needs-user-id'
  endpointStatus: 'standard-vendor' | 'needs-user-endpoint'
  localContract: 'pass' | 'unverified'
  realConnected: false
  simulator: string | null
  note: string
}

type MatrixBindingRole = 'agent' | 'simulator'

type Binding = {
  dirId: string
  displayName: string | null
  family: string
  modelId: string
  model: string
  baseUrl: string
  role: MatrixBindingRole
  hasKey: boolean
  savedAt: number
}

type MatrixEntry = {
  dirId: string
  displayName: string | null
  providerName: string | null
  submittingOrganization: string | null
  submissionType: string | null
  group: string
  deployment: string | null
  apiModel: string | null
  apiModelStatus: string
  domains: Record<string, DomainScore | null>
  overall: DomainScore | null
  lineage: Lineage
  sourceFile: string
  sourceHash: string
  adapter: Adapter
  binding: Binding | null
}

type ExcludedEntry = { dirId: string; reason: string; group: string | null }

type Matrix = {
  banner: string
  upstream: { sourceUrl: string; commit: string; commitDate: string | null }
  auditDate: string | null
  catalog: { key: string; label: string; note: string; modality: string; domains: string[]; sourceUrl: string }
  counts: Record<string, number>
  primary: MatrixEntry[]
  scanEntries: MatrixEntry[]
  excluded: ExcludedEntry[]
}

const DOMAINS = ['retail', 'airline', 'telecom'] as const

function rank(row: DomainScore | null, rank: 1 | 2 | 3 | 4): string {
  const v = row?.[`pass_${rank}` as keyof DomainScore]
  return typeof v === 'number' ? v.toFixed(1) : '—'
}

function cost(row: DomainScore | null): string {
  return typeof row?.cost === 'number' ? row.cost.toFixed(3) : '—'
}

type Draft = { model: string; baseUrl: string; role: MatrixBindingRole }

export function Tau2Leaderboard({ go }: PageProps) {
  const tr = useT()
  const [matrix, setMatrix] = useState<Matrix | null>(null)
  const [error, setError] = useState('')
  const [showExcluded, setShowExcluded] = useState(false)
  const [editing, setEditing] = useState<MatrixEntry | null>(null)
  const [draft, setDraft] = useState<Draft>({ model: '', baseUrl: '', role: 'agent' })
  const [saving, setSaving] = useState(false)

  async function reload() {
    try {
      const data = await api<Matrix>('/tau2/leaderboard')
      setMatrix(data)
      setError('')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      failed(e)
    }
  }

  useEffect(() => {
    void reload()
  }, [])

  function openBinding(entry: MatrixEntry) {
    setDraft({
      model: entry.binding?.model ?? entry.apiModel ?? '',
      baseUrl: entry.binding?.baseUrl ?? '',
      role: entry.binding?.role ?? 'agent',
    })
    setEditing(entry)
  }

  async function saveBinding() {
    if (!editing) return
    const model = draft.model.trim()
    if (!model) {
      failed(new Error(tr('模型 ID 必填')))
      return
    }
    setSaving(true)
    try {
      await api(
        '/tau2/bindings',
        { dirId: editing.dirId, model, baseUrl: draft.baseUrl.trim(), role: draft.role },
        'POST',
      )
      toast(tr('绑定保存成功'))
      setEditing(null)
      await reload()
    } catch (e) {
      failed(e)
    } finally {
      setSaving(false)
    }
  }

  async function removeBinding(entry: MatrixEntry) {
    try {
      await api('/tau2/bindings/' + entry.dirId, {}, 'DELETE')
      toast(tr('绑定已解除'))
      await reload()
    } catch (e) {
      failed(e)
    }
  }

  if (error) return <section className="lb-board"><p className="lb-empty">{tr('榜单加载失败')}: {error}</p></section>
  if (!matrix) return <section className="lb-board"><p className="lb-empty">{tr('加载中…')}</p></section>

  return (
    <section className="lb-board" aria-labelledby="lb-title">
      <header className="lb-head">
        <div>
          <h2 id="lb-title">{tr('τ² 官方榜单矩阵')}</h2>
          <p>{tr('官方公开参考分数与 ServiceCat 本地适配状态严格分栏；未调用真实云模型，本地跑分与官方参考不得互相替代。')}</p>
        </div>
        <button type="button" className="btn sm" onClick={() => go('models')}>
          {tr('前往模型接入')}
        </button>
      </header>

      <p className="lb-banner">{tr('未运行官方云端榜单：本结果来自本地确定性适配器与模拟环境/模拟用户，不构成 τ²-bench 官方分数。')}</p>

      <div className="lb-summary">
        <span className="lb-chip">{tr('当前 Standard')}：{matrix.primary.length} {tr('提交')} / {new Set(matrix.primary.map((e) => e.displayName)).size} {tr('模型')}</span>
        <span className="lb-chip">{tr('核对日期')}：{matrix.auditDate ?? '—'}</span>
        <span className="lb-chip">τ² commit：{matrix.upstream.commit.slice(0, 10)}</span>
      </div>

      <div className="lb-scroll">
        <table className="lb-table">
          <thead>
            <tr>
              <th colSpan={6} className="lb-head-official">{tr('官方参考（只读）')}</th>
              <th colSpan={7} className="lb-head-local">{tr('ServiceCat 侧')}</th>
            </tr>
            <tr>
              <th>{tr('模型')}</th>
              <th>{tr('供应商 / 组织')}</th>
              <th>{tr('版本 / 日期')}</th>
              <th>{tr('用户模拟器')}</th>
              <th>{tr('各域 Pass1-4')}</th>
              <th>{tr('Overall Pass1-4 / 成本')}</th>
              <th>{tr('协议可配置')}</th>
              <th>{tr('模型 ID')}</th>
              <th>{tr('端点')}</th>
              <th>{tr('本地契约')}</th>
              <th>{tr('真实联通')}</th>
              <th>{tr('备注')}</th>
              <th>{tr('部署映射')}</th>
            </tr>
          </thead>
          <tbody>
            {matrix.primary.map((entry) => {
              const a = entry.adapter
              const binding = entry.binding
              return (
                <tr key={entry.dirId}>
                  <td>
                    <div className="lb-name">{entry.displayName}</div>
                    <div className="lb-dir">{entry.dirId}</div>
                  </td>
                  <td>
                    <div>{entry.providerName ?? '—'}</div>
                    <div className="lb-muted">{entry.submittingOrganization ?? ''}</div>
                  </td>
                  <td>
                    <div>{entry.lineage.benchmarkVersion ?? '—'}</div>
                    <div className="lb-muted">{entry.lineage.submissionDate ?? ''}</div>
                  </td>
                  <td>{a.simulator ?? '—'}</td>
                  <td>
                    {DOMAINS.map((d) => (
                      <div key={d} className="lb-domain">
                        <span className="lb-domain-name">{d}</span>
                        <span>{[1, 2, 3, 4].map((r) => rank(entry.domains[d], r as 1 | 2 | 3 | 4)).join(' · ')}</span>
                      </div>
                    ))}
                  </td>
                  <td>
                    <div>{[1, 2, 3, 4].map((r) => rank(entry.overall, r as 1 | 2 | 3 | 4)).join(' · ')}</div>
                    <div className="lb-muted">{tr('成本')} {cost(entry.overall)}</div>
                  </td>
                  <td>
                    <span className={'lb-badge ' + (a.localContract === 'pass' ? 'ok' : 'warn')}>{protocolLabel(tr, a.protocol)}</span>
                  </td>
                  <td>
                    {a.modelIdStatus === 'known' ? (
                      <span className="lb-id">{a.knownApiModel}</span>
                    ) : (
                      <span className="lb-needs">{tr('需用户部署 ID')}</span>
                    )}
                  </td>
                  <td>
                    {a.endpointStatus === 'standard-vendor' ? (
                      <span className="lb-badge ok">{tr('标准供应商端点')}</span>
                    ) : (
                      <span className="lb-badge warn">{tr('需用户提供端点')}</span>
                    )}
                  </td>
                  <td>
                    <span className={'lb-badge ' + (a.localContract === 'pass' ? 'ok' : 'warn')}>
                      {a.localContract === 'pass' ? tr('本地契约通过') : tr('契约未验证')}
                    </span>
                  </td>
                  <td>
                    <span className="lb-badge muted">{tr('真实联通未验证')}</span>
                  </td>
                  <td className="lb-note">{a.note}</td>
                  <td className="lb-bind">
                    {binding ? (
                      <div className="lb-bind-saved">
                        <span className="lb-badge ok">{tr('已保存')}</span>
                        <div className="lb-id">{binding.model}</div>
                        <div className="lb-muted">
                          {binding.role === 'simulator' ? tr('用户模拟器') : tr('客服 Agent')}
                          {binding.baseUrl ? ` · ${binding.baseUrl}` : ''}
                        </div>
                        <div className="lb-bind-actions">
                          <button type="button" className="btn sm" onClick={() => openBinding(entry)}>
                            {tr('修改')}
                          </button>
                          <button type="button" className="btn sm danger" onClick={() => removeBinding(entry)}>
                            {tr('解除绑定')}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="lb-bind-idle">
                        <span className="lb-muted">{tr('未绑定')}</span>
                        <div>
                          <button type="button" className="btn sm" onClick={() => openBinding(entry)}>
                            {tr('绑定 / 配置')}
                          </button>
                        </div>
                      </div>
                    )}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      <details className="lb-excluded" open={showExcluded} onToggle={(e) => setShowExcluded((e.target as HTMLDetailsElement).open)}>
        <summary>{tr('排除项（Legacy / Custom / banking-only，不进入主矩阵）')}：{matrix.excluded.length}</summary>
        <ul>
          {matrix.excluded.map((ex) => (
            <li key={ex.dirId}>
              <span className="lb-dir">{ex.dirId}</span>
              <span className="lb-muted"> · {ex.reason}</span>
            </li>
          ))}
        </ul>
      </details>

      <p className="lb-note-line">{tr('说明：官方分数仅为公开参考；ServiceCat 侧的协议/契约/联通状态需要在模型接入中保存并经真实探测后才会更新。')}</p>

      {editing && (
        <Modal title={tr('部署映射')} onClose={() => setEditing(null)} width={520}>
          <div className="lb-form">
            <div className="lb-form-row">
              <span className="lb-muted">{editing.displayName}</span>
              <span className="lb-badge muted">{protocolLabel(tr, editing.adapter.protocol)}</span>
            </div>

            <label className="field">
              {tr('模型 ID')}
              <input
                className="mono"
                value={draft.model}
                autoComplete="off"
                spellCheck={false}
                maxLength={128}
                placeholder={editing.apiModel ?? tr('需填写自托管或兼容端点上的模型 ID')}
                onChange={(e) => setDraft({ ...draft, model: e.target.value })}
              />
            </label>
            {editing.apiModel == null && (
              <p className="lb-form-hint">{tr('该条目未公开 API ID，需填写自托管或兼容端点上的模型 ID')}</p>
            )}

            <label className="field">
              {tr('服务地址 · Base URL（可空）')}
              <input
                type="text"
                className="mono"
                value={draft.baseUrl}
                autoComplete="off"
                spellCheck={false}
                maxLength={512}
                placeholder="https://example.com/v1"
                onChange={(e) => setDraft({ ...draft, baseUrl: e.target.value })}
              />
            </label>

            <label className="field">
              {tr('用途角色')}
              <select
                value={draft.role}
                onChange={(e) => setDraft({ ...draft, role: e.target.value as MatrixBindingRole })}
              >
                <option value="agent">{tr('客服 Agent')}</option>
                <option value="simulator">{tr('用户模拟器')}</option>
              </select>
            </label>

            <p className="lb-form-hint">{tr('官方用户模拟器统一为 gpt-5.2；如需本地回放模拟器，请在 GPT-5.2 条目上保存为用户模拟器角色。')}</p>

            <div className="lb-form-actions">
              <button type="button" className="btn sm" onClick={() => setEditing(null)}>
                {tr('取消')}
              </button>
              <button
                type="button"
                className="btn sm"
                disabled={saving || !draft.model.trim()}
                onClick={() => void saveBinding()}
              >
                {tr('保存映射')}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </section>
  )
}

function protocolLabel(tr: (s: string) => string, protocol: string): string {
  if (protocol === 'anthropic-messages') return tr('Anthropic Messages')
  if (protocol === 'openai-chat') return tr('OpenAI Chat')
  if (protocol === 'vertex-openai-compatible') return tr('Vertex 兼容预留')
  return tr('OpenAI 兼容预留')
}
