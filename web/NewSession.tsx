import { useRef, useState } from 'react'
import type { SessionBrief } from '../sessionBrief'
import type { Session } from '../shared'
import { BriefFields, briefIssue, cleanBrief } from './BriefFields'
import { handlesPolicy } from './workspaceIdentity'
import { api, Modal, type PageProps } from './ui'
import { useT } from './i18n'
import { visit } from './navigation'

export function NewSession({ state, go, onClose, user }: PageProps & { onClose: () => void }) {
  const tr = useT()
  const [draft, setDraft] = useState<SessionBrief>({})
  const brief = cleanBrief(draft)
  const issue = briefIssue(brief)
  const [name, setName] = useState(''),
    [agentId, choose] = useState(state.agents.find((a) => a.enabled)?.id || ''),
    [channel, setChannel] = useState('chat')
  const [pending, wait] = useState(false)
  const [error, warn] = useState('')
  const active = useRef(false)
  const attempt = useRef<{ signature: string; id: string } | undefined>(undefined)
  const enabled = state.agents.some((a) => a.enabled && a.id === agentId)
  const close = () => {
    if (!pending) onClose()
  }
  return (
    <Modal title={tr('新建会话')} onClose={close}>
      <form
        className="form"
        onSubmit={async (e) => {
          e.preventDefault()
          if (active.current || !enabled || issue) return
          active.current = true
          wait(true)
          warn('')
          const origin = visit()?.key
          const signature = JSON.stringify([agentId, name, channel, brief])
          if (attempt.current?.signature !== signature)
            attempt.current = { signature, id: crypto.randomUUID() }
          try {
            const s = await api<Session>(
              '/sessions',
              {
                agentId,
                name,
                channel,
                ...(Object.keys(brief).length > 0 && { brief }),
                clientSessionId: attempt.current.id,
              },
              'POST',
              AbortSignal.timeout(12000),
            )
            if (visit()?.key !== origin) return
            onClose()
            go(channel === 'chat' ? 'sessions' : 'voice', s.id)
          } catch (error) {
            warn(
              error instanceof TypeError || (error as Error).name === 'TimeoutError'
                ? '创建失败，请重试'
                : (error as Error).message,
            )
          } finally {
            active.current = false
            wait(false)
          }
        }}
      >
        <label className="field">
          {tr('访客名称')}
          <input
            data-initial-focus
            disabled={pending}
            maxLength={60}
            placeholder={tr('留空自动生成')}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label className="field">
          {tr('接待智能体')}
          <select disabled={pending} value={agentId} onChange={(e) => choose(e.target.value)}>
            {state.agents.map((a) => (
              <option key={a.id} value={a.id} disabled={!a.enabled}>
                {a.name}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          {tr('交互方式')}
          <select disabled={pending} value={channel} onChange={(e) => setChannel(e.target.value)}>
            <option value="chat">{tr('网页聊天')}</option>
            <option value="voice">{tr('实时语音')}</option>
            <option value="phone">{tr('电话仿真 · 呼入')}</option>
            <option value="avatar">{tr('数字人仿真')}</option>
          </select>
        </label>
        {handlesPolicy(user) && (
          <details className="sb-create">
            <summary>{tr('会话背景与策略（选填）')}</summary>
            <BriefFields
              value={draft}
              change={(v) => {
                setDraft(v)
                warn('')
              }}
              rules={state.rules}
              disabled={pending}
            />
          </details>
        )}
        {(issue || error) && (
          <div role="alert" className="danger">
            {tr(issue || error)}
          </div>
        )}
        {!enabled && (
          <div className="session-context">
            {tr('未启用任何智能体')}
            <button type="button" onClick={() => go('agents')}>
              {tr('配置智能体')}
            </button>
          </div>
        )}
        <div className="foot">
          <button type="button" className="btn" disabled={pending} onClick={close}>
            {tr('取消')}
          </button>
          <button className="btn primary" aria-busy={pending} disabled={pending || !enabled || !!issue}>
            {pending ? tr('正在创建…') : tr('开始会话')}
          </button>
        </div>
      </form>
    </Modal>
  )
}
