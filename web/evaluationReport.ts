import { sequenceSeparator, type Evaluation } from '../routing'
import type { Sandbox, SandboxEvaluation } from '../sandbox'
import { ApiError, apiResponse } from './ui'

const limit = 8 * 1024 * 1024
const incomplete = '评测报告不完整或与用例不符，请重试。'
const tooLarge = '沙盒评估结果超过 8 MiB，请缩短模拟数据'
const uncertain = '未收到完整评测回执，结果可能已保存。请先核对列表。'

type Download = (percent: number) => void
type Formal = { evaluationVersion?: string; ids?: string[] }
type Simulation = { sandbox: Sandbox; signal: AbortSignal; onHeaders: (headers: Headers) => void }

// Fetch exposes decompressed bytes. Content-Length describes compressed wire
// bytes, so a plain connection may use it only as a fallback for older servers.
async function read(response: Response, sandbox: boolean, progress: Download, signal?: AbortSignal) {
  const declared =
    response.headers.get('X-ServiceCat-Report-Bytes') ??
    (!response.headers.has('Content-Encoding') ? response.headers.get('Content-Length') : null)
  const total = declared === null ? undefined : Number(declared)
  const reader = response.body?.getReader()
  if (!reader) throw Error(incomplete)
  const cancel = () => {
    void reader.cancel().catch(() => {})
  }
  let timer: number | undefined
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    if (total !== undefined && (!Number.isSafeInteger(total) || total < 2)) throw Error(incomplete)
    if (sandbox && total && total > limit) throw Error(tooLarge)
    const decoder = new TextDecoder('utf-8', { fatal: true })
    const parts: string[] = []
    let received = 0
    for (;;) {
      signal?.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) break
      received += value.byteLength
      if (sandbox && received > limit) throw Error(tooLarge)
      if (total !== undefined && received > total) throw Error(incomplete)
      parts.push(decoder.decode(value, { stream: true }))
      // Avoid a transient layout change on fast connections. For a stalled
      // reader, publish its last known position even if no more chunks arrive.
      if (total && received < total && timer === undefined) {
        timer = window.setTimeout(() => {
          timer = undefined
          if (!signal?.aborted && received < total) progress(Math.floor((100 * received) / total))
        }, 100)
      }
    }
    signal?.throwIfAborted()
    if (total !== undefined && received !== total) throw Error(incomplete)
    parts.push(decoder.decode())
    return JSON.parse(parts.join('')) as unknown
  } catch (error) {
    cancel()
    throw error
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
}

function sameOrigin(row: Evaluation, expected: Evaluation) {
  const a = row.origin,
    b = expected.origin
  if (!a || !b) return a === b
  if (a.kind === 'turn')
    return b.kind === 'turn' && a.sessionId === b.sessionId && a.messageId === b.messageId
  return (
    a.kind === 'evidence' &&
    b.kind === 'evidence' &&
    a.runId === b.runId &&
    a.sampleId === b.sampleId &&
    a.revision === b.revision
  )
}

function validSteps(row: SandboxEvaluation) {
  if (row.contextCount !== undefined && (!Number.isSafeInteger(row.contextCount) || row.contextCount < 0))
    return false
  if (row.contextError !== undefined && (typeof row.contextError !== 'string' || row.passed)) return false
  return (
    Array.isArray(row.steps) &&
    row.steps.every(
      (step) =>
        step &&
        typeof step.capabilityId === 'string' &&
        (step.status === 'simulated'
          ? Object.hasOwn(step, 'result') && step.error === undefined
          : (step.status === 'skipped' || step.status === 'failed') &&
            !row.passed &&
            typeof step.error === 'string'),
    )
  )
}

// A syntactically valid array can still be a stale, reordered or incomplete
// batch. Match against the captured definitions, never a later SSE snapshot.
function valid(rows: unknown, cases: Evaluation[], sandbox: boolean): rows is Evaluation[] {
  return (
    Array.isArray(rows) &&
    rows.length === cases.length &&
    cases.length > 0 &&
    rows.every((row, i) => {
      const item = cases[i]
      return (
        row &&
        row.id === item.id &&
        row.text === item.text &&
        row.expected === item.expected &&
        row.agentId === item.agentId &&
        sameOrigin(row, item) &&
        typeof row.actual === 'string' &&
        typeof row.passed === 'boolean' &&
        Number.isSafeInteger(row.at) &&
        (row.blockedReason === undefined || (typeof row.blockedReason === 'string' && !row.passed)) &&
        (!row.passed ||
          (item.expected.includes(sequenceSeparator)
            ? row.actual
            : row.actual.split(sequenceSeparator)[0]) === item.expected) &&
        (sandbox ? validSteps(row) : !Object.hasOwn(row, 'steps'))
      )
    })
  )
}

export function evaluationReport(
  cases: Evaluation[],
  request: Simulation,
  progress: Download,
): Promise<SandboxEvaluation[]>
export function evaluationReport(
  cases: Evaluation[],
  request: Formal,
  progress: Download,
): Promise<Evaluation[]>
export async function evaluationReport(
  cases: Evaluation[],
  request: Formal | Simulation,
  progress: Download,
) {
  const trial = 'sandbox' in request ? request : undefined
  if (trial && !trial.sandbox) throw Error('请先配置沙盒')
  try {
    const response = await apiResponse(
      '/evaluations/run',
      trial ? { sandbox: trial.sandbox } : request,
      'POST',
      trial?.signal,
      { 'X-ServiceCat-Report-Encoding': 'gzip' },
    )
    const data = await read(response, !!trial, progress, trial?.signal)
    if (!valid(data, cases, !!trial)) throw Error(incomplete)
    trial?.onHeaders(response.headers)
    return data
  } catch (error) {
    if (error instanceof ApiError || trial?.signal.aborted) throw error
    if (trial && error instanceof Error && error.message === tooLarge) throw error
    throw Error(trial ? incomplete : uncertain, { cause: error })
  }
}

export function downloadReport(rows: Evaluation[], kind: 'formal' | 'sandbox') {
  // The export follows the full run scope, independently of page and filters.
  const href = URL.createObjectURL(new Blob([JSON.stringify(rows)], { type: 'application/json' }))
  const link = document.createElement('a')
  link.href = href
  link.download = 'servicecat-' + kind + '-' + Date.now() + '.json'
  try {
    link.click()
  } finally {
    setTimeout(() => URL.revokeObjectURL(href), 1000)
  }
}
