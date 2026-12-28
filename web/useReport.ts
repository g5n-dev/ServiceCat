import { useEffect, useState, useMemo } from 'react'
import { seedVisitState, useVisitState } from './navigation'
import { matchesSource, type Source } from './adminData'
import type { PageProps } from './ui'
import { ranges, type Range } from './overviewData'

// A saved layout is a default. A slow response must never overwrite an
// explicit period or the filters restored from a history entry.
export function useReport({ state, go, page }: PageProps) {
  const overview = page === 'overview'
  const [choice, setRange] = useVisitState<Range | undefined>('report.range', undefined)
  const [defaultRange, setDefault] = useVisitState<Range>('report.default', 'hour')
  const range = choice ?? defaultRange
  const [source, setSource] = useVisitState<Source>('report.source', 'all')
  const [filter, setAgent] = useVisitState('report.agent', '')
  const agent = filter && state.agents.some((a) => a.id === filter) ? filter : ''
  const [time, update] = useState(Date.now)
  useEffect(() => {
    const timer = window.setInterval(() => update(Date.now()), 30000)
    return () => clearInterval(timer)
  }, [])

  const latest = useMemo(() => state.sessions.reduce((t, s) => Math.max(t, s.updatedAt), 0), [state.sessions])
  const now = Math.max(time, latest)
  const cutoff = now - ranges[range]
  const matching = useMemo(
    () => state.sessions.filter((s) => matchesSource(s, source) && (!agent || s.agentId === agent)),
    [state.sessions, source, agent],
  )
  const scope = JSON.stringify([source, range, agent])
  function openInsights() {
    go('insights')
    seedVisitState('report.range', range)
    seedVisitState('report.source', source)
    seedVisitState('report.agent', agent)
  }
  return {
    filters: { overview, agent, agents: state.agents, range, source, setSource, setRange, setAgent, go },
    openInsights,
    matching,
    scope,
    now,
    range,
    cutoff,
    setRange,
    setDefault,
    all: source === 'all' && !agent,
  }
}
