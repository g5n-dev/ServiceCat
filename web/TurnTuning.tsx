import { ArrowUpRight, ChevronDown, Workflow } from 'lucide-react'
import type { Turn } from '../turns'
import { useT } from './i18n'
import { seedVisitState, useVisitState } from './navigation'
import { followUp } from './turnFollowUp'
import { statuses, type PageProps } from './ui'
import './turn-tuning.css'

type Props = Pick<PageProps, 'go'> & { turn: Turn; timeline: () => void }

export function TurnTuning({ turn, go, timeline }: Props) {
  const tr = useT()
  const [open, expand] = useVisitState('turn.tuning', false)
  const { input, session, issue } = turn
  const { entry, job, tasks, searched, cited, receipts, audio, needs, eligible } = followUp(turn)
  // A fee follow-up must use KnowledgeCitation's verified, revocable origin.
  const follow = turn.intents.some((i) => i.feeFollowUp || i.feeFollowUpText)
  const query = input.text.trim()
  const replies = turn.responses.filter(
    (m) => m.turnId === input.id && m.role === 'assistant' && !m.interrupted && !m.streaming && m.text.trim(),
  )
  // An ambiguous answer must not become a proposed answer for a different request.
  const answer = replies.length === 1 && replies[0].text.length <= 2000 ? replies[0].text : ''
  const attention = needs.slice(0, 5).filter(Boolean).length
  function verify() {
    go('knowledge', undefined, 'search')
    seedVisitState('knowledge.test', query)
    seedVisitState('knowledge.answer', answer)
    seedVisitState('knowledge.returnTurn', input.id)
  }
  function link(label: string, action: () => void) {
    return (
      <button className="tm-related" data-anchor={'tuning-' + label} onClick={action}>
        {tr(label)} <ArrowUpRight size={13} aria-hidden />
      </button>
    )
  }
  const original = receipts.filter((r) => !r.manual)
  const clips = turn.events.some((e) => e.type === 'sim.delivery' && e.data.turnId === input.id)
  const voice =
    audio ??
    (original.length
      ? original.every((r) => r.phase === 'ended')
        ? '浏览器报告播完'
        : '播放结束未确认'
      : clips
        ? '收到片段播放回执'
        : '暂无自动播放回执')
  const review = issue
    ? issue.passed === true
      ? '路由复测通过'
      : issue.passed === false
        ? '复测失败'
        : '案例待复测'
    : turn.review
      ? '复核通过'
      : '未复核'
  return (
    <details className="turn-tuning" open={open} onToggle={(e) => expand(e.currentTarget.open)}>
      <summary>
        <Workflow size={16} aria-hidden />
        <strong>{tr('本轮调优')}</strong>
        <small>
          {!eligible
            ? tr('不计入跟进统计')
            : attention
              ? tr('待核对 {n} 项').replace('{n}', String(attention))
              : tr(review)}
        </small>
        <ChevronDown size={15} aria-hidden />
      </summary>
      {open && (
        <ol>
          <li data-attention={needs[0]}>
            <b>{tr('输入与策略')}</b>
            <span>{tr(entry ?? (eligible ? '未见输入异常' : '不计入跟进统计'))}</span>
            {eligible && link('对比路由策略', () => go('quality', undefined, 'policy'))}
          </li>
          <li data-attention={needs[1]}>
            <b>{tr('任务与回执')}</b>
            <span>
              {job ? tr(statuses[job.status] || job.status) : tr('没有关联任务')}
              {tasks > 0 && ' · ' + tr('{n} 项待跟进').replace('{n}', String(tasks))}
            </span>
            {job && link('核对任务', () => go('executions', job.id))}
            {job?.status === 'uncertain' && <p>{tr('先核实外部结果，避免重复办理。')}</p>}
          </li>
          <li data-attention={needs[2]}>
            <b>{tr('知识与答复')}</b>
            <span>{tr(cited ? '答复带有引用' : searched ? '知识未见引用' : '无已完成的知识查询')}</span>
            {follow && <p>{tr('请在答复的知识来源中核对实际检索问题。')}</p>}
            {eligible &&
              !follow &&
              query &&
              query.length <= 500 &&
              link(answer ? '带原问和答复核验' : '带原问核验', verify)}
          </li>
          <li data-attention={needs[3]}>
            <b>{tr('语音交付')}</b>
            <span>{tr(voice)}</span>
            {!!turn.events.length && link('展开完整时间线', timeline)}
            {receipts.map(({ manual, label, event }) => (
              <button
                key={event.id}
                className="tm-related tuning-receipt"
                data-anchor={'receipt-' + event.id}
                onClick={() => go('trace', event.id)}
              >
                {tr(manual ? '手动重听' : '自动播报')} · {tr(label)} <ArrowUpRight size={12} aria-hidden />
              </button>
            ))}
          </li>
          <li data-attention={needs[4]}>
            <b>{tr('复核与复测')}</b>
            <span>{tr(review)}</span>
            {issue
              ? link('查看案例', () => go('quality', issue.id, 'cases'))
              : eligible &&
                !turn.review &&
                query &&
                link('以本轮建案例', () => go('quality', 'm:' + session.id + ':' + input.id, 'cases'))}
            {issue?.passed && <p>{tr('路由复测只核对意图，业务结果和语音交付需另行核实。')}</p>}
          </li>
        </ol>
      )}
    </details>
  )
}
