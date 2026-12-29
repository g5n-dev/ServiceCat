import {
  createContext,
  useContext,
  useMemo,
  useState,
  type ComponentPropsWithRef,
  type ReactNode,
} from 'react'
import { ArrowUpRight, Orbit } from 'lucide-react'
import type { Message } from '../shared'
import type { Intent } from '../routing'
import {
  entitySpans,
  mentionRange,
  primaryOrderField,
  type mentionIndex,
  slotLabel,
  type Span,
} from './dialogueEntities'
import { ontologyLabels } from './ontologyLabels'
import { Modal } from './ui'
import { useT } from './i18n'
import { navigateHash, seedVisitState } from './navigation'
import './dialogue-text.css'

// Replay supplies its own actor so a live selection cannot leak into a past step.
export const ParallelIntent = createContext<string | undefined>(undefined)
export const Annotations = createContext<{
  enabled: boolean
  index: ReturnType<typeof mentionIndex>
  byTurn: Map<string, Intent[]>
  names: Map<string, string>
  fresh: Set<string>
} | null>(null)
// Within an open replay the parent supplies a local seek instead of
// opening a second player. Inferred mentions have no actor to seek.
export const SlotReplay = createContext<
  ((intent: Intent, field: string) => (() => void) | undefined) | undefined
>(undefined)

function EntityDetails({
  span,
  value,
  temporary,
  close,
}: {
  span: Span
  value: string
  temporary?: boolean
  close: () => void
}) {
  const tr = useT()
  const context = useContext(Annotations)
  const replay = useContext(SlotReplay)
  return (
    <Modal className="signal-dialog" title={tr('实体详情')} onClose={close} width={440}>
      <div className="dt-details">
        <strong>{value}</strong>
        {span.fields.map(({ name, intent }) => {
          const inspect = replay?.(intent, name)
          return (
            <div className="dt-field" key={intent.id + '/' + name}>
              <span>{tr(slotLabel(name))}</span>
              <b>{(intent.ruleId && context?.names.get(intent.ruleId)) || tr(intent.type)}</b>
              <code>{intent.type}</code>
              {inspect && (
                <button
                  type="button"
                  className="dt-inspect"
                  onClick={() => {
                    close()
                    inspect()
                  }}
                >
                  {tr('回放此槽位')} <ArrowUpRight size={13} aria-hidden />
                </button>
              )}
            </div>
          )
        })}
        {!!span.mentions.length && (
          <>
            <p>
              {tr(
                span.mentions.length > 1
                  ? '该词对应多个知识实体，请核对含义。'
                  : '原文提及此词，是否引用知识请以本轮记录为准。',
              )}
            </p>
            {span.mentions.map((n) => (
              <button
                type="button"
                className="dt-link"
                key={n.id}
                onClick={() => {
                  close()
                  navigateHash('knowledge?tab=ontology')
                  seedVisitState('kb.star.history', [n.id])
                }}
              >
                <Orbit size={16} aria-hidden />
                <span>
                  {n.name}
                  <small>{tr(ontologyLabels[n.type])}</small>
                </span>
                {tr('查看星图')} <ArrowUpRight size={14} aria-hidden />
              </button>
            ))}
          </>
        )}
        {!span.fields.length && !span.mentions.length && (
          <p>
            {tr(temporary ? '临时输入里的编号，请核对终稿。' : '原文中的编号，未关联到本轮已识别的槽位。')}
          </p>
        )}
      </div>
    </Modal>
  )
}

// During a multi-intent turn only its own text and task links subscribe to
// changes of selection. Pass the original DOM ref through for history jumps.
export function LinkedMessage({
  message,
  children,
  ...props
}: { message: Message } & ComponentPropsWithRef<'div'>) {
  const owner = message.role === 'user' ? message.id : message.turnId
  const active = useContext(ParallelIntent)
  const entries = useContext(Annotations)
  const selected =
    active && (!owner || entries?.byTurn.get(owner)?.some((i) => i.id === active)) ? active : undefined
  return (
    <div {...props}>
      <ParallelIntent.Provider value={selected}>{children}</ParallelIntent.Provider>
    </div>
  )
}

// Render original substrings, including punctuation and case. No markup is
// added to stored messages, copied text, speech synthesis or model input.
export function DialogueText(props: { message: Message; fallback?: string } | { temporary: string }) {
  const tr = useT()
  const context = useContext(Annotations)
  const active = useContext(ParallelIntent)
  const [selected, select] = useState<{ id: string; start: number; value: string }>()
  // A staff draft can mention a real code, but is never bound to the
  // submitted message's fields, even if the two strings happen to match.
  const message = 'message' in props ? props.message : undefined
  const id = message?.id ?? ''
  const text = 'temporary' in props ? props.temporary : props.message.text
  const fallback = 'message' in props ? props.fallback : ''
  const owner = message?.role === 'user' ? id : message?.turnId
  const intents = owner ? context?.byTurn.get(owner) : undefined
  const spans = useMemo(
    () => (text && context?.enabled ? entitySpans(text, intents, context.index) : []),
    [text, intents, context?.index, context?.enabled],
  )
  const clue =
    message && context?.enabled && active && intents?.some((i) => i.id === active)
      ? mentionRange(message, active)
      : undefined
  if (!spans.length && !clue) return text || fallback
  const parts: ReactNode[] = []
  function plain(start: number, stop: number) {
    if (!clue || clue[0] >= stop || clue[1] <= start) return text.slice(start, stop)
    const a = Math.max(clue[0], start),
      b = Math.min(clue[1], stop)
    return (
      <span key={'word/' + start}>
        {text.slice(start, a)}
        <mark className="dt-source" data-related>
          {text.slice(a, b)}
        </mark>
        {text.slice(b, stop)}
      </span>
    )
  }
  let end = 0
  let detail: Span | undefined
  for (const span of spans) {
    const { start, fields, mentions, code } = span
    const value = text.slice(start, span.end)
    parts.push(plain(end, start))
    const cited = !!clue && start < clue[1] && span.end > clue[0]
    const related =
      cited ||
      (!!active &&
        fields.some(
          ({ intent, name }) =>
            intent.id === active && !(name === 'address' && primaryOrderField(intent) === 'orderId'),
        ))
    const label = fields.length
      ? slotLabel(fields[0].name)
      : mentions.length
        ? ontologyLabels[mentions[0].type]
        : '编号'
    if (selected?.id === id && selected.start === start && selected.value === value) detail = span
    parts.push(
      <button
        type="button"
        className="dt-entity"
        key={start}
        data-kind={
          fields.length ? 'slot' : code ? 'code' : mentions[0]?.type === 'keyword' ? 'term' : 'entity'
        }
        data-related={related || undefined}
        data-clue={cited || undefined}
        aria-description={related ? tr('当前意图') : undefined}
        data-arrival={context?.fresh.has(id) || undefined}
        data-slot-ref={
          message?.role === 'user' && fields.length
            ? fields.map(({ intent, name }) => intent.id + ':' + name).join(' ')
            : undefined
        }
        aria-haspopup="dialog"
        aria-label={tr('实体详情') + ' · ' + tr(label) + ' · ' + value}
        title={tr(label) + ' · ' + tr('实体详情')}
        onClick={() => select({ id, start, value })}
      >
        {value}
      </button>,
    )
    end = span.end
  }
  parts.push(plain(end, text.length))
  return (
    <>
      {parts}
      {selected && detail && (
        <EntityDetails
          span={detail}
          temporary={!message}
          value={selected.value}
          close={() => select(undefined)}
        />
      )}
    </>
  )
}
