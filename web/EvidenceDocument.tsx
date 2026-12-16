import { useEffect, useState, useRef } from 'react'
import { BookOpen, ChevronDown } from 'lucide-react'
import type { Article } from '../knowledge'
import type { OntologyNode } from '../ontology'
import { useT } from './i18n'
import { api, ApiError } from './ui'

type Current = Omit<Article, 'id'> & { status: 'draft' | 'modified' | 'published' }
const statuses = { draft: '当前草稿', modified: '已修改的草稿', published: '已发布' }

// Keep the document in the open panel only. A preview is not an approval.
// Fetch and confirm against the exact same revision, even after a revert.
export function EvidenceDocument({
  node,
  choose,
  busy,
  onStale,
}: {
  node: OntologyNode
  choose?: (id: string) => void
  busy?: boolean
  onStale?: (message: string) => void
}) {
  const tr = useT()
  const toggle = useRef<HTMLButtonElement>(null)
  const [reading, open] = useState(false)
  const [doc, display] = useState<Current>()
  const [error, fail] = useState('')
  const [attempt, retry] = useState(0)
  const { source, id, revision } = node
  useEffect(() => {
    if (!reading || !revision) return
    const c = new AbortController()
    const params = new URLSearchParams({ scope: source, nodeId: id, nodeRevision: revision })
    api<Current>(
      '/knowledge/review-document?' + params,
      undefined,
      'GET',
      AbortSignal.any([c.signal, AbortSignal.timeout(12000)]),
    )
      .then((value) => {
        if (!c.signal.aborted) display(value)
      })
      .catch((e) => {
        if (c.signal.aborted) return
        if (onStale && e instanceof ApiError && e.status === 409) return onStale(e.message)
        fail(e.message)
      })
    return () => c.abort()
  }, [source, id, revision, reading, attempt, onStale])
  return (
    <div className="eo-doc">
      <div className="eo-row">
        {choose && <strong>{tr('文档已改版')}</strong>}
        <span>
          {tr(source === 'platform' ? '平台知识' : '租户知识')} · {node.name} · #{id.slice(-8)}
        </span>
        <button
          type="button"
          className="ev-link"
          ref={toggle}
          aria-expanded={reading}
          onClick={() => {
            open(!reading)
            display(undefined)
            fail('')
          }}
        >
          <BookOpen size={14} />
          {tr(reading ? '收起文档' : '核对当前版本')}
          <ChevronDown size={13} />
        </button>
      </div>
      {reading &&
        (error ? (
          <div className="eo-row" role="alert">
            {tr(error)}
            <button
              type="button"
              className="ev-link"
              onClick={() => {
                fail('')
                retry((n) => n + 1)
              }}
            >
              {tr('重试')}
            </button>
          </div>
        ) : !doc ? (
          <small role="status">{tr('加载中')}</small>
        ) : (
          <>
            <div className="eo-row">
              <span className="tag">{tr(statuses[doc.status])}</span>
              <b>{doc.title}</b>
              <small>{[doc.category, ...(doc.keywords ?? [])].filter(Boolean).join(' · ')}</small>
            </div>
            <div className="eo-doc-body" role="region" aria-label={doc.title} tabIndex={0}>
              {doc.content}
            </div>
            {choose && (
              <div className="eo-row">
                <button
                  type="button"
                  className="btn sm"
                  disabled={busy}
                  onClick={() => {
                    choose(id)
                    toggle.current?.focus({ preventScroll: true })
                    open(false)
                    display(undefined)
                  }}
                >
                  {tr('选用此版本')}
                </button>
                <small>{tr('选用后仍需确认映射。')}</small>
              </div>
            )}
          </>
        ))}
    </div>
  )
}
