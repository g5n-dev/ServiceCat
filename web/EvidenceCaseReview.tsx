import { useContext, useEffect, useRef, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import type { RunInfo, Sample } from '../evidence'
import {
  effectiveTag,
  hasConfirmedEntity,
  linksEntity,
  needsTagReview,
  reviewState,
  tagKey,
  type TagCounts,
  type TagGroup,
  type TagReport,
} from '../evidenceOntology'
import { pendingGroups, stateLabels, type QueueSelection } from './evidenceQueue'
import { splitEvidenceTags } from '../evidenceTags'
import type { OntologyNode } from '../ontology'
import { describe, OverrideForm, type ReviewProps, type ReviewTarget } from './EvidenceOverride'
import { ontologyPath, reviewMessage, TagReviewContext, writeReview, staleReport } from './evidenceReview'
import { useT } from './i18n'
import { api, ApiError, Modal } from './ui'
import './evidence-ontology.css'

export type CaseTarget = {
  sample: Sample
  side: 'A' | 'B'
  run: RunInfo
  aliasOf?: OntologyNode
  filterId?: string
}
type Loaded = { target: ReviewTarget; nodes: Map<string, OntologyNode> }

// A case may contain aliases for the same entity. Rebuild just this sample's
// set from all of its labels, including ignored and pending overrides.
function resolved({ target, nodes }: Loaded, groups = target.groups) {
  const applied = new Map<string, OntologyNode>()
  const counts: TagCounts = { unreviewed: 0, stale: 0, confirmed: 0, ignored: 0 }
  for (const item of groups) {
    const tag = effectiveTag(item, target.sample.id)
    counts[reviewState(tag.status)]++
    const node = tag.status === 'confirmed' && tag.nodeId && nodes.get(tag.nodeId)
    if (node) applied.set(node.id, node)
  }
  return { nodes: [...applied.values()], counts, groups }
}

function matches(g: TagGroup, context: CaseTarget) {
  return g.run === context.run.run && g.sampleIds.length === 1 && g.sampleIds[0] === context.sample.id
}

function prepare(data: TagReport, context: CaseTarget, preferred: string): Loaded {
  const { run, sample, side } = context
  const keys = new Set(splitEvidenceTags(sample.data.ontologyTags).map(tagKey))
  if (
    data.runRevision !== run.revision ||
    !data.groups.length ||
    data.groups.some((g) => !matches(g, context) || !keys.delete(tagKey(g.label))) ||
    keys.size
  )
    throw Error('样本信息不一致，请重新读取。')
  const groups = data.groups
  // Start with changed evidence, even if this sample's first tag is settled.
  const initial =
    groups.find((g) => tagKey(g.label) === preferred) ??
    groups.find((g) => needsTagReview(g, sample.id) || effectiveTag(g, sample.id).status === 'stale') ??
    groups.find((g) => !['confirmed', 'ignored'].includes(effectiveTag(g, sample.id).status)) ??
    groups[0]
  return {
    target: { sample, side, runRevision: run.revision, groups, initial },
    nodes: new Map(data.nodes.map((node) => [node.id, node])),
  }
}

export function ReloadComparison() {
  const tr = useT()
  const { reload } = useContext(TagReviewContext)
  const request = useRef<AbortController | null>(null)
  const [pending, wait] = useState(false)
  const [error, warn] = useState('')
  useEffect(() => () => request.current?.abort(), [])
  if (!reload) return <span>{tr('请返回知识星图重新选择批次。')}</span>
  const refresh = async () => {
    if (request.current) return
    const controller = (request.current = new AbortController())
    wait(true)
    warn('')
    try {
      await reload(AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]))
    } catch (error) {
      if (!controller.signal.aborted) warn(error instanceof Error ? error.message : '操作失败')
    } finally {
      if (!controller.signal.aborted) {
        request.current = null
        wait(false)
      }
    }
  }
  return (
    <>
      <button type="button" className="btn sm" disabled={pending} onClick={refresh}>
        <RefreshCw size={14} />
        {tr(pending ? '加载中' : '刷新批次')}
      </button>
      {error && <span>{tr(error)}</span>}
    </>
  )
}

export function EvidenceCaseReview({
  context,
  queue,
  onClose,
  onSaved,
  onRefresh,
}: {
  context: CaseTarget
  queue?: {
    selection: QueueSelection
    position: number
    size: number
    saved: number
    stale: boolean
    skip: () => void
  }
  onClose: (read?: ReturnType<typeof resolved>) => void
  onSaved: (result: ReturnType<typeof resolved>, message: string) => void
  onRefresh: (uncertain: boolean) => void
}) {
  const tr = useT()
  const { changed: notify } = useContext(TagReviewContext)
  const [loaded, show] = useState<Loaded>()
  const [failure, fail] = useState('')
  const [recheck, inspect] = useState('')
  const [attempt, retry] = useState(0)
  const preferred = useRef('')
  const [busy, lock] = useState(false)
  const writing = useRef<AbortController | null>(null)
  const { sample, run, aliasOf, filterId } = context
  // A stale run invalidates the pair. Skipping to the other side would
  // reuse its previous pairing and rule outcome against a different run.
  const issue = queue?.stale ? staleReport : failure
  const target = issue ? undefined : loaded?.target
  // Only narrow the form. Reconcile the parent with all the sample's labels,
  // including mappings to other entities with the same name.
  const groups =
    target && queue
      ? pendingGroups(target.groups, sample.id, queue.selection)
      : aliasOf
        ? target?.groups.filter((g) => linksEntity(g, sample.id, aliasOf.id))
        : filterId && target && !hasConfirmedEntity(target.groups, sample.id, filterId)
          ? []
          : target?.groups
  const prior = recheck && target?.groups.find((g) => tagKey(g.label) === recheck)
  const actual = prior && effectiveTag(prior, sample.id)
  const mapped = actual && actual.status === 'confirmed' && actual.nodeId && loaded?.nodes.get(actual.nodeId)
  useEffect(() => {
    const c = new AbortController()
    const params = new URLSearchParams({ run: run.run, runRevision: run.revision, sampleId: sample.id })
    api<TagReport>(
      ontologyPath + '/sample?' + params,
      undefined,
      'GET',
      AbortSignal.any([c.signal, AbortSignal.timeout(12000)]),
    )
      .then((result) => {
        if (!c.signal.aborted) show(prepare(result, context, preferred.current))
      })
      .catch((error) => {
        if (!c.signal.aborted)
          fail(error instanceof ApiError && error.status === 409 ? staleReport : error.message)
      })
    return () => {
      c.abort()
      writing.current?.abort()
    }
  }, [context, attempt, run, sample])

  const save: ReviewProps['save'] = async (group, action, node, id) => {
    if (!loaded || busy || writing.current || id !== sample.id || !groups?.includes(group)) return false
    const c = (writing.current = new AbortController())
    preferred.current = tagKey(group.label)
    lock(true)
    try {
      const next = await writeReview(
        group,
        run.revision,
        action,
        node,
        id,
        c.signal,
        'sample',
        aliasOf?.id ?? queue?.selection.entity ?? filterId,
      )
      if (c.signal.aborted) return false
      const value = effectiveTag(next, id)
      if (
        !matches(next, context) ||
        tagKey(next.label) !== preferred.current ||
        !next.revision ||
        next.revision === group.revision ||
        (action === 'confirm' && (value.status !== 'confirmed' || value.nodeId !== node?.id)) ||
        (action === 'ignore' && value.status !== 'ignored') ||
        (action === 'accept' && (value.status !== group.status || value.nodeId !== group.nodeId)) ||
        ((action === 'reset' || action === 'accept') && 'sampleId' in value)
      )
        throw new TypeError('样本信息不一致，请重新读取。')
      const updated = loaded.target.groups.map((item) => (item === group ? next : item))
      onSaved(resolved(loaded, updated), reviewMessage(group, action, next, id))
      // A continuous session owns advancement and refreshes the workspace on exit.
      if (!queue) notify()
      return !queue
    } catch (error) {
      if (c.signal.aborted) return false
      const conflict = error instanceof ApiError && error.status === 409
      if (conflict) fail('标签或批次已变化，本次未提交。')
      else if (
        error instanceof TypeError ||
        (error instanceof ApiError && (error.status >= 500 || error.status === 408))
      )
        fail('提交结果尚未确认，请重新读取后核对。')
      else throw error
      // A request may have committed even when the response was lost.
      // Reconcile the read-only views, never replay the write.
      if (queue) inspect(preferred.current)
      onRefresh(!conflict)
      notify()
      show(undefined)
      return false
    } finally {
      if (!c.signal.aborted) {
        writing.current = null
        lock(false)
      }
    }
  }
  return (
    <Modal
      title={tr(queue ? '连续复核' : '单样本复核')}
      width={570}
      onClose={() => {
        if (!writing.current) onClose(!queue && loaded && target ? resolved(loaded) : undefined)
      }}
    >
      {queue && (
        <div className="ec-progress">
          <span role="status">
            {tr('样本')} {queue.position} / {queue.size} · {tr('已保存操作')} {queue.saved}
          </span>
          <button
            type="button"
            className="ev-link"
            disabled={busy || !target}
            onClick={() => {
              if (target && !writing.current) queue.skip()
            }}
          >
            {tr('跳过此样本')}
          </button>
        </div>
      )}
      {aliasOf && target && loaded && (
        <div className="ec-alias">
          <b>
            {tr('关联标签')} · {groups?.length}
          </b>
          <span>{describe(loaded.nodes.get(aliasOf.id) ?? aliasOf, tr)}</span>
        </div>
      )}
      {prior && actual && (
        <p className="ec-recheck" role="status">
          {tr('重读结果')} · {prior.label} · {tr(stateLabels[reviewState(actual.status)])}
          {mapped && ' · ' + mapped.name + ' · #' + mapped.id.slice(-8)}
        </p>
      )}
      {loaded && target && groups ? (
        groups.length ? (
          <OverrideForm
            nodes={loaded.nodes}
            target={{
              ...target,
              groups,
              initial: groups.includes(target.initial) ? target.initial : groups[0],
            }}
            busy={busy}
            save={save}
            onClose={onClose}
          />
        ) : (
          <p role="status">
            {context.side} · {run.run} ·{' '}
            {aliasOf || filterId
              ? tr('此样本与所选实体已无有效关联。关闭后可查看最新处置。')
              : queue?.selection.entity &&
                  !hasConfirmedEntity(target.groups, sample.id, queue.selection.entity)
                ? tr('此样本与所选实体已无有效关联。可跳过此样本，或退出后调整筛选。')
                : tr('当前样本已无符合筛选的待处理标签。')}
          </p>
        )
      ) : issue ? (
        <div className="ec-failure" role="alert">
          <span>{tr(issue)}</span>
          {issue === staleReport ? (
            <ReloadComparison />
          ) : (
            <button
              className="btn sm"
              onClick={() => {
                fail('')
                retry((i) => i + 1)
              }}
            >
              <RefreshCw size={14} />
              {tr('重新读取')}
            </button>
          )}
        </div>
      ) : (
        <p role="status">{tr('正在读取复核依据…')}</p>
      )}
    </Modal>
  )
}
