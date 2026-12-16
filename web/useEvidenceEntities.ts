import { useEffect, useState, useRef } from 'react'
import type { EvidenceReport } from '../evidence'
import type { ConfirmedTags, TagCounts } from '../evidenceOntology'
import { invalidIndex, prepareQueue, unpackQueue, type CompactQueue } from '../evidenceCompact'
import type { OntologyNode } from '../ontology'
import { api } from './ui'
import { staleReport } from './evidenceReview'

export type EntityIndex = Map<string, OntologyNode[]>

function confirmed(data: ConfirmedTags) {
  const options: OntologyNode[] = []
  const bySample: EntityIndex = new Map()
  for (const { sampleIds, ...node } of data.nodes) {
    options.push(node)
    for (const id of sampleIds) {
      const list = bySample.get(id) ?? []
      list.push(node)
      bySample.set(id, list)
    }
  }
  return { bySample, options, queue: data.queue }
}

// The comparison already has the labels. Reconstruct the unreviewed counts
// from the same snapshot, never from a different run with the same name.
export function useEvidenceEntities(r: EvidenceReport, example?: boolean) {
  const tagged = !example && (r.a.some((s) => s.data.ontologyTags) || r.b.some((s) => s.data.ontologyTags))
  const [index, set] = useState<ReturnType<typeof confirmed>>()
  const [error, warn] = useState('')
  const [attempt, reload] = useState(0)
  const [loading, wait] = useState(tagged)
  const current = useRef<AbortController | null>(null)
  function retry() {
    current.current?.abort()
    wait(true)
    reload((n) => n + 1)
  }
  useEffect(() => {
    if (!tagged) return
    const c = (current.current = new AbortController())
    const other = r.other?.run
    wait(true)
    warn('')
    const signal = AbortSignal.any([c.signal, AbortSignal.timeout(12000)])
    const response = api<CompactQueue>(
      '/evidence/ontology?' +
        new URLSearchParams({
          run: r.run.run,
          view: 'confirmed',
          queue: '1',
          layout: 'compact',
          ...(other && { other }),
        }),
      undefined,
      'GET',
      signal,
    )
    Promise.all([response, prepareQueue(r, signal)])
      .then(([d]) => {
        if (c.signal.aborted) return
        signal.throwIfAborted()
        if (!d?.runRevision || !!r.other !== !!d.otherRevision) throw Error(invalidIndex)
        if (d.runRevision !== r.run.revision || d.otherRevision !== r.other?.revision) {
          set(undefined)
          throw Error(staleReport)
        }
        set(confirmed(unpackQueue(d, r)))
        wait(false)
      })
      .catch((e) => {
        if (!c.signal.aborted) {
          c.abort()
          warn(e.message)
          wait(false)
        }
      })
    return () => c.abort()
  }, [tagged, r, attempt])
  function reviewed(sampleId: string, nodes: OntologyNode[], counts: TagCounts, defer = false) {
    // The server has already committed this decision. Do not let an earlier
    // in-flight index replace it, even if the background refresh later fails.
    current.current?.abort()
    set((previous) => {
      if (!previous) return
      const bySample = new Map(previous.bySample)
      if (nodes.length) bySample.set(sampleId, nodes)
      else bySample.delete(sampleId)
      const options = new Map<string, OntologyNode>()
      for (const list of bySample.values()) for (const n of list) options.set(n.id, n)
      const queue = previous.queue && { ...previous.queue, [sampleId]: counts }
      return { bySample, options: [...options.values()], queue }
    })
    if (!defer) retry()
  }
  return {
    loading,
    tagged,
    index,
    error,
    reviewed,
    retry,
  }
}
