import { CatMark } from './CatMark'
import { useT } from './i18n'
import { useRef, useEffect, useLayoutEffect, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
export { navigateHash } from './navigation'
import {
  AlertCircle,
  Inbox,
  type LucideIcon,
  CheckCircle2,
  X,
  Globe,
  Headphones,
  Phone,
  MessageCircle,
  Webhook,
  Contact,
} from 'lucide-react'
import type { State, Page, Session, Channel } from '../shared'

export interface PageProps {
  visibleSession?: { current: string | undefined }
  leaving?: boolean
  user?: import('../workspaceContracts').User
  sub?: string
  messageId?: string
  onSub?: (value: string) => void
  page: Page
  id?: string
  state: State
  go: (page: Page, id?: string, sub?: string) => void
}
export const tenantPrefix = /^\/t\/[^/]+(?=\/|$)/i.exec(location.pathname)?.[0] || ''
export const apiRoot =
  tenantPrefix + (location.pathname.slice(tenantPrefix.length).startsWith('/chat') ? '/api/client' : '/api')
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly badCaseId?: string,
  ) {
    super(message)
  }
}
export async function api<T = any>(
  path: string,
  body?: unknown,
  method?: string,
  signal?: AbortSignal,
): Promise<T> {
  const r = await fetch(apiRoot + path, {
    signal,
    method: method || (body !== undefined ? 'POST' : 'GET'),
    headers: { 'Content-Type': 'application/json' },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }).catch((error) => {
    if (error instanceof TypeError) throw new TypeError('连接中断，请检查网络后重试', { cause: error })
    if (error instanceof DOMException && error.name === 'TimeoutError')
      throw new TypeError('连接超时，请重试', { cause: error })
    throw error
  })
  const data = await r.json().catch(() => null)
  if (!r.ok) throw new ApiError(r.status, data?.error || '服务异常 · ' + r.status, data?.badCaseId)
  if (data === null && r.status !== 204) throw new TypeError('请求未收到完整响应，请重试')
  return data
}
export function toast(text: string, error = false) {
  window.dispatchEvent(new CustomEvent('notice', { detail: { text, error } }))
}
export function failed(error: unknown) {
  toast(error instanceof Error ? error.message : '操作失败', true)
}
export function action(path: string, body: unknown = {}, success?: string) {
  return api(path, body)
    .then((value) => {
      if (success) toast(success)
      return value
    })
    .catch(failed)
}
export function Notices() {
  const tr = useT()

  const [notice, set] = useState<{ text: string; error: boolean }>()
  useEffect(() => {
    let t: number
    function listen(e: Event) {
      set((e as CustomEvent).detail)
      clearTimeout(t)
      t = window.setTimeout(() => set(undefined), 3400)
    }
    window.addEventListener('notice', listen)
    return () => {
      window.removeEventListener('notice', listen)
      clearTimeout(t)
    }
  }, [])
  return notice ? (
    <div className={'notice' + (notice.error ? ' bad' : '')} role="status">
      {notice.error ? <AlertCircle /> : <CheckCircle2 />}
      {tr(notice.text)}
    </div>
  ) : null
}
export function Modal({
  title,
  onClose,
  children,
  width = 500,
  className,
}: {
  title: string
  onClose: () => void
  children: ReactNode
  width?: number
  className?: string
}) {
  const tr = useT()

  const ref = useRef<HTMLDialogElement>(null)
  const backdrop = useRef(false)
  useLayoutEffect(() => {
    const dialog = ref.current!
    // React's autoFocus runs while the dialog is still closed. Let showModal
    // focus the intended field and close before unmount to restore the opener.
    const initial = dialog.querySelector<HTMLElement>('[data-initial-focus]:not(:disabled)')
    if (initial) initial.autofocus = true
    dialog.showModal()
    return () => dialog.close()
  }, [])
  return createPortal(
    <dialog
      className={className ? 'dialog ' + className : 'dialog'}
      aria-label={title}
      ref={ref}
      onCancel={(e) => {
        // React propagates cancel through portals. Only the top dialog owns Escape.
        e.stopPropagation()
        e.preventDefault()
        onClose()
      }}
      onPointerDown={(e) => {
        backdrop.current = e.target === e.currentTarget
      }}
      onClick={(e) => {
        if (backdrop.current && e.target === e.currentTarget) onClose()
        backdrop.current = false
      }}
      style={{ width }}
    >
      <div>
        <header>
          <h2>{title}</h2>
          <button type="button" className="icon-btn" aria-label={tr('关闭')} onClick={onClose}>
            <X size={19} />
          </button>
        </header>
        {children}
      </div>
    </dialog>,
    document.body,
  )
}
export const channels: Record<Channel, string> = {
  chat: '网页聊天',
  voice: '实时语音',
  phone: '电话仿真',
  sim: '终端通话',
  avatar: '数字人仿真',
  wechat: '微信',
  webhook: 'Webhook',
}
export function ChannelIcon({ channel, size = 13 }: { channel: Channel; size?: number }) {
  const Icon = {
    chat: Globe,
    phone: Phone,
    sim: Phone,
    voice: Headphones,
    avatar: Contact,
    webhook: Webhook,
    wechat: MessageCircle,
  }[channel]
  return <Icon size={size} className={'channel-icon ' + channel} />
}
export const statuses: Record<string, string> = {
  active: 'AI 接待',
  human: '人工接待',
  paused: '已暂停',
  ended: '已结束',
  waiting_approval: '待审批',
  running: '执行中',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
  uncertain: '待核实',
  queued: '排队中',
  verifying: '验证中',
  unknown: '未识别',
  matched: '已匹配',
  missing: '待补充',
  executing: '执行中',
  recognized: '已识别',
  provisional: '预测中',
  blocked: '已拦截',
}
export const statusColor = (value: string) =>
  ['waiting_approval', 'paused', 'human', 'uncertain', 'missing', 'provisional'].includes(value)
    ? 'orange'
    : ['blocked', 'failed'].includes(value)
      ? 'red'
      : ['ended', 'cancelled', 'unknown'].includes(value)
        ? ''
        : 'green'
export function Status({ value }: { value: string }) {
  const tr = useT()

  return <span className={'tag ' + statusColor(value)}>{tr(statuses[value] || value)}</span>
}
export function stamp(t: number, seconds = false) {
  return new Date(t).toTimeString().slice(0, seconds ? 8 : 5)
}
export function format(t: number) {
  const d = new Date(t)
  if (document.documentElement.lang === 'en')
    return d.toLocaleDateString('en', { month: 'short', day: 'numeric' }) + ' ' + stamp(t, true)
  return d.getMonth() + 1 + ' 月 ' + d.getDate() + ' 日 ' + stamp(t, true)
}
export function Avatar({ s, size = 34 }: { s?: Session; size?: number }) {
  return s?.avatar ? (
    <img className="avatar" width={size} height={size} src={s.avatar} alt="" />
  ) : (
    <span className={'avatar ' + (!s ? 'bot' : '')} style={{ width: size, height: size }}>
      {s ? s.name[0] : <CatMark size={size * 0.83} />}
    </span>
  )
}
export function Json({ value }: { value: unknown }) {
  return <pre className="json">{JSON.stringify(value, null, 2)}</pre>
}
export function Empty({ children, icon: Icon = Inbox }: { children: ReactNode; icon?: LucideIcon }) {
  return (
    <div className="empty empty-state">
      <Icon className="empty-icon" size={20} aria-hidden="true" />
      {children}
    </div>
  )
}
