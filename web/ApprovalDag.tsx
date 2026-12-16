import { useState, useMemo, useRef, useLayoutEffect } from 'react'
import {
  ArrowUpRight,
  Check,
  ChevronRight,
  CircleStop,
  GitFork,
  Maximize2,
  MessagesSquare,
  ShieldCheck,
  Stamp,
  Workflow,
} from 'lucide-react'
import { approvalPaths } from '../approvalPaths'
import type { State, Task } from '../shared'
import { Modal, Status, statuses, type PageProps, format } from './ui'
import { useT } from './i18n'
import { GraphZoom } from './GraphZoom'
import { ReceiptReview } from './ReceiptReview'
import './approval-dag.css'

type Choice = 'approve' | 'cancel' | 'clarify'
type Props = {
  state: State
  task: Task
  go: PageProps['go']
  pin: () => void
  busy: boolean
  confirm: (choice: 'approve' | 'cancel') => void
}
type Item = {
  key: string
  x: number
  y: number
  from?: string
  title: string
  sub: string
  task?: Task
  choice?: Choice
  live?: boolean
}
const width = 164,
  height = 64,
  stepX = 210,
  stepY = 92
const icons = { approve: ShieldCheck, cancel: CircleStop, clarify: MessagesSquare }

// The decision branches are alternatives. Child tasks on a branch are
// dependencies, never alternative commands that may skip their parent.
export function ApprovalDag({ state, task, go, pin, busy, confirm }: Props) {
  const tr = useT()
  const [open, show] = useState(false)
  const [mode, review] = useState<'receipt' | 'accept' | 'reject'>()
  const [selected, choose] = useState('')
  const [zoom, setZoom] = useState(1)
  const canvas = useRef<HTMLDivElement>(null)
  const graph = useMemo(() => approvalPaths(task, state.tasks), [task, state.tasks])
  const { receipt } = task
  const waiting = task.status === 'waiting_approval'
  const session = state.sessions.find((s) => s.id === task.sessionId)
  const names = new Map(state.capabilities.map((c) => [c.id, c.name]))
  const label = (t: Task) => names.get(t.capabilityId) || t.capabilityId
  const actual = receipt
    ? receipt.review === 'accepted'
      ? 'approve'
      : receipt.review === 'rejected'
        ? 'cancel'
        : undefined
    : graph.decision
  const approve = receipt ? '确认端侧结果' : '批准执行',
    cancel = receipt ? '标记异常' : '取消任务'
  const branches: Choice[] =
    session && session.status !== 'ended' && waiting
      ? ['approve', 'cancel', 'clarify']
      : ['approve', 'cancel']
  const title = { approve, cancel, clarify: '回到会话' }
  const hints = {
    approve: receipt ? '只放行后续步骤' : '按原计划执行',
    cancel: receipt ? '拦截后续步骤' : '停止待执行步骤',
    clarify: '保留待审，先核实',
  }
  const root = graph.nodes[0]
  const y = (slot: number) => 24 + slot * stepY
  const canvasWidth = 40 + stepX * (2 + graph.maxDepth) + width
  const canvasHeight = y(graph.leaves + branches.length - 2) + height + 26
  const origin: Item = {
    key: 'source',
    x: 20,
    y: Math.min(y(1), y((graph.leaves + branches.length - 2) / 2)),
    title: tr(receipt ? '端侧已执行' : '人工审批'),
    sub: label(task),
  }
  const items: Item[] = [origin]
  for (const [idx, choice] of branches.entries()) {
    items.push({
      key: choice,
      x: 20 + stepX,
      y: y(choice === 'approve' ? root.slot : graph.leaves + idx - 1),
      title: tr(title[choice]),
      sub: tr(actual === choice ? '已选择此路径' : hints[choice]),
      from: 'source',
      choice,
      live: actual === choice,
    })
  }
  for (const node of graph.nodes) {
    const t = node.task
    items.push({
      key: 'job:' + t.id,
      task: t,
      x: 20 + stepX * (node.depth + 2),
      y: y(node.slot),
      from: node.parent ? 'job:' + node.parent : 'approve',
      title: label(t),
      sub: node.depth === 0 && receipt ? tr('以回执为准，不重放') : tr(statuses[t.status] ?? t.status),
      live: actual === 'approve' && (node.depth === 0 || t.attempts > 0),
    })
  }
  const indexed = new Map(items.map((i) => [i.key, i]))
  const picked = indexed.get(selected) || indexed.get(actual || '') || origin
  const focus = new Set<string>()
  for (let parent: Item | undefined = picked; parent; parent = indexed.get(parent.from || ''))
    focus.add(parent.key)
  const fit = () => {
    const el = canvas.current
    if (el)
      setZoom(
        Math.min(
          1,
          Math.max(0.42, Math.min((el.clientWidth - 6) / canvasWidth, (el.clientHeight - 6) / canvasHeight)),
        ),
      )
    el?.scrollTo(0, 0)
  }
  useLayoutEffect(() => {
    if (open) fit()
  }, [open])
  function select(choice: Choice) {
    if (choice === 'clarify') {
      show(false)
      go('sessions', task.sessionId)
      return
    }
    if (!waiting || busy) return
    pin()
    show(false)
    if (receipt) review(choice === 'approve' ? 'accept' : 'reject')
    else confirm(choice)
  }
  function view() {
    pin()
    choose('')
    show(true)
  }
  const hint = !waiting ? tr('查看处理记录') : tr(receipt ? '审核回执' : '人工审批')
  const badge = actual
    ? tr(actual === 'approve' ? (receipt ? '审核已通过' : '已批准') : receipt ? '已标记异常' : '已停止')
    : hint
  const direct = graph.nodes.filter((n) => n.depth === 1)
  const note =
    selected === 'cancel'
      ? receipt
        ? '异常将停止待执行的后续任务，端侧结果不会自动回滚。'
        : '取消当前任务，并停止仍在等待的关联任务。已执行的操作不受影响。'
      : selected === 'approve'
        ? receipt
          ? '确认端侧结果后只放行后续任务，不再执行当前动作。'
          : '提交后仍会校验授权和执行条件。后续任务按依赖推进，需审批的节点仍会等待。'
        : selected === 'clarify'
          ? '打开客户会话核对信息，任务继续等待审核。'
          : '实线为已确认的路径，虚线为可能路径。点击节点查看影响。'
  return (
    <section className="ad-preview" aria-label={tr('审批路径')}>
      <div className="between">
        <strong>
          <GitFork size={15} />
          {tr('审批路径')}
        </strong>
        <button className="op-link" onClick={view}>
          <Maximize2 size={13} />
          {tr('查看分支图')}
        </button>
      </div>
      {receipt && (
        <div className="ad-receipt">
          <strong>
            <Stamp size={14} />
            {tr('端侧已执行')} · {tr('不重放')}
          </strong>
          <code>{receipt.receiptId}</code>
          {receipt.withdrawalAt && (
            <strong className="op-warning">
              {tr('客户已请求撤回')} · {format(receipt.withdrawalAt)}
            </strong>
          )}
          <span>{format(receipt.executedAt)}</span>
          {receipt.review && (
            <>
              <span>
                {receipt.reviewer} · {receipt.reviewedAt && format(receipt.reviewedAt)}
              </span>
              <p>{receipt.note}</p>
            </>
          )}
        </div>
      )}
      <div className="ad-mini graph-grid">
        <div className="ad-anchor">{badge}</div>
        <div className="ad-choices">
          {branches.map((c) => {
            const Icon = icons[c]
            const pressed = actual === c
            const count = c === 'approve' ? graph.nodes.length - 1 : graph.affected
            return (
              <button
                key={c}
                type="button"
                className={'ad-branch ad-' + c + (pressed ? ' chosen' : '')}
                aria-label={tr(waiting ? title[c] : c === 'approve' ? '预览批准路径' : '预览取消路径')}
                disabled={busy}
                onClick={() => {
                  if (waiting) select(c)
                  else {
                    view()
                    choose(c)
                  }
                }}
              >
                <Icon size={16} />
                <b>{tr(title[c])}</b>
                <small>
                  {pressed
                    ? tr('实际路径')
                    : !waiting
                      ? tr('未选择')
                      : c === 'clarify'
                        ? tr('保留待审')
                        : count > 0
                          ? tr(c === 'approve' ? '后续' : '拦截') + ' ' + count
                          : tr(
                              c === 'approve'
                                ? receipt
                                  ? '不重放'
                                  : '需确认'
                                : receipt
                                  ? '停止后续'
                                  : '不执行',
                            )}
                </small>
              </button>
            )
          })}
        </div>
        {!!direct.length && (
          <button className="ad-next" onClick={view}>
            <Workflow size={14} />
            <span className="ellipsis">
              {direct
                .map((n) => label(n.task))
                .slice(0, 3)
                .join(' · ')}
            </span>
            <small>
              {tr('后续')} {graph.nodes.length - 1}
            </small>
            <ChevronRight size={13} />
          </button>
        )}
      </div>
      {waiting && !receipt && !task.sandbox && (
        <button
          className="op-link ad-record"
          onClick={() => {
            pin()
            review('receipt')
          }}
        >
          <Stamp size={13} />
          {tr('登记端侧回执')}
        </button>
      )}
      {mode && <ReceiptReview task={task} mode={mode} close={() => review(undefined)} />}
      {open && (
        <Modal title={tr('审批分支图')} width={1210} onClose={() => show(false)}>
          <div className="ad-modal">
            <div className="ad-summary">
              <Status value={task.status} />
              <strong>{label(task)}</strong>
              <span>
                {tr('后续任务')} {graph.nodes.length - 1}
              </span>
              <span>
                {tr('后续需审批')} {graph.pendingApprovals}
              </span>
              {waiting && (
                <span>
                  {tr('停止时连带拦截')} {graph.affected}
                </span>
              )}
              {!!graph.skipped && <span className="tag orange">{tr('部分依赖未显示')}</span>}
            </div>
            <div className="ad-work">
              <div className="ad-map graph-grid">
                <div className="ad-scroll" ref={canvas}>
                  <div style={{ width: canvasWidth * zoom, height: canvasHeight * zoom }}>
                    <div
                      className="ad-inner"
                      style={{ width: canvasWidth, height: canvasHeight, transform: 'scale(' + zoom + ')' }}
                    >
                      <svg aria-hidden width={canvasWidth} height={canvasHeight}>
                        {items.slice(1).map((i) => {
                          const start = indexed.get(i.from!)!
                          const x = start.x + width,
                            mid = x + (i.x - x) / 2,
                            a = start.y + height / 2,
                            b = i.y + height / 2
                          return (
                            <g
                              key={i.key}
                              className={(i.live ? 'live ' : '') + (focus.has(i.key) ? 'focused' : '')}
                            >
                              <path d={`M ${x} ${a} C ${mid} ${a} ${mid} ${b} ${i.x - 4} ${b}`} />
                              <polygon points={`${i.x - 7},${b - 4} ${i.x},${b} ${i.x - 7},${b + 4}`} />
                            </g>
                          )
                        })}
                      </svg>
                      {items.map((i) => {
                        const Icon = i.choice ? icons[i.choice] : i.task ? Workflow : GitFork
                        return (
                          <button
                            type="button"
                            key={i.key}
                            style={{ left: i.x, top: i.y, width, height }}
                            className={
                              'ad-node ' + (i.live ? 'live ' : '') + (focus.has(i.key) ? 'focused' : '')
                            }
                            aria-label={
                              i.choice
                                ? tr(
                                    i.choice === 'approve'
                                      ? '预览批准路径'
                                      : i.choice === 'cancel'
                                        ? '预览取消路径'
                                        : '预览核实路径',
                                  )
                                : undefined
                            }
                            aria-pressed={picked.key === i.key}
                            title={i.title + ' · ' + i.sub}
                            onClick={() => choose(i.key)}
                          >
                            <span>
                              <Icon size={15} />
                            </span>
                            <b className="ellipsis">{i.title}</b>
                            <small className="ellipsis">{i.sub}</small>
                            {i.live && <Check size={12} />}
                          </button>
                        )
                      })}
                    </div>
                  </div>
                </div>
                <GraphZoom
                  className="ad-zoom"
                  value={Math.round(zoom * 100)}
                  fit={fit}
                  reset={() => setZoom(1)}
                  zoomIn={zoom < 1.6 ? () => setZoom(Math.min(1.6, zoom + 0.15)) : undefined}
                  zoomOut={zoom > 0.42 ? () => setZoom(Math.max(0.42, zoom - 0.15)) : undefined}
                />
              </div>
              <div className="ad-inspect" aria-live="polite">
                <small>{tr(picked.live ? '实际路径' : picked.task ? '任务节点' : '路径预览')}</small>
                <h3>{picked.title}</h3>
                {picked.task ? (
                  <>
                    <Status value={picked.task.status} />
                    <code>{picked.task.id}</code>
                    <p>
                      {tr('执行次数')} {picked.task.attempts}
                    </p>
                    {picked.task.error && <p>{picked.task.error}</p>}
                    {picked.task.id !== task.id && (
                      <button
                        className="btn sm"
                        onClick={() => {
                          show(false)
                          go('executions', picked.task!.id)
                        }}
                      >
                        {tr('查看任务')}
                        <ArrowUpRight size={13} />
                      </button>
                    )}
                  </>
                ) : (
                  <>
                    <p>{tr(note)}</p>
                    {picked.choice !== 'clarify' && (
                      <div className="ad-affected">
                        {(picked.choice === 'cancel'
                          ? graph.nodes.filter((n) => n.staged)
                          : graph.nodes.slice(1)
                        ).map((n) => (
                          <button
                            key={n.task.id}
                            onClick={() => {
                              choose('job:' + n.task.id)
                              const i = indexed.get('job:' + n.task.id)!
                              canvas.current?.scrollTo({
                                left: (i.x + width / 2) * zoom - canvas.current.clientWidth / 2,
                                top: (i.y + height / 2) * zoom - canvas.current.clientHeight / 2,
                              })
                            }}
                          >
                            <span className="ellipsis">{label(n.task)}</span>
                            <Status value={n.task.status} />
                          </button>
                        ))}
                      </div>
                    )}
                    {picked.choice && waiting && (
                      <button
                        className={'btn ' + (picked.choice === 'cancel' ? 'danger' : 'primary')}
                        disabled={busy}
                        onClick={() => select(picked.choice!)}
                      >
                        {tr(
                          picked.choice === 'clarify'
                            ? '回到会话'
                            : receipt
                              ? title[picked.choice]
                              : picked.choice === 'approve'
                                ? '核对并批准'
                                : '核对并取消',
                        )}
                        <ChevronRight size={14} />
                      </button>
                    )}
                  </>
                )}
              </div>
            </div>
            <div className="ad-legend">
              <span />
              {tr('实际路径')}
              <span />
              {tr('可能路径')}
              <p>{tr('选择节点只查看影响，执行仍需确认。')}</p>
            </div>
          </div>
        </Modal>
      )}
    </section>
  )
}
