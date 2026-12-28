import { isReadTransport } from '../capabilityRules.ts'
import type { Capability, Intent, State, Task } from '../shared.ts'
import { ToolError } from './connections.ts'
import { isOrderWrite, namedOrderOperation as action } from './orderWritePolicy.ts'

type Operation = NonNullable<Task['orderOperation']>
// null denotes a planned non-mutation. Standalone capability trials may
// not have a plan and infer the operation from the supplied action instead.
export type OrderScope = Operation | null
type Values = Record<string, unknown>
const names: Record<Operation, string> = {
  'order.refund': '退款',
  'order.cancel': '取消订单',
  'order.address': '修改收货地址',
}
const badOrder = '外部回执的订单号不匹配。'
const badAction = '外部回执的操作不匹配。'
const unconfirmed = '外部回执未能确认结果。'
const failed = '接口返回业务失败'
const orderField = /^(?:order[_-]?(?:id|no|number)|订单号)$/i
const actionField = /^(?:action|operation|intent|操作)$/i
const addressField = /^(?:address|shipping[_-]?address|new[_-]?address|收货地址)$/i

// The order operation is independent of the provider's capability ID.
// A read in a refund flow must not be mistaken for the refund itself.
export function connectorWrite(cap: Capability, kind: unknown): Operation | undefined {
  if (cap.kind === 'builtin') return
  const named = action(cap.id)
  if (named) return named
  if (isReadTransport(cap)) return
  if (typeof kind === 'string' && isOrderWrite(kind)) return kind as Operation
}

export function boundOperation(state: State, cap: Capability, intent: Intent) {
  if (cap.kind === 'builtin') return
  const bound = state.rules.find((r) => r.enabled && r.capabilityId === cap.id && isOrderWrite(r.type))
  if (
    !bound &&
    !intent.entities.orderId &&
    !isOrderWrite(intent.type) &&
    !state.rules.some((r) => r.enabled && r.id === intent.ruleId && r.capabilityId === cap.id)
  )
    return
  return action(cap.id) ?? (bound?.type as Operation | undefined)
}

export function orderBindingError(state: State, cap: Capability, intent: Intent, operation: Operation) {
  if (isReadTransport(cap)) return '订单变更不能使用只读接口。'
  if (intent.type === operation) return
  if (
    !/^(?:order|logistics|knowledge)\./.test(intent.type) &&
    state.rules.some(
      (r) => r.id === intent.ruleId && r.type === intent.type && r.enabled && r.capabilityId === cap.id,
    )
  )
    return
  return '订单操作与识别意图不一致，已阻止执行。'
}

function orderContext(cap: Capability, input: Values, scope?: OrderScope) {
  const order = input.orderId
  if (typeof order !== 'string' || !order) return
  const write = scope === undefined ? connectorWrite(cap, input.intent) : scope
  if (!write && !/^(?:order|logistics)\./.test(String(input.intent))) return
  return { order, write }
}

export function orderNotice(job: Task) {
  if (!job.orderOperation || !job.input.orderId) return
  const subject = '订单 ' + job.input.orderId + ' 的' + names[job.orderOperation]
  if (job.reconciliation)
    return '经人工核实，' + subject + (job.reconciliation.outcome === 'executed' ? '已执行。' : '未执行。')
  if (job.status === 'uncertain') return subject + '结果尚未确认，请联系人工核实，暂勿重复提交。'
}

// Check the *rendered* request, including nested fields, not just the DSL
// template. A customer utterance in a free-text field is not an order binding.
export function checkOrderBinding(
  cap: Capability,
  input: Values,
  url: URL,
  payload: Values,
  scope?: OrderScope,
) {
  const target = orderContext(cap, input, scope)
  if (!target) return
  const { order, write } = target
  let bound = false
  let addressBound = false
  const field = (key: string, v: unknown) => {
    if (orderField.test(key) && ((typeof v !== 'string' && typeof v !== 'number') || String(v) !== order))
      throw new ToolError('外部请求的订单号与原申请不一致。')
    if (write && actionField.test(key) && v !== cap.id && v !== input.intent && action(v) !== write)
      throw new ToolError('外部请求的操作与原申请不一致。')
    if (write === 'order.address' && addressField.test(key) && v !== input.address)
      throw new ToolError('外部请求的收货地址与原申请不一致。')
    if (key !== 'text' && v === order) bound = true
    if (input.address && v === input.address) addressBound = true
  }
  const stack: unknown[] = [payload]
  while (stack.length) {
    const item = stack.pop()
    if (!item || typeof item !== 'object') continue
    for (const [key, value] of Object.entries(item)) {
      field(key, value)
      if (value && typeof value === 'object') stack.push(value)
    }
  }
  if (cap.kind === 'http') {
    for (const [key, value] of url.searchParams) field(key, value)
    const path = url.pathname.split('/').map(decodeURIComponent)
    for (const [n, part] of path.entries()) {
      if (/^orders?$/i.test(path[n - 1]) && /\d/.test(part)) field('orderId', part)
      else if (write && action(part)) field('operation', part)
      else if (/^sc[0-9]{3,24}$/i.test(part)) field('orderId', part)
      else field('', part)
    }
  }
  if (write && cap.kind === 'a2a') {
    const text = String(payload.text ?? '')
    for (const m of text.matchAll(orderText)) {
      const token = m[1] ?? m[0]
      if (/\d/.test(token)) field('orderId', token)
    }
    if (text.includes(order)) bound = true
    if (input.address && text.includes(String(input.address))) addressBound = true
  }
  if (write && !bound) throw new ToolError('外部订单变更必须绑定原订单号。')
  if (write === 'order.address' && !addressBound) throw new ToolError('外部改址请求必须绑定原收货地址。')
}

const incomplete =
  /待审|待确认|待处理|待核实|正在|处理中|已受理|已提交|已发货|已签收|已送达|没有|尚未|未能|未办理|不予|未执行|未完成|未退款|未取消|稍后|预计|将于|\b(?:no|never|pending|processing|queued|accepted|submitted|not|unconfirmed|awaiting|scheduled|in.progress)\b/i
const negative =
  /失败|拒绝|驳回|未获|未成功|\b(?:failed|denied|declined|refused|rejected|failure|error|unsuccessful)\b/i
const done = /^(?:ok|success|succeeded|completed?|done|executed|successful|成功|已完成|已执行)$/i
const receiptActions: [Operation, RegExp][] = [
  [
    'order.refund',
    /已退款|退款(?:成功|完成|已执行)|\brefunded\b|\brefund (?:issued|successful|completed)\b/i,
  ],
  ['order.cancel', /已取消|取消(?:订单)?(?:成功|完成|已执行)|已撤单|\bcancell?ed\b/i],
  [
    'order.address',
    /(?:地址|改址)(?:已更新|已修改|已执行|成功|完成)|\baddress (?:has been |was )?(?:updated|changed)\b/i,
  ],
]
// Compare the human-readable delivery state with the provider's status.
// Keep settlement and shipment distinct: an order can be refunded after shipping.
const progress: [string, RegExp][] = [
  [
    'pending',
    /待发货|未发货|尚未发货|待处理|处理中|\b(?:pending|processing|unshipped|not (?:yet )?shipped)\b/i,
  ],
  ['shipping', /已发货|已寄出|已出库|运输中|\b(?:shipped|dispatched|in[ _-]transit)\b/i],
  ['delivered', /已送达|已签收|\bdelivered\b/i],
]
const orderText =
  /(?:\bSC\d{3,24}\b|(?<![a-z0-9_-])SC\d{3,24}(?![a-z0-9_-])|(?:订单(?:编号|号)?|单号|order(?: number| id)?)\s*[:：#]?\s*([a-z0-9_-]{3,37}))/gi

// A successful transport is not by itself a successful mutation. Reject
// inconsistent evidence across wrappers before it can reach storage, a card,
// a customer reply or another step. Never include provider text in errors.
export function checkOrderResult(
  cap: Capability,
  input: Values,
  result: unknown,
  status = 200,
  scope?: OrderScope,
) {
  const target = orderContext(cap, input, scope)
  if (!target) return result
  const { order, write } = target
  let identified = false,
    confirmed = false,
    rejected = false,
    ambiguous = false
  let delivery: string | undefined
  let specific = false,
    meaningful = false
  const conflict = (reason: string): never => {
    throw new ToolError(reason, !!write)
  }
  const identity = (value: unknown) => {
    if (typeof value !== 'string' && typeof value !== 'number') conflict(badOrder)
    if (String(value).trim() !== order) conflict(badOrder)
    identified = true
  }
  const describe = (value: string, state = false) => {
    const text = value
      .normalize('NFKC')
      .trim()
      .replace(/(?:^|(?<![a-z0-9]))s\s*c\s+(?=\d{3,})/gi, 'SC')
    if (!text) return
    for (const match of text.matchAll(orderText)) {
      const token = match[1] ?? match[0]
      if (/\d/.test(token)) identity(token)
    }
    meaningful = true
    if (negative.test(text)) rejected = true
    if (!write) {
      const current = progress.find(([, pattern]) => pattern.test(text))?.[0]
      if (current && delivery && current !== delivery) conflict(unconfirmed)
      delivery ??= current
      // A lookup may describe an existing status, not claim to have
      // performed a new mutation on the caller's behalf.
      if (
        /(?:已|正在)(?:经)?(?:帮|为)(?:您|你)(?:申请|办理|提交)?(?:退款|取消|改址|修改)|\bwe(?: have|'ve)? (?:issued|refunded|cancelled|canceled|updated)\b/i.test(
          text,
        )
      )
        conflict(badAction)
      return
    }
    if (incomplete.test(text)) ambiguous = true
    for (const [operation, pattern] of receiptActions) {
      if (!pattern.test(text)) continue
      if (operation !== write) conflict(badAction)
      specific = true
      confirmed = true
    }
    if (state && done.test(text)) confirmed = true
    else if (state && !negative.test(text) && !receiptActions.some(([, re]) => re.test(text)))
      ambiguous = true
  }
  const stack: unknown[] = [result]
  while (stack.length) {
    const current = stack.pop()
    if (typeof current === 'string') {
      describe(current)
      continue
    }
    if (!current || typeof current !== 'object') continue
    if (Array.isArray(current)) {
      if (write && cap.kind === 'http') ambiguous = true
      for (const child of current) stack.push(child)
      continue
    }
    for (const [key, value] of Object.entries(current)) {
      if (orderField.test(key)) identity(value)
      else if (!write && actionField.test(key) && action(value)) conflict(badAction)
      else if (
        actionField.test(key) &&
        write &&
        value !== cap.id &&
        value !== input.intent &&
        action(value) !== write
      )
        conflict(badAction)
      else if (write === 'order.address' && addressField.test(key) && value !== input.address)
        conflict(badAction)
      else if (/^(?:ok|success)$/i.test(key)) {
        if (value === false) rejected = true
        else if (value === true) confirmed = true
        else ambiguous = true
      } else if (key === 'error' && value) rejected = true
      else if (key === 'code' && !/^(?:0+|200|201|ok|success)$/i.test(String(value))) ambiguous = true
      else if (/^(?:status|state|outcome)$/i.test(key)) {
        if (typeof value === 'string') describe(value, true)
        else if (write) ambiguous = true
      } else if (/^(?:message|text|description|detail)$/i.test(key) && typeof value === 'string')
        describe(value)
      else if ((value && typeof value === 'object') || /^(?:data|result|content)$/.test(key))
        stack.push(value)
      // A read-only stock or delivery step can return only structured data.
      else if (!write && !actionField.test(key) && value != null && value !== '') meaningful = true
    }
  }
  if (ambiguous || status === 202 || status === 204 || (write && rejected && confirmed)) conflict(unconfirmed)
  if (rejected) throw new ToolError(failed)
  if (!write) {
    if (!meaningful) conflict(unconfirmed)
    return result
  }
  if (!identified || !confirmed) conflict(unconfirmed)
  const message = '订单 ' + order + ' 的' + names[write] + (specific ? '已执行。' : '已由外部服务确认。')
  return { orderId: order, operation: write, success: true, message }
}
