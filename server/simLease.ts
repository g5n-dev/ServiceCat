import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { LeaseRequest } from './simRegistry.ts'

const ack = z.strictObject({
  epoch: z.int().positive(),
  ttl: z.int().min(1000).max(30000),
  resumed: z
    .strictObject({
      call: z.uuid(),
      elapsedMs: z
        .int()
        .min(0)
        .max(30 * 60000),
    })
    .optional(),
})
type Update<R = LeaseRequest> = R extends { epoch: number }
  ? Omit<R, 'holder' | 'epoch' | 'tenant' | 'device'>
  : never
const proof = (ticket: string) => createHash('sha256').update(ticket).digest('hex')
const fresh = () => randomBytes(32).toString('hex')

export function leaseClient(
  tenant: string,
  url = process.env.SERVICECAT_SIM_REGISTRY,
  key = process.env.SERVICECAT_SIM_REGISTRY_KEY,
) {
  if (!url && !key) return
  const target = URL.parse(url || '')
  if (
    !target ||
    target.username ||
    target.password ||
    target.hash ||
    target.search ||
    target.pathname !== '/' ||
    !(
      target.protocol === 'https:' ||
      (target.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname))
    ) ||
    !key ||
    !/^[a-zA-Z0-9_-]{32,128}$/.test(key)
  )
    throw Error('SIM 租约服务配置无效')
  const endpoint = new URL('/v1/lease', target)
  async function send(request: LeaseRequest) {
    const response = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(1200),
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
      body: JSON.stringify(request),
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw Error('SIM 租约不可用')
    }
    return ack.parse(await response.json())
  }
  return async function acquire(device: string, lost: () => void, resume?: string) {
    const id = { tenant, device, holder: randomUUID() }
    const replacement = resume ? fresh() : undefined
    // Start local expiry before the RPC. Network latency can only shorten a
    // lease. Include a second clock so suspend and wall-clock jumps fail closed.
    let start = performance.now(),
      wall = Date.now()
    const grant = await send({
      op: 'claim',
      ...id,
      ...(resume && replacement && { proof: proof(resume), replace: proof(replacement) }),
    })
    const ref = { ...id, epoch: grant.epoch }
    const budget = grant.ttl * 0.8
    let closed = false
    function expire() {
      if (closed) return
      closed = true
      clearInterval(timer)
      lost()
    }
    function valid() {
      return !closed && performance.now() - start < budget && Date.now() - wall < budget
    }
    if (!valid() || !!grant.resumed !== !!resume) throw Error('SIM 租约已过期')
    // Queue transitions in wire order. No coordinator I/O on the frame path.
    let serial = Promise.resolve()
    function update(change: Update) {
      const task = serial.then(async () => {
        if (!valid()) throw Error('expired')
        const next = performance.now(),
          nextWall = Date.now()
        const result = await send({ ...ref, ...change })
        if (result.epoch !== ref.epoch || !valid()) throw Error('expired')
        start = next
        wall = nextWall
      })
      serial = task.catch(expire)
      return task.then(
        () => valid(),
        () => false,
      )
    }
    let busy = false
    const timer = setInterval(
      () => {
        if (!valid()) return expire()
        if (busy || performance.now() - start < grant.ttl / 3) return
        busy = true
        void update({ op: 'renew' }).finally(() => {
          busy = false
        })
      },
      Math.min(250, grant.ttl / 5),
    ).unref()
    return {
      valid,
      epoch: grant.epoch,
      resumed: grant.resumed && { ...grant.resumed, ticket: replacement! },
      reserve: (call: string) => update({ op: 'reserve', call }),
      clear: (call: string) => update({ op: 'clear', call }),
      async connect(call: string) {
        const ticket = fresh()
        return (await update({ op: 'connect', call, ticket: proof(ticket) })) ? ticket : undefined
      },
      close(keep: boolean) {
        if (closed) return
        closed = true
        clearInterval(timer)
        return serial.then(() => send({ ...ref, op: 'release', keep })).catch(() => undefined)
      },
    }
  }
}
export type DeviceLease = Awaited<ReturnType<NonNullable<ReturnType<typeof leaseClient>>>>
