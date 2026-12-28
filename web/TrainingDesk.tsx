import { ButtonGroup } from './ButtonGroup'
import { lazy, Suspense, useState, useMemo, useEffect, useRef } from 'react'
import {
  ArrowRight,
  FileCheck2,
  Gauge,
  Columns2,
  ListOrdered,
  SlidersHorizontal,
  Route,
  Award,
  Layers3,
  LoaderCircle,
  Plus,
  Check,
  MessagesSquare,
  Database,
  WandSparkles,
  PenLine,
  ArrowUpRight,
} from 'lucide-react'
import { buildTurns, type Turn } from '../turns'
import {
  changeTrajectorySteps,
  listeningCondition,
  trainingRows,
  trainingInputSchema,
  trainingSteps,
  trainingTurns,
  type TrainingLabel,
  type TrainingKind,
  type TrainingBoard,
  type TrainingInput,
  type TrainingRecord,
  type TrainingSource,
  type TrainingRef,
} from '../training'
import { ttsPresets, type TtsPreset } from '../trainingTts'
import { settled, downlink } from '../turnSignals'
import { TurnProbe } from './TurnProbe'
import { duration, ordered, intentName } from './turnView'
import { TtsReview } from './TtsReview'
import { TrainingFields } from './TrainingFields'
import { InterruptedReply } from './InterruptedReply'
import {
  answerOf,
  example,
  kindKeys,
  kinds,
  scopes,
  reviewError,
  sameSource,
  sourceOf,
  sourceScope,
} from './trainingDraft'
import { api, Modal, toast, Status, type PageProps } from './ui'
import { currentDraft, useVisitState } from './navigation'
import { useT } from './i18n'
import './training-desk.css'

const TaskReview = lazy(() => import('./TaskReview').then(({ TaskReview }) => ({ default: TaskReview })))
const TrainingLibrary = lazy(() =>
  import('./TrainingLibrary').then(({ TrainingLibrary }) => ({ default: TrainingLibrary })),
)
const TrainingSuggestions = lazy(() => import('./TrainingSuggestions'))
const quickNotes = ['切题准确', '信息不全', '需要澄清', '事实错误', '语气生硬', '工具使用不当']

const modeIcons = {
  sft: FileCheck2,
  pointwise: Gauge,
  pairwise: Columns2,
  listwise: ListOrdered,
  dimensions: SlidersHorizontal,
  trajectory: Route,
  ppo: Award,
  grpo: Layers3,
} satisfies Record<TrainingKind, typeof FileCheck2>

type Draft = {
  input: TrainingInput
  previous: TrainingRef | null
  // Preserve the original condition when restoring drafts after navigation.
  savedListening?: string
  savedPreset?: TtsPreset
  dirty: boolean
  sampled: boolean
  reviewIndex?: number
}

type Sample = { policy: string; rolloutId: string; responses: string[] }
function TurnPicker({
  turns,
  choose,
  close,
}: {
  turns: Turn[]
  choose: (t: Turn) => void
  close: () => void
}) {
  const tr = useT()
  const [term, search] = useState('')
  const [max, increase] = useState(40)
  const rows = turns.filter((t) =>
    [t.session.name, t.session.id, t.input.text].join(' ').toLowerCase().includes(term.trim().toLowerCase()),
  )
  return (
    <Modal title={tr('选择会话轮次')} width={680} onClose={close}>
      <div className="ta-pop">
        <input
          type="search"
          data-initial-focus
          aria-label={tr('搜索会话或原话')}
          placeholder={tr('搜索会话或原话')}
          value={term}
          onChange={(e) => {
            increase(40)
            search(e.target.value)
          }}
        />
        {!rows.length && <p>{tr('没有匹配的完整文字轮次')}</p>}
        {rows.slice(0, max).map((t) => (
          <button key={t.session.id + ':' + t.input.id} className="ta-turn" onClick={() => choose(t)}>
            <small>
              {tr(scopes[sourceScope(t)])} · {t.session.name} · {tr('轮次')} {t.ordinal}{' '}
              <InterruptedReply message={t.input} />
            </small>
            <strong>{t.input.text.slice(0, 160)}</strong>
            <small>{answerOf(t).slice(0, 120)}</small>
          </button>
        ))}
        {rows.length > max && (
          <button className="btn" onClick={() => increase(max + 40)}>
            {tr('加载更多')}
          </button>
        )}
      </div>
    </Modal>
  )
}
// Manual annotation does not need a join of every session, task and event.
// Keep one memoized index per live snapshot, only while the desk is mounted.
function turnLookup(snapshot: Parameters<typeof buildTurns>[0]) {
  let rows: Turn[] | undefined
  let index: Map<string, Turn> | undefined
  const turns = () =>
    (rows ??= buildTurns(snapshot).filter((t) => !t.input.inherited && t.input.text.trim() && settled(t)))
  function resolve(ref?: TrainingSource) {
    if (!ref) return
    index ??= new Map(turns().map((t) => [t.session.id + '/' + t.input.id, t]))
    return index.get(ref.sessionId + '/' + ref.messageId)
  }
  return { turns, resolve }
}

const noTurns: Turn[] = []

export default function TrainingDesk({ state, user, go }: PageProps) {
  const tr = useT()
  const [board, receive] = useState<TrainingBoard>()
  const [nonce, refresh] = useState(0)
  const [listError, report] = useState('')
  const [library, toggle] = useVisitState('training.library', false)
  const [busy, wait] = useState(false)
  const [error, warn] = useState('')
  const [picker, pick] = useState(false)
  const [assistance, assist] = useState(false)
  const [sampling, configure] = useState(false)
  const [model, setModel] = useState('')
  const [count, setCount] = useState(4)
  const [discard, confirm] = useState<() => void>()
  const pending = useRef<AbortController | null>(null)
  const form = useRef<HTMLFormElement>(null)
  const [key, reset] = useState(0)
  const { sessions, tasks, events, badCases } = state
  const lookup = useMemo(
    () => turnLookup({ sessions, tasks, events, badCases }),
    [sessions, tasks, events, badCases],
  )
  const { resolve } = lookup
  const [queue] = useState(() => currentDraft<TrainingSource[]>('training.queue'))
  function empty(kind: TrainingKind, t?: Turn, text = ''): Draft {
    const prompt = t?.input.text.trim() || text
    return {
      input: { ...(t && { source: sourceOf(t) }), prompt, note: '', label: example(kind, prompt, t, tr) },
      previous: null,
      dirty: false,
      sampled: false,
    }
  }
  const [draft, edit] = useVisitState<Draft>('training.editor', () => {
    const source = currentDraft<TrainingSource>('training.source')
    const pair = currentDraft<TrainingInput>('training.pair')
    if (pair) return { input: pair, previous: null, dirty: true, sampled: false }
    const value = empty('sft', resolve(source))
    if (source) value.input.source = source
    return value
  })
  const { input, previous, dirty, sampled, reviewIndex = 0 } = draft
  const saveAsNew =
    previous !== null && draft.savedListening !== JSON.stringify(listeningCondition(input.tts))
  const { source, prompt, label } = input
  const kind = label.kind
  const turns = source || picker ? lookup.turns() : noTurns
  const turn = resolve(source)
  const original = answerOf(turn)
  const [name, method, help, format] = kinds[kind]
  const missing = !!source && (!turn || turn.input.text.trim() !== prompt)
  const ending = label.kind === 'trajectory' ? label.endMessageId : undefined
  const endpoints = useMemo(
    () =>
      kind === 'trajectory' && turn
        ? turns
            .filter((t) => t.session.id === turn.session.id && t.ordinal > turn.ordinal)
            .sort((a, b) => a.ordinal - b.ordinal)
        : [],
    [turns, kind, turn],
  )
  function setEnding(endMessageId?: string) {
    if (!turn) return
    if (label.kind !== 'trajectory') return
    const { endMessageId: _end, ...next } = changeTrajectorySteps(
      label,
      trainingSteps(turn.session, turn.input.id, endMessageId),
    )
    patch({ label: { ...next, ...(endMessageId && { endMessageId }) } })
  }
  const trajectoryStale =
    !!turn &&
    label.kind === 'trajectory' &&
    JSON.stringify(trainingSteps(turn.session, turn.input.id, ending)) !== JSON.stringify(label.steps)
  // Review numbering starts at 1 inside a slice. Resolve the original turn
  // by its session ordinal, never by text or position in a filtered list.
  const reviewSource =
    turn && kind === 'trajectory' && !missing && !trajectoryStale
      ? reviewIndex === 0
        ? turn
        : endpoints.find((t) => t.ordinal === turn.ordinal + reviewIndex)
      : undefined
  const reward = kind === 'ppo' || kind === 'grpo'
  const presets = useMemo(() => ttsPresets(state.models), [state.models])
  const activeModels = state.models.filter((m) => m.kind === 'chat' && m.active)
  const selected = activeModels.find((m) => m.id === model) || activeModels[0]
  const requests = kind === 'ppo' ? 1 : count
  const myRows = useMemo(
    () => board?.rows.filter((row) => row.reviewer === user?.id) || [],
    [board, user?.id],
  )
  const methodCounts = useMemo(() => {
    const counts = new Map<TrainingKind, number>()
    for (const row of myRows) counts.set(row.kind, (counts.get(row.kind) ?? 0) + 1)
    return counts
  }, [myRows])
  const saved =
    source && !reward ? myRows.find((r) => sameSource(source, r.source) && r.kind === kind) : undefined
  // Store references only. Re-resolve against the live tenant snapshot and
  // skip removed, incomplete or already labeled rows across sessions.
  const batch = useMemo(() => {
    if (!queue || kind === 'trajectory') return
    const done = new Set(
      myRows
        .filter((r) => r.kind === kind && r.source)
        .map((r) => r.source!.sessionId + '/' + r.source!.messageId),
    )
    const items = queue.flatMap((ref) => resolve(ref) ?? [])
    const at = turn ? items.indexOf(turn) : -1
    if (at < 0) return
    const pending = (t: Turn) => !done.has(t.session.id + '/' + t.input.id)
    const remaining = items.filter(pending)
    const next = items.find((t, i) => i > at && pending(t)) ?? remaining.find((t) => t !== turn)
    return { total: items.length, done: items.length - remaining.length, next }
  }, [queue, kind, turn, myRows, resolve])
  const next = useMemo(() => {
    if (!turn || kind === 'trajectory') return
    if (batch) return batch.next
    const done = new Set(
      myRows
        .filter((r) => r.kind === kind && r.source?.sessionId === turn.session.id)
        .map((r) => r.source!.messageId),
    )
    let nearest: Turn | undefined
    for (const t of turns) {
      if (
        t.session.id === turn.session.id &&
        t.ordinal > turn.ordinal &&
        (!nearest || nearest.ordinal > t.ordinal) &&
        !done.has(t.input.id)
      )
        nearest = t
    }
    return nearest
  }, [myRows, turns, kind, turn, batch])
  const invalid =
    source && label.kind === 'trajectory' && !label.steps.length
      ? '轨迹过长、存在交错回复或尚未完成，请重新选择起始轮次。'
      : reviewError(input)
  const rows = invalid ? [] : trainingRows(input, format)
  const reload = () => refresh((n) => n + 1)
  useEffect(() => {
    const c = new AbortController()
    report('')
    api<TrainingBoard>('/training', undefined, 'GET', c.signal)
      .then((b) => {
        if (!c.signal.aborted) receive(b)
      })
      .catch((e) => {
        if (!c.signal.aborted) report(e.message)
      })
    return () => c.abort()
  }, [nonce])
  useEffect(() => () => pending.current?.abort(), [])
  function setDraft(value: Draft) {
    warn('')
    edit(value)
    assist(false)
    reset((n) => n + 1)
  }
  function replace(action: () => void) {
    if (busy) return
    if (dirty) confirm(() => action)
    else action()
  }
  function patch(change: Partial<TrainingInput>) {
    warn('')
    const next = change.label
    const index =
      next?.kind === 'trajectory' && label.kind === 'trajectory' && next.steps !== label.steps
        ? Math.min(reviewIndex, Math.max(0, trainingTurns(next.steps).length - 1))
        : reviewIndex
    edit({ ...draft, reviewIndex: index, dirty: true, input: { ...input, ...change } })
  }
  function changePrompt(text: string) {
    if (label.kind === 'trajectory')
      patch({
        prompt: text,
        label: changeTrajectorySteps(
          label,
          label.steps.map((s, i) => (i ? s : { ...s, text })),
        ),
      })
    else patch({ prompt: text })
  }
  function changeKind(k: TrainingKind) {
    if (k === kind) return
    replace(() => setDraft(empty(k, turn, source ? '' : prompt)))
  }
  function load(row: TrainingRecord, index = 0) {
    const { id, revision, source, prompt, label, note, task, tts } = row
    setDraft({
      input: { ...(source && { source }), prompt, label, note, ...(task && { task }), ...(tts && { tts }) },
      previous: { id, revision },
      savedListening: JSON.stringify(listeningCondition(tts)),
      savedPreset: tts?.preset,
      dirty: false,
      sampled: label.kind === 'ppo' || label.kind === 'grpo',
      reviewIndex: index,
    })
    toggle(false)
  }
  async function request<T>(fn: (signal: AbortSignal) => Promise<T>, success: (value: T) => void) {
    if (pending.current) return
    const c = new AbortController()
    pending.current = c
    wait(true)
    warn('')
    try {
      const v = await fn(c.signal)
      if (!c.signal.aborted) success(v)
    } catch (e) {
      if (!c.signal.aborted) warn(e instanceof Error ? e.message : '操作失败')
    } finally {
      if (pending.current === c) {
        pending.current = null
        wait(false)
      }
    }
  }
  const focusNext = useRef(false)
  useEffect(() => {
    if (!focusNext.current || busy) return
    focusNext.current = false
    const field = form.current?.querySelector<HTMLElement>(
      '.tf-fields :is(textarea,input):not([readonly]):not(:disabled)',
    )
    field?.focus({ preventScroll: true })
    field?.scrollIntoView({ block: 'nearest' })
  }, [key, busy])

  function save(advance = false) {
    if (missing || busy || trajectoryStale) return
    if (invalid) {
      warn(invalid)
      // An incomplete review might belong to a different turn than the one
      // in view. Open that turn before focusing its missing field.
      const incomplete = form.current?.querySelector<HTMLButtonElement>('button[data-incomplete="true"]')
      incomplete?.click()
      requestAnimationFrame(() => {
        const field =
          form.current?.querySelector<HTMLElement>(
            'input:invalid,textarea:invalid,select:invalid,[aria-invalid="true"]',
          ) ?? incomplete
        field?.focus({ preventScroll: true })
        field?.scrollIntoView({ block: 'center' })
      })
      return
    }
    const cleaned = trainingInputSchema.parse(input)
    void request(
      (signal) =>
        api<TrainingRecord>(
          '/training',
          { input: cleaned, previous: saveAsNew ? null : previous },
          'POST',
          signal,
        ),
      (row) => {
        toast(tr('标注已保存'))
        const {
          label: _label,
          prompt: _prompt,
          note: _note,
          task: _task,
          taskEvidence: _evidence,
          tts: _tts,
          ...meta
        } = row
        receive(
          (current) =>
            current && { ...current, rows: [meta, ...current.rows.filter((r) => r.id !== row.id)] },
        )
        if (advance && next) {
          focusNext.current = true
          setDraft(empty(kind, next))
        } else load(row, reviewIndex)
        reload()
      },
    )
  }
  function sample() {
    if (!selected) return
    void request(
      (signal) =>
        api<Sample>('/training/sample', { prompt, modelId: selected.id, count: requests }, 'POST', signal),
      (result) => {
        const { policy, rolloutId, responses } = result
        const nextLabel: TrainingLabel =
          kind === 'ppo'
            ? { kind, policy, rolloutId, response: responses[0], reward: NaN }
            : {
                kind: 'grpo',
                policy,
                rolloutId,
                responses: responses.map((response) => ({ response, reward: NaN })),
              }
        setDraft({
          input: { ...input, prompt: prompt.trim(), label: nextLabel },
          dirty: true,
          sampled: true,
          previous: null,
        })
        configure(false)
      },
    )
  }
  const cancelSample = () => {
    pending.current?.abort()
    configure(false)
    warn('')
  }
  const locked = !!source || sampled
  return (
    <div className="page ta-page">
      <header className="page-head">
        <div>
          <h1>{tr('训练标注')}</h1>
          <p>{tr('保存监督答案、偏好与奖励，按训练目标导出 JSONL。此处不更新模型参数。')}</p>
        </div>
        <div className="ta-row">
          {!library && (
            <button className="btn" disabled={busy} onClick={() => replace(() => setDraft(empty(kind)))}>
              <Plus size={15} />
              {tr('新建标注')}
            </button>
          )}
          <button
            className="btn primary"
            disabled={busy || !board}
            onClick={() => {
              if (!library) reload()
              toggle(!library)
            }}
          >
            {library ? <PenLine size={15} /> : <Database size={15} />}
            {tr(library ? '返回标注' : user?.role === 'admin' ? '记录与导出' : '标注记录')}
            {!library && board ? ' · ' + board.rows.length : ''}
          </button>
        </div>
      </header>
      {listError && (
        <p role="alert" className="ta-error">
          {tr(listError)}{' '}
          <button className="btn sm" onClick={reload}>
            {tr('重试')}
          </button>
        </p>
      )}
      {library && board ? (
        <Suspense fallback={<span role="status">{tr('正在加载…')}</span>}>
          <TrainingLibrary
            key={nonce}
            board={board}
            user={user}
            reload={reload}
            onEdit={(row) => replace(() => load(row))}
            onRemoved={(id) => {
              if (id === previous?.id) setDraft(dirty ? { ...draft, previous: null } : empty(kind))
              receive({ ...board, rows: board.rows.filter((row) => row.id !== id) })
            }}
          />
        </Suspense>
      ) : (
        <div className="ta-layout">
          <aside className="panel ta-modes">
            <div className="ta-row ta-between">
              <b>{tr('标注方式')}</b>
              <small>
                {tr('我的标注')} · {myRows.length}
              </small>
            </div>
            {kindKeys.map((k) => {
              const Icon = modeIcons[k]
              return (
                <button
                  key={k}
                  type="button"
                  aria-pressed={kind === k}
                  disabled={busy}
                  onClick={() => changeKind(k)}
                >
                  <Icon size={17} aria-hidden />
                  <span>
                    <b>{tr(kinds[k][0])}</b>
                    <small>{kinds[k][1]}</small>
                  </span>
                  <small>{methodCounts.get(k) ?? 0}</small>
                </button>
              )
            })}
          </aside>
          <form
            ref={form}
            className="panel ta-form"
            aria-busy={busy}
            noValidate
            onSubmit={(e) => {
              e.preventDefault()
              save()
            }}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
              if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey) {
                e.preventDefault()
                if (!e.repeat) save(!!next)
              } else if (e.target instanceof HTMLInputElement) {
                // Finishing an inline score must not submit all other edits.
                e.preventDefault()
              }
            }}
          >
            <div className="ta-row ta-between">
              <h2>
                {tr(name)}{' '}
                <small key={method} className="ta-method">
                  {method}
                  {previous && !saveAsNew ? ' · v' + previous.revision : ''}
                </small>
              </h2>
              <button className="btn sm" type="button" disabled={busy} onClick={() => pick(true)}>
                <MessagesSquare size={15} />
                {tr('选择会话轮次')}
              </button>
            </div>
            <p>{tr(help)}</p>
            {batch && (
              <div className="ta-batch">
                <b>{tr('连续标注')}</b>
                <progress aria-label={tr('本批进度')} value={batch.done} max={batch.total} />
                <span>
                  {batch.done} / {batch.total}
                </span>
                {batch.done === batch.total ? (
                  <b>{tr('本批完成')}</b>
                ) : (
                  batch.next && (
                    <button
                      type="button"
                      className="btn sm"
                      disabled={busy}
                      onClick={() => replace(() => setDraft(empty(kind, batch.next)))}
                    >
                      {tr('跳至下一条')}
                    </button>
                  )
                )}
              </div>
            )}
            <fieldset className="ta-body" disabled={busy}>
              <div className="ta-row ta-between">
                <div className="ta-row">
                  <label htmlFor="ta-prompt">
                    <b>{tr('客户原话')} · Prompt</b>
                  </label>
                  {turn && <InterruptedReply message={turn.input} />}
                </div>
                {turn ? (
                  <button
                    type="button"
                    className="tm-related"
                    onClick={() => go('quality', turn.input.id, 'metrics')}
                  >
                    {tr(scopes[sourceScope(turn)])} · {turn.session.name} · {tr('轮次')} {turn.ordinal}
                    <ArrowUpRight size={13} />
                  </button>
                ) : (
                  <small>{tr(source ? '来源失效' : '手动录入')}</small>
                )}
              </div>
              <textarea
                id="ta-prompt"
                rows={2}
                required
                maxLength={12000}
                placeholder={tr('输入原话，或从会话中选择一轮')}
                readOnly={locked}
                value={prompt}
                onChange={(e) => changePrompt(e.target.value)}
              />
              {turn && !missing && (
                <>
                  <div className="ta-trace">
                    <strong>
                      {ordered(turn)
                        .map((i) => intentName(state, i))
                        .join(' → ') || tr('未匹配')}
                    </strong>
                    {turn.latency !== undefined && (
                      <span>
                        {tr('回复耗时')} {duration(turn.latency)}
                      </span>
                    )}
                    {downlink(turn) !== undefined && <span>Tvoice {duration(downlink(turn))}</span>}
                    {turn.jobs.length > 5 && (
                      <span>
                        {tr('任务')} · {turn.jobs.length}
                      </span>
                    )}
                    {turn.jobs.slice(0, 5).map((j) => (
                      <span key={j.id}>
                        {j.capabilityId} <Status value={j.status} />
                      </span>
                    ))}
                  </div>
                  <TurnProbe key={turn.input.id} turn={turn} state={state} />
                </>
              )}
              {missing && (
                <div role="alert" className="ta-error">
                  {tr('来源轮次不可用，请重新选择。')}
                </div>
              )}
              {saved && !previous && (
                <div className="ta-row ta-hint">
                  {tr('你已标注过这一轮。')}
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() =>
                      replace(
                        () =>
                          void request(
                            (signal) =>
                              api<TrainingRecord>('/training/' + saved.id, undefined, 'GET', signal),
                            load,
                          ),
                      )
                    }
                  >
                    {tr('修订标注')}
                  </button>
                </div>
              )}
              {original && kind === 'sft' && (
                <div className="ta-hint">
                  <div className="ta-row ta-between">
                    <b>{tr('原回复')}</b>
                    <button
                      type="button"
                      className="tm-related"
                      onClick={() => patch({ label: { kind: 'sft', response: original } })}
                    >
                      {tr('采用原回复')}
                    </button>
                  </div>
                  <div className="ta-original">{original}</div>
                </div>
              )}
              {!reward &&
                kind !== 'trajectory' &&
                !missing &&
                (assistance ? (
                  <Suspense fallback={<small role="status">{tr('正在加载…')}</small>}>
                    <TrainingSuggestions
                      key={key}
                      input={input}
                      dirty={dirty}
                      models={activeModels}
                      close={() => assist(false)}
                      change={(next, changed) => {
                        warn('')
                        edit({ ...draft, input: next, dirty: changed })
                      }}
                    />
                  </Suspense>
                ) : (
                  <button type="button" className="btn sm ta-ai-open" onClick={() => assist(true)}>
                    <WandSparkles size={15} />
                    {tr('AI 候选')}
                  </button>
                ))}
              {reward && !previous && (
                <div className="ta-row ta-hint">
                  <button
                    type="button"
                    className="btn sm"
                    disabled={!prompt.trim() || missing}
                    onClick={() => {
                      warn('')
                      configure(true)
                    }}
                  >
                    <WandSparkles size={14} />
                    {tr(sampled ? '重新采样' : '模型采样')}
                  </button>
                  {sampled && (
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => replace(() => setDraft(empty(kind, turn, prompt)))}
                    >
                      {tr('改为手动录入')}
                    </button>
                  )}
                  <small>{tr('也可填写外部模型的真实采样记录。')}</small>
                </div>
              )}
              {kind === 'trajectory' && turn && (
                <label className="ta-note">
                  {tr('结束轮次')}
                  <select value={ending || ''} onChange={(e) => setEnding(e.target.value)}>
                    <option value="">{tr('至会话末尾')}</option>
                    {ending && !endpoints.some((t) => t.input.id === ending) && (
                      <option value={ending} disabled>
                        {tr('来源失效')}
                      </option>
                    )}
                    {endpoints.map((t) => (
                      <option key={t.input.id} value={t.input.id}>
                        {tr('轮次')} {t.ordinal} · {t.input.text.slice(0, 45)}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {trajectoryStale && turn && (
                <div className="ta-row ta-hint">
                  {tr('轨迹已更新，请重新核对。')}
                  <button className="btn sm" type="button" onClick={() => setEnding(ending)}>
                    {tr('更新轨迹')}
                  </button>
                </div>
              )}
              <TrainingFields
                key={key}
                label={label}
                lockedRollout={sampled}
                lockedSteps={!!source}
                cursor={{
                  index: reviewIndex,
                  select: (index) => edit({ ...draft, reviewIndex: index }),
                  source: reviewSource && {
                    ordinal: reviewSource.ordinal,
                    open: () => go('quality', reviewSource.input.id, 'metrics'),
                  },
                }}
                onChange={(v) => patch({ label: v })}
              />
              {kind === 'trajectory' && !!source && invalid && <small>{tr(invalid)}</small>}
              {turn && !missing && (
                <Suspense fallback={<span role="status">{tr('正在加载…')}</span>}>
                  <TaskReview
                    key={'task/' + key}
                    input={input}
                    turns={turns}
                    onChange={(task) => patch({ task })}
                  />
                </Suspense>
              )}
              <TtsReview
                key={'tts/' + key}
                value={input.tts}
                sourceTurn={missing ? undefined : turn}
                presets={presets}
                savedPreset={draft.savedPreset}
                initialText={'response' in label ? label.response || original : original}
                onChange={(tts) => patch({ tts })}
              />
              {saveAsNew && (
                <small className="ta-hint" role="status">
                  {tr('听评条件已更改，保存时将新增一条标注并保留原记录。')}
                </small>
              )}
              {label.kind === 'sft' && !label.response && input.tts?.transcript.trim() && (
                <button
                  type="button"
                  className="btn sm ta-ai-open"
                  onClick={() => patch({ label: { ...label, response: input.tts!.transcript } })}
                >
                  {tr('用合成文本填写标准答案')}
                </button>
              )}
              <ButtonGroup className="ta-quick-reasons" aria-label={tr('常用理由')}>
                {quickNotes.map((item) => {
                  const text = tr(item)
                  const lines = input.note.split('\n')
                  const active = lines.includes(text)
                  const note = active
                    ? lines.filter((l) => l !== text).join('\n')
                    : [input.note, text].filter(Boolean).join('\n')
                  return (
                    <button
                      key={item}
                      type="button"
                      aria-pressed={active}
                      disabled={note.length > 1000}
                      onClick={() => patch({ note })}
                    >
                      {active && <Check size={12} />}
                      {text}
                    </button>
                  )
                })}
              </ButtonGroup>
              <label className="ta-note">
                {tr('标注理由（选填）')}
                <textarea
                  rows={2}
                  maxLength={1000}
                  value={input.note}
                  onChange={(e) => patch({ note: e.target.value })}
                />
              </label>
              {!invalid && (
                <details className="ta-hint">
                  <summary>
                    {tr('数据预览')} · {tr(kinds[kind][1])} ·{' '}
                    {kind === 'listwise'
                      ? (label.responses.length * (label.responses.length - 1)) / 2 + ' ' + tr('个偏好对')
                      : rows.length + ' ' + tr('行')}
                  </summary>
                  <pre>
                    {rows.length
                      ? JSON.stringify(rows[0], null, 2)
                      : tr('该判断只保留原始标注，不生成偏好对。')}
                  </pre>
                </details>
              )}
            </fieldset>
            <div className="ta-row ta-foot">
              {error && !sampling && (
                <div className="ta-error" role="alert">
                  {tr(error)}
                </div>
              )}
              <small className="ta-status" data-state={dirty ? 'dirty' : previous ? 'saved' : 'new'}>
                <span aria-live="polite">{tr(dirty ? '未保存' : previous ? '标注已保存' : '当前标注')}</span>
                <kbd>Ctrl / ⌘ + Enter</kbd>
              </small>
              {next && (
                <button
                  className="btn"
                  type="button"
                  disabled={busy || missing || trajectoryStale}
                  onClick={() => save(true)}
                >
                  {tr(saveAsNew ? '另存并下一轮' : '保存并下一轮')}
                  <ArrowRight size={14} />
                </button>
              )}
              <button type="submit" className="btn primary" disabled={busy || missing || trajectoryStale}>
                {busy && !sampling ? <LoaderCircle className="spin" size={15} /> : <Check size={15} />}
                {tr(
                  saveAsNew
                    ? input.tts
                      ? '另存为新听评'
                      : '另存为新标注'
                    : previous
                      ? '保存修订'
                      : '保存标注',
                )}
              </button>
            </div>
          </form>
        </div>
      )}
      {picker && (
        <TurnPicker
          turns={turns}
          close={() => pick(false)}
          choose={(t) => {
            pick(false)
            replace(() => setDraft(empty(kind, t)))
          }}
        />
      )}
      {discard && (
        <Modal title={tr('放弃未保存的标注？')} onClose={() => confirm(undefined)}>
          <div className="ta-pop">
            <div className="ta-row ta-actions">
              <button className="btn" onClick={() => confirm(undefined)}>
                {tr('继续编辑')}
              </button>
              <button
                className="btn danger"
                onClick={() => {
                  confirm(undefined)
                  discard()
                }}
              >
                {tr('放弃更改')}
              </button>
            </div>
          </div>
        </Modal>
      )}
      {sampling && (
        <Modal title={tr('模型采样')} onClose={cancelSample}>
          <div className="ta-pop">
            <p>
              {tr('仅将当前原话发送至所选模型。采样会替换现有候选和分数，可能产生费用。不会调用业务工具。')}
            </p>
            <blockquote>{prompt}</blockquote>
            {selected ? (
              <>
                <label>
                  {tr('对话模型')}
                  <select value={selected.id} disabled={busy} onChange={(e) => setModel(e.target.value)}>
                    {activeModels.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name} · {m.model}
                      </option>
                    ))}
                  </select>
                </label>
                {kind === 'grpo' && (
                  <label>
                    {tr('采样数量')}
                    <select disabled={busy} value={count} onChange={(e) => setCount(Number(e.target.value))}>
                      {[2, 3, 4, 5, 6, 7, 8].map((n) => (
                        <option key={n}>{n}</option>
                      ))}
                    </select>
                  </label>
                )}
                <small>{tr('每次最多 512 个输出 Token，候选可能相同。失败不会自动重试。')}</small>
                <button className="btn primary" disabled={busy} onClick={sample}>
                  {tr(busy ? '正在采样…' : '确认采样')} · {requests} {tr('次')}
                </button>
              </>
            ) : (
              <p>{tr('请选择已启用的对话模型')}</p>
            )}
            {busy && (
              <button className="btn" onClick={cancelSample}>
                {tr('停止采样')}
              </button>
            )}
            {error && (
              <p className="ta-error" role="alert">
                {tr(error)}
              </p>
            )}
          </div>
        </Modal>
      )}
    </div>
  )
}
