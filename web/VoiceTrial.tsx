import { useEffect, useRef, useState } from 'react'
import { FlaskConical, Play, RotateCcw, Waypoints } from 'lucide-react'
import { cueGroups, mergeLabel, previewMerge, voiceCues, type VoicePreview } from '../voiceOrchestration'
import { defaultClarification } from '../clarification'
import { api } from './ui'
import { useT } from './i18n'
import { useVisitState } from './navigation'
import type { VoiceForm } from './VoiceStudioFields'
import { VoiceTimings } from './VoiceTimings'

export const trialPaths: Record<VoicePreview['path'], string> = {
  plain: '普通对话',
  business: '进入业务流程',
  restricted: '规则或策略优先',
  reads: '模型辅助只读查询',
  clarify: '需要补充信息',
  control: '控制话轮，不新增播报',
}
export const recognitionLabels = {
  accepted: '识别置信度达标',
  equivalent: '备选转写为等价查询',
  low: '置信度低于阈值',
  conflict: '备选转写冲突',
}
export type Trial = {
  path: VoicePreview
  merge: ReturnType<typeof previewMerge>
  planner: number
  form: VoiceForm
}
const samples = ['等了这么久，我很着急，怎么办？', '请取消订单 SC20260518', '嗯']
export function VoiceTrial({
  form,
  trial,
  show,
  busy,
  viewPath,
}: {
  form: VoiceForm
  trial?: Trial
  show: (trial?: Trial) => void
  busy: boolean
  viewPath: () => void
}) {
  const tr = useT()
  const [text, edit] = useVisitState('voice.trial.text', samples[0])
  const [planner, setPlanner] = useVisitState('voice.trial.planner', 720)
  const [reflex, setReflex] = useVisitState('voice.trial.reflex', 105)
  const [failed, toggle] = useVisitState('voice.trial.failed', false)
  const [simulateAsr, enableAsr] = useVisitState('voice.trial.asr', false)
  const [confidence, setConfidence] = useVisitState('voice.trial.confidence', 0.95)
  const [alternative, setAlternative] = useVisitState('voice.trial.alternative', '')
  const [running, start] = useState(false)
  const [error, fail] = useState('')
  const request = useRef<AbortController | undefined>(undefined)
  const { agent, config, enabled } = form
  const clarification = agent.clarification ?? defaultClarification
  function clear() {
    request.current?.abort()
    start(false)
    fail('')
    show(undefined)
  }
  useEffect(() => () => request.current?.abort(), [form])
  useEffect(() => {
    start(false)
    fail('')
  }, [form])
  async function run() {
    clear()
    const next = new AbortController()
    request.current = next
    start(true)
    try {
      const path = await api<VoicePreview>(
        '/preview',
        {
          agentId: agent.id,
          text: text.trim(),
          voice: {
            flowId: agent.flowId ?? '',
            ...(simulateAsr && {
              minConfidence: clarification.minConfidence,
              confidence,
              alternative: alternative.trim() || undefined,
            }),
          },
        },
        'POST',
        next.signal,
      )
      if (!next.signal.aborted)
        show({ path, merge: previewMerge(config, text, planner, reflex, failed), planner, form })
    } catch (error) {
      if (!next.signal.aborted) fail(error instanceof Error ? error.message : '预演失败')
    } finally {
      if (!next.signal.aborted) start(false)
    }
  }
  const merge = trial?.merge
  const assessment = trial?.path.recognition
  const pair = enabled && trial?.path.path === 'plain'
  const valid = (ms: number) => Number.isInteger(ms) && ms >= 0 && ms <= 10000
  const validAsr = !simulateAsr || (confidence >= 0 && confidence <= 1)
  const canRun =
    validAsr && !!text.trim() && valid(planner) && (!enabled || !config.reflexModelId || valid(reflex))
  return (
    <section aria-label={tr('路径预演')} className="panel vs-box vs-trial">
      <header>
        <FlaskConical size={17} />
        <h2>{tr('路径预演')}</h2>
        <small>{tr('不调用模型或工具')}</small>
      </header>
      <div className="vs-samples">
        {samples.map((s, i) => (
          <button
            key={s}
            aria-pressed={text === s}
            onClick={() => {
              clear()
              edit(s)
              setAlternative('')
            }}
          >
            {tr(['催促', '订单变更', '附和'][i])}
          </button>
        ))}
      </div>
      <textarea
        aria-label={tr('预演话语')}
        rows={2}
        value={text}
        maxLength={512}
        onChange={(e) => {
          clear()
          edit(e.target.value)
        }}
      />
      <div className="vs-trial-settings">
        {enabled && config.reflexModelId && (
          <label className="field">
            {tr('模拟反射耗时')} (ms)
            <input
              type="number"
              min={0}
              max={10000}
              step={1}
              value={Number.isFinite(reflex) ? reflex : ''}
              onChange={(e) => {
                clear()
                setReflex(e.target.valueAsNumber)
              }}
            />
          </label>
        )}
        <label className="field">
          {tr('模拟回答就绪')} (ms)
          <input
            type="number"
            min={0}
            max={10000}
            step={1}
            value={Number.isFinite(planner) ? planner : ''}
            onChange={(e) => {
              clear()
              setPlanner(e.target.valueAsNumber)
            }}
          />
        </label>
        <button className="btn" onClick={run} disabled={busy || running || !canRun}>
          <Play size={14} />
          {tr(running ? '预演中' : '运行预演')}
        </button>
      </div>
      <div className="vs-options">
        <label className="vs-check">
          <input
            type="checkbox"
            checked={simulateAsr}
            onChange={(e) => {
              clear()
              enableAsr(e.target.checked)
            }}
          />
          {tr('模拟识别结果')}
        </label>
        {enabled && config.reflexModelId && (
          <label className="vs-check">
            <input
              type="checkbox"
              checked={failed}
              onChange={(e) => {
                clear()
                toggle(e.target.checked)
              }}
            />
            {tr('模拟反射模型失败')}
          </label>
        )}
      </div>
      {simulateAsr && (
        <div className="vs-trial-settings">
          <label className="field">
            {tr('模拟识别置信度')}
            <input
              type="number"
              min={0}
              max={1}
              step={0.01}
              value={Number.isFinite(confidence) ? confidence : ''}
              aria-invalid={!validAsr}
              onChange={(e) => {
                clear()
                setConfidence(e.target.valueAsNumber)
              }}
            />
          </label>
          <label className="field vs-alternative">
            {tr('备选转写（可选）')}
            <input
              maxLength={500}
              value={alternative}
              onChange={(e) => {
                clear()
                setAlternative(e.target.value)
              }}
            />
          </label>
        </div>
      )}
      {!validAsr && (
        <p role="alert" className="danger">
          {tr('识别置信度须在 0 至 1 之间')}
        </p>
      )}
      <p>{tr('按独立首轮预演。意图和流程来自工作区，分类由本地模拟，耗时为输入值。')}</p>
      {error && (
        <p role="alert" className="danger">
          {tr(error)}
        </p>
      )}
      {trial && merge && (
        <div className="vs-result" role="status">
          <div className="between">
            <b>{tr(trialPaths[trial.path.path])}</b>
            <button className="vs-link" onClick={viewPath}>
              <Waypoints size={14} />
              {tr('查看预演路径')}
            </button>
            <button className="vs-link" onClick={clear}>
              <RotateCcw size={13} />
              {tr('返回配置图')}
            </button>
          </div>
          {assessment && (
            <p>
              {tr(recognitionLabels[assessment])} · {tr('识别置信度')} {confidence} · {tr('识别阈值')}{' '}
              {clarification.minConfidence}
            </p>
          )}
          {(assessment === 'low' || assessment === 'conflict') && (
            <blockquote>{clarification[assessment]}</blockquote>
          )}
          {trial.path.intents.length > 0 && (
            <p>
              {tr('意图识别')} · {trial.path.intents.join(' · ')}
            </p>
          )}
          {trial.path.calls.length > 0 && (
            <p>
              {tr('计划调用')} · {trial.path.calls.join(' → ')} ·{' '}
              {tr(trial.path.approval ? '需审批' : '按策略执行')}
            </p>
          )}
          {pair ? (
            <>
              <p>{tr(mergeLabel(merge.reason, config.delivery))}</p>
              {!!merge.hits.length && (
                <div className="vs-tags">
                  {voiceCues
                    .filter(([id]) => merge.hits.includes(id))
                    .map(([id, label]) => (
                      <span key={id}>{tr(label)}</span>
                    ))}
                </div>
              )}
              {merge.fallback && (
                <p>
                  {tr(merge.timeout ? '分类超时' : '分类失败')} ·{' '}
                  {tr(config.fallback === 'local' ? '退回本地判断' : '跳过接话')}
                </p>
              )}
              {merge.phrase && (
                <blockquote>
                  {merge.phrase}
                  <small>
                    {tr(cueGroups[merge.tone])} · {merge.at} ms
                  </small>
                </blockquote>
              )}
              <VoiceTimings
                rows={[
                  {
                    node: 'reflex',
                    label: '反射层判断',
                    ms: merge.reason === 'no_signal' ? undefined : Math.min(merge.ready, trial.planner),
                  },
                  {
                    node: 'merge',
                    label: '汇合决策',
                    ms:
                      merge.reason === 'bridged'
                        ? merge.at
                        : merge.reason === 'skipped'
                          ? merge.ready
                          : merge.reason === 'no_signal'
                            ? 0
                            : trial.planner,
                  },
                  { node: 'planner', label: '正式回答可用', ms: trial.planner },
                ]}
              />
            </>
          ) : (
            <p>{tr(trial.path.path === 'plain' ? '双路未启用，沿用常规回复。' : '本轮绕过快速接话。')}</p>
          )}
        </div>
      )}
    </section>
  )
}
