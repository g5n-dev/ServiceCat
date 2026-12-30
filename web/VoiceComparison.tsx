import { useState } from 'react'
import { ChevronLeft, ChevronRight, Download } from 'lucide-react'
import type { ApmTurn } from '../sessionApm'
import { useT } from './i18n'
import { download } from './OperationControls'
import { stamp } from './ui'
import { voiceNodeKeys, voiceNodes, pathStatus, pathStatusIcon, type VoiceNode } from './VoiceGraph'
import { voicePath, voiceReportSet } from './voicePath'

// Build only the visible page. A long-running call can have thousands of
// events, including standalone ASR failures without a corresponding input.
const pageSize = 12
function cellStatus(item: ApmTurn, path: ReturnType<typeof voicePath>, id: VoiceNode) {
  const { state } = path.nodes[id]
  if (
    id === 'business' &&
    state === 'pending' &&
    item.turn?.jobs.some((job) => job.status === 'waiting_approval')
  )
    return '待审批'
  if (id === 'reflex' && path.pair) {
    if (state === 'active' && path.pair.merge !== 'waiting')
      return path.nodes.reflex.forwarded ? '已采用' : '未采用'
    if (state === 'skipped' && path.pair.outcome === 'cancelled') return '已取消'
  }
  if (id === 'output' && path.reports.reply) {
    if (state === 'active' && path.reports.reply.phase === 'ended') return '报告播完'
    if (state === 'pending' && path.reports.reply.phase === 'playing') return '已开始播放'
  }
  return pathStatus(state)
}
export function VoiceComparison({
  groups,
  index,
  pick,
}: {
  groups: ApmTurn[]
  index: number
  pick: (group: ApmTurn, node: VoiceNode) => void
}) {
  const tr = useT()
  const [page, selectPage] = useState<number>()
  const pages = Math.ceil(groups.length / pageSize)
  const current = Math.min(page ?? Math.floor(Math.max(0, index) / pageSize), pages - 1)
  const start = current * pageSize
  const rows = groups.slice(start, start + pageSize).map((item) => ({
    item,
    name: item.turn ? tr('轮次') + ' ' + item.turn.ordinal : tr('独立链路'),
    path: voicePath(item, tr),
  }))
  return (
    <section className="panel vt-compare" aria-label={tr('轮次对比')}>
      <div className="vt-compare-tools">
        <b>{tr('轮次对比')}</b>
        <span>{tr('从新到旧排列，选择任一节点查看该轮记录。')}</span>
        {pages > 1 && (
          <div className="vs-nav">
            <button
              className="icon-btn"
              aria-label={tr('上一页')}
              disabled={!current}
              onClick={() => selectPage(current - 1)}
            >
              <ChevronLeft size={15} />
            </button>
            {current + 1} / {pages}
            <button
              className="icon-btn"
              aria-label={tr('下一页')}
              disabled={current + 1 === pages}
              onClick={() => selectPage(current + 1)}
            >
              <ChevronRight size={15} />
            </button>
          </div>
        )}
        <button
          className="vs-link"
          title={tr('仅导出本页各轮的脱敏摘要，顺序与表格一致。')}
          onClick={() => download(voiceReportSet(rows.map((r) => r.path)), 'servicecat-voice-path-set')}
        >
          <Download size={14} />
          {tr('导出本页摘要')} ({rows.length})
        </button>
      </div>
      <div className="vt-matrix">
        <table aria-label={tr('轮次对比')}>
          <thead>
            <tr>
              <th scope="col">{tr('轮次')}</th>
              {voiceNodeKeys.map((id) => (
                <th scope="col" key={id}>
                  {tr(voiceNodes[id][0])}
                </th>
              ))}
              <th scope="col">{tr('回复耗时')}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ item, name, path }, i) => {
              const ms = path.elapsed
              const time = stamp(item.at, true)
              return (
                <tr key={item.id} aria-current={index === start + i ? 'true' : undefined}>
                  <th scope="row">
                    {name}
                    <time>{time}</time>
                  </th>
                  {voiceNodeKeys.map((id) => {
                    const { state, text, note } = path.nodes[id]
                    const Icon = pathStatusIcon(state)
                    const status = tr(cellStatus(item, path, id))
                    const label = [name, time, tr(voiceNodes[id][0]), status, text, note]
                      .filter(Boolean)
                      .join(' · ')
                    return (
                      <td key={id}>
                        <button
                          data-state={state}
                          aria-label={label}
                          title={label}
                          onClick={() => pick(item, id)}
                        >
                          <Icon size={14} />
                          {status}
                        </button>
                      </td>
                    )
                  })}
                  <td>{ms === undefined ? '—' : Math.round(ms) + ' ms'}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </section>
  )
}
