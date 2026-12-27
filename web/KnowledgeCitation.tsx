import { useLayoutEffect, useMemo, useRef } from 'react'
import { ArrowUpRight } from 'lucide-react'
import type { Message, Session, State } from '../shared'
import { lookupHistory, type LookupRecord } from './lookupHistory'
import { useT } from './i18n'
import { currentDraft, navigateHash, seedVisitState } from './navigation'
import './knowledge-citation.css'

type Props = { session: Session; reply: Message; lookup?: LookupRecord; quality?: boolean }
const version = /^[a-f0-9]{32}$/

// Titles and slugs can be reused. Only attach the revision when one
// recorded lookup in the verified turn accounts for the delivered passage.
export function recordedLookup({ reply, lookup }: Props) {
  const source = reply.source
  const job = lookup?.task
  const context = lookup?.context
  if (
    !job ||
    job.status !== 'completed' ||
    lookup?.unverified ||
    (reply.role !== 'assistant' && reply.role !== 'system') ||
    reply.streaming ||
    reply.interrupted
  )
    return
  const result = job.result as
    | {
        source?: Message['source']
        message?: unknown
        documentRevision?: unknown
        documentEntityId?: unknown
        documentId?: unknown
      }
    | undefined
  if (typeof result?.message !== 'string' || !result.message.trim() || !reply.text.includes(result.message))
    return
  // A genuine miss can explain the lookup but has no citable document.
  if (!source) {
    if (context && !result.source && reply.text === result.message)
      return { context, revision: undefined, message: undefined }
    return
  }
  if (
    result.source?.title !== source.title ||
    result.source.scope !== source.scope ||
    typeof result.documentId !== 'string' ||
    !result.documentId.trim() ||
    typeof result.documentEntityId !== 'string' ||
    !version.test(result.documentEntityId) ||
    typeof result.documentRevision !== 'string' ||
    !version.test(result.documentRevision)
  )
    return
  return { revision: result.documentRevision, message: result.message, context }
}

// A copied question is still tied to the verified turn until the operator
// edits it. Recheck that link on history restoration and live state changes.
export type SearchOrigin = {
  sessionId: string
  turnId: string
  replyId: string
  taskId: string
  revision?: string
}

export function useValidSearchOrigin(
  state: State,
  origin: SearchOrigin | 'invalid' | undefined,
  query: string,
) {
  return useMemo(() => {
    if (!origin || origin === 'invalid') return true
    const sessions = state.sessions.filter((s) => s.id === origin.sessionId)
    if (sessions.length !== 1) return false
    const [session] = sessions
    const replies = session.messages.filter((m) => m.id === origin.replyId)
    if (replies.length !== 1 || replies[0].turnId !== origin.turnId) return false
    const [reply] = replies
    const lookup = lookupHistory(session, state.tasks).get(origin.turnId)
    const hit = recordedLookup({ session, reply, lookup })
    return (
      lookup?.task?.id === origin.taskId && hit?.context?.query === query && hit?.revision === origin.revision
    )
  }, [origin, query, state.sessions, state.tasks])
}

const returnKey = 'knowledge.lookup-return'
function CheckLookup({ id, query, origin }: { id: string; query: string; origin: SearchOrigin }) {
  const tr = useT()
  const ref = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    if (currentDraft<string>(returnKey) !== id) return
    const frame = requestAnimationFrame(() => {
      const button = ref.current
      const details = button?.closest('details')
      if (!button || !details || currentDraft<string>(returnKey) !== id) return
      seedVisitState(returnKey, undefined)
      details.open = true
      button.focus({ preventScroll: true })
      details.scrollIntoView({ block: 'nearest' })
    })
    return () => cancelAnimationFrame(frame)
  }, [id])
  return (
    <button
      ref={ref}
      type="button"
      className="btn sm"
      onClick={() => {
        seedVisitState(returnKey, id)
        navigateHash('knowledge?tab=search', false, true)
        seedVisitState('knowledge.test', query)
        seedVisitState('knowledge.search-origin', origin)
      }}
    >
      {tr('带入检索测试')}
      <ArrowUpRight size={13} />
    </button>
  )
}

export function KnowledgeCitation(props: Props) {
  const tr = useT()
  const source = props.reply.source
  const label =
    source &&
    tr(props.quality ? '知识来源' : source.scope === 'tenant' ? '租户知识' : '平台知识') +
      ' · ' +
      source.title
  const hit = recordedLookup(props)
  if (!hit) {
    const task = props.lookup?.task
    const isReceipt =
      task?.status === 'completed' &&
      (task.result as { message?: unknown } | undefined)?.message === props.reply.text
    const broken =
      props.lookup?.unverified &&
      (source || isReceipt) &&
      (props.reply.role === 'system' || props.reply.role === 'assistant') &&
      !props.reply.streaming &&
      !props.reply.interrupted
    return (
      <>
        {label && <small className="knowledge-source">{label}</small>}
        {broken && (
          <small className="lookup-unverified" role="status">
            {tr('本轮检索依据无法核对，请核实原始提问和查询记录。')}
          </small>
        )}
      </>
    )
  }
  return (
    <details
      className={'recorded-citation ' + (source ? 'knowledge-source' : 'lookup-context')}
      key={hit.revision ?? props.reply.id}
      onToggle={(event) => {
        const panel = event.currentTarget
        if (hit.context && panel.open) panel.scrollIntoView({ block: 'nearest' })
      }}
    >
      <summary>
        {hit.revision ? (
          <>
            {label} · {tr('文档版本')} <code>{hit.revision.slice(0, 8)}</code>
          </>
        ) : (
          tr('查看实际检索问题')
        )}
      </summary>
      <dl>
        {hit.revision && (
          <>
            <dt>{tr('实际引用版本')}</dt>
            <dd>
              <code>{hit.revision}</code>
            </dd>
          </>
        )}
        {hit.context && (
          <>
            <dt>{tr('客户原话')}</dt>
            <dd>{hit.context.original}</dd>
            <dt>{tr('实际检索问题')}</dt>
            <dd>{hit.context.query}</dd>
          </>
        )}
        {hit.message && (
          <>
            <dt>{tr('知识查询结果')}</dt>
            <dd>{hit.message}</dd>
          </>
        )}
      </dl>
      {hit.context && props.reply.turnId && props.lookup?.task && (
        <CheckLookup
          id={props.session.id + '/' + props.reply.id}
          query={hit.context.query}
          origin={{
            sessionId: props.session.id,
            turnId: props.reply.turnId,
            replyId: props.reply.id,
            taskId: props.lookup.task.id,
            revision: hit.revision,
          }}
        />
      )}
    </details>
  )
}
