const writeNames =
  /(?:cancel|refund|delete|address|create|payment|update|write|pay|transfer_money|modify|return|remove|send|dispatch)/i
export function isWrite(id: string) {
  return writeNames.test(id)
}

export const overridesMethod = (key: string) =>
  /^_*(?:x[-_])?(?:http[-_])?method(?:[-_]override)?$/i.test(key)

// A connector's idempotency flag only governs retries. It does not make
// the operation a read or exempt it from human review.
type Capability = Pick<import('./shared.ts').Capability, 'id' | 'risk' | 'kind' | 'method'>
export function isReadTransport(cap: Pick<Capability, 'kind' | 'method'>) {
  return cap.kind === 'sql' || (cap.kind === 'http' && cap.method === 'GET')
}

export function needsApproval(cap: Capability) {
  return cap.risk !== 'low' || isWrite(cap.id) || (cap.kind !== 'builtin' && !isReadTransport(cap))
}
