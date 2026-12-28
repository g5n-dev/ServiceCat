import { currentDraft, seedVisitState, navigateHash } from './navigation'
import { dashboardFilter, carryFilter } from './DashboardFilter'
import { useState } from 'react'
import type { PageProps } from './ui'

// Search can contain personal information. Keep it in memory, indexed by an
// opaque visit ID. Navigation already scopes and clears drafts on logout.
export function useOpRoute({ page, id }: PageProps) {
  const [, redraw] = useState(0)
  const params = new URLSearchParams(location.hash.split('?')[1])
  const q = currentDraft<string>('operations.search') ?? ''
  function change(
    target: string | undefined,
    filters: Record<string, string | undefined>,
    search = q,
    replace = false,
  ) {
    const next = new URLSearchParams()
    for (const [name, value] of Object.entries(filters)) if (value) next.set(name, value)
    const hash = '#' + page + (target ? '/' + target : '') + (next.size ? '?' + next : '')
    const scope = dashboardFilter()
    if (hash !== location.hash) navigateHash(hash, replace)
    if (page === 'executions' && !replace) carryFilter(scope)
    seedVisitState('operations.search', search)
    redraw((n) => n + 1)
  }
  return { id, params, q, change }
}
