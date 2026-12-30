import { useId } from 'react'
import { TriangleAlert } from 'lucide-react'
import { maxAlternatives, maxPreferMs } from '../modelRouteRules'
import type { Agent, State } from '../shared'
import { Toggle } from './StudioControls'
import { useT } from './i18n'

export function AgentModels({
  agent: { modelId, modelRoute, assistance, voiceOrchestration },
  chats,
  admin,
  update,
}: {
  agent: Agent
  chats: State['models']
  admin: boolean
  update: (data: Partial<Agent>) => void
}) {
  const tr = useT()
  const help = useId()
  const active = chats.find((model) => model.active)
  const alternatives = modelRoute?.alternatives ?? []
  function selectPrimary(id: string) {
    update({
      modelId: id,
      modelRoute: modelRoute && { ...modelRoute, alternatives: alternatives.filter((other) => other !== id) },
    })
  }

  return (
    <>
      <label className="field">
        {modelRoute ? tr('对话模型（主模型）') : tr('对话模型')}
        <select
          value={modelId}
          disabled={!admin && !!(modelRoute || assistance || voiceOrchestration)}
          onChange={(event) => selectPrimary(event.target.value)}
        >
          <option value="" disabled={!!modelRoute || !!voiceOrchestration}>
            {modelRoute ? tr('请选择主模型') : tr('跟随默认 ·') + ' ' + (active?.name || tr('本地规则'))}
          </option>
          {chats.map((model) => (
            <option value={model.id} key={model.id} disabled={model.id === voiceOrchestration?.reflexModelId}>
              {model.name} · {model.model}
            </option>
          ))}
        </select>
      </label>
      {(admin || modelRoute) && (
        <section className="st-model-route" aria-label={tr('多模型路由')}>
          <Toggle
            checked={!!modelRoute}
            disabled={!admin || (!modelRoute && chats.length < 2)}
            onChange={(enabled) =>
              update({ modelRoute: enabled ? { alternatives: [], preferMs: 0 } : undefined })
            }
          >
            {tr('并行调用对话模型')}
          </Toggle>
          {modelRoute && (
            <>
              <div className="st-warning">
                <TriangleAlert size={16} aria-hidden />
                <span>
                  {tr(
                    '仅限工作区处理的简单文本轮次，包括受控端到端转交的有效终稿。带工具或附件的请求和实时模型直接回复的轮次不参与。每个文本模型会收到相同上下文，可能分别计费。',
                  )}
                </span>
              </div>
              {!admin && <span className="st-muted">{tr('仅管理员可以更改多模型路由')}</span>}
              <div className="st-line">
                <strong>{tr('候选模型')}</strong>
                <span className="st-muted">
                  {alternatives.length} / {maxAlternatives}
                </span>
              </div>
              <div className="st-perms" role="group" aria-label={tr('候选模型')}>
                {chats
                  .filter((m) => m.id !== modelId)
                  .map((model) => {
                    const checked = alternatives.includes(model.id)
                    return (
                      <label className="st-line" key={model.id}>
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={
                            !admin ||
                            !modelId ||
                            model.id === voiceOrchestration?.reflexModelId ||
                            (!checked && alternatives.length >= maxAlternatives)
                          }
                          onChange={() =>
                            update({
                              modelRoute: {
                                ...modelRoute,
                                alternatives: checked
                                  ? alternatives.filter((id) => id !== model.id)
                                  : [...alternatives, model.id],
                              },
                            })
                          }
                        />
                        <span>
                          {model.name} <span className="st-muted"> · {model.model}</span>
                        </span>
                      </label>
                    )
                  })}
              </div>
              <label className="field">
                {tr('主模型优先窗口（毫秒）')}
                <input
                  type="number"
                  min={0}
                  max={maxPreferMs}
                  step={1}
                  aria-describedby={help}
                  disabled={!admin}
                  value={Number.isFinite(modelRoute.preferMs) ? modelRoute.preferMs : ''}
                  onChange={(event) =>
                    update({ modelRoute: { ...modelRoute, preferMs: event.target.valueAsNumber } })
                  }
                />
              </label>
              <span className="st-muted" id={help}>
                {tr(
                  '设为 0 时采用首个可用回复。设为 1 至 2000 毫秒时，首个候选回复可用后会等待主模型，超时则采用候选回复。',
                )}
              </span>
            </>
          )}
        </section>
      )}
    </>
  )
}
