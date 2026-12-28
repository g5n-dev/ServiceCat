import { useMemo } from 'react'
import type { Session, Task } from '../shared'
import { lookupHistory } from '../lookupHistory'
export { lookupHistory, type LookupRecord } from '../lookupHistory'

export function useLookupHistory(session: Session, tasks: readonly Task[]) {
  return useMemo(() => lookupHistory(session, tasks), [session, tasks])
}
