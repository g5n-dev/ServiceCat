import { combinedTurnIntents, continuationIntents } from '../conversation'
import { useState } from 'react'
import { FlaskConical, X } from 'lucide-react'
import type { Intent, State } from '../shared'
import type { Turn } from '../turns'
import { useT } from './i18n'
import { intentName, ordered } from './turnView'
import { api, Status } from './ui'
import './turn-probe.css'

type Result = { intents: Intent[]; steps: string[]; text: string }
const sequence = (items: Intent[]) => items.map((i) => i.type).join(' → ')

export function TurnProbe({ turn: t, state }: { turn: Turn; state: State }) {
  const tr = useT()
  const [trial, result] = useState<Result>()
  const [loading, wait] = useState(false)
  const [error, fail] = useState('')
  const [text, edit] = useState(t.input.text)
  const plan = t.input.caseInfo?.dispatch
  const historical = sequence(
    t.input.caseInfo?.continuedFrom
      ? combinedTurnIntents(ordered(t), continuationIntents(t.input.caseInfo, t.session.intents))
      : ordered(t),
  )
  async function preview() {
    if (loading || !text.trim()) return
    wait(true)
    fail('')
    try {
      const data = await api<Pick<Result, 'intents' | 'steps'>>(
        '/preview',
        { text, agentId: t.session.agentId },
        'POST',
        AbortSignal.timeout(10000),
      )
      result({ ...data, text })
    } catch (e) {
      fail(e instanceof Error ? e.message : '操作失败，请稍后重试。')
    } finally {
      wait(false)
    }
  }
  const canRun = t.input.text.trim() && state.agents.some((a) => a.id === t.session.agentId)
  const stale = trial?.text !== text
  if (!canRun && !plan) return null
  return (
    <div className="tp-panel">
      <div className="tp-bar">
        {plan && (
          <div className="tp-data">
            <span>
              {tr('直接调度')} <b>{plan.direct}</b>
            </span>
            <span>
              {tr('复用 / 预取')}{' '}
              <b>
                {plan.reused} / {plan.prepared}
              </b>
            </span>
            {!!plan.partial && (
              <span>
                {tr('语音预取复用')} <b>{plan.partial}</b>
              </span>
            )}
            {!!plan.bound && (
              <span>
                {tr('外部参数预绑定')} <b>{plan.bound}</b>
              </span>
            )}
          </div>
        )}
        {canRun && !trial && (
          <button
            className="btn sm"
            type="button"
            disabled={loading}
            onClick={preview}
            title={tr('只用本轮原话试跑当前规则，不调用模型或业务接口。')}
          >
            <FlaskConical size={14} />
            {tr('试跑当前规则')}
          </button>
        )}
      </div>
      {error && <small role="alert">{tr(error)}</small>}
      {trial && (
        <section className="td-trial" aria-live="polite">
          <div className="tp-bar">
            <b>{tr('本轮原话试跑')}</b>
            <button
              type="button"
              className="icon-btn"
              disabled={loading}
              onClick={() => {
                result(undefined)
                edit(t.input.text)
                fail('')
              }}
              aria-label={tr('收起试跑结果')}
            >
              <X size={15} />
            </button>
          </div>
          <textarea
            aria-label={tr('调试输入')}
            value={text}
            onChange={(e) => edit(e.target.value)}
            rows={2}
            maxLength={12000}
            disabled={loading}
            onKeyDown={(e) => {
              e.stopPropagation()
              if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault()
                void preview()
              }
            }}
          />
          <div className="tp-bar">
            <small>{tr('未带入前文，未执行业务')}</small>
            <button type="button" className="btn sm" disabled={!text.trim() || loading} onClick={preview}>
              {tr('重新试跑')}
            </button>
          </div>
          <small>
            {tr('原始意图')} · {historical || '—'}
          </small>
          {stale ? (
            <small>{tr('输入已更改，请重新试跑。')}</small>
          ) : (
            <>
              {trial.intents.map((intent, index) => (
                <div className="td-trial-row" key={intent.id}>
                  <b>
                    {index + 1}. {intentName(state, intent)}
                  </b>
                  <Status value={intent.status} />
                  {intent.reason && <small>{intent.reason.split(' · ').map(tr).join(' · ')}</small>}
                </div>
              ))}
              <div className="tp-path">
                {trial.steps.map((s) => s.split(' · ').map(tr).join(' · ')).join(' → ')}
              </div>
              <b className={historical === sequence(trial.intents) ? '' : 'danger'}>
                {tr(historical === sequence(trial.intents) ? '意图顺序一致' : '意图顺序有变化')}
              </b>
            </>
          )}
        </section>
      )}
    </div>
  )
}
