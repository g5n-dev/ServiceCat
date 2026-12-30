import { ListChecks } from 'lucide-react'
import type { Turn } from '../turns'
import { useT } from './i18n'

const speech = {
  low: '转写分数偏低',
  conflict: '转写候选不一致',
  accepted: '按首选转写继续',
  equivalent: '等价只读候选已合并',
}
const reasons = {
  choice: '多项业务待选择',
  collision: '触发词冲突',
  slots: '业务参数待核实',
  competing: '变更请求互斥',
}

export function TurnDecisions({ turn }: { turn: Turn }) {
  const tr = useT()
  const assessment = turn.input.caseInfo?.recognition
  const score = assessment?.minSegmentConfidence ?? assessment?.confidence
  const decisions = new Set<string>()
  for (const { disambiguation } of turn.intents) {
    if (disambiguation)
      decisions.add(tr(reasons[disambiguation.reason]) + ' · ' + disambiguation.candidates.join(' / '))
  }
  // Only inspect receipts tied to this input. Historical settings must never
  // be filled from today's active model, even after event rotation.
  const synthesis = new Set<string>()
  let asr = turn.input.caseInfo?.voiceRouting?.input === 'asr'
  for (const { type, data } of turn.events) {
    if (type === 'asr.completed' && data.realtime !== true) asr = true
    if (type === 'tts.completed' && data.turnId === turn.input.id && typeof data.model === 'string') {
      synthesis.add(
        [data.manual === true && tr('手动重听'), data.provider, data.model, data.voice, data.modelId]
          .filter((v) => typeof v === 'string' && v)
          .join(' · '),
      )
    }
  }
  if (!assessment && !asr && !decisions.size && !synthesis.size) return null
  const ask = decisions.size > 0 || assessment?.decision === 'low' || assessment?.decision === 'conflict'
  return (
    <>
      {(assessment || asr || decisions.size > 0) && (
        <section className="tt-route" aria-label={tr('识别与意图消歧')}>
          <div className="td-heading">
            <h3>
              <ListChecks size={16} />
              {tr('识别与意图消歧')}
            </h3>
            {ask && <small>{tr('追问后再处理')}</small>}
          </div>
          {assessment && (
            <p>
              <strong>{tr(speech[assessment.decision])}</strong> · {tr('备选转写数')}{' '}
              {assessment.alternatives}
              {assessment.incompleteAlternatives && ' · ' + tr('备选未完整保留')}
            </p>
          )}
          {(assessment || asr) && (
            <p>
              ASR ·{' '}
              {!assessment || score === undefined ? (
                tr('未提供识别分数')
              ) : (
                <>
                  {assessment.minSegmentConfidence !== undefined && tr('最低分段置信度') + ' '}
                  {Number((score * 100).toFixed(2))}% · {tr('转写门槛')}{' '}
                  {Number((assessment.threshold * 100).toFixed(2))}%
                </>
              )}
            </p>
          )}
          {[...decisions].map((d) => (
            <p key={d}>{d}</p>
          ))}
        </section>
      )}
      {synthesis.size > 0 && (
        <section className="tt-route" aria-label={tr('实际合成配置')}>
          <div className="td-heading">
            <h3>{tr('实际合成配置')}</h3>
          </div>
          {[...synthesis].map((s) => (
            <p key={s}>{s}</p>
          ))}
        </section>
      )}
    </>
  )
}
