import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { environment } from './httpFixture.ts'

export const orderId = 'SC20260518',
  other = 'SC20260519',
  capabilityId = 'warehouse.service'
export const good = { orderId, operation: 'order.refund', status: 'refunded', success: true }
export const note = '核实记录 R-2468'
export async function fixture(t: TestContext) {
  const env = await environment(t)
  const { admin, guest } = env
  const traffic: { key: string; body: Record<string, string> }[] = []
  const response: { code: number; body: unknown; wait?: Promise<void> } = {
    code: 200,
    body: { ...good, orderId: other, message: '订单 ' + other + ' 已退款。' },
  }
  const peer = createServer(async (req, res) => {
    let raw = ''
    for await (const part of req) raw += part
    traffic.push({ key: String(req.headers['idempotency-key']), body: JSON.parse(raw) })
    if (response.wait) await response.wait
    if (!response.code) return res.destroy()
    res.writeHead(response.code, { 'content-type': 'application/json' }).end(JSON.stringify(response.body))
  }).listen(0, '127.0.0.1')
  await once(peer, 'listening')
  t.after(() => {
    peer.closeAllConnections()
    peer.close()
  })
  const addr = peer.address()
  assert.ok(addr && typeof addr !== 'string')
  const cap = {
    id: capabilityId,
    name: '仓库退款',
    description: '',
    kind: 'http',
    method: 'POST',
    risk: 'high',
    url: 'http://127.0.0.1:' + addr.port + '/refund',
    enabled: true,
    timeoutMs: 3000,
    idempotent: true,
  }
  await admin.call('/capabilities', cap)
  const agent = env.store.state.agents[0]
  await admin.call('/agents', { ...agent, capabilityIds: [...agent.capabilityIds, capabilityId] })
  const rule = env.store.state.rules.find((r) => r.type === 'order.refund')!
  await admin.call('/rules', { ...rule, capabilityId })
  await admin.call('/rules', {
    ...rule,
    capabilityId,
    id: 'alias-credit',
    type: 'service.credit',
    keywords: ['办理返款'],
    name: '办理返款',
  })
  async function open() {
    const { id } = await guest.call('/sessions', {}, 201)
    const session = () => env.store.getSession(id)!
    const jobs = () => env.store.state.tasks.filter((j) => j.sessionId === id)
    const send = async (text = '退款 ' + orderId) => {
      await guest.call('/sessions/' + id + '/messages', { text })
    }
    const current = () => jobs().find((j) => j.capabilityId === capabilityId)!
    const path = () => '/tasks/' + current().id
    const approve = async () => {
      await admin.call(path() + '/approve', {})
      const end = Date.now() + 6000
      while (['queued', 'running', 'verifying'].includes(current().status)) {
        if (Date.now() > end) assert.fail('外部任务没有结束')
        await delay(10)
      }
      return current()
    }
    const review = () => ({ outcome: 'executed', note, orderId, updatedAt: current().updatedAt })
    return { id, session, jobs, current, send, approve, path, review }
  }
  return { env, admin, guest, open, response, traffic, cap }
}
