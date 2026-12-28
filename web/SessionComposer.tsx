import { useEffect, useRef, useSyncExternalStore } from 'react'
import { Mic, Send, Square } from 'lucide-react'
import type { Session } from '../shared'
import { AttachmentDraft, AttachmentPicker } from './Attachments'
import { useT } from './i18n'
import { draftKey, type SessionMemory } from './sessionMemory'
import { QuickReplies } from './QuickReplies'
import { sendOnEnter } from './messageKeys'
import { action, type PageProps } from './ui'

type Props = Pick<PageProps, 'go'> & {
  s: Session
  memory: SessionMemory
  generating: boolean
  send: () => Promise<void>
  interrupt: () => void
}

export function SessionComposer({ s, memory, generating, go, send, interrupt }: Props) {
  const tr = useT()
  const input = useRef<HTMLTextAreaElement>(null)
  const key = draftKey(s)
  const entry = useSyncExternalStore(memory.subscribe, () => memory.drafts.get(key))
  const { text: draft = '', files = [], pending = false } = entry ?? {}
  const human = s.status === 'human'
  const last = s.messages.at(-1)
  const edited = useRef(false)
  function write(text: string) {
    edited.current = true
    memory.set(key, { text, files, pending: false })
  }
  useEffect(() => {
    if (pending) edited.current = false
    if (!edited.current || s.status !== 'active' || generating || !draft) return
    const timer = setTimeout(
      () =>
        void action('/sessions/' + s.id + '/partial', {
          text: draft,
          turnId: s.pendingReply?.turnId ?? null,
        }),
      260,
    )
    return () => clearTimeout(timer)
  }, [draft, s.id, s.status, generating, pending])
  const snippet = human
    ? ['您好，我来帮您处理。', '请稍等，我正在核实。', '感谢您的耐心等待。']
    : ['帮我查一下昨天的订单', '查询 SC20260519 的物流', '如果昨天的订单没发货，就帮我取消', '帮我转人工']
  return (
    <div className="composer">
      {entry?.error && (
        <div role="alert" className="session-context send-error">
          <span>{tr(entry.error)}</span>
          <button onClick={() => void send()} disabled={generating}>
            {tr('重试发送')}
          </button>
        </div>
      )}
      <AttachmentDraft
        files={files}
        change={(files) => memory.set(key, { text: draft, files, pending: false })}
        disabled={pending}
      />
      <textarea
        ref={input}
        readOnly={pending}
        rows={2}
        maxLength={12000}
        value={draft}
        onChange={(e) => {
          write(e.target.value)
          if (!e.target.value && !human)
            void action('/sessions/' + s.id + '/partial', {
              text: '',
              turnId: s.pendingReply?.turnId ?? null,
            })
        }}
        placeholder={human ? tr('输入人工回复…') : tr('模拟客户发送消息…')}
        aria-label={human ? tr('输入人工回复…') : tr('模拟客户发送消息…')}
        aria-keyshortcuts="Control+/ Meta+/"
        onKeyDown={(e) => sendOnEnter(e, () => void send())}
      />
      <div className="compose-bar">
        <AttachmentPicker
          files={files}
          change={(files) => memory.set(key, { text: draft, files, pending: false })}
          disabled={pending}
        />
        <QuickReplies compact input={input} lines={snippet} write={write} disabled={pending} />
        {s.channel !== 'sim' && (
          <button className="icon-btn" title={tr('进入语音交互')} onClick={() => go('voice', s.id)}>
            <Mic size={17} />
          </button>
        )}
        <div className="space" />
        {pending &&
        !last?.streaming &&
        !s.messages.some((m) => m.clientMessageId === entry?.clientMessageId) ? (
          <span className="muted">{tr('正在发送…')}</span>
        ) : generating ? (
          <button className="btn sm" onClick={interrupt}>
            <Square size={13} />
            {tr('停止生成')}
          </button>
        ) : (
          <>
            <span className="shortcut">{tr('↵ 发送')}</span>
            <button
              className="btn primary send"
              onClick={() => void send()}
              disabled={!draft.trim() && !files.length}
            >
              <Send size={15} />
              {tr('发送')}
            </button>
          </>
        )}
      </div>
    </div>
  )
}
