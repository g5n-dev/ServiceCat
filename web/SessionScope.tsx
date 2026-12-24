import { useState } from 'react'
import type { Session, State } from '../shared'
import type { SessionBrief } from '../sessionBrief'
import { useT } from './i18n'
import { Status } from './ui'

type Props = {
  session: Session
  state: State
  brief: SessionBrief
  busy: boolean
  fill: (text: string) => void
}

// Only build the tool index while the inspector is open. This view shows
// configured bindings, not a second implementation of the live planner.
function Presets({ session, state, brief, busy, fill }: Props) {
  const tr = useT()
  const [count, show] = useState(8)
  const agent = state.agents.find((a) => a.id === session.agentId)
  const permitted = new Set(agent?.capabilityIds)
  const tools = new Map(state.capabilities.map((c) => [c.id, c]))
  const rules = state.rules.filter(
    (r) => r.enabled && (!brief.intents || brief.intents.includes(r.type) || r.type === 'human.transfer'),
  )
  const flow = agent?.flowId && state.flows.find((f) => f.id === agent.flowId)
  return (
    <>
      <small>{tr('按候选范围展示预置映射。实际函数、条件和审批以试算结果为准。')}</small>
      {agent?.flowId && (
        <p>
          {tr('绑定流程')} · {flow && flow.enabled ? flow.name : tr('当前不可用')}
        </p>
      )}
      {rules.slice(0, count).map((r) => {
        const cap = tools.get(r.capabilityId)
        const allowed = agent?.enabled && cap?.enabled && permitted.has(r.capabilityId)
        return (
          <div key={r.id} className="sb-binding">
            <div className="sb-call">
              <b>{r.name}</b>
              {r.keywords[0] && (
                <button
                  type="button"
                  className="subtle-link"
                  disabled={busy}
                  onClick={() => fill(r.keywords[0])}
                >
                  {tr('填入关键词')} ↘
                </button>
              )}
            </div>
            <code>
              {r.type} → {r.capabilityId || '—'}
            </code>
            {!allowed && <small>{tr('默认能力未启用或未授权')}</small>}
          </div>
        )
      })}
      {rules.length > count && (
        <button type="button" className="subtle-link" onClick={() => show((n) => n + 8)}>
          {tr('加载更多')} · {rules.length - count}
        </button>
      )}
    </>
  )
}

export function SessionScope(props: Props) {
  const tr = useT()
  const [open, toggle] = useState(false)
  const latest = props.session.intents.findLast((i) => i.status !== 'provisional' && !i.contextClosed)
  return (
    <details className="sb-scope" onToggle={(e) => toggle(e.currentTarget.open)}>
      <summary>{tr('会话状态与预置函数')}</summary>
      {open && (
        <>
          <div className="sb-call">
            <Status value={props.session.status} />
            {latest && (
              <>
                <code>{latest.type}</code>
                <Status value={latest.status} />
              </>
            )}
          </div>
          {latest?.status === 'missing' && latest.reason && <small>{tr(latest.reason)}</small>}
          <Presets {...props} />
        </>
      )}
    </details>
  )
}
