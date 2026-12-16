import { useState } from 'react'
import { Check, Undo2 } from 'lucide-react'
import type { Sample } from '../evidence'
import { effectiveTag, needsTagReview, tagKey, type TagGroup, type TagOverride } from '../evidenceOntology'
import type { OntologyNode } from '../ontology'
import { ontologyLabels as types } from './ontologyLabels'
import { useT } from './i18n'
import { format, Modal } from './ui'
import { sampleTitle } from './EvidenceReport'
import { EvidenceDocument } from './EvidenceDocument'
import { EvidenceTrace } from './EvidenceTrace'

export type Action = 'confirm' | 'ignore' | 'reset' | 'accept'
export type NodeMap = Map<string, OntologyNode>
export type ReviewProps = {
  nodes: NodeMap
  busy: boolean
  save: (g: TagGroup, action: Action, node?: OntologyNode, sampleId?: string) => Promise<boolean>
}
export const labels = {
  unmatched: '未匹配',
  ambiguous: '重名候选',
  suggested: '待确认',
  confirmed: '已确认',
  ignored: '已忽略',
  stale: '需重新复核',
}
export const statusLabel = (g: TagGroup) =>
  g.status === 'ambiguous' && g.candidates.length < 2 ? '候选待核' : labels[g.status]
const sources = { tenant: '租户知识', platform: '平台知识', rule: '规则', shared: '共享', manual: '手动' }
export function describe(n: OntologyNode, tr: ReturnType<typeof useT>) {
  return [n.name, tr(types[n.type]), tr(sources[n.source]), '#' + n.id.slice(-8)].join(' · ')
}

export function EntityPicker({
  group,
  nodes,
  id,
  choose,
}: {
  group: TagGroup
  nodes: NodeMap
  id: string
  choose: (id: string) => void
}) {
  const tr = useT()
  const [q, search] = useState('')
  const needle = tagKey(q)
  const options = [...nodes.values()]
    .filter((n) => !needle || n.id === id || n.id === needle || tagKey(describe(n, tr)).includes(needle))
    .sort((a, b) => Number(group.candidates.includes(b.id)) - Number(group.candidates.includes(a.id)))
  return (
    <div className="eo-choose">
      <input
        type="search"
        aria-label={tr('搜索本体实体')}
        placeholder={tr('搜索本体实体')}
        value={q}
        onChange={(e) => {
          search(e.target.value)
          choose('')
        }}
      />
      <select aria-label={tr('映射实体')} value={id} onChange={(e) => choose(e.target.value)}>
        <option value="">{tr('选择本体实体')}</option>
        {options.map((n) => (
          <option key={n.id} value={n.id}>
            {group.candidates.includes(n.id) ? tr('同名') + ' · ' : ''}
            {describe(n, tr)}
          </option>
        ))}
      </select>
    </div>
  )
}

export type ReviewTarget = {
  sample: Sample
  runRevision: string
  side: 'A' | 'B'
  groups: TagGroup[]
  initial: TagGroup
}

type OverrideProps = ReviewProps & { target: ReviewTarget; onClose: () => void }

export function OverrideDialog(props: OverrideProps) {
  const tr = useT()
  return (
    <Modal
      title={tr('单样本复核')}
      width={570}
      onClose={() => {
        if (!props.busy) props.onClose()
      }}
    >
      <OverrideForm {...props} />
    </Modal>
  )
}

export function OverrideForm({ target, save, busy, nodes, onClose }: OverrideProps) {
  const tr = useT()
  const { sample, side, groups, initial, runRevision } = target
  const [group, select] = useState(initial)
  const [id, choose] = useState('')
  const [error, fail] = useState('')
  const selected = nodes.get(id)
  const value = effectiveTag(group, sample.id)
  const mapped = value.nodeId ? nodes.get(value.nodeId) : undefined
  const preview = selected?.type === 'document' ? selected : mapped
  const custom = 'sampleId' in value
  const increment = needsTagReview(group, sample.id)
  const canAccept =
    increment &&
    !custom &&
    !!group.revision &&
    (group.status === 'ignored' ||
      (group.status === 'confirmed' && !!group.nodeId && nodes.has(group.nodeId)))
  const masked = custom && group.pendingSampleIds?.includes(sample.id)
  const trace = new URLSearchParams({
    run: group.run,
    sampleId: sample.id,
    label: group.label,
    runRevision,
    revision: group.revision ?? 'none',
  }).toString()
  const status = (item: TagGroup | TagOverride) => {
    const n = item.status === 'confirmed' && item.nodeId ? nodes.get(item.nodeId) : undefined
    if (n) return describe(n, tr)
    return tr('sampleId' in item ? labels[item.status] : statusLabel(item))
  }
  async function submit(action: Action) {
    fail('')
    try {
      if (await save(group, action, action === 'confirm' ? selected : undefined, sample.id)) onClose()
    } catch (e) {
      fail(e instanceof Error ? e.message : '操作失败')
    }
  }
  return (
    <div className="eo eo-override" aria-busy={busy}>
      <div className="eo-row">
        <b className={side === 'A' ? 'eo-a' : 'eo-b'}>{side}</b>
        <strong>{group.run}</strong>
        <span>
          · {tr('样本标识')} {sampleTitle(sample)}
        </span>
      </div>
      <p>
        {sample.data.userText || sample.data.reference || sample.data.transcript || sample.data.reply || '—'}
      </p>
      <label className="field">
        {tr('复核标签')}
        <select
          aria-label={tr('复核标签')}
          value={group.label}
          disabled={busy || groups.length === 1}
          onChange={(e) => {
            select(groups.find((g) => g.label === e.target.value)!)
            choose('')
            fail('')
          }}
        >
          {groups.map((g) => (
            <option key={g.label} value={g.label}>
              {g.label}
              {needsTagReview(g, sample.id) ? ' · ' + tr('增量待复核') : ''}
            </option>
          ))}
        </select>
        <small className="eo-selected-label">{group.label}</small>
      </label>
      <div className="eo-decision">
        <small>{tr('批次默认值')}</small>
        <span>{status(group)}</span>
        <small>{tr('当前样本')}</small>
        {custom ? (
          <span>
            <b>{tr(value.status === 'stale' ? '待复核例外' : '样本例外')}</b> · {status(value)}
            <small>
              {value.by} · {format(value.at)}
            </small>
          </span>
        ) : increment ? (
          <span className="eo-pending">
            {tr('增量待复核')} · {tr('批次默认值尚未生效')}
          </span>
        ) : (
          <span>{tr('跟随批次')}</span>
        )}
      </div>
      {preview?.type === 'document' && (
        <EvidenceDocument
          key={preview.revision}
          node={preview}
          choose={value.documentChanged && preview === mapped ? choose : undefined}
          busy={busy}
        />
      )}
      <EvidenceTrace key={trace} query={trace} sample={sample} />
      {masked && <small className="eo-pending">{tr('此样本不在已确认范围内。移除例外后仍需复核。')}</small>}
      {canAccept && (
        <div className="eo-row eo-accept">
          <button type="button" className="btn primary sm" disabled={busy} onClick={() => submit('accept')}>
            <Check size={14} />
            {tr('此样本沿用默认值')}
          </button>
          <small>
            {tr(group.status === 'ignored' ? '沿用忽略，后续跟随批次调整。' : '沿用映射，后续跟随批次调整。')}
          </small>
        </div>
      )}
      <small>
        {tr(
          increment
            ? '下方的「确认映射」或「仅此样本忽略」将创建例外，不再跟随批次。'
            : '只更改此样本的选中标签。请核对实体的类型、来源和 ID。',
        )}
      </small>
      <EntityPicker key={group.label} group={group} nodes={nodes} id={id} choose={choose} />
      {selected && <span className="eo-target">{describe(selected, tr)}</span>}
      {error && <span role="alert">{tr(error)}</span>}
      <div className="eo-row">
        <button
          className={canAccept ? 'btn' : 'btn primary'}
          disabled={busy || !selected?.revision}
          onClick={() => submit('confirm')}
        >
          <Check size={15} />
          {tr('确认映射')}
        </button>
        <button
          className="btn"
          disabled={busy || (custom && value.status === 'ignored')}
          onClick={() => submit('ignore')}
        >
          {tr('仅此样本忽略')}
        </button>
        {custom && (
          <button className="btn" disabled={busy} onClick={() => submit('reset')}>
            <Undo2 size={14} />
            {tr('恢复跟随批次')}
          </button>
        )}
      </div>
    </div>
  )
}
