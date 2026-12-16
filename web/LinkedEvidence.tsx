import { useEffect, useState } from 'react'
import { ArrowUpRight, Layers3, RefreshCw } from 'lucide-react'
import type { LinkedRuns } from '../evidenceOntology'
import type { OntologyNode } from '../ontology'
import { api, Modal } from './ui'
import { navigateHash, seedVisitState, useVisitState } from './navigation'
import { entityFilter, graphLink, sameBatch } from './evidenceLinks'
import { ontologyLabels } from './ontologyLabels'
import { useT } from './i18n'

export function LinkedEvidence({ node }: { node: OntologyNode }) {
  const tr = useT()
  const [active, open] = useVisitState('kb.linked.evidence', '')
  return (
    <>
      <button className="ks-doc" onClick={() => open(node.id)}>
        <Layers3 size={14} />
        {tr('外部评测案例')}
      </button>
      {active === node.id && <Runs key={node.id} node={node} close={() => open('')} />}
    </>
  )
}

type Entry = LinkedRuns['runs'][number]

function Runs({ node, close }: { node: OntologyNode; close: () => void }) {
  const tr = useT()
  const [pin, select] = useVisitState<(Pick<Entry, 'run' | 'revision'> & { nodeId: string }) | undefined>(
    'kb.linked.baseline',
    undefined,
  )
  const [data, show] = useState<LinkedRuns>()
  const [attempt, retry] = useState(0)
  const [error, fail] = useState('')
  useEffect(() => {
    const c = new AbortController()
    fail('')
    api<LinkedRuns>(
      '/evidence/ontology/links?' +
        new URLSearchParams({ nodeId: node.id, ...(node.type === 'document' && { include: 'changes' }) }),
      undefined,
      'GET',
      AbortSignal.any([c.signal, AbortSignal.timeout(12000)]),
    )
      .then((v) => {
        if (!c.signal.aborted) show(v)
      })
      .catch((e) => {
        if (!c.signal.aborted) fail(e.message)
      })
    return () => c.abort()
  }, [node.id, node.type, attempt])
  const baseline = pin?.nodeId === node.id ? data?.runs.find((item) => sameBatch(pin, item)) : undefined
  function enter(primary: Pick<Entry, 'run' | 'revision'>, secondary?: Entry, review = false) {
    navigateHash('evaluations?tab=evidence')
    seedVisitState('ev.view', 'ontology')
    seedVisitState('ev.node', entityFilter(node))
    if (review)
      seedVisitState('ev.pendingDocument', {
        id: node.id,
        name: node.name,
        run: primary.run,
        revision: primary.revision,
      })
    seedVisitState('ev.runs', { run: primary.run, other: secondary?.run ?? '' })
    seedVisitState('ev.link.origin', graphLink(node.id, primary, secondary))
  }
  return (
    <Modal onClose={close} title={tr('外部评测案例')} width={580}>
      <div className="ks-linked">
        <div className="ks-linked-title">
          <div>
            <b>{node.name}</b>{' '}
            <small>
              {tr(ontologyLabels[node.type])} · #{node.id.slice(-8)}
            </small>
          </div>
          <button
            className="icon-btn"
            title={tr('刷新')}
            aria-label={tr('刷新')}
            disabled={!data || !!error}
            onClick={() => {
              show(undefined)
              retry((n) => n + 1)
            }}
          >
            <RefreshCw size={14} />
          </button>
        </div>
        <p>{tr('仅统计已确认且仍有效的标签映射。同一样本有多个匹配标签时只计一次。')}</p>
        {!!data?.changes?.length && (
          <div className="ks-doc-changes">
            <b>{tr('文档改版待复核')}</b>
            <p>{tr('按标签去重，含批次默认值和样本例外。旧版关联不计入已确认样本。')}</p>
            {data.changes.map((item) => (
              <button key={item.revision} className="ks-item" onClick={() => enter(item, undefined, true)}>
                <span>
                  {item.run}
                  <small>
                    {item.labels.slice(0, 5).join(' · ')}
                    {item.labels.length > 5 ? ' +' + (item.labels.length - 5) : ''}
                  </small>
                </span>
                <span className="tag orange">
                  {tr('复核标签')} {item.labels.length} <ArrowUpRight size={13} />
                </span>
              </button>
            ))}
          </div>
        )}
        {error ? (
          <p role="alert">
            {tr(error)}{' '}
            <button className="btn sm" onClick={() => retry((n) => n + 1)}>
              {tr('重试')}
            </button>
          </p>
        ) : !data ? (
          <p role="status">{tr('加载中')}</p>
        ) : !data.runs.length ? (
          <p>{tr('当前实体没有已确认的评测样本。')}</p>
        ) : (
          data.runs.map((item) => {
            const { run, count, labels, revision } = item
            const active = baseline === item
            return (
              <div key={revision} className="ks-linked-run" data-active={active}>
                <button className="ks-item" onClick={() => enter(item)}>
                  <span>
                    {active && <span className="tag green">A</span>} {run}
                    <small>
                      {labels.slice(0, 5).join(' · ')}
                      {labels.length > 5 ? ' +' + (labels.length - 5) : ''}
                    </small>
                  </span>
                  <span className="tag green">
                    {tr('样本')} {count} <ArrowUpRight size={13} />
                  </span>
                </button>
                {(data.runs.length > 1 || active) && (
                  <button
                    className={baseline && !active ? 'btn sm primary' : 'btn sm'}
                    onClick={() => {
                      if (active) select(undefined)
                      else if (baseline) enter(baseline, item)
                      else select({ nodeId: node.id, run, revision })
                    }}
                  >
                    {tr(active ? '取消基准' : baseline ? '与基准对比' : '设为基准')}
                  </button>
                )}
              </div>
            )
          })
        )}
      </div>
    </Modal>
  )
}
