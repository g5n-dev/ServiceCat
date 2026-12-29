import type { EventRecord, Session, Task } from '../shared.ts'
import type { IntentRegistration } from '../conversation.ts'

// Deterministic four-request conversations, independent of the planner.
// Match the live ordering of the isolated dialogue demo. Older turns rely
// on registration and task receipts after the 3,000-event window rolls.
export function scheduleHistory(n: number) {
  const now = Date.now() - 1000
  const session: Session = {
    id: 'schedule-history',
    agentId: 'mia',
    name: '调度样本',
    channel: 'chat',
    status: 'active',
    createdAt: now - n * 10000,
    updatedAt: now,
    messages: [],
    intents: [],
  }
  const types = ['order.query', 'order.address', 'logistics.query', 'knowledge.query']
  const priorities = [50, 70, 60, 30]
  const terms = ['订单', '修改地址', '物流', '营业时间']
  const events: EventRecord[] = []
  const tasks: Task[] = []
  let seq = 0
  for (let i = 0; i < n; i++) {
    const at = session.createdAt + 10000 * i
    const messageId = 'user-' + i
    const orderId = 'SC' + (20000000 + i)
    const address = '杭州市文三路88号'
    const text = '营业时间，另外我要查订单 ' + orderId + '，然后修改地址到' + address + '，再查物流'
    const registrations: IntentRegistration[] = []
    session.messages.push({ role: 'user', id: messageId, text, createdAt: at, caseInfo: { registrations } })
    const add = (type: string, ms: number, data: EventRecord['data'], intentId?: string, taskId?: string) => {
      const e = {
        type,
        id: 'event-' + events.length,
        time: at + ms,
        sessionId: session.id,
        traceId: 'trace-' + i,
        intentId,
        taskId,
        tenantId: 'default',
        version: 1,
        data,
      }
      events.push(e)
      return e
    }
    add('message.received', 0, { messageId })
    function progress(j: Task, type: string, ms: number) {
      const attempts = Number(type === 'dispatched' || type === 'completed')
      const e = add('execution.' + type, ms, { capabilityId: j.capabilityId, attempts }, j.intentId, j.id)
      j.receiptLog!.items.push({ type: e.type, id: e.id, time: e.time, attempts, seq: ++seq })
      j.updatedAt = e.time
    }
    const group: Task[] = []
    for (const [k, type] of types.entries()) {
      const intentId = i + '/intent/' + k
      const entities: Record<string, string> = k === 3 ? {} : { orderId, address }
      const parentIntentId = k === 1 || k === 2 ? group[k - 1].intentId : undefined
      const time = 2 + 3 * k
      const start = text.indexOf(terms[k])
      const event = add('intent.recognized', time, { type, entities, revision: 1 }, intentId)
      registrations.push({
        intentId,
        at: event.time,
        eventId: event.id,
        decision: 'matched',
        range: [start, start + terms[k].length],
      })
      session.intents.push({
        id: intentId,
        type,
        ruleId: type,
        entities,
        messageId,
        revision: 1,
        confidence: 0.92,
        status: 'completed',
        createdAt: event.time,
        priority: priorities[k],
        rank: k + 1,
        parentIntentId,
        capabilityId: type,
        risk: k === 1 ? 'medium' : 'low',
      })
      add('capability.matched', time + 1, { capabilityId: type, approval: k === 1 }, intentId)
      const id = i + '/task/' + k
      const task: Task = {
        id,
        intentId,
        sessionId: session.id,
        capabilityId: type,
        status: 'completed',
        attempts: 1,
        input: { intent: type, text, ...entities },
        createdAt: at + time + 2,
        updatedAt: at + time + 2,
        dependsOn: parentIntentId ? group[k - 1].id : undefined,
        receiptLog: { sessionId: session.id, intentId, taskId: id, items: [] },
      }
      progress(task, 'queued', time + 2)
      group.push(task)
      tasks.push(task)
    }
    progress(group[0], 'dispatched', 15)
    progress(group[3], 'dispatched', 16)
    progress(group[0], 'completed', 21)
    progress(group[1], 'waiting_approval', 25)
    progress(group[3], 'completed', 28)
    progress(group[1], 'approved', 1980)
    progress(group[1], 'queued', 1981)
    progress(group[1], 'dispatched', 1983)
    progress(group[1], 'completed', 1985)
    progress(group[2], 'dispatched', 1990)
    progress(group[2], 'completed', 1992)
    const reply = 'answer-' + i
    session.messages.push({
      role: 'assistant',
      id: reply,
      text: orderId + ' 已确认。营业时间为每天 9:00 至 21:00。',
      turnId: messageId,
      createdAt: at + 2100,
    })
    add('response.generated', 2100, { messageId: reply })
  }
  return { session, events: events.slice(-3000), tasks: tasks.reverse() }
}
