import { Waypoints } from 'lucide-react'
import type { Turn } from '../turns'
import { orchestration, controlCodes, controlLabels } from '../turnOrchestration'
import { useT } from './i18n'
import { stamp } from './ui'
import { openPlannerTrace, openVoicePath } from './navigation'
import { mergeLabel } from '../voiceOrchestration'

// Only the selected turn needs the secondary evidence. Acknowledgements of
// individual clips do not imply that an entire answer was heard.
export function TurnOrchestration({ turn }: { turn: Turn }) {
  const tr = useT()
  const { kind, source, reason, at } = orchestration(turn)
  const { input, responses, events } = turn
  const fallback =
    (kind === 'no_response' || kind === 'failed') &&
    input.caseInfo?.model?.failed &&
    responses.some((m) => m.role === 'assistant' && !m.streaming && m.model === '本地规则' && m.text.trim())
  const automated = turn.session.channel === 'sim'
  const stopped =
    automated && events.findLast((e) => e.type === 'sim.interrupted' && e.data.turnId === input.id)
  const played = automated && events.some((e) => e.type === 'sim.delivery' && e.data.turnId === input.id)
  const stop =
    stopped &&
    (stopped.data.stopMs ??
      events.findLast(
        (e) =>
          e.type === 'sim.local_stop' && e.data.turnId === input.id && e.data.clipId === stopped.data.clipId,
      )?.data.stopMs)
  const valid = at !== undefined && Number.isFinite(at) && at >= input.createdAt
  return (
    <section className="tt-route tt-control" data-control={kind} aria-label={tr('话轮编排')}>
      <div className="td-heading">
        <h3>
          <Waypoints size={16} />
          {tr('话轮编排')}
        </h3>
        {valid && (
          <time>
            {stamp(at, true)} · +{at - input.createdAt} ms
          </time>
        )}
      </div>
      <div className="tc-reason">
        <strong>
          {tr(controlLabels[kind])} · {controlCodes[kind]}
        </strong>
        <span>{tr(source)}</span>
      </div>
      <div>{tr(reason)}</div>
      {input.caseInfo?.voicePair && (
        <small>{tr(mergeLabel(input.caseInfo.voicePair.merge, input.caseInfo.voicePair.delivery))}</small>
      )}
      <button className="btn sm" onClick={() => openVoicePath(turn.session.id, input.id)}>
        <Waypoints size={14} />
        {tr('运行链路图')}
      </button>
      {input.caseInfo?.planning && (
        <button
          className="btn sm"
          onClick={() => openPlannerTrace(turn.session.id, input.id, input.caseInfo!.planning!.profile.id)}
        >
          <Waypoints size={14} />
          {tr('规划执行链路')}
        </button>
      )}
      {fallback && <small>{tr('本地规则已提交兜底回复')}</small>}
      {automated && (
        <small>
          {tr(stopped ? '终端播放被打断' : played ? '收到片段播放回执' : '暂无片段播放回执')}
          {typeof stop === 'number' &&
            Number.isFinite(stop) &&
            stop >= 0 &&
            ' · ' + tr('本地停播') + ' ' + stop + ' ms'}
        </small>
      )}
    </section>
  )
}
