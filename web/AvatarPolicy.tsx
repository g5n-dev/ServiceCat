import { ButtonGroup } from './ButtonGroup'
import { useContext, useRef, useState } from 'react'
import { ArrowUpRight, Check, Save, Undo2 } from 'lucide-react'
import { agentCatColor, CatColorContext, CatMark } from './CatMark'
import { useT } from './i18n'
import { useVisitState } from './navigation'
import { skins, usePreferences } from './Preferences'
import { SoundField } from './SoundField'
import { api, toast, type PageProps } from './ui'
import './avatar-policy.css'

type Change = { id: string; previous: string; value: string }
export default function AvatarPolicy({ id, state, go }: PageProps) {
  const tr = useT()
  const { language } = usePreferences()
  const personal = useContext(CatColorContext)
  const [selected, select] = useVisitState(
    'avatar.agent',
    id || state.agents.find((a) => a.enabled)?.id || state.agents[0]?.id || '',
  )
  const [draft, edit] = useVisitState<Change | undefined>('avatar.change', undefined)
  const [speaking, speak] = useState(false)
  const [busy, saving] = useState(false)
  const [error, fail] = useState('')
  const level = useRef(0)
  const agent = state.agents.find((a) => a.id === (draft?.id || selected))
  const saved = agent?.avatar || ''
  const value = draft?.value ?? saved
  const color = agentCatColor(value)
  const unsupported = !!saved && !agentCatColor(saved)
  const stale = !!draft && (!agent || saved !== draft.previous)
  function discard() {
    if (!agent) select(state.agents[0]?.id || '')
    edit(undefined)
    fail('')
  }
  async function save() {
    if (!draft || !agent || busy || unsupported || stale) return
    saving(true)
    fail('')
    try {
      await api(
        '/agents',
        { id: agent.id, avatarChange: { previous: draft.previous, value: draft.value } },
        'POST',
        AbortSignal.timeout(15000),
      )
      discard()
      toast(tr('形象已保存'))
    } catch (e) {
      fail((e as Error).message)
    } finally {
      saving(false)
    }
  }
  const choices = [
    { key: '', label: tr('跟随个人偏好'), color: personal },
    ...skins.map(([key, cn, en]) => ({
      key: 'servicecat:' + key,
      label: language === 'en' ? en : cn,
      color: key,
    })),
  ]
  return (
    <div className="page avatar-policy">
      <header className="page-head">
        <div>
          <h1>{tr('虚拟形象设置')}</h1>
          <p>{tr('按智能体配置语音交互和仿真中的客服喵。保存后在当前工作空间生效。')}</p>
        </div>
        <ButtonGroup className="avatar-actions">
          <button className="btn" disabled={!draft || busy} onClick={discard}>
            <Undo2 size={15} />
            {tr('撤销形象修改')}
          </button>
          <button
            className="btn primary"
            disabled={!draft || busy || unsupported || stale}
            onClick={() => void save()}
          >
            <Save size={15} />
            {busy ? tr('保存中…') : tr('保存形象')}
          </button>
        </ButtonGroup>
      </header>
      <div className="avatar-columns">
        <div className="panel avatar-options">
          <label className="field">
            {tr('选择智能体')}
            <select
              value={agent?.id || ''}
              disabled={!!draft || busy}
              onChange={(event) => {
                select(event.target.value)
                fail('')
              }}
            >
              {!agent && (
                <option value="" disabled>
                  {tr('选择智能体')}
                </option>
              )}
              {state.agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                  {!a.enabled ? ' · ' + tr('已停用') : ''}
                </option>
              ))}
            </select>
          </label>
          <fieldset disabled={!agent || busy || stale || unsupported}>
            <legend>{tr('形象配色')}</legend>
            {choices.map((option) => (
              <label key={option.key} className="avatar-choice">
                <input
                  type="radio"
                  name="avatar-color"
                  value={option.key}
                  checked={value === option.key}
                  onChange={() => {
                    fail('')
                    if (agent)
                      edit(
                        option.key === saved
                          ? undefined
                          : { id: agent.id, previous: saved, value: option.key },
                      )
                  }}
                />
                <CatMark size={28} color={option.color} />
                <span>{option.label}</span>
                {value === option.key && <Check size={16} aria-hidden />}
              </label>
            ))}
          </fieldset>
          {stale || unsupported || error || !agent ? (
            <p role="alert">
              {tr(
                stale
                  ? '其他成员已更改形象，请先撤销本次修改。'
                  : unsupported
                    ? '此智能体已有其他头像配置，无法在此修改'
                    : error || '暂无可配置的智能体',
              )}
            </p>
          ) : (
            <p className="muted">
              {tr(
                draft
                  ? '请先保存或撤销修改再切换智能体。'
                  : color
                    ? '此智能体使用固定配色，不影响工作台图标。'
                    : '每位成员看到自己设置的客服喵颜色。',
              )}
            </p>
          )}
        </div>
        <div className="panel avatar-preview">
          <ButtonGroup className="avatar-actions" aria-label={tr('预览状态')}>
            {[false, true].map((option) => (
              <button
                className="btn sm"
                aria-pressed={speaking === option}
                onClick={() => speak(option)}
                key={String(option)}
              >
                {tr(option ? '播报效果' : '待机效果')}
              </button>
            ))}
          </ButtonGroup>
          <CatColorContext.Provider value={color ?? personal}>
            <SoundField level={level} active={speaking} speaking={speaking} avatar />
            <strong className="ellipsis">
              <CatMark size={25} />
              {agent?.name || 'ServiceCat'}
            </strong>
          </CatColorContext.Provider>
          <p className="muted">{tr('预览不会启动麦克风或创建会话。')}</p>
          <button
            className="btn"
            disabled={!agent?.enabled || !!draft || busy || unsupported}
            onClick={() => go('voice', agent?.id, 'avatar')}
          >
            {tr('体验虚拟形象')}
            <ArrowUpRight size={15} />
          </button>
        </div>
      </div>
    </div>
  )
}
