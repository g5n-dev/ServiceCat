import { useEffect, useRef, useState } from 'react'
import { ArrowUpRight, Info, Search, SearchX } from 'lucide-react'
import { ButtonGroup } from './ButtonGroup'
import { useVisitState } from './navigation'
import { api, failed, toast, Modal, Empty, type PageProps } from './ui'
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
  catalog: {
    key: string
    label: string
    note: string
    modality: string
    domains: string[]
    sourceUrl: string
  }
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
  const tr = useT('leaderboard')
  const [matrix, setMatrix] = useState<Matrix | null>(null)
  const [error, setError] = useState('')
  const [query, search] = useVisitState('matrix.query', '')
  const [columns, select] = useVisitState<'all' | 'reference' | 'local'>('matrix.columns', 'all')
  const scroll = useRef<HTMLDivElement>(null)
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

  if (!matrix || error)
    return (
      <section className="page lb-board">
        <header className="page-head">
          <h1>{tr('τ² 官方榜单矩阵')}</h1>
        </header>
        {error ? (
          <div className="lb-banner" role="alert">
            {tr('榜单加载失败')} · {error}
            <button className="btn sm" onClick={() => void reload()}>
              {tr('重试')}
            </button>
          </div>
        ) : (
          <p role="status">{tr('加载中…')}</p>
        )}
      </section>
    )
  const term = query.trim().toLowerCase()
  const rows = term
    ? matrix.primary.filter((entry) =>
        [
          entry.displayName,
          entry.dirId,
          entry.providerName,
          entry.submittingOrganization,
          entry.apiModel,
          entry.binding?.model,
          entry.adapter.knownApiModel,
        ].some((value) => value?.toLowerCase().includes(term)),
      )
    : matrix.primary
  const reference = columns !== 'local'
  const local = columns !== 'reference'

  return (
    <section className="page lb-board" aria-labelledby="lb-title">
      <header className="page-head lb-head">
        <div>
          <h1 id="lb-title">{tr('τ² 官方榜单矩阵')}</h1>
          <p>
            {tr(
              '官方公开参考分数与 ServiceCat 本地适配状态严格分栏；未调用真实云模型，本地跑分与官方参考不得互相替代。',
            )}
          </p>
        </div>
        <button type="button" className="btn sm" onClick={() => go('models')}>
          {tr('前往模型接入')} <ArrowUpRight size={14} aria-hidden />
        </button>
      </header>

      <p className="lb-banner">
        <Info size={16} aria-hidden />
        {tr('未运行官方云端榜单：本结果来自本地确定性适配器与模拟环境/模拟用户，不构成 τ²-bench 官方分数。')}
      </p>

      <div className="lb-summary">
        <span className="lb-chip">
          {tr('当前 Standard')}：{matrix.primary.length} {tr('份提交')} /{' '}
          {new Set(matrix.primary.map((e) => e.displayName ?? e.dirId)).size} {tr('个模型')}
        </span>
        <span className="lb-chip">
          {tr('核对日期')}：{matrix.auditDate ?? '—'}
        </span>
        <span className="lb-chip">τ² commit：{matrix.upstream.commit.slice(0, 10)}</span>
      </div>

      <section className="panel lb-matrix">
        <div className="lb-tools">
          <ButtonGroup className="lb-view" variant="segment" aria-label={tr('显示列')}>
            {(
              [
                ['all', '全部列'],
                ['reference', '官方参考'],
                ['local', '本地适配'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                aria-pressed={columns === key}
                onClick={() => {
                  select(key)
                  if (scroll.current) scroll.current.scrollLeft = 0
                }}
              >
                {tr(label)}
              </button>
            ))}
          </ButtonGroup>
          <label className="lb-search">
            <Search size={15} aria-hidden />
            <input
              type="search"
              aria-label={tr('搜索模型或供应商')}
              placeholder={tr('搜索模型或供应商')}
              value={query}
              onChange={(e) => {
                search(e.target.value)
                if (scroll.current) scroll.current.scrollTop = 0
              }}
            />
            <span aria-live="polite">
              {rows.length} / {matrix.primary.length}
            </span>
          </label>
        </div>
        {rows.length ? (
          <div className="lb-scroll" ref={scroll} role="region" aria-labelledby="lb-title" tabIndex={0}>
            <table className="lb-table" aria-labelledby="lb-title">
              <thead>
                <tr>
                  <th scope="colgroup" colSpan={reference ? 6 : 1} className="lb-head-official">
                    {tr('官方参考（只读）')}
                  </th>
                  {local && (
                    <th scope="colgroup" colSpan={7} className="lb-head-local">
                      {tr('ServiceCat 侧')}
                    </th>
                  )}
                </tr>
                <tr>
                  <th scope="col">{tr('模型')}</th>
                  {reference && (
                    <>
                      <th scope="col">{tr('供应商 / 组织')}</th>
                      <th scope="col">{tr('版本 / 日期')}</th>
                      <th scope="col">{tr('用户模拟器')}</th>
                      <th scope="col">{tr('各域 Pass1-4')}</th>
                      <th scope="col">{tr('Overall Pass1-4 / 成本')}</th>
                    </>
                  )}
                  {local && (
                    <>
                      <th scope="col">{tr('协议可配置')}</th>
                      <th scope="col">{tr('模型 ID')}</th>
                      <th scope="col">{tr('端点')}</th>
                      <th scope="col">{tr('本地契约')}</th>
                      <th scope="col">{tr('真实联通')}</th>
                      <th scope="col">{tr('备注')}</th>
                      <th scope="col">{tr('部署映射')}</th>
                    </>
                  )}
                </tr>
              </thead>
              <tbody>
                {rows.map((entry) => {
                  const a = entry.adapter
                  const binding = entry.binding
                  return (
                    <tr key={entry.dirId}>
                      <th scope="row">
                        <div className="lb-name">{entry.displayName}</div>
                        <div className="lb-dir">{entry.dirId}</div>
                      </th>
                      {reference && (
                        <>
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
                                <span>
                                  {[1, 2, 3, 4]
                                    .map((r) => rank(entry.domains[d], r as 1 | 2 | 3 | 4))
                                    .join(' · ')}
                                </span>
                              </div>
                            ))}
                          </td>
                          <td>
                            <div>
                              {[1, 2, 3, 4].map((r) => rank(entry.overall, r as 1 | 2 | 3 | 4)).join(' · ')}
                            </div>
                            <div className="lb-muted">
                              {tr('成本')} {cost(entry.overall)}
                            </div>
                          </td>
                        </>
                      )}
                      {local && (
                        <>
                          <td>
                            <span className={'lb-badge ' + (a.localContract === 'pass' ? 'ok' : 'warn')}>
                              {protocolLabel(tr, a.protocol)}
                            </span>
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
                                  <button
                                    type="button"
                                    className="btn sm danger"
                                    onClick={() => removeBinding(entry)}
                                  >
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
                        </>
                      )}
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty icon={SearchX}>
            {tr('没有匹配的模型')}
            <button type="button" className="btn sm" onClick={() => search('')}>
              {tr('清除筛选')}
            </button>
          </Empty>
        )}
      </section>

      <details
        className="lb-excluded"
        open={showExcluded}
        onToggle={(e) => setShowExcluded((e.target as HTMLDetailsElement).open)}
      >
        <summary>
          {tr('排除项（Legacy / Custom / banking-only，不进入主矩阵）')}：{matrix.excluded.length}
        </summary>
        <ul>
          {matrix.excluded.map((ex) => (
            <li key={ex.dirId}>
              <span className="lb-dir">{ex.dirId}</span>
              <span className="lb-muted"> · {ex.reason}</span>
            </li>
          ))}
        </ul>
      </details>

      <p className="lb-note-line">
        {tr(
          '说明：官方分数仅为公开参考；ServiceCat 侧的协议/契约/联通状态需要在模型接入中保存并经真实探测后才会更新。',
        )}
      </p>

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

            <p className="lb-form-hint">
              {tr(
                '官方用户模拟器统一为 gpt-5.2；如需本地回放模拟器，请在 GPT-5.2 条目上保存为用户模拟器角色。',
              )}
            </p>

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
  if (protocol === 'vertex-native') return tr('Vertex Gemini 原生')
  return tr('OpenAI 兼容预留')
}
