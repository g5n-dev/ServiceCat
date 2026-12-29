import { StreamingText } from './streamingTokens'
import { DialogueText } from './DialogueText'
import { lazy, Suspense, useState } from 'react'
import { settled } from '../turnSignals'
import type { Intent } from '../shared'
import { GitFork } from 'lucide-react'
import { TurnBranches } from './TurnBranches'
import { TurnProbe } from './TurnProbe'
import { FeeClarification, useFeeLinks } from './FeeClarification'
import { useLookupHistory } from './lookupHistory'
import { KnowledgeCitation } from './KnowledgeCitation'
import { receiptTitles } from './OrderFlowOutcome'
import { BranchReplay } from './BranchReplay'
import { combinedTurnIntents, continuationIntents } from '../conversation'
import { Regression } from './Regression'
import { useLayoutEffect } from 'react'
import {
  ArrowUpRight,
  Clock3,
  FileText,
  MessageSquareText,
  SlidersHorizontal,
  SquarePen,
  Tags,
} from 'lucide-react'
import { turnKey } from '../ruleCases'
import { interruptedTurn, type Turn } from '../turns'
import { InterruptedReply } from './InterruptedReply'
import { caseCauses, caseStatuses } from '../badcases'
import { turnTimings, duration, messageText, ordered } from './turnView'
import { useT } from './i18n'
import { Avatar, format, stamp, navigateHash, type PageProps } from './ui'
import { seedVisitState } from './navigation'

const ForkTurn = lazy(() => import('./ForkTurn'))
type Props = Pick<PageProps, 'go' | 'state'> & {
  turn: Turn
  mark: () => void
  editing: boolean
  retest: () => void
  busy: boolean
}
export function TurnDialogue({ turn: t, go, state, mark, editing, retest, busy }: Props) {
  const tr = useT()
  const [fork, showFork] = useState(false)
  const lookup = useLookupHistory(t.session, state.tasks).get(t.input.id)
  const feeLinks = useFeeLinks(t.session, state.tasks)
  // Restoring a visit can reopen a child dialog. Let the parent finish
  // showModal first so it cannot cover a restored editor in the top layer.
  const [mounted, setMounted] = useState(false)
  useLayoutEffect(() => setMounted(true), [])
  const received = t.events.find((e) => e.type === 'message.received' || e.type === 'message.user')
  const metrics = turnTimings(t)
  const interrupted = interruptedTurn(t)
  const versions = [
    ['提示词版本', received?.data.promptVersion ?? t.input.caseInfo?.promptVersion],
    ['策略版本', received?.data.policyVersion ?? t.input.caseInfo?.policyVersion],
  ] as const
  const agent = state.agents.find((a) => a.id === t.session.agentId)
  const issue = t.issue
  const historyIntents = t.input.caseInfo?.continuedFrom
    ? combinedTurnIntents(ordered(t), continuationIntents(t.input.caseInfo, t.session.intents))
    : ordered(t)
  const fingerprint = (items: Intent[]) => items.map((i) => i.type).join(' → ')
  function tune() {
    const scene = t.intents.some((i) => i.status === 'blocked')
      ? 'blocked'
      : t.input.caseInfo?.feeClarification ||
          t.input.caseInfo?.feeWithoutOrder ||
          t.intents.some((i) => i.status === 'missing')
        ? 'missing'
        : t.jobs.some((j) => j.status === 'waiting_approval')
          ? 'approval'
          : t.events.some((e) => e.type.endsWith('.failed'))
            ? 'failure'
            : t.intents.some((i) => i.type === 'unknown')
              ? 'fallback'
              : 'greeting'
    go('quality', t.session.agentId, 'scripts')
    seedVisitState('prompts.scene', scene)
    seedVisitState('prompts.test', t.input.text.slice(0, 4000))
    if (
      t.input.text &&
      scene === 'greeting' &&
      state.models.some((m) => m.kind === 'chat' && (agent?.modelId ? m.id === agent.modelId : m.active))
    )
      seedVisitState('prompts.model', true)
  }
  return (
    <>
      <div className="td-heading">
        <h3>
          <MessageSquareText size={16} />
          {tr('本轮对话')}
        </h3>
        <div className="row">
          <button
            className="tm-related"
            data-anchor="compare"
            onClick={() => go('sessions', t.session.id, 'compare')}
          >
            {tr('对比会话')}
            <ArrowUpRight size={13} />
          </button>
          <button
            className="tm-related"
            data-anchor="source"
            onClick={() =>
              navigateHash(
                'sessions/' + encodeURIComponent(t.session.id) + '?message=' + encodeURIComponent(t.input.id),
              )
            }
          >
            {tr('定位原话')}
            <ArrowUpRight size={13} />
          </button>
        </div>
      </div>
      <TurnBranches key={t.input.id} state={state} turn={t} go={go} />
      <div className="td-messages">
        <div className="td-sender" style={{ flexWrap: 'wrap' }}>
          <Avatar s={t.session} size={23} />
          <b>{t.session.name}</b>
          <InterruptedReply message={t.input} />
          <time>{stamp(t.input.createdAt, true)}</time>
        </div>
        <div className="tm-copy">
          <DialogueText message={t.input} fallback={messageText(t.input)} />
        </div>
        {(t.input.caseInfo?.feeClarification || t.input.caseInfo?.feeWithoutOrder) && (
          <FeeClarification
            input={t.input}
            session={t.session}
            link={feeLinks.get(t.input.id)}
            state={state}
            open={(id) => go('executions', id)}
          />
        )}
        {t.responses.map((m) => (
          <div className="tm-answer" key={m.id}>
            <div className="td-sender" style={{ flexWrap: 'wrap' }}>
              {m.role === 'assistant' ? <Avatar size={23} /> : <FileText size={16} />}
              <b>
                {m.role === 'system'
                  ? tr(m.outcome ? receiptTitles[m.outcome] : '执行反馈')
                  : m.role === 'operator'
                    ? tr('人工回复')
                    : agent?.name || tr('智能体')}
              </b>
              <InterruptedReply message={m} />
              <time>{stamp(m.createdAt, true)}</time>
            </div>
            <div className="td-bubble">
              {m.streaming && !m.interrupted ? (
                <StreamingText message={m} fallback={tr('生成中')} />
              ) : (
                <DialogueText message={m} fallback={messageText(m) || tr('生成中')} />
              )}
              {(m.source || lookup?.follow) && (
                <KnowledgeCitation
                  reply={m}
                  session={t.session}
                  lookup={m.turnId === t.input.id ? lookup : undefined}
                  quality
                />
              )}
            </div>
          </div>
        ))}
        {!t.responses.length && !t.input.caseInfo?.playbackPause && (
          <small className="td-quiet">
            {tr(
              interrupted
                ? '已在回复生成前打断，原话已保留。'
                : t.session.pendingReply?.turnId === t.input.id
                  ? '生成中'
                  : t.input.caseInfo?.backchannel ||
                      t.events.some((e) => e.type === 'interaction.backchannel')
                    ? '短回应'
                    : '暂无回复',
            )}
          </small>
        )}
      </div>
      {!editing && !t.input.inherited && (
        <div className="td-tools">
          {agent?.enabled && settled(t) && (
            <button className="btn sm" aria-expanded={fork} onClick={() => showFork(!fork)}>
              <GitFork size={14} />
              {tr('分支调试')}
            </button>
          )}
          {t.input.text.trim() && (
            <button
              className="btn sm"
              data-anchor="training"
              disabled={busy || t.input.streaming || t.session.pendingReply?.turnId === t.input.id}
              onClick={() => {
                go('quality', undefined, 'training')
                seedVisitState('training.source', { sessionId: t.session.id, messageId: t.input.id })
              }}
            >
              <SquarePen size={13} />
              {tr('训练标注')}
            </button>
          )}
          {!t.session.demo && !t.session.sandbox && !t.session.simulation && !t.input.streaming && (
            <button
              className="btn sm"
              onClick={() => {
                go('quality', undefined, 'metrics')
                seedVisitState('case.scope', { kind: 'ontology', key: '', focus: turnKey(t) })
              }}
            >
              <Tags size={13} />
              {tr('本体标签')}
            </button>
          )}
          {mounted &&
            t.input.text.trim() &&
            !busy &&
            !t.input.streaming &&
            t.session.pendingReply?.turnId !== t.input.id &&
            !t.responses.some((m) => m.streaming) && (
              <>
                {agent?.enabled &&
                  !t.input.phoneControl &&
                  !t.input.caseInfo?.playbackPause &&
                  !t.input.caseInfo?.backchannel && (
                    <BranchReplay key={'branch.' + t.input.id} turn={t} state={state} go={go} />
                  )}
                <Regression
                  key={t.input.id}
                  state={state}
                  go={go}
                  groups={[
                    {
                      source: { kind: 'turn', sessionId: t.session.id },
                      agent: t.session.agentId,
                      title: t.session.name + ' · ' + tr('轮次') + ' ' + t.ordinal,
                      samples: [
                        {
                          id: t.input.id,
                          sources: ['studio'],
                          data: {
                            userText: t.input.text,
                            intent: fingerprint(historyIntents),
                            expectedIntent: issue?.expected,
                          },
                        },
                      ],
                    },
                  ]}
                />
              </>
            )}
          {agent && (
            <button className="btn sm" data-anchor="tune" onClick={tune}>
              <SlidersHorizontal size={13} />
              {tr('调优话术')}
            </button>
          )}
          {!issue && (
            <button className="btn sm" data-anchor="new-case" onClick={mark} title={tr('打开完整收录表单')}>
              <SquarePen size={13} />
              {tr('收录 Badcase')}
              <ArrowUpRight size={12} />
            </button>
          )}
        </div>
      )}
      {!editing && fork && (
        <Suspense fallback={<small>{tr('正在加载')}</small>}>
          <ForkTurn turn={t} state={state} go={go} />
        </Suspense>
      )}
      {!editing && !t.input.inherited && <TurnProbe turn={t} state={state} />}
      {issue && !t.input.inherited && (
        <section className="td-case">
          <div className="td-heading">
            <h3>{tr(caseCauses[issue.cause])}</h3>
            <small>
              {tr(caseStatuses[issue.status])}
              {issue.owner ? ' · ' + issue.owner : ''}
            </small>
          </div>
          {issue.outcome && <p>{issue.outcome}</p>}
          <small>
            {tr('预期意图')} · {issue.expected || tr('待标注')}
          </small>
          {issue.at && (
            <small>
              {tr(issue.passed ? '复测通过' : '复测失败')} · {issue.actual} · {format(issue.at)}
            </small>
          )}
          {issue.expected ? (
            <button className="tm-related" onClick={retest} disabled={busy}>
              {tr('复测路由')}
            </button>
          ) : (
            <button className="tm-related" onClick={mark} disabled={busy}>
              {tr('标注预期意图')}
              <ArrowUpRight size={13} />
            </button>
          )}
        </section>
      )}
      <section className="td-context">
        {metrics.some(([, v]) => typeof v === 'number') && (
          <div className="td-timing">
            <Clock3 size={14} />
            {metrics.map(([key, v]) =>
              typeof v === 'number' ? (
                <span key={key}>
                  {tr(key)} <b>{duration(v)}</b>
                </span>
              ) : null,
            )}
          </div>
        )}
        <div className="td-versions">
          {versions.map(([key, v]) =>
            typeof v === 'string' ? (
              <button
                key={key}
                className="tm-related"
                onClick={() => {
                  go('quality', undefined, 'metrics')
                  seedVisitState('case.scope', { kind: key === '策略版本' ? 'policy' : 'prompt', key: v })
                }}
              >
                {tr(key)} <code>{v}</code> <ArrowUpRight size={12} />
              </button>
            ) : null,
          )}
        </div>
      </section>
    </>
  )
}
