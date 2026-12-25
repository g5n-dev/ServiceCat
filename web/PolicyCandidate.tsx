import { useEffect, useRef, useState } from 'react'
import { GitFork, FlaskConical, RotateCcw } from 'lucide-react'
import type { CandidatePlan, SessionBrief } from '../sessionBrief'
import type { Session } from '../shared'
import { SessionScope } from './SessionScope'
import { BriefFields, briefIssue, cleanBrief } from './BriefFields'
import { api, Status, type PageProps } from './ui'
import { useT } from './i18n'
import { useVisitState, visit } from './navigation'

const actionLabel: Record<CandidatePlan['action'], string> = {
  tool: '调用工具',
  model: '模型回答',
  reply: '直接回复',
  handoff: '转接人工',
  ask: '追问补充',
  blocked: '策略拦截',
  unknown: '未识别',
}
type Diff = { current: CandidatePlan[]; candidate: CandidatePlan[]; changed: boolean }
function Plans({ name, plans }: { name: string; plans: CandidatePlan[] }) {
  const tr = useT()
  return (
    <div className="sb-plans">
      <b>{tr(name)}</b>
      {!plans.length && <p>{tr('无可执行步骤')}</p>}
      {plans.map((p, i) => (
        <div className="sb-item" key={i}>
          <div>
            <code>{p.type}</code> <Status value={p.status} />
          </div>
          <p>
            {tr(actionLabel[p.action])} · {Math.round(p.confidence * 100)}% ·{' '}
            {tr(p.prefetch ? '允许预取' : '不预取')}
          </p>
          {p.orderId && (
            <p>
              {tr('订单号')} · {p.orderId}
            </p>
          )}
          {p.calls.map((call, n) => (
            <div key={n} className="sb-call">
              <code>{call.id}</code>
              <span data-review={call.approval}>
                {tr(call.approval ? '需审批' : '无需审批')}
                {call.waitMs > 0 && ' · ' + call.waitMs + ' ms'}
              </span>
            </div>
          ))}
          {p.reason && <small>{p.reason.split(' · ').map(tr).join(' · ')}</small>}
        </div>
      ))}
    </div>
  )
}

type Props = Pick<PageProps, 'state'> & { session: Session; onBranch: (id: string) => void }
export default function PolicyCandidate({ session, state, onBranch }: Props) {
  const tr = useT()
  const [draft, change] = useVisitState<SessionBrief>('brief.' + session.id, session.brief ?? {})
  const [text, edit] = useVisitState('brief.text.' + session.id, '')
  const [result, display] = useState<{ signature: string; diff: Diff }>()
  const [error, warn] = useState('')
  const [pending, lock] = useState<'compare' | 'fork'>()
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => request.current?.abort(), [])
  const last = session.messages.findLast((m) => m.role === 'user')
  const brief = cleanBrief(draft)
  const issue = briefIssue(brief)
  const signature = JSON.stringify([
    brief,
    text.trim(),
    session.updatedAt,
    last?.id,
    state.policyRevision,
    state.workspaceHistory?.[0]?.seq,
    state.workspaceHistory?.at(-1)?.seq,
  ])
  const enabled = state.agents.some((a) => a.id === session.agentId && a.enabled)
  const busy = !!pending
  const settled = !last || (!last.streaming && session.pendingReply?.turnId !== last.id)
  const input = useRef<HTMLTextAreaElement>(null)
  const results = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (result) results.current?.scrollIntoView({ block: 'start' })
  }, [result])
  async function run(kind: 'compare' | 'fork') {
    if (request.current || issue || !enabled) return
    const control = new AbortController()
    const origin = visit()?.key
    const signal = AbortSignal.any([control.signal, AbortSignal.timeout(12000)])
    request.current = control
    const base = '/sessions/' + encodeURIComponent(session.id)
    lock(kind)
    warn('')
    try {
      if (kind === 'compare') {
        display(undefined)
        const diff = await api<Diff>(base + '/candidates', { text: text.trim(), brief }, 'POST', signal)
        if (!control.signal.aborted) display({ signature, diff })
      } else {
        const next = last
          ? await api<Session>(base + '/fork', { messageId: last.id, brief }, 'POST', signal)
          : await api<Session>(
              '/sessions',
              {
                channel: 'chat',
                agentId: session.agentId,
                brief,
                simulation: { sandbox: { tools: {} }, delayMs: 0, fail: false },
              },
              'POST',
              signal,
            )
        if (!control.signal.aborted && origin === visit()?.key) onBranch(next.id)
      }
    } catch (e) {
      if (!control.signal.aborted) warn((e as Error).message)
    } finally {
      request.current = null
      if (!control.signal.aborted) lock(undefined)
    }
  }
  return (
    <section className="sb-candidate">
      <div className="sb-opening">
        <b>{tr('开场背景')}</b>
        {session.brief?.note && <p>{session.brief.note}</p>}
        {session.brief?.orderId && <code>{session.brief.orderId}</code>}
        {!session.brief?.note && !session.brief?.orderId && <small>{tr('未设置开场背景')}</small>}
      </div>
      <SessionScope
        session={session}
        state={state}
        brief={brief}
        busy={busy}
        fill={(text) => {
          edit(text)
          input.current?.focus()
        }}
      />
      <form
        onSubmit={(e) => {
          e.preventDefault()
          if (text.trim()) void run('compare')
        }}
      >
        <div className="between">
          <b>{tr('调整候选参数')}</b>
          <div className="sb-reset">
            <button
              type="button"
              className="subtle-link"
              disabled={busy}
              onClick={() => {
                change({})
                display(undefined)
                warn('')
              }}
            >
              {tr('清空')}
            </button>
            <button
              type="button"
              disabled={busy}
              className="subtle-link"
              onClick={() => {
                change(session.brief ?? {})
                display(undefined)
                warn('')
              }}
            >
              <RotateCcw size={13} />
              {tr('还原')}
            </button>
          </div>
        </div>
        <BriefFields
          value={draft}
          change={(v) => {
            change(v)
            warn('')
          }}
          rules={state.rules}
          disabled={busy}
        />
        <label className="field">
          {tr('模拟下一句')}
          <textarea
            ref={input}
            rows={2}
            disabled={busy}
            value={text}
            maxLength={12000}
            placeholder={tr('例如，查订单')}
            onChange={(e) => {
              edit(e.target.value)
              warn('')
            }}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault()
                e.currentTarget.form?.requestSubmit()
              }
            }}
          />
        </label>
        <button className="btn primary sm" disabled={busy || !text.trim() || !!issue || !enabled}>
          <FlaskConical size={14} />
          {tr(pending === 'compare' ? '试算中…' : '对比下一轮')}
        </button>
        <small>{tr('只计算路由，不发消息或调用业务接口。')}</small>
      </form>
      {(!enabled || issue || error) && (
        <p role="alert" className="danger">
          {tr(!enabled ? '请先启用该智能体' : issue || error)}
        </p>
      )}
      {result && (
        <div className="sb-result" role="status" ref={results}>
          {signature !== result.signature ? (
            <small>{tr('输入或会话已变化，请重新试算。')}</small>
          ) : (
            <>
              <b>{tr(result.diff.changed ? '执行计划有变化' : '执行计划一致')}</b>
              <Plans name="当前会话策略" plans={result.diff.current} />
              <Plans name="候选策略" plans={result.diff.candidate} />
            </>
          )}
        </div>
      )}
      <button
        className="btn sm"
        disabled={busy || !!issue || !enabled || !settled}
        onClick={() => run('fork')}
      >
        <GitFork size={14} />
        {tr(pending === 'fork' ? '正在创建…' : '用候选策略开启沙盒')}
      </button>
      <small>
        {tr(
          !settled
            ? '请等待本轮回复完成。'
            : last
              ? '从最后一轮继续，不改原会话。模拟输入不会自动发送。'
              : '创建独立文字沙盒，模拟输入不会自动发送。',
        )}
      </small>
    </section>
  )
}
