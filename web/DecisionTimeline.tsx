import { ChangedText } from './ChangedText'
import { useEffect, useState } from 'react'
import type { TaskDecision } from '../execution'
import type { Task } from '../shared'
import { api } from './ui'
import { useT } from './i18n'

const actionLabels: Record<string, string> = {
  approve: '批准',
  cancel: '取消',
  pause: '暂停',
  resume: '恢复',
  retry: '重试',
  accept: '接受',
  reject: '驳回',
  reconcile: '人工核销',
  receipt: '外部回执',
  complete: '执行完成',
  fail: '执行失败',
  uncertain: '结果待核实',
}

function snapshot(value?: string): Record<string, unknown> | undefined {
  if (!value) return undefined
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function DecisionDiff({ decision, input }: { decision: TaskDecision; input: Record<string, unknown> }) {
  const tr = useT()
  const before = snapshot(decision.beforeSnapshot)
  const after = snapshot(decision.afterSnapshot)
  const entries = [
    {
      key: 'status',
      label: tr('订单状态'),
      old: before?.status,
      current: after?.status,
    },
    {
      key: 'address',
      label: tr('收货地址'),
      old: before?.address,
      current: after?.address ?? (decision.action === 'approve' ? input.address : undefined),
    },
  ].filter(
    (entry) =>
      typeof entry.old === 'string' && typeof entry.current === 'string' && entry.old !== entry.current,
  )
  if (!entries.length) return null
  return (
    <div className="decision-diff">
      {entries.map((entry) => (
        <div key={entry.key}>
          <span>{entry.label}</span>
          <del>
            <ChangedText before={String(entry.old)} after={String(entry.current)} side="before" />
          </del>
          <span aria-hidden="true">→</span>
          <ins>
            <ChangedText before={String(entry.old)} after={String(entry.current)} />
          </ins>
        </div>
      ))}
    </div>
  )
}

export function DecisionTimeline({ task, enabled = true }: { task: Task; enabled?: boolean }) {
  const tr = useT()
  const [decisions, setDecisions] = useState<TaskDecision[]>([])
  const [error, setError] = useState(false)
  useEffect(() => {
    if (!enabled) return
    let active = true
    setError(false)
    void api<{ decisions: TaskDecision[] }>('/tasks/' + task.id + '/decisions')
      .then((result) => active && setDecisions(result.decisions))
      .catch(() => active && setError(true))
    return () => {
      active = false
    }
  }, [task.id, task.updatedAt, task.status, enabled])
  if (!enabled) return null
  return (
    <section className="decision-ledger" aria-label={tr('决策与执行记录')}>
      <h3>{tr('决策与执行记录')}</h3>
      {error ? (
        <p className="op-warning" role="status">
          {tr('裁决记录暂不可用，请刷新后核对。')}
        </p>
      ) : decisions.length === 0 ? (
        <p className="op-muted">{tr('尚无裁决记录。')}</p>
      ) : (
        <ol>
          {decisions.map((decision) => (
            <li key={decision.id} data-decision-action={decision.action}>
              <div>
                <strong>{tr(actionLabels[decision.action] || decision.action)}</strong>
                <code>{decision.outcome}</code>
                {decision.sandbox && <span className="op-tag">{tr('沙箱')}</span>}
                <time>{new Date(decision.at).toLocaleString()}</time>
              </div>
              <p>
                {tr('操作者')}：{decision.actorName}
                {decision.actorId ? ` · ${decision.actorId}` : ''}
                {decision.fingerprint ? ` · ${tr('任务指纹')} ${decision.fingerprint.slice(0, 12)}` : ''}
              </p>
              <DecisionDiff decision={decision} input={task.input} />
              <small>
                {tr('输入哈希')} <code>{decision.inputHash.slice(0, 16)}</code>
                {decision.resultHash && (
                  <>
                    {' '}
                    · {tr('结果哈希')} <code>{decision.resultHash.slice(0, 16)}</code>
                  </>
                )}
                {decision.priorDecisionId && (
                  <>
                    {' '}
                    · {tr('前序裁决')} <code>{decision.priorDecisionId.slice(0, 8)}</code>
                  </>
                )}
              </small>
            </li>
          ))}
        </ol>
      )}
    </section>
  )
}
