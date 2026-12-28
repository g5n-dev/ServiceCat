import { inquiryName, InquiryStatus } from './OrderInquiry'
import { orderFlowOutcome } from '../execution'
import { OrderFlowOutcome } from './OrderFlowOutcome'
import { useEffect, useMemo, useRef } from 'react'
import { GitFork, Plus, Square, X } from 'lucide-react'
import { maxBranchInputs, type BranchReport, type BranchTurn } from '../sandbox'
import { turnKey } from '../ruleCases'
import type { Turn } from '../turns'
import { readTurnHistory } from '../turnHistory'
import { continuationIntents } from '../conversation'
import { requestSource } from './requestEvidence'
import { requestConditions } from './ApprovalRequest'
import { useVisitState } from './navigation'
import { useT } from './i18n'
import { emptySandbox, SandboxPanel, type SandboxDraft } from './Sandbox'
import { useSandboxRun } from './useSandboxRun'
import { api, Modal, Status, type PageProps } from './ui'
import './branch-replay.css'

type Props = Pick<PageProps, 'state' | 'go'> & { turn: Turn }
export function BranchReplay(props: Props) {
  const tr = useT()
  const scope = 'branch.' + turnKey(props.turn)
  const [opened, open] = useVisitState(scope + '.open', false)
  return (
    <>
      <button className="btn sm" data-anchor="fork" onClick={() => open(true)}>
        <GitFork size={14} />
        {tr('分支回放')}
      </button>
      {opened && (
        <Modal title={tr('分支回放')} onClose={() => open(false)} width={890}>
          <BranchEditor key={scope} {...props} scope={scope} />
        </Modal>
      )}
    </>
  )
}

function BranchEditor({ turn, state, scope, go }: Props & { scope: string }) {
  const tr = useT()
  const [inputs, change] = useVisitState(scope + '.inputs', [turn.input.text])
  const [mock, configure] = useVisitState<SandboxDraft | undefined>(scope + '.mock', emptySandbox)
  const fields = useRef<HTMLDivElement>(null)
  const resultBlock = useRef<HTMLDivElement>(null)
  const revision = state.workspaceHistory?.[0]?.seq ?? 0
  const trial = useSandboxRun<BranchReport>(revision, state.events)
  const { result, busy, error, reset } = trial
  const history = useMemo(() => readTurnHistory(turn.session, turn.input.id), [turn.session, turn.input.id])
  const unavailable = !history || history.error
  useEffect(() => {
    if (result) resultBlock.current?.scrollIntoView({ block: 'nearest' })
  }, [result])
  function update(next: string[], focus?: number) {
    reset()
    change(next)
    if (focus !== undefined)
      requestAnimationFrame(() => fields.current?.querySelectorAll('textarea')[focus]?.focus())
  }
  function run() {
    return trial.run(mock, (sandbox, signal, headers) =>
      api<BranchReport>(
        '/evaluations/branch',
        {
          sessionId: turn.session.id,
          messageId: turn.input.id,
          inputs,
          sandbox,
        },
        'POST',
        signal,
        headers,
      ),
    )
  }
  const same = result && result.original.text === result.branch[0].text
  const conditions = (row: BranchTurn) => JSON.stringify(row.intents.map(requestConditions))
  const label = (row: BranchTurn) =>
    JSON.stringify([
      row.intents.map((i) => [i.type, i.orderId, i.status, i.inquiryFor, i.inquiryResult]),
      row.jobs,
      row.resumedFrom,
      row.clarification,
      row.handoff,
    ])
  return (
    <section className="fork-review" aria-busy={busy}>
      <div>
        <strong>
          {turn.session.name} · {tr('轮次')} {turn.ordinal}
        </strong>
        <p>
          {tr('从本轮之前开始，按当前规则重演客户文字。使用示例订单和模拟回复，不写入会话或执行真实操作。')}
        </p>
      </div>
      {unavailable && (
        <p role="alert">
          {tr(
            history?.error === 'tooLong'
              ? '前文过长，无法完整回放。请选择更早的轮次。'
              : '原始轮次已失效或尚未完成，无法复测',
          )}
        </p>
      )}
      {history?.prefix && history.prefix.length > 0 && (
        <details>
          <summary>
            {tr('带入前文')} · {history.prefix.length}
          </summary>
          <ol className="fork-history">
            {history.prefix.map((m, i) => (
              <li key={history.positions[i]} value={history.positions[i]}>
                {m.text}
                {m.attached && tr('[附件]')}
                {m.interrupted && <small> · {tr('已打断')}</small>}
              </li>
            ))}
          </ol>
        </details>
      )}
      <div className="fork-source">
        <small>{tr('原话')}</small>
        <div>
          {turn.input.text}
          {history?.anchor.attached && tr('[附件]')}
        </div>
      </div>
      <div ref={fields} className="fork-fields">
        {inputs.map((value, i) => (
          <div key={i}>
            <label className="field">
              {i ? tr('追加追问') + ' ' + i : tr('本轮改写')}
              <textarea
                data-initial-focus={i === 0 || undefined}
                disabled={busy}
                rows={2}
                maxLength={12000}
                value={value}
                onChange={(e) => update(inputs.map((v, n) => (n === i ? e.target.value : v)))}
              />
            </label>
            {i > 0 && (
              <button
                className="icon-btn"
                disabled={busy}
                aria-label={tr('移除追问') + ' ' + i}
                onClick={() =>
                  update(
                    inputs.filter((_, n) => n !== i),
                    Math.min(i, inputs.length - 2),
                  )
                }
              >
                <X size={15} />
              </button>
            )}
          </div>
        ))}
      </div>
      <div className="fork-actions">
        <button
          className="btn sm"
          disabled={busy || inputs.length >= maxBranchInputs}
          onClick={() => update([...inputs, ''], inputs.length)}
        >
          <Plus size={14} />
          {tr('追加追问')}
        </button>
        <button
          className="btn sm"
          disabled={busy || inputs[0] === turn.input.text}
          onClick={() => update([turn.input.text, ...inputs.slice(1)], 0)}
        >
          {tr('还原本轮')}
        </button>
      </div>
      <details>
        <summary>{tr('模拟工具与模型回复')}</summary>
        <SandboxPanel
          required
          capabilities={state.capabilities}
          disabled={busy}
          value={mock}
          issue={error}
          onChange={(next) => {
            reset()
            configure(next)
          }}
        />
      </details>
      <div className="fork-actions">
        <small>{tr('比较意图、订单、条件和执行状态。转人工后停止。')}</small>
        {busy && <small role="status">{tr('回放中')}</small>}
        <button
          className="btn primary"
          disabled={!busy && (!!unavailable || inputs.some((t) => !t.trim()))}
          onClick={busy ? trial.stop : run}
        >
          {busy && <Square size={14} />}
          {busy ? tr('停止') : tr('沙盒回放')}
        </button>
      </div>
      {error && <p role="alert">{tr(error.message)}</p>}
      {trial.stopped && <p role="status">{tr('已停止')}</p>}
      {trial.stale && (
        <p role="status">
          {tr(trial.stale === 'knowledge' ? '知识库已更新，请重新运行。' : '配置已更新，请重新回放。')}
        </p>
      )}
      <RecordedTasks turn={turn} state={state} go={go} />
      {result && (
        <div ref={resultBlock} className="fork-results" aria-live="polite">
          <strong>
            {tr('沙盒结果')} ·{' '}
            {same
              ? tr('沿用原话')
              : label(result.original) !== label(result.branch[0])
                ? tr('本轮意图或执行状态有变化')
                : conditions(result.original) !== conditions(result.branch[0])
                  ? tr('用户限定条件有变化')
                  : tr('本轮意图及执行状态一致')}
          </strong>
          <div className="fork-pair" data-same={same}>
            {!same && <Outcome anchor={turn.ordinal} row={result.original} title={tr('原话重演')} />}
            <Outcome
              anchor={turn.ordinal}
              row={result.branch[0]}
              title={same ? tr('原话重演') : tr('改写后')}
            />
          </div>
          {result.branch.slice(1).map((r, i) => (
            <Outcome anchor={turn.ordinal} key={i} row={r} title={tr('追加追问') + ' ' + (i + 1)} />
          ))}
          {result.branch.length < inputs.length && <p>{tr('已结束或转人工，后续追问未执行。')}</p>}
          {result.branch[0].intents[0]?.ruleId && (
            <div className="fork-actions">
              <small>{tr('保存规则会立即生效，关闭后返回验证。')}</small>
              <button className="btn sm" onClick={() => go('intents', result.branch[0].intents[0].ruleId)}>
                {tr('编辑意图规则')}
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  )
}

// A replay re-plans the user's messages. It does not replay operator approval
// or task receipts. Keep recorded outcomes outside the hypothetical branch.
function RecordedTasks({ turn, state, go }: Props) {
  const tr = useT()
  const { session, input } = turn
  const from = input.caseInfo?.continuedFrom
  const earlier = from && session.messages.findIndex((m) => m.id === from)
  const resumed =
    typeof earlier === 'number' && earlier >= 0 && earlier < session.messages.indexOf(input)
      ? continuationIntents(input.caseInfo, session.intents)
      : []
  const ownIds = new Set(turn.intents.map((i) => i.id))
  const resumedIds = new Set(resumed.map((i) => i.id))
  const records = state.tasks
    .filter((task) => {
      if (task.sessionId !== session.id || (!ownIds.has(task.intentId) && !resumedIds.has(task.intentId)))
        return false
      const source = requestSource(task, session)
      return source && source.current.messageId === (ownIds.has(task.intentId) ? input.id : from)
    })
    .reverse()
  if (!records.length) return null
  const flows = records
    .filter((t) => t.orderOperation)
    .map((t) => orderFlowOutcome(records, t.intentId, session.id))
  const stopped = new Set(flows.flatMap((f) => f?.cancelled.map((t) => t.id) ?? []))
  return (
    <section className="fork-records" aria-label={tr('会话任务记录')}>
      <strong>{tr('会话任务记录')}</strong>
      <p>{tr('沙盒按客户发言重新推演，不继承人工审批和执行结果。')}</p>
      {flows.map((f) => f && <OrderFlowOutcome key={f.task.id} flow={f} />)}
      <div className="fork-task-list">
        {records.map((task) => (
          <div className="fork-record" key={task.id}>
            <div className="fork-actions">
              <small>
                {task.sandbox && tr('沙盒') + ' · '}
                {tr(resumedIds.has(task.intentId) ? '续接任务' : '本轮任务')}
              </small>
              <code>
                {task.capabilityId} {typeof task.input.orderId === 'string' && task.input.orderId}
              </code>
              <Status value={task.status} />
            </div>
            <div className="fork-actions">
              {requestConditions(task.input).map((condition) => (
                <small key={condition}>{tr(condition)}</small>
              ))}
              <small>{task.receipt ? tr('端侧已执行') : tr('执行次数') + ' ' + task.attempts}</small>
              <button type="button" className="op-link" onClick={() => go('executions', task.id)}>
                {tr('查看任务')}
              </button>
            </div>
            {!stopped.has(task.id) && typeof task.error === 'string' && (
              <p className="fork-task-error">{tr(task.error)}</p>
            )}
          </div>
        ))}
      </div>
    </section>
  )
}

function Outcome({ row, title, anchor }: { row: BranchTurn; title: string; anchor: number }) {
  const tr = useT()
  const from = row.resumedFrom
  const resume = !from
    ? ''
    : from < anchor
      ? tr('续接原轮') + ' ' + from
      : from === anchor
        ? tr('续接本轮')
        : tr('续接追问') + ' ' + (from - anchor)
  return (
    <article className="fork-outcome" aria-label={title}>
      <small>{title}</small>
      <b>{row.text}</b>
      {resume && (
        <span>
          {resume}
          {!row.jobs.length && ' · ' + tr('无新增操作')}
        </span>
      )}
      {row.clarification && <span>{tr('需澄清订单')}</span>}
      {row.intents.map((intent, i) => (
        <div key={i} className="fork-actions">
          <code>
            {intent.type} {intent.orderId}
          </code>
          {requestConditions(intent).map((condition) => (
            <small key={condition}>{tr(condition)}</small>
          ))}
          {intent.inquiryFor && <small>{tr(inquiryName(intent) || intent.type)}</small>}
          <InquiryStatus intent={intent} />
        </div>
      ))}
      {row.jobs.map((job, i) => (
        <div className="fork-actions" key={i}>
          <small>
            {tr(
              job.status === 'waiting_approval'
                ? '待审批，未模拟执行'
                : job.status === 'completed'
                  ? '模拟步骤'
                  : '沙盒任务',
            )}{' '}
            · {job.capabilityId}
          </small>
          {job.status !== 'waiting_approval' && <Status value={job.status} />}
        </div>
      ))}
      {row.reply && <p>{row.reply}</p>}
    </article>
  )
}
