import { useEffect, useRef, useState } from 'react'
import { ArrowUpRight, BookOpen, Columns2, GitCompareArrows, LoaderCircle, Search, X } from 'lucide-react'
import { correctionFor, type CorrectionKind, type DiscoveryAsset } from '../intentDiscovery'
import { sequenceSeparator } from '../routing'
import type { IntentRule } from '../shared'
import { useVisitState } from './navigation'
import { api, format, Modal, type PageProps } from './ui'
import { useT } from './i18n'
import './discovery-library.css'

type Workspace = Pick<PageProps, 'state' | 'go'>
type Replay = {
  assetRevision: number
  results: { sessionId: string; messageId: string; actual: string[] | null; matched: boolean | null }[]
}

const reasons = { unmatched: '未匹配', corrected: '人工纠正', lowConfidence: '低置信' }
export const correctionNames: Record<CorrectionKind, string> = {
  missing: '漏识别',
  replace: '错识别',
  extra: '多识别',
  order: '顺序不符',
  mixed: '多处差异',
}
export function intentLabel(
  state: PageProps['state'],
  agentId: string,
  sessionId: string,
  messageId: string,
) {
  return state.badCases?.find(
    (c) =>
      c.agentId === agentId &&
      c.sessionId === sessionId &&
      c.messageId === messageId &&
      c.cause === 'intent' &&
      c.expected.trim(),
  )
}
export function CorrectionCounts({ counts }: { counts?: Partial<Record<CorrectionKind, number>> }) {
  const tr = useT()
  return (Object.keys(correctionNames) as CorrectionKind[]).map((kind) =>
    counts?.[kind] ? (
      <span key={kind} className="tag orange">
        {tr(correctionNames[kind])} {counts[kind]}
      </span>
    ) : null,
  )
}
const risk = { low: '低风险', medium: '中风险', high: '高风险' }
const timestamp = (at: number) =>
  new Date(at).toLocaleString(document.documentElement.lang, { dateStyle: 'medium', timeStyle: 'short' })

export function DiscoveryLibrary({
  state,
  go,
  assets,
  initialRule = '',
  onClose,
}: Workspace & {
  assets: DiscoveryAsset[]
  initialRule?: string
  onClose: () => void
}) {
  const tr = useT()
  const field = 'discovery.library.' + initialRule + '.'
  const [query, search] = useVisitState(field + 'query', '')
  const [ruleId, filter] = useVisitState(field + 'rule', initialRule)
  const [revision, select] = useVisitState(field + 'selected', 0)
  const detail = useRef<HTMLDivElement>(null)
  const rules = new Map(state.rules.map((r) => [r.id, r]))
  const options = new Map<string, string>()
  const sessions = new Map(state.sessions.map((s) => [s.id, s]))
  const needle = query.trim().toLowerCase()
  const shown = assets.filter((a) => {
    const live = rules.get(a.rule.id)
    const name = live ?? a.rule
    if (!options.has(a.rule.id)) options.set(a.rule.id, name.name + ' · ' + name.type)
    if (ruleId && ruleId !== a.rule.id) return false
    if (!needle) return true
    return (
      [
        a.title,
        a.by,
        a.rule.name,
        a.rule.type,
        a.rule.id,
        live?.type,
        live?.name,
        ...a.keywords,
        ...a.rule.keywords,
        ...(live?.keywords ?? []),
      ].some((v) => v?.toLowerCase().includes(needle)) ||
      a.samples.some((ref) =>
        sessions
          .get(ref.sessionId)
          ?.messages.some(
            (m) => m.role === 'user' && m.id === ref.messageId && m.text.toLowerCase().includes(needle),
          ),
      )
    )
  })
  const active = shown.find((a) => a.revision === revision) ?? shown[0]
  const current = active && rules.get(active.rule.id)
  return (
    <Modal title={tr('案例与规则')} width={1060} onClose={onClose}>
      <div className="dl">
        <div className="dl-filters">
          <label>
            <Search size={15} />
            <input
              type="search"
              aria-label={tr('搜索关联案例')}
              value={query}
              placeholder={tr('搜索原话、规则、关键词或确认人')}
              onChange={(e) => search(e.target.value)}
            />
          </label>
          <select value={ruleId} aria-label={tr('筛选关联规则')} onChange={(e) => filter(e.target.value)}>
            <option value="">{tr('全部关联规则')}</option>
            {ruleId && !options.has(ruleId) && <option value={ruleId}>{ruleId}</option>}
            {[...options].map(([id, label]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
        </div>
        {!active ? (
          <div className="dl-empty">
            <BookOpen size={26} />
            <h3>{tr(assets.length ? '没有符合条件的案例' : '暂无归类记录')}</h3>
            {assets.length ? (
              <button
                className="btn sm"
                onClick={() => {
                  search('')
                  filter('')
                }}
              >
                <X size={14} />
                {tr('清空筛选')}
              </button>
            ) : (
              <p>{tr('在高频意图中确认归类后，可以在这里查看当时的规则和代表问法。')}</p>
            )}
          </div>
        ) : (
          <div className="dl-grid">
            <div className="dl-list">
              <strong>
                {tr('归类记录')} · {shown.length}
              </strong>
              {shown.map((a) => (
                <button
                  key={a.revision}
                  aria-pressed={a === active}
                  className="dl-item"
                  onClick={() => {
                    select(a.revision)
                    detail.current?.scrollTo({ top: 0 })
                    if (matchMedia('(max-width: 760px)').matches)
                      detail.current?.scrollIntoView({ block: 'start' })
                  }}
                >
                  <span>
                    <b>{a.title}</b>
                    <small>#{a.revision}</small>
                  </span>
                  <span>{a.rule.name}</span>
                  <small>
                    {format(a.at)} · {tr(a.retiredAt ? '历史归类' : '已归类')}
                  </small>
                </button>
              ))}
            </div>
            <div className="dl-detail" ref={detail}>
              <div className="dl-line">
                <h3>{active.title}</h3>
                <span className={'tag' + (active.retiredAt ? '' : ' green')}>
                  {tr(active.retiredAt ? '历史归类' : '已归类')}
                </span>
                <span className="muted">#{active.revision}</span>
                {current && (
                  <button className="btn sm" onClick={() => go('intents', current.id)}>
                    {tr('查看规则')}
                    <ArrowUpRight size={14} />
                  </button>
                )}
              </div>
              <p>
                {tr('确认人')} {active.by} · {timestamp(active.at)}
              </p>
              {active.retiredAt && (
                <p>
                  {tr('归类已解除')} · {timestamp(active.retiredAt)}
                </p>
              )}
              <p>
                {state.agents.find((a) => a.id === active.agentId)?.name ?? active.agentId} · {active.count}{' '}
                {tr('轮')} · {active.sessions} {tr('个会话')}
              </p>
              <div className="dl-line">
                <strong>{tr('当时建议表达')}</strong>
                {active.keywords.length
                  ? active.keywords.map((k) => (
                      <span key={k} className="tag">
                        {k}
                      </span>
                    ))
                  : tr('无建议表达')}
              </div>
              {active.corrections && (
                <div className="dl-line">
                  <strong>{tr('扫描时的纠错')}</strong>
                  <CorrectionCounts counts={active.corrections} />
                </div>
              )}
              <RuleDiff key={'rule' + active.revision} before={active.rule} current={current} />
              <SampleReplay key={active.revision} state={state} go={go} asset={active} />
            </div>
          </div>
        )}
      </div>
    </Modal>
  )
}

function RuleDiff({ before, current }: { before: IntentRule; current?: IntentRule }) {
  const tr = useT()
  const fields: [keyof IntentRule, string][] = [
    ['name', '意图名称'],
    ['type', '意图标识'],
    ['keywords', '关键词'],
    ['priority', '优先级'],
    ['enabled', '启用状态'],
    ['capabilityId', '能力标识'],
    ['risk', '风险等级'],
    ['parentId', '父意图 ID'],
    ['id', '规则 ID'],
  ]
  const changed = (key: keyof IntentRule) =>
    current && JSON.stringify(before[key] ?? '') !== JSON.stringify(current[key] ?? '')
  const value = (r: IntentRule, key: keyof IntentRule, other?: IntentRule) => {
    if (key === 'enabled') return tr(r.enabled ? '已启用' : '已停用')
    if (key === 'risk') return tr(risk[r.risk])
    if (key === 'keywords')
      return (
        <div className="dl-words">
          {r.keywords.map((k) => (
            <span
              key={k}
              className={
                'tag' + (other && !other.keywords.includes(k) ? (r === before ? ' orange' : ' green') : '')
              }
            >
              {other && !other.keywords.includes(k) ? (r === before ? '− ' : '+ ') : ''}
              {k}
            </span>
          ))}
        </div>
      )
    return r[key] === 0 ? '0' : r[key] || '—'
  }
  const count = fields.filter(([key]) => changed(key)).length
  return (
    <details className="dl-diff">
      <summary>
        {tr('规则对比')} · {before.name} ·{' '}
        {!current
          ? tr('规则已移除')
          : count
            ? tr('差异 {n} 项').replace('{n}', String(count))
            : tr('与快照一致')}
      </summary>
      <table>
        <thead>
          <tr>
            <th>{tr('字段')}</th>
            <th>{tr('归类时快照')}</th>
            <th>{tr('当前规则')}</th>
          </tr>
        </thead>
        <tbody>
          {fields.map(([key, label]) => (
            <tr key={key} className={changed(key) ? 'dl-changed' : ''}>
              <th scope="row">{tr(label)}</th>
              <td>{value(before, key, current)}</td>
              <td>{current ? value(current, key, before) : '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </details>
  )
}

function SampleReplay({ asset, state, go }: Workspace & { asset: DiscoveryAsset }) {
  const tr = useT()
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<Replay>()
  const [error, fail] = useState('')
  const request = useRef<AbortController | null>(null)
  const samples = asset.samples.map((ref) => {
    const session = state.sessions.find((s) => s.id === ref.sessionId)
    const message = session?.messages.find((m) => m.id === ref.messageId && m.role === 'user')
    const then =
      message && session
        ? session.intents.filter((i) => i.messageId === ref.messageId).map((i) => i.type)
        : []
    return { ref, session, message, then }
  })
  const ids = [...new Set(samples.filter((s) => s.message).map((s) => s.ref.sessionId))].slice(0, 4)
  const agent = state.agents.find((a) => a.id === asset.agentId)
  const signature = JSON.stringify([
    state.rules,
    agent && [agent.enabled, agent.topic],
    samples.map(({ session, message }) => [session?.agentId, message?.id]),
  ])
  useEffect(() => {
    setBusy(false)
    setResult(undefined)
    fail('')
    return () => request.current?.abort()
  }, [signature])
  async function replay() {
    if (busy) return
    const c = (request.current = new AbortController())
    setBusy(true)
    fail('')
    setResult(undefined)
    try {
      const data = await api<Replay>(
        '/quality/discovery/replay',
        { assetRevision: asset.revision },
        'POST',
        AbortSignal.any([c.signal, AbortSignal.timeout(15000)]),
      )
      if (!c.signal.aborted && data.assetRevision === asset.revision) setResult(data)
    } catch (e) {
      if (!c.signal.aborted) fail(e instanceof Error ? e.message : '操作失败')
    } finally {
      if (!c.signal.aborted) setBusy(false)
    }
  }
  const show = (types: string[]) => types.map((t) => (t === 'unknown' ? tr('未识别') : t)).join(' → ') || '—'
  return (
    <section className="dl-replay">
      <div className="dl-line">
        <h3>
          {tr('代表问法')} · {samples.length}
        </h3>
        {ids.length > 1 && (
          <button className="btn sm" onClick={() => go('sessions', ids.join(','), 'compare')}>
            <Columns2 size={14} />
            {tr('对比会话（最多 4 个）')}
          </button>
        )}
        <button className="btn primary sm" disabled={busy} onClick={replay}>
          {busy ? <LoaderCircle size={14} className="spin" /> : <GitCompareArrows size={15} />}
          {tr('回放对比')}
        </button>
      </div>
      <p>{tr('仅按当前规则回放代表问法，不调用模型或工具。目标为归类时的规则和意图标识。')}</p>
      {asset.samples.some((ref) => ref.reason === 'corrected') && (
        <p>{tr('命中目标仅表示包含该意图。请另核对当前标注和回放顺序。')}</p>
      )}
      {error && <p role="alert">{tr(error)}</p>}
      {result && (
        <strong role="status">
          {tr('命中目标')} {result.results.filter((r) => r.matched).length} · {tr('未命中')}{' '}
          {result.results.filter((r) => r.matched === false).length} · {tr('不可用')}{' '}
          {result.results.filter((r) => r.matched === null).length}
        </strong>
      )}
      {samples.map(({ ref, session, message, then }) => {
        const replayed = result?.results.find(
          (r) => r.sessionId === ref.sessionId && r.messageId === ref.messageId,
        )
        const label =
          message &&
          session?.agentId === asset.agentId &&
          intentLabel(state, asset.agentId, ref.sessionId, ref.messageId)
        const delta = label && replayed?.actual ? correctionFor(label.expected, replayed.actual) : undefined
        return (
          <article key={ref.sessionId + '/' + ref.messageId}>
            <div className="dl-line">
              <span className="tag">{tr(reasons[ref.reason])}</span>
              <small>
                {message && session ? session.name + ' · ' + format(message.createdAt) : tr('原轮不可用')}
              </small>
              {message && (
                <button className="dl-link" onClick={() => go('quality', ref.messageId, 'metrics')}>
                  {tr('查看轮次')} <ArrowUpRight size={13} />
                </button>
              )}
            </div>
            {message && <b>{message.text}</b>}
            {label ? (
              <div className="dl-line">
                <small>
                  {tr(label.expected.includes(sequenceSeparator) ? '当前标注' : '当前标注（首意图）')}
                </small>
                <span>{label.expected}</span>
                {replayed?.actual && (
                  <span className={'tag ' + (delta ? 'orange' : 'green')}>
                    {tr(delta ? correctionNames[delta.kind] : '符合当前标注')}
                  </span>
                )}
              </div>
            ) : (
              ref.reason === 'corrected' && <small>{tr('当前标注不可用')}</small>
            )}
            <div className="dl-scores">
              <div>
                <small>{tr('原轮识别')}</small>
                {show(then)}
              </div>
              <div>
                <small>{tr('当前回放')}</small>
                {replayed?.actual ? show(replayed.actual) : result ? tr('不可用') : '—'}
              </div>
              {replayed && (
                <span
                  className={
                    'tag ' + (replayed.matched === null ? '' : replayed.matched ? 'green' : 'orange')
                  }
                >
                  {tr(replayed.matched === null ? '不可用' : replayed.matched ? '命中目标' : '未命中')}
                </span>
              )}
            </div>
          </article>
        )
      })}
    </section>
  )
}
