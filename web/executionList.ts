import type { Session, Task } from '../shared'

const sections = [
  { key: 'all', name: '全部', statuses: [] },
  { key: 'approval', name: '待审批', statuses: ['waiting_approval'] },
  { key: 'receipts', name: '端侧待审', statuses: [] },
  { key: 'live', name: '进行中', statuses: ['running', 'verifying', 'queued', 'paused'] },
  { key: 'issues', name: '异常', statuses: ['failed', 'uncertain'] },
  { key: 'done', name: '已完成', statuses: ['completed'] },
  { key: 'cancelled', name: '已取消', statuses: ['cancelled'] },
]
const byStatus = new Map(sections.flatMap((s) => s.statuses.map((status) => [status, s.key] as const)))
const basic = sections.filter((s) => s.key !== 'receipts')

// Counts and results use one predicate. Receipt review is a subset of approval,
// and the receipt ID must never be searchable outside the admin view.
export function executionList(
  tasks: readonly Task[],
  sessions: ReadonlyMap<string, Session>,
  names: ReadonlyMap<string, string>,
  admin: boolean,
  options: { cap: string; query: string; section: string | null },
) {
  const groups = admin && tasks.some((t) => t.receipt) ? sections : basic
  const tab = groups.find((g) => g.key === options.section)?.key ?? 'all'
  const needle = options.query.trim().toLowerCase()
  const counts = new Map<string, number>()
  const capabilities = new Set<string>()
  const rows: Task[] = []
  for (const t of tasks) {
    capabilities.add(t.capabilityId)
    if (options.cap && options.cap !== t.capabilityId) continue
    if (
      needle &&
      ![
        t.id,
        t.sessionId,
        t.capabilityId,
        names.get(t.capabilityId),
        sessions.get(t.sessionId)?.name,
        t.input.orderId,
        admin ? t.receipt?.receiptId : undefined,
      ]
        .join(' ')
        .toLowerCase()
        .includes(needle)
    )
      continue
    const group = byStatus.get(t.status)
    const receipt = admin && group === 'approval' && !!t.receipt && !t.receipt.review
    counts.set('all', (counts.get('all') ?? 0) + 1)
    if (group) counts.set(group, (counts.get(group) ?? 0) + 1)
    if (receipt) counts.set('receipts', (counts.get('receipts') ?? 0) + 1)
    if (tab === 'all' || group === tab || (tab === 'receipts' && receipt)) rows.push(t)
  }
  const tabs = groups.map(({ key, name }) => ({ key, name, count: counts.get(key) ?? 0 }))
  return { rows, tabs, tab, capabilities: [...capabilities] }
}
