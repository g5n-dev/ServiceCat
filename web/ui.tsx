import { CatMark } from './CatMark'
import { useT } from './i18n'
import { useRef, useEffect, useLayoutEffect, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
export { navigateHash } from './navigation'
import {
  AlertCircle,
  Inbox,
  type LucideIcon,
  Check,
  Info,
  TriangleAlert,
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
    readonly errorCode?: string,
    readonly currentVersion?: string | null,
  ) {
    super(message)
  }
}
export async function apiResponse(
  path: string,
  body?: unknown,
  method?: string,
  signal?: AbortSignal,
  headers?: Record<string, string>,
) {
  const r = await fetch(apiRoot + path, {
    signal,
    method: method || (body !== undefined ? 'POST' : 'GET'),
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }).catch((error) => {
    if (error instanceof TypeError) throw new TypeError('连接中断，请检查网络后重试', { cause: error })
    if (error instanceof DOMException && error.name === 'TimeoutError')
      throw new TypeError('连接超时，请重试', { cause: error })
    throw error
  })
  if (!r.ok) {
    const data = await r.json().catch(() => null)
    throw new ApiError(
      r.status,
      data?.error || '服务异常 · ' + r.status,
      data?.badCaseId,
      data?.errorCode,
      typeof data?.currentVersion === 'string' || data?.currentVersion === null
        ? data.currentVersion
        : undefined,
    )
  }
  return r
}
export async function api<T = any>(
  path: string,
  body?: unknown,
  method?: string,
  signal?: AbortSignal,
  onHeaders?: (headers: Headers) => void,
): Promise<T> {
  const r = await apiResponse(path, body, method, signal)
  const data = await r.json().catch(() => null)
  if (data === null && r.status !== 204) throw new TypeError('请求未收到完整响应，请重试')
  onHeaders?.(r.headers)
  return data
}
const noticeTypes = {
  success: { icon: Check, duration: 3400 },
  info: { icon: Info, duration: 3400 },
  warning: { icon: TriangleAlert, duration: 4800 },
  error: { icon: AlertCircle, duration: 5600 },
}
type NoticeTone = keyof typeof noticeTypes
type Notice = { text: string; tone: NoticeTone; id: number; leaving?: boolean }
const exitMs = 200

export function toast(text: string, tone: NoticeTone | boolean = 'success') {
  const kind = typeof tone === 'boolean' ? (tone ? 'error' : 'success') : tone
  window.dispatchEvent(new CustomEvent('notice', { detail: { text, tone: kind } }))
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

  const [notice, set] = useState<Notice>()
  useEffect(() => {
    let t: number
    let id = 0
    const retire = () => {
      clearTimeout(t)
      if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
        set(undefined)
        return
      }
      set((current) => current && { ...current, leaving: true })
      t = window.setTimeout(() => set(undefined), exitMs)
    }
    function listen(e: Event) {
      const { text, tone, error } = (e as CustomEvent<{ text: string; tone?: NoticeTone; error?: boolean }>)
        .detail
      const kind = tone ?? (error ? 'error' : 'success')
      set({ text, tone: kind, id: ++id })
      clearTimeout(t)
      t = window.setTimeout(retire, noticeTypes[kind].duration)
    }
    // A notice describes the task/context that produced it. When the route
    // changes (e.g. switching between approval tasks), retire the previous
    // context's notice at once instead of letting it linger on the new view.
    window.addEventListener('notice', listen)
    window.addEventListener('hashchange', retire)
    return () => {
      window.removeEventListener('notice', listen)
      window.removeEventListener('hashchange', retire)
      clearTimeout(t)
    }
  }, [])
  // A manual popover can sit above a modal without taking its keyboard focus.
  const surface = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    surface.current?.showPopover?.()
  }, [notice?.id])
  if (!notice) return null
  const { icon: Icon, duration } = noticeTypes[notice.tone]
  return (
    <div
      key={notice.id}
      ref={surface}
      popover="manual"
      className={'notice' + (notice.tone === 'error' ? ' bad' : '') + (notice.leaving ? ' leaving' : '')}
      data-tone={notice.tone}
      role="status"
      aria-live={notice.tone === 'error' ? 'assertive' : 'polite'}
      style={{ animationDuration: notice.leaving ? exitMs + 'ms' : undefined }}
    >
      <span className="notice-icon" aria-hidden="true">
        <Icon size={18} />
      </span>
      <span>{tr(notice.text)}</span>
      <i className="notice-timer" style={{ animationDuration: duration + 'ms' }} aria-hidden="true" />
    </div>
  )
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
  interrupted: '已打断',
  uncertain: '待核实',
  partial: '部分完成',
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
  [
    'waiting_approval',
    'paused',
    'human',
    'partial',
    'uncertain',
    'missing',
    'provisional',
    'interrupted',
  ].includes(value)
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
export function format(t: number, language = document.documentElement.lang) {
  const d = new Date(t)
  if (language === 'en')
    return d.toLocaleDateString('en', { month: 'short', day: 'numeric' }) + ' ' + stamp(t, true)
  return d.getMonth() + 1 + ' 月 ' + d.getDate() + ' 日 ' + stamp(t, true)
}
export function Avatar({ s, size = 34, greet }: { s?: Session; size?: number; greet?: boolean }) {
  return s?.avatar ? (
    <img className="avatar" width={size} height={size} src={s.avatar} alt="" />
  ) : (
    <span className={'avatar ' + (!s ? 'bot' : '')} style={{ width: size, height: size }}>
      {s ? s.name[0] : <CatMark size={size * 0.83} motion={greet && 'greet'} />}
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
