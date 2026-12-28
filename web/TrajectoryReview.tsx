import { ButtonGroup } from './ButtonGroup'
import { useLayoutEffect, useRef } from 'react'
import { ArrowUpRight, ChevronLeft, ChevronRight, Flag } from 'lucide-react'
import {
  isOriginalReply,
  trainingTurns,
  trajectoryIssues,
  type TrajectoryMark,
  type TrajectoryLabel,
  type TrajectoryIssue,
} from '../training'
import { useT } from './i18n'
import './trajectory-review.css'

type Verdict = TrajectoryMark['verdict']
type Outcome = NonNullable<TrajectoryLabel['outcome']>
export const verdictNames: Record<Verdict, string> = { pass: '通过', issue: '需改进', unsure: '无法判断' }
export const issueNames: Record<TrajectoryIssue, string> = {
  intent: '意图识别',
  context: '上下文理解',
  knowledge: '知识错误',
  tool: '工具调用',
  resolution: '问题处理',
  tone: '表达与语气',
  compliance: '合规风险',
  other: '其他',
}
export const outcomeNames: Record<Outcome, string> = {
  resolved: '已解决',
  partial: '部分解决',
  unresolved: '未解决',
  unknown: '结果未知',
}
const roles = { user: '客户', assistant: '智能体回复', operator: '坐席', system: '系统反馈' }

export type TrajectoryCursor = {
  index: number
  select: (index: number) => void
  source?: { ordinal: number; open: () => void }
}

export function TrajectoryReview({
  label,
  onChange,
  cursor: { index, select, source },
}: {
  label: TrajectoryLabel
  onChange: (label: TrajectoryLabel) => void
  cursor: TrajectoryCursor
}) {
  const tr = useT()
  const turns = trainingTurns(label.steps)
  const marks = label.marks || []
  const marked = new Map(marks.map((m) => [m.turn, m]))
  const pending = new Map<number, string>()
  for (const mark of marks) {
    if (mark.verdict !== 'issue') continue
    if (!mark.issue) pending.set(mark.turn, '待补分类')
    else if (mark.correction && isOriginalReply(turns[mark.turn - 1]?.replies || [], mark.correction))
      pending.set(mark.turn, '待修改')
  }
  const completed = marks.filter((m) => !pending.has(m.turn))
  const list = useRef<HTMLDivElement>(null)
  // Restore the selection in the inner list without moving the entire page.
  useLayoutEffect(() => {
    const box = list.current
    const item = box?.children[index]
    if (!box || !item) return
    const bounds = box.getBoundingClientRect()
    const row = item.getBoundingClientRect()
    if (row.top < bounds.top) box.scrollTop += row.top - bounds.top
    else if (row.bottom > bounds.bottom) box.scrollTop += row.bottom - bounds.bottom
  }, [index, turns.length])
  if (!turns.length) return null
  const { turn, prompt, replies } = turns[index]
  const mark = marked.get(turn)
  const hasReply = replies.some((r) => (r.role === 'operator' || r.role === 'assistant') && r.text.trim())
  const ready = !!prompt.trim() && hasReply
  function update(next?: TrajectoryMark) {
    const rest = marks.filter((m) => m.turn !== turn)
    if (next) rest.push(next)
    onChange({ ...label, marks: rest.length ? rest.sort((a, b) => a.turn - b.turn) : undefined })
  }
  function judge(verdict: Verdict) {
    if (mark?.verdict === verdict) return
    update({ turn, verdict, ...(mark?.key && { key: true }), ...(mark?.note && { note: mark.note }) })
  }
  return (
    <>
      <div className="tr-review">
        <div className="tf-bar">
          <b>{tr('逐轮复核（选填）')}</b>
          <small aria-live="polite">
            {tr('已复核')} {completed.length} / {turns.length} · {tr('问题轮次')}{' '}
            {completed.filter((m) => m.verdict === 'issue').length}
          </small>
        </div>
        <small>{tr('片段内轮次从 1 开始。未标注的轮次不会自动判为通过。')}</small>
        <div className="tr-layout">
          <div className="tr-list" ref={list} role="group" aria-label={tr('复核轮次')}>
            {turns.map(({ turn: n, prompt: text }, i) => {
              const decision = marked.get(n)
              const status = pending.get(n) || (decision ? verdictNames[decision.verdict] : '未复核')
              return (
                <button
                  key={n}
                  type="button"
                  aria-pressed={index === i}
                  data-incomplete={pending.has(n) || undefined}
                  onClick={() => select(i)}
                >
                  <span>
                    {tr('轮次')} {n}
                    {decision?.key && (
                      <Flag size={13} aria-hidden="true">
                        <title>{tr('关键轮')}</title>
                      </Flag>
                    )}
                  </span>
                  <small data-verdict={decision?.verdict}>{tr(status)}</small>
                  <span className="ellipsis">{text.trim() || tr('未填原话')}</span>
                </button>
              )
            })}
          </div>
          <section className="tr-current">
            <div className="tf-bar">
              <b>{source ? tr('片段第 {n} 轮').replace('{n}', String(turn)) : tr('轮次') + ' ' + turn}</b>
              <div className="tf-tools">
                <button type="button" className="btn sm" disabled={!index} onClick={() => select(index - 1)}>
                  <ChevronLeft size={14} />
                  {tr('上一轮')}
                </button>
                <button
                  type="button"
                  className="btn sm"
                  disabled={index === turns.length - 1}
                  onClick={() => select(index + 1)}
                >
                  {tr('下一轮')}
                  <ChevronRight size={14} />
                </button>
              </div>
            </div>
            <div key={turn} className="tr-transcript">
              <header className="tf-bar">
                <small>{tr('客户原话')}</small>
                {source && (
                  <button type="button" className="tm-related" onClick={source.open}>
                    {tr('原会话第 {n} 轮').replace('{n}', String(source.ordinal))}
                    <ArrowUpRight size={13} />
                  </button>
                )}
              </header>
              <p className="tf-read">{prompt || tr('未填原话')}</p>
              {replies.map((reply, i) => (
                <div key={i}>
                  <small>{tr(roles[reply.role])}</small>
                  <p className="tf-read">{reply.text || tr('未填内容')}</p>
                </div>
              ))}
              {!hasReply && <small className="tr-missing">{tr('本轮缺少回复，暂不能复核。')}</small>}
            </div>
            <ButtonGroup className="tr-options" aria-label={tr('本轮判断')}>
              {(Object.keys(verdictNames) as Verdict[]).map((v) => (
                <button
                  type="button"
                  className="btn sm tf-option"
                  key={v}
                  disabled={!ready}
                  aria-pressed={mark?.verdict === v}
                  onClick={() => judge(v)}
                >
                  {tr(verdictNames[v])}
                </button>
              ))}
            </ButtonGroup>
            {mark && (
              <>
                <div className="tf-bar">
                  <label className="tr-key">
                    <input
                      type="checkbox"
                      checked={!!mark.key}
                      onChange={(e) => update({ ...mark, key: e.target.checked || undefined })}
                    />
                    {tr('关键轮')}
                  </label>
                  <button className="btn sm" type="button" onClick={() => update()}>
                    {tr('清除本轮')}
                  </button>
                </div>
                {mark.verdict === 'issue' && (
                  <>
                    <label className="tr-field">
                      {tr('问题类别')}
                      <select
                        required
                        aria-label={tr('问题类别')}
                        value={mark.issue || ''}
                        aria-invalid={!mark.issue}
                        onChange={(e) =>
                          update({
                            ...mark,
                            issue: (e.target.value || undefined) as TrajectoryIssue | undefined,
                          })
                        }
                      >
                        <option value="">{tr('请选择类别（必填）')}</option>
                        {trajectoryIssues.map((v) => (
                          <option value={v} key={v}>
                            {tr(issueNames[v])}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="tr-field">
                      {tr('建议回复')}
                      <textarea
                        rows={2}
                        aria-label={tr('建议回复')}
                        maxLength={12000}
                        placeholder={tr('选填')}
                        aria-invalid={pending.get(turn) === '待修改'}
                        value={mark.correction || ''}
                        onChange={(e) =>
                          update({ ...mark, correction: e.target.value.trim() ? e.target.value : undefined })
                        }
                      />
                    </label>
                    {pending.get(turn) === '待修改' && (
                      <small className="tf-error">{tr('建议回复需要与原回复不同')}</small>
                    )}
                  </>
                )}
                <label className="tr-field">
                  {tr('单轮备注')}
                  <textarea
                    rows={2}
                    aria-label={tr('单轮备注')}
                    maxLength={500}
                    placeholder={tr('选填')}
                    value={mark.note || ''}
                    onChange={(e) =>
                      update({ ...mark, note: e.target.value.trim() ? e.target.value : undefined })
                    }
                  />
                </label>
              </>
            )}
          </section>
        </div>
      </div>
      <div className="tr-review">
        <b>{tr('整段对话结果（选填）')}</b>
        <ButtonGroup className="tr-options" aria-label={tr('整段对话结果（选填）')}>
          {(Object.keys(outcomeNames) as Outcome[]).map((v) => (
            <button
              type="button"
              key={v}
              className="btn sm tf-option"
              aria-pressed={label.outcome === v}
              onClick={() => onChange({ ...label, outcome: label.outcome === v ? undefined : v })}
            >
              {tr(outcomeNames[v])}
            </button>
          ))}
        </ButtonGroup>
      </div>
    </>
  )
}
