import { ButtonGroup } from './ButtonGroup'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  ArrowUpRight,
  Bot,
  Braces,
  Check,
  ChevronDown,
  CircleAlert,
  Clock3,
  CloudUpload,
  FileClock,
  FlaskConical,
  GitCompareArrows,
  History,
  LoaderCircle,
  MessageSquareText,
  Play,
  RotateCcw,
  Save,
  SlidersHorizontal,
  Sparkles,
  TextCursorInput,
  Undo2,
} from 'lucide-react'
import {
  phraseDefaults,
  phraseVariables,
  type PromptContent,
  type PromptPreview,
  type PromptProfile,
  type PromptRevision,
  type PromptSample,
  type Scene,
} from '../quality'
import type { Agent } from '../shared'
import { api, ApiError, format, Modal, toast, type PageProps } from './ui'
import { seedVisitState, useVisitState, visit } from './navigation'
import { useT } from './i18n'
import { estimateNote, formatCount } from './tokenText'
import { names, scenes, phraseScene, sceneTab } from './phraseScenes'
import './prompt-studio.css'

const hints: Record<Scene, string> = {
  greeting: '收到问候时的规则回复。不会主动发送，模型可用时以模型回复为准。',
  waiting: '客户等待智能体回复超过 2 秒时展示，正式回复后隐藏。不会写入对话记录。',
  fallback: '未匹配到服务时的规则回复。模型不可用时也会使用。',
  missing: '请保留 {reason}，让客户知道需要补充哪些信息。',
  approval: '请保留 {reason}，说明任务正在等待审批。',
  blocked: '说明服务受限的原因，引导客户选择其他处理方式。',
  handoff: '转人工后的确认语。流程已指定转接文案时，以流程为准。',
  failure: '业务服务调用失败时，引导客户重试或转人工。',
  stopped: '确认停止请求，提醒客户核实已提交的操作。',
  corrected: '客户更正需求后，引导其提供正确的信息。',
}
const fields: Record<string, string> = {
  agent: '智能体名称',
  customer: '客户名称',
  reason: '处理原因',
  service: '服务名称',
}
const same = (a: PromptContent, b: PromptContent) =>
  a.prompt === b.prompt && scenes.every((k) => a.phrases[k] === b.phrases[k])
const content = (source: PromptContent): PromptContent => ({
  prompt: source.prompt,
  phrases: { ...phraseDefaults, ...source.phrases },
})
// Older drafts and history can predate a newly added scenario.
function normalize(profile: PromptProfile): PromptProfile {
  const revision = (item: PromptRevision) => ({ ...item, ...content(item) })
  return {
    ...profile,
    live: content(profile.live),
    draft: profile.draft && revision(profile.draft),
    history: profile.history.map(revision),
  }
}
function invalid(scene: Scene, value: string) {
  if (!value.trim()) return '请填写场景话术'
  if (value.length > 600) return '话术不能超过 600 字'
  if ((scene === 'approval' || scene === 'missing') && !value.includes('{reason}'))
    return '此场景必须保留 {reason}'
  const rest = phraseVariables[scene].reduce((v, k) => v.replaceAll('{' + k + '}', ''), value)
  return /[{}]/.test(rest) ? '变量不可用，请从下方选择' : ''
}

type EditorDraft = { revision: string; body: PromptContent }
type Dialog = 'publish' | 'history' | 'reset' | 'reload'
type EditorProps = PageProps & { agent: Agent }
export function PromptStudio(props: PageProps) {
  const tr = useT()
  const { state, id, go } = props
  const agent = id
    ? state.agents.find((a) => a.id === id)
    : state.agents.find((a) => a.enabled) || state.agents[0]
  if (!agent)
    return (
      <div className="page">
        <div className="panel empty">
          <p>{tr('未找到可编辑的智能体')}</p>
          <button className="btn" onClick={() => go('agents')}>
            {tr('管理智能体')}
            <ArrowUpRight size={15} />
          </button>
        </div>
      </div>
    )
  return <Editor key={agent.id} {...props} agent={agent} />
}

function Editor({ state, go, agent, id, sub }: EditorProps) {
  const tr = useT()
  const root = '/quality/prompts/' + encodeURIComponent(agent.id)
  const [profile, setProfile] = useState<PromptProfile>()
  // Consecutive scene visits share one in-memory editing buffer per agent.
  // Returning to any of them must see the latest edit, including a save/reset.
  const [session] = useVisitState<{ current?: { draft?: EditorDraft; text: string; modelMode: boolean } }>(
    'prompts.buffer.' + agent.id,
    () => ({}),
  )
  const [draft, setDraft] = useState<EditorDraft | undefined>(() => session.current?.draft)
  const [seeded] = useVisitState<Scene>('prompts.scene', 'greeting')
  const target = phraseScene(sub)
  const scene = target ?? seeded
  function setScene(next: Scene) {
    if (next !== target) go('quality', id, sceneTab(next))
  }
  const [question] = useVisitState('prompts.test', '')
  const [model] = useVisitState('prompts.model', false)
  const [text, write] = useState(() => session.current?.text ?? question)
  const [modelMode, toggle] = useState(() => session.current?.modelMode ?? model)
  useLayoutEffect(() => {
    session.current = { draft, text, modelMode }
  }, [session, draft, text, modelMode])
  const [refresh, reload] = useState(0)
  const [error, warn] = useState('')
  const [saving, wait] = useState(false)
  const [dialog, show] = useState<Dialog>()
  const [note, annotate] = useState('')
  const [restore, pick] = useState<PromptRevision>()
  const area = useRef<HTMLTextAreaElement>(null)
  const promptArea = useRef<HTMLTextAreaElement>(null)
  const positioned = useRef(false)
  useLayoutEffect(() => {
    if (!profile || positioned.current || !target) return
    positioned.current = true
    if (visit()?.top === undefined) area.current?.scrollIntoView({ block: 'center' })
  }, [profile, target])
  const selectedModel = state.models.find(
    (m) => m.kind === 'chat' && (agent.modelId ? m.id === agent.modelId : m.active),
  )
  const [preview, result] = useState<{ sample: PromptPreview; model: boolean }>()
  const [previewError, report] = useState('')
  const [running, run] = useState(false)
  const pending = useRef<AbortController | null>(null)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      pending.current?.abort()
    }
  }, [])
  useEffect(() => {
    const request = new AbortController()
    warn('')
    api<PromptProfile>(root, undefined, 'GET', AbortSignal.any([request.signal, AbortSignal.timeout(15000)]))
      .then((p) => {
        if (!request.signal.aborted) setProfile(normalize(p))
      })
      .catch((e) => {
        if (!request.signal.aborted) warn(e.message)
      })
    return () => request.abort()
  }, [root, refresh])
  const saved = profile?.draft || profile?.live
  const body = draft?.body || saved
  const dirty = !!(body && saved && !same(body, saved))
  const conflict = !!(dirty && draft && profile && draft.revision !== profile.revision)
  const changes =
    body && profile
      ? [
          ...(profile.live.prompt === body.prompt ? [] : ['系统提示词']),
          ...scenes.filter((key) => profile.live.phrases[key] !== body.phrases[key]).map((key) => names[key]),
        ]
      : []
  const bad = body && scenes.find((key) => invalid(key, body.phrases[key]))
  const valid = !!body?.prompt.trim() && body.prompt.length <= 50000 && !bad
  function edit(next: PromptContent) {
    if (!profile || saving) return
    warn('')
    setDraft({ revision: conflict ? draft!.revision : profile.revision, body: next })
  }
  function changeScene(value: string) {
    if (body) edit({ ...content(body), phrases: { ...body.phrases, [scene]: value } })
  }
  function insert(key: string) {
    const el = area.current
    if (!el) return
    const start = el.selectionStart,
      end = el.selectionEnd
    const value = '{' + key + '}'
    if (el.value.length + value.length - (end - start) > 600) return toast(tr('话术不能超过 600 字'), true)
    changeScene(el.value.slice(0, start) + value + el.value.slice(end))
    requestAnimationFrame(() => {
      el.focus()
      el.setSelectionRange(start + value.length, start + value.length)
    })
  }
  function close() {
    if (saving) return
    show(undefined)
    pick(undefined)
    annotate('')
    warn('')
  }
  async function save(action: 'draft' | 'publish', source = body) {
    if (!source || !profile || saving || conflict) return
    wait(true)
    warn('')
    try {
      const updated = await api<PromptProfile>(
        root + '/' + action,
        {
          revision: profile.revision,
          ...content(source),
          note: action === 'publish' ? note.trim() : undefined,
        },
        'POST',
        AbortSignal.timeout(20000),
      )
      if (!alive.current) return
      setProfile(normalize(updated))
      setDraft(undefined)
      show(undefined)
      pick(undefined)
      annotate('')
      toast(tr(action === 'publish' ? '提示词与话术已发布' : restore ? '历史版本已恢复为草稿' : '草稿已保存'))
    } catch (e) {
      if (!alive.current) return
      if (e instanceof ApiError && e.status === 409) {
        show(undefined)
        pick(undefined)
        toast(tr(e.message), true)
        reload((n) => n + 1)
      }
      warn(e instanceof Error ? e.message : '保存失败')
    } finally {
      if (alive.current) wait(false)
    }
  }
  useEffect(() => {
    function shortcut(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault()
        if (!document.querySelector('dialog[open]') && valid && dirty && !conflict && !saving)
          void save('draft')
      }
    }
    window.addEventListener('keydown', shortcut)
    return () => window.removeEventListener('keydown', shortcut)
  })
  async function compare(model: boolean) {
    if (!body || !profile || !valid || conflict || (model && (!text.trim() || !selectedModel))) return
    pending.current?.abort()
    const controller = new AbortController()
    pending.current = controller
    run(true)
    report('')
    result(undefined)
    try {
      const sample = await api<PromptPreview>(
        root + '/preview',
        {
          ...content(body),
          scene,
          model,
          text: model ? text : '',
        },
        'POST',
        AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(model ? 2 * (selectedModel?.timeoutMs || 45000) + 15000 : 15000),
        ]),
      )
      if (!controller.signal.aborted) result({ sample, model })
    } catch (e) {
      if (!controller.signal.aborted) report(e instanceof Error ? e.message : '预览失败')
    } finally {
      if (pending.current === controller) {
        pending.current = null
        run(false)
      }
    }
  }
  useEffect(() => {
    pending.current?.abort()
    pending.current = null
    result(undefined)
    report('')
    run(false)
    // The rules endpoint only fills example variables. Calling a model
    // requires an explicit user action, including after changing agents.
    if (modelMode || !valid || conflict) return
    const timer = window.setTimeout(() => void compare(false), 320)
    return () => window.clearTimeout(timer)
  }, [body, profile, scene, modelMode, text, selectedModel?.id])
  if (!profile || !body || !saved)
    return (
      <div className="page">
        <div className="panel empty">
          {error ? (
            <>
              <p role="alert">{tr(error)}</p>
              <button className="btn" onClick={() => reload((n) => n + 1)}>
                {tr('重试')}
              </button>
            </>
          ) : (
            <LoaderCircle className="spin" size={20} />
          )}
        </div>
      </div>
    )
  const phrase = body.phrases[scene]
  const issue = invalid(scene, phrase)
  const issueText = !body.prompt.trim()
    ? tr('请填写系统提示词')
    : bad
      ? tr(names[bad]) + ' · ' + tr(invalid(bad, body.phrases[bad]))
      : ''
  const alert = error && (
    <div role="alert" className="ps-alert">
      <CircleAlert size={15} />
      {tr(error)}
    </div>
  )
  return (
    <div className="page ps-page">
      <header className="page-head">
        <div>
          <h1>{tr('提示词与话术')}</h1>
          <p>{tr('设置智能体的回答方式，对比草稿与线上回复。')}</p>
        </div>
        <div className="ps-actions">
          <button
            className="btn"
            onClick={() => {
              go('quality', undefined, 'metrics')
              seedVisitState('case.scope', { kind: 'prompt', key: '', agentId: agent.id })
            }}
          >
            <History size={15} />
            {tr('提示词案例')}
          </button>
          <button className="btn" disabled={saving} onClick={() => show('history')}>
            <History size={15} />
            {tr('历史版本')}
          </button>
          <button
            className="btn"
            disabled={saving || conflict || !valid || !dirty}
            title="Ctrl / ⌘ S"
            onClick={() => void save('draft')}
          >
            {saving && !dialog ? <LoaderCircle size={15} className="spin" /> : <Save size={15} />}
            {tr('保存草稿')}
          </button>
          <button
            className="btn primary"
            disabled={saving || conflict || !valid || !changes.length}
            onClick={() => show('publish')}
          >
            <CloudUpload size={16} />
            {tr('发布')}
          </button>
        </div>
      </header>
      <div className="panel ps-bar">
        <Bot size={19} />
        <select
          aria-label={tr('选择智能体')}
          value={agent.id}
          disabled={saving}
          onChange={(e) =>
            go('quality', e.target.value, target && target !== 'greeting' ? sceneTab(target) : 'scripts')
          }
        >
          {state.agents.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
              {a.enabled ? '' : tr('（未启用）')}
            </option>
          ))}
        </select>
        <span className="ps-model ellipsis" title={selectedModel?.model}>
          {selectedModel?.name || tr('本地规则')}
        </span>
        <div className="ps-status">
          <span className={'tag ' + (dirty ? 'orange' : 'green')}>
            {dirty ? tr('未保存') : profile.draft ? tr('已存草稿') : tr('线上版本')}
          </span>
          {dirty ? (
            <button
              className="icon-btn"
              aria-label={tr('撤销本次编辑')}
              title={tr('撤销本次编辑')}
              disabled={saving}
              onClick={() => show('reset')}
            >
              <Undo2 size={15} />
            </button>
          ) : (
            profile.draft && <small>{format(profile.draft.at)}</small>
          )}
        </div>
      </div>
      {conflict && (
        <div className="ps-alert" role="alert">
          <CircleAlert size={16} />
          {tr('已保存的版本发生变化，请核对后继续。')}
          <button className="btn sm" onClick={() => show('reload')}>
            {tr('查看差异')}
          </button>
        </div>
      )}
      {!dialog && alert}
      <div className="ps-grid">
        <div className="ps-stack">
          <section className="panel ps-section">
            <header>
              <h2>
                <TextCursorInput size={17} />
                {tr('系统提示词')}
              </h2>
              <span>{body.prompt.length.toLocaleString()} / 50,000</span>
            </header>
            <textarea
              ref={promptArea}
              aria-label={tr('系统提示词')}
              aria-invalid={!body.prompt.trim()}
              className="ps-system"
              maxLength={50000}
              disabled={saving}
              value={body.prompt}
              onChange={(e) => edit({ ...content(body), prompt: e.target.value })}
            />
            <p className="ps-help">{tr('描述服务范围、语气与回答约束。实际业务结果以执行记录为准。')}</p>
          </section>
          <section className="panel ps-section">
            <header>
              <h2>
                <MessageSquareText size={17} />
                {tr('场景话术')}
              </h2>
              {changes.length > 0 && (
                <button
                  className="ps-link"
                  onClick={() => show('publish')}
                  disabled={!valid || saving || conflict}
                >
                  {tr('查看变更')} · {changes.length}
                </button>
              )}
            </header>
            <ButtonGroup variant="chip" className="ps-scenes">
              {scenes.map((key) => (
                <button
                  key={key}
                  type="button"
                  disabled={saving}
                  aria-pressed={key === scene}
                  onClick={() => setScene(key)}
                >
                  {tr(names[key])}
                  {invalid(key, body.phrases[key]) ? (
                    <i className="ps-bad" />
                  ) : body.phrases[key] !== profile.live.phrases[key] ? (
                    <i />
                  ) : null}
                </button>
              ))}
            </ButtonGroup>
            <div className="ps-scene-heading">
              <strong>{tr(names[scene])}</strong>
              <button
                className="ps-link"
                disabled={saving || phrase === phraseDefaults[scene]}
                onClick={() => changeScene(phraseDefaults[scene])}
              >
                <RotateCcw size={13} />
                {tr('恢复默认')}
              </button>
            </div>
            <textarea
              ref={area}
              rows={3}
              maxLength={600}
              value={phrase}
              disabled={saving}
              aria-label={tr('编辑话术')}
              aria-invalid={!!issue}
              onChange={(e) => changeScene(e.target.value)}
            />
            <div className="ps-fields">
              <span>
                <Braces size={14} />
                {tr('插入变量')}
              </span>
              {phraseVariables[scene].map((key) => (
                <button disabled={saving} key={key} title={tr(fields[key])} onClick={() => insert(key)}>
                  {'{' + key + '}'}
                </button>
              ))}
              <small>{phrase.length} / 600</small>
            </div>
            <p className="ps-help">{tr(hints[scene])}</p>
            {issueText && (
              <div role="alert">
                <button
                  type="button"
                  className="ps-alert"
                  onClick={() => {
                    if (!body.prompt.trim()) return promptArea.current?.focus()
                    if (bad) setScene(bad)
                    requestAnimationFrame(() => area.current?.focus())
                  }}
                >
                  <CircleAlert size={15} />
                  {issueText}
                </button>
              </div>
            )}
          </section>
        </div>
        <aside className="ps-stack ps-aside">
          <section className="panel ps-section ps-preview">
            <header>
              <h2>
                <GitCompareArrows size={18} />
                {tr('回复对比')}
              </h2>
              {!modelMode && (
                <span>
                  <Check size={13} />
                  {tr('不调用模型')}
                </span>
              )}
            </header>
            <ButtonGroup variant="segment" className="ps-tabs">
              <button aria-pressed={!modelMode} onClick={() => toggle(false)}>
                <SlidersHorizontal size={14} />
                {tr('规则预览')}
              </button>
              <button aria-pressed={modelMode} onClick={() => toggle(true)}>
                <Sparkles size={14} />
                {tr('模型对比')}
              </button>
            </ButtonGroup>
            {modelMode ? (
              <div className="ps-probe">
                <label className="field">
                  {tr('客户问题')}
                  <textarea
                    rows={3}
                    maxLength={4000}
                    value={text}
                    placeholder={tr('例如，如何修改收货地址？')}
                    onChange={(e) => write(e.target.value)}
                  />
                </label>
                {selectedModel ? (
                  <p className="ps-help">
                    {tr('将向所选模型发送两次请求，可能产生费用。')} <strong>{selectedModel.model}</strong>
                  </p>
                ) : (
                  <button className="ps-link" onClick={() => go('models', undefined, 'chat')}>
                    {tr('配置对话模型')}
                    <ArrowUpRight size={13} />
                  </button>
                )}
                <button
                  className="btn primary"
                  disabled={running || !text.trim() || !selectedModel || !valid || conflict}
                  onClick={() => void compare(true)}
                >
                  {running ? <LoaderCircle className="spin" size={15} /> : <Play size={14} />}
                  {tr('调用模型对比')}
                </button>
              </div>
            ) : (
              <div className="ps-preview-scene">
                <span>
                  {tr(names[scene])} · {tr('示例变量')}
                </span>
                <button
                  className="ps-link"
                  disabled={running || !valid || conflict}
                  onClick={() => void compare(false)}
                >
                  {running ? <LoaderCircle className="spin" size={13} /> : <RotateCcw size={13} />}
                  {tr('重新预览')}
                </button>
              </div>
            )}
            {previewError && (
              <p role="alert" className="ps-alert">
                <CircleAlert size={15} />
                {tr(previewError)}
              </p>
            )}
            {preview && preview.model === modelMode ? (
              <div className="ps-results">
                <Sample data={preview.sample.live} before={preview.sample.candidate.reply} />
                <Sample data={preview.sample.candidate} before={preview.sample.live.reply} candidate />
                <details>
                  <summary>
                    {tr('查看系统提示词差异')}
                    <ChevronDown size={14} />
                  </summary>
                  <Diff oldText={preview.sample.live.system} newText={preview.sample.candidate.system} />
                </details>
              </div>
            ) : (
              !previewError && (
                <p className="ps-placeholder">
                  {!valid || conflict
                    ? tr('请先解决编辑区的问题')
                    : running
                      ? tr('正在生成预览…')
                      : modelMode
                        ? tr('输入问题后，比较线上和草稿两次回答。')
                        : tr('正在准备预览…')}
                </p>
              )
            )}
          </section>
          <nav className="panel ps-links">
            <button onClick={() => go('quality', undefined, 'policy')}>
              <FlaskConical size={15} />
              {tr('策略对比评测')}
              <ArrowUpRight size={15} />
            </button>
            <button onClick={() => go('quality', undefined, 'cases')}>
              <FileClock size={15} />
              {tr('Badcase 管理')}
              <ArrowUpRight size={15} />
            </button>
            <button onClick={() => go('quality', undefined, 'metrics')}>
              <Clock3 size={15} />
              {tr('轮次观测')}
              <ArrowUpRight size={15} />
            </button>
          </nav>
        </aside>
      </div>
      {dialog === 'publish' && (
        <Modal title={tr('发布提示词与话术')} onClose={close} width={640}>
          <div className="form ps-dialog">
            <p>
              <strong>{agent.name}</strong> · {tr('确认后更新线上版本，当前版本会保留在历史记录中。')}
            </p>
            <Changes before={profile.live} after={body} />
            <label className="field">
              {tr('版本说明')}
              <input
                value={note}
                maxLength={200}
                placeholder={tr('简述本次调整，可选')}
                onChange={(e) => annotate(e.target.value)}
              />
            </label>
            {alert}
            <div className="foot">
              <button className="btn" disabled={saving} onClick={close}>
                {tr('取消')}
              </button>
              <button className="btn primary" disabled={saving} onClick={() => void save('publish')}>
                {saving && <LoaderCircle className="spin" size={15} />}
                {tr('确认发布')}
              </button>
            </div>
          </div>
        </Modal>
      )}
      {dialog === 'history' && (
        <Modal title={tr('历史版本')} onClose={close} width={660}>
          <div className="form ps-dialog">
            {restore ? (
              <>
                <button className="ps-link" disabled={saving} onClick={() => pick(undefined)}>
                  {tr('返回历史列表')}
                </button>
                <p>{tr('以下内容将替换当前草稿。线上版本保持不变。')}</p>
                <Changes before={body} after={restore} />
                {alert}
                <div className="foot">
                  <button className="btn" disabled={saving} onClick={close}>
                    {tr('取消')}
                  </button>
                  <button
                    className="btn primary"
                    disabled={saving || conflict || same(restore, body)}
                    onClick={() => void save('draft', restore)}
                  >
                    {tr('恢复为草稿')}
                  </button>
                </div>
              </>
            ) : profile.history.length ? (
              profile.history.map((item) => (
                <div key={item.id} className="ps-version">
                  <div>
                    <strong>
                      {format(item.at)} · {item.operator}
                    </strong>
                    <p>{item.note || tr('未填写版本说明')}</p>
                  </div>
                  <button className="btn sm" onClick={() => pick(item)}>
                    {tr('对比并恢复')}
                  </button>
                </div>
              ))
            ) : (
              <p className="empty">{tr('发布后可在这里查看和恢复之前的版本。')}</p>
            )}
          </div>
        </Modal>
      )}
      {(dialog === 'reset' || dialog === 'reload') && (
        <Modal title={tr(dialog === 'reset' ? '撤销本次编辑' : '查看差异')} onClose={close} width={620}>
          <div className="form ps-dialog">
            <p>{tr('以下为已保存内容与本次编辑的差异。')}</p>
            <Changes before={saved} after={body} />
            <div className="foot">
              <button className="btn" onClick={close}>
                {tr('取消')}
              </button>
              {dialog === 'reload' && (
                <button
                  className="btn"
                  onClick={() => {
                    setDraft({ revision: profile.revision, body: content(body) })
                    close()
                  }}
                >
                  {tr('保留本地编辑')}
                </button>
              )}
              <button
                className="btn danger"
                onClick={() => {
                  setDraft(undefined)
                  close()
                }}
              >
                {tr('使用已保存内容')}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  )
}

function Changes({ before, after }: { before: PromptContent; after: PromptContent }) {
  const tr = useT()
  if (same(before, after)) return <span className="muted">{tr('内容一致')}</span>
  const rows: [string, string, string][] = [
    ['系统提示词', before.prompt, after.prompt],
    ...scenes.map((key): [string, string, string] => [names[key], before.phrases[key], after.phrases[key]]),
  ]
  return (
    <div className="ps-changes">
      {rows
        .filter(([, a, b]) => a !== b)
        .map(([name, a, b], i) => (
          <details key={name} open={i === 0}>
            <summary>
              {tr(name)}
              <ChevronDown size={14} />
            </summary>
            <Diff oldText={a} newText={b} />
          </details>
        ))}
    </div>
  )
}

function Sample({
  data,
  before,
  candidate = false,
}: {
  data: PromptSample
  before: string
  candidate?: boolean
}) {
  const tr = useT()
  const usage = {
    input: data.inputTokens ?? null,
    output: data.outputTokens ?? null,
    total: data.totalTokens ?? null,
    estimated: data.estimatedTokens,
  }
  return (
    <div className={'ps-sample' + (candidate ? ' is-draft' : '')}>
      <div>
        <span>
          {candidate ? <Braces size={14} /> : <Bot size={15} />}
          {tr(candidate ? '当前草稿' : '线上版本')}
        </span>
        {candidate && data.reply === before && <small>{tr('内容一致')}</small>}
        {data.durationMs != null && <small>{data.durationMs} ms</small>}
      </div>
      <p>
        <Highlight original={before} value={data.reply} />
      </p>
      {data.model &&
        (data.inputTokens == null && data.outputTokens == null && data.totalTokens == null ? (
          <small>{tr('模型未上报 Token 用量')}</small>
        ) : (
          <>
            <small title={tr(usage.estimated?.length ? estimateNote(usage) : '破折号表示模型未上报此项')}>
              Token · {tr('输入')} {formatCount(usage, 'input')} · {tr('输出')} {formatCount(usage, 'output')}{' '}
              · {tr('总计')} {formatCount(usage, 'total')}
            </small>
            {!!usage.estimated?.length && (
              <div>
                <small>{tr(estimateNote(usage))}</small>
              </div>
            )}
          </>
        ))}
    </div>
  )
}
function Highlight({ original, value }: { original: string; value: string }) {
  if (value === original) return <>{value}</>
  const a = Array.from(original),
    b = Array.from(value)
  let start = 0,
    end = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  while (end < Math.min(a.length, b.length) - start && a.at(-end - 1) === b.at(-end - 1)) end++
  return (
    <>
      {b.slice(0, start).join('')}
      <mark>{b.slice(start, b.length - end).join('')}</mark>
      {b.slice(b.length - end).join('')}
    </>
  )
}
function Diff({ oldText, newText }: { oldText: string; newText: string }) {
  const tr = useT()
  if (oldText === newText) return <p className="muted">{tr('内容一致')}</p>
  return (
    <div className="ps-diff">
      <p>
        <span aria-hidden="true">−</span>
        <span>
          <Highlight original={newText} value={oldText} />
        </span>
      </p>
      <p>
        <span aria-hidden="true">+</span>
        <span>
          <Highlight original={oldText} value={newText} />
        </span>
      </p>
    </div>
  )
}
