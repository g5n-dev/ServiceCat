import type { Task } from '../shared'
import type { orderFlowOutcome } from '../execution'
import { ArrowUpRight } from 'lucide-react'
import { useT } from './i18n'
import './receipt-review.css'

export const orderOperations = {
  'order.cancel': '取消订单',
  'order.refund': '退款',
  'order.address': '修改地址',
}
export const receiptTitles = {
  uncertain: '待人工核实',
  executed: '已核实 · 已执行',
  not_executed: '已核实 · 未执行',
}

type Props = {
  flow: ReturnType<typeof orderFlowOutcome>
  current?: Task
  open?: (id: string) => void
}

// The status of one operation does not describe the rest of its flow.
// Only show stopped steps for which the journal has a dependency chain.
export function OrderFlowOutcome({ flow, current, open }: Props) {
  const tr = useT()
  if (!flow?.cancelled.length || !flow.task.orderOperation) return null
  const { task, cancelled, outcome } = flow
  const atRoot = current?.id === task.id
  if (current && !atRoot && !cancelled.some((t) => t.id === current.id)) return null
  return (
    <div className="order-flow" data-outcome={outcome}>
      <strong>
        {tr(orderOperations[flow.task.orderOperation])} · {String(task.input.orderId)}
      </strong>
      <span>{tr(receiptTitles[outcome])}</span>
      <span>
        {cancelled.length === 1
          ? tr('后续步骤已停止，不会自动执行。')
          : tr('{n} 个后续步骤已停止，不会自动执行。').replace('{n}', String(cancelled.length))}
      </span>
      {open && (
        <button type="button" className="op-link" onClick={() => open(atRoot ? cancelled[0].id : task.id)}>
          {tr(atRoot ? '查看已停止的步骤' : '查看订单操作')}
          <ArrowUpRight size={13} aria-hidden="true" />
        </button>
      )}
    </div>
  )
}
