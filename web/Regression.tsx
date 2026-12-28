import { useMemo, useRef, useState } from 'react'
import { ArrowUpRight, FlaskConical, ListPlus, Check, SlidersHorizontal, Square } from 'lucide-react'
import { validSequence, sequenceSeparator } from '../routing'
import type { SandboxEvaluation } from '../sandbox'
import { useT } from './i18n'
import { type PageProps, Modal, api, ApiError } from './ui'
import { seedVisitState, useVisitState } from './navigation'
import { SandboxPanel, emptySandbox, type SandboxDraft } from './Sandbox'
import { useSandboxRun } from './useSandboxRun'
import { IntentSequence } from './IntentSequence'
import { candidates, type Group, type Candidate } from './regressionSamples'
import './regression.css'

type Props = Pick<PageProps, 'go' | 'state'>
type Receipt = { ids: string[]; added: number; skipped: number }
type Outcome = Pick<SandboxEvaluation, 'id' | 'expected' | 'actual' | 'passed'>
export function Regression({ groups, state, go }: Props & { groups: Group[] }) {
  const tr = useT()
  const pending = useRef(false)
  const [opened, open] = useVisitState('regression.open', false)
  const [index, pick] = useVisitState('regression.side', groups.length - 1)
  const group = groups[index] ?? groups[0]
  if (!group) return null
  const source = group.source
  const scope =
    source.kind === 'turn' ? JSON.stringify([source.sessionId, group.samples[0].id]) : source.revision
  return (
    <>
      <button type="button" className="btn sm" data-anchor="regression" onClick={() => open(true)}>
        <ListPlus size={15} />
        {tr('转回归用例')}
      </button>
      {opened && (
        <Modal title={tr('回归验证')} width={924} onClose={() => !pending.current && open(false)}>
          <Review
            key={scope}
            pending={pending}
            scope={scope}
            state={state}
            go={go}
            group={group}
            groups={groups}
            pick={pick}
            close={() => open(false)}
          />
        </Modal>
      )}
    </>
  )
}

function Review({
  scope,
  pending,
  state,
  go,
  group,
  groups,
  pick,
  close,
}: Props & {
  pending: { current: boolean }
  scope: string
  group: Group
  groups: Group[]
  pick: (index: number) => void
  close: () => void
}) {
  const tr = useT()
  const entries = useMemo(() => candidates(group.samples, state.rules), [group.samples, state.rules])
  const prefix = 'regression.' + scope + '.'
  const [agentId, agent] = useVisitState(
    prefix + 'agent',
    group.agent ?? state.agents.find((a) => a.enabled)?.id ?? '',
  )
  const [focus, inspect] = useVisitState(prefix + 'focus', entries[0]?.id)
  const [checked, check] = useVisitState<string[]>(
    prefix + 'selection',
    entries.length ? [entries[0].id] : [],
  )
  const [edits, edit] = useVisitState<Record<string, Candidate>>(prefix + 'edits', {})
  const [mock, configure] = useVisitState<SandboxDraft | undefined>(prefix + 'mock', emptySandbox)
  // Keep only the prior verdicts in this visit. Changes to the user input,
  // expected label, agent or mock invalidate comparisons, even after a failed request.
  const [last, remember] = useVisitState<Outcome[]>(prefix + 'outcomes', [])
  const [receipt, confirm] = useState<Receipt>()
  const [saveError, warn] = useState<Error>()
  const [saving, lock] = useState(false)
  const [details, expand] = useState(false)
  const active = entries.find((row) => row.id === focus) ?? entries[0]
  const draft = active && (edits[active.id] ?? active)
  const rows = entries
    .filter((row) => checked.includes(row.id))
    .map((row) => {
      const { id, text, expected } = edits[row.id] ?? row
      return { id, text, expected }
    })
  const expectedVersion = state.workspaceHistory?.[0]?.seq ?? 0
  const signature = JSON.stringify([agentId, rows, expectedVersion])
  const trial = useSandboxRun<{ rows: SandboxEvaluation[]; before: Outcome[]; rehearsalVersion: string }>(
    signature,
    state.events,
  )
  const preview = trial.result
  const results = preview?.rows
  const busy = trial.busy || saving
  const error = trial.error ?? saveError
  const invalid = rows.find(
    (r) => !r.text.trim() || r.text.trim().length > 12000 || !validSequence(r.expected),
  )
  const canSave =
    !!preview?.rehearsalVersion &&
    !!trial.indexVersion &&
    !!results &&
    !results.some((row) => row.contextError)
  const ready = !!rows.length && !invalid && state.agents.some((a) => a.id === agentId && a.enabled)
  const result = results?.find((row) => row.id === active?.id)
  const before = result && preview?.before.find((r) => r.id === result.id && r.expected === result.expected)
  const rule = state.rules.find((r) => r.type === draft?.expected.split(sequenceSeparator)[0])
  function reset(keepOutcomes = false) {
    if (!keepOutcomes) remember([])
    trial.reset()
    confirm(undefined)
    warn(undefined)
  }
  function patch(changes: Partial<Candidate>) {
    reset()
    edit({ ...edits, [active.id]: { id: active.id, text: draft.text, expected: draft.expected, ...changes } })
  }
  function toggle(id: string) {
    reset(true)
    check(checked.includes(id) ? checked.filter((item) => item !== id) : [...checked, id])
  }
  async function run(save = false) {
    if (pending.current || trial.busy || !ready || (save && !canSave)) return
    const data = { agentId, rows, source: group.source }
    warn(undefined)
    if (!save) {
      return trial.run(
        mock,
        async (sandbox, signal, headers) => {
          let rehearsalVersion = ''
          const response = await api<SandboxEvaluation[]>(
            '/evaluations/rehearse',
            { ...data, sandbox },
            'POST',
            signal,
            (responseHeaders) => {
              // Missing headers must never downgrade a reviewed submission to
              // the direct collection API, even behind a stripping proxy.
              if (!/^[a-f0-9]{64}$/.test(responseHeaders.get('X-ServiceCat-Knowledge') ?? ''))
                throw Error('无法核验试跑使用的知识版本，请重新试跑。')
              rehearsalVersion = responseHeaders.get('X-ServiceCat-Rehearsal') ?? ''
              if (!/^[a-f0-9]{64}$/.test(rehearsalVersion)) throw Error('无法核验试跑来源，请重新试跑。')
              headers(responseHeaders)
            },
          )
          return { rows: response, before: last, rehearsalVersion }
        },
        ({ rows }) => {
          remember(rows.map(({ id, expected, actual, passed }) => ({ id, expected, actual, passed })))
          inspect((rows.find((row) => !row.passed) ?? rows[0]).id)
          expand(false)
        },
      )
    }
    pending.current = true
    lock(true)
    try {
      confirm(
        await api<Receipt>(
          '/evaluations/collect',
          {
            ...data,
            expectedVersion,
            replayVersion: trial.indexVersion,
            rehearsalVersion: preview?.rehearsalVersion,
          },
          'POST',
          AbortSignal.timeout(15000),
        ),
      )
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) trial.reset()
      warn(e instanceof Error ? e : Error('操作失败'))
    } finally {
      pending.current = false
      lock(false)
    }
  }
  return (
    <div className="rg-desk" aria-busy={busy} onKeyDown={(e) => e.stopPropagation()}>
      <div className="rg-toolbar">
        {groups.length > 1 ? (
          <label className="field">
            {tr('来源批次')}
            <select value={groups.indexOf(group)} disabled={busy} onChange={(e) => pick(+e.target.value)}>
              {groups.map((g, i) => (
                <option key={i} value={i}>
                  {g.title}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <div>
            <small>{tr('来源')}</small>
            <b>{group.title}</b>
          </div>
        )}
        <label className="field">
          {tr('验证智能体')}
          <select
            value={agentId}
            disabled={busy}
            onChange={(e) => {
              reset()
              agent(e.target.value)
            }}
          >
            {!state.agents.some((a) => a.id === agentId) && (
              <option value={agentId}>{tr('选择智能体')}</option>
            )}
            {state.agents.map((a) => (
              <option key={a.id} value={a.id} disabled={!a.enabled}>
                {a.name}
              </option>
            ))}
          </select>
        </label>
      </div>
      {!entries.length ? (
        <p role="status">{tr('没有可用原话，请导入用户原话、人工转写或 ASR 文本。')}</p>
      ) : (
        <>
          <div className="rg-columns">
            <SampleList
              prefix={prefix}
              entries={entries}
              edits={edits}
              checked={checked}
              results={results}
              before={preview?.before}
              active={active}
              inspect={inspect}
              busy={busy}
              toggle={toggle}
              check={(ids) => {
                reset(true)
                check(ids)
              }}
            />
            <div className="rg-edit">
              <div className="rg-line">
                <strong>{tr('核对样本')}</strong>
                <label>
                  <input
                    type="checkbox"
                    disabled={busy || (!checked.includes(active.id) && checked.length >= 30)}
                    checked={checked.includes(active.id)}
                    onChange={() => toggle(active.id)}
                  />
                  {tr('加入本次验证')}
                </label>
              </div>
              <p className="rg-meta">
                {tr('原始判定')} <code>{active.data.intent || '—'}</code>　{tr('原始预期')}{' '}
                <code>{active.data.expectedIntent || '—'}</code>
              </p>
              <fieldset disabled={busy}>
                <label className="field">
                  {tr('回归原话')}
                  <textarea
                    value={draft.text}
                    rows={2}
                    maxLength={12000}
                    onChange={(e) => patch({ text: e.target.value })}
                  />
                </label>
                <IntentSequence
                  rules={state.rules}
                  value={draft.expected}
                  change={(expected) => patch({ expected })}
                />
              </fieldset>
              {result && (
                <div className="rg-result" role="status">
                  <div className="rg-line">
                    <b className={result.passed ? 'rg-ok' : 'rg-bad'}>
                      {tr(result.passed ? '试跑通过' : '试跑未通过')}
                    </b>
                    {rule && (
                      <button
                        className="rg-text"
                        title={tr('保存规则会立即生效，关闭后返回验证。')}
                        disabled={busy}
                        onClick={() => go('intents', rule.id)}
                      >
                        <SlidersHorizontal size={13} />
                        {tr('编辑意图规则')}
                        <ArrowUpRight size={12} />
                      </button>
                    )}
                  </div>
                  {before && (
                    <p>
                      {tr('上次试跑')} <code>{before.actual || '—'}</code> ·{' '}
                      {tr(before.passed ? '通过' : '未通过')}
                    </p>
                  )}
                  <p>
                    {tr('当前路由')} <code>{result.actual || '—'}</code>
                  </p>
                  {group.source.kind === 'turn' && (
                    <p className={result.contextError ? 'rg-bad' : undefined}>
                      {result.contextError ? (
                        tr(result.contextError)
                      ) : result.contextCount === undefined ? (
                        tr('独立单轮验证')
                      ) : (
                        <>
                          {tr('带入前文')} {result.contextCount} {tr('轮')}
                        </>
                      )}
                    </p>
                  )}
                  {result.steps.map((s, i) => (
                    <p key={i}>
                      <code>{s.capabilityId}</code> · {tr(s.error ?? '已模拟')}
                    </p>
                  ))}
                  {!result.contextError && !result.steps.length && <small>{tr('仅检查意图路由')}</small>}
                  {rule && <small>{tr('保存规则会立即生效，关闭后返回验证。')}</small>}
                </div>
              )}
              <details open={details} onToggle={(e) => expand(e.currentTarget.open)}>
                <summary>{tr('模拟工具与模型回复')}</summary>
                <SandboxPanel
                  required
                  capabilities={state.capabilities}
                  disabled={busy}
                  issue={error}
                  value={mock}
                  onChange={(next) => {
                    reset()
                    configure(next)
                  }}
                />
              </details>
            </div>
          </div>
          <p className="rg-hint">
            {group.source.kind === 'turn'
              ? tr(
                  '原话沿用此前对话。改写原话或更换智能体后按单轮验证。请先脱敏，加入后原话与预期将保存在工作区。',
                )
              : tr('沙盒只验证本轮路由和模拟步骤。请先脱敏，加入后原话与预期将保存在工作区。')}
          </p>
          {error && (
            <p role="alert" className="rg-bad">
              {tr(error.message)}
            </p>
          )}
          {trial.stale && !receipt && (
            <p role="status">
              {tr(
                trial.stale === 'knowledge' ? '知识库已更新，请重新运行。' : '配置或用例已变化，请重新运行。',
              )}
            </p>
          )}
          {trial.stopped && <p role="status">{tr('已停止')}</p>}
          <div className="rg-bottom">
            {receipt ? (
              <>
                <b role="status" className="rg-ok">
                  {tr('已加入')} {receipt.added} · {tr('已去重')} {receipt.skipped}
                </b>
                <button className="btn" onClick={close}>
                  {tr('完成')}
                </button>
                <button
                  className="btn primary"
                  onClick={() => {
                    go('evaluations')
                    seedVisitState('evaluations.selection', receipt.ids)
                  }}
                >
                  {tr('查看本次用例')}
                  <ArrowUpRight size={15} />
                </button>
              </>
            ) : (
              <>
                <div aria-live="polite">
                  <b>
                    {tr('已选')} {rows.length} / 30
                  </b>
                  {trial.busy && <span> · {tr('验证中')}</span>}
                  {invalid ? (
                    <button className="rg-text" onClick={() => inspect(invalid.id)}>
                      {tr('补全原话与预期意图')}
                    </button>
                  ) : (
                    results && (
                      <span>
                        {' '}
                        · {tr('沙盒通过')} {results.filter((r) => r.passed).length} / {results.length}
                      </span>
                    )
                  )}
                </div>
                <button
                  className={'btn' + (results ? '' : ' primary')}
                  disabled={saving || (!trial.busy && !ready)}
                  onClick={trial.busy ? trial.stop : () => run()}
                >
                  {trial.busy ? <Square size={15} /> : <FlaskConical size={15} />}
                  {tr(trial.busy ? '停止' : '沙盒试跑')}
                </button>
                <button
                  className={'btn' + (results ? ' primary' : '')}
                  disabled={!canSave || busy || !ready}
                  onClick={() => run(true)}
                >
                  <Check size={15} />
                  {tr('确认加入回归')}
                </button>
              </>
            )}
          </div>
        </>
      )}
    </div>
  )
}

function SampleList({
  prefix,
  entries,
  active,
  edits,
  checked,
  results,
  before,
  busy,
  inspect,
  check,
  toggle,
}: {
  prefix: string
  entries: ReturnType<typeof candidates>
  active: ReturnType<typeof candidates>[number]
  edits: Record<string, Candidate>
  checked: string[]
  results?: SandboxEvaluation[]
  before?: Outcome[]
  busy: boolean
  inspect: (id: string) => void
  check: (ids: string[]) => void
  toggle: (id: string) => void
}) {
  const tr = useT()
  const [query, search] = useVisitState(prefix + 'query', '')
  const [only, filter] = useVisitState(prefix + 'only', false)
  const [limit, more] = useState(40)
  const matches = entries.filter(
    (row) =>
      (!only || row.issue) &&
      [row.data.sampleId, row.text, row.data.intent, row.data.expectedIntent, edits[row.id]?.text]
        .join(' ')
        .toLowerCase()
        .includes(query.toLowerCase().trim()),
  )
  const hidden = checked.length - matches.filter((row) => checked.includes(row.id)).length
  const failed = results?.filter((r) => !r.passed) ?? []
  const paired =
    results?.flatMap((test) => {
      const was = before?.find((r) => r.id === test.id && r.expected === test.expected)
      return was ? [{ id: test.id, passed: test.passed, was: was.passed }] : []
    }) ?? []
  return (
    <div className="rg-pick">
      <input
        type="search"
        aria-label={tr('筛选回归样本')}
        placeholder={tr('搜索原话、样本或意图')}
        value={query}
        onChange={(e) => {
          search(e.target.value)
          more(40)
        }}
      />
      <div className="rg-line">
        <label>
          <input type="checkbox" checked={only} onChange={(e) => filter(e.target.checked)} />
          {tr('仅看异常')} {entries.filter((r) => r.issue).length}
        </label>
        <button
          className="rg-text"
          disabled={busy || !matches.length}
          onClick={() => {
            check(matches.slice(0, 30).map((r) => r.id))
            inspect(matches[0].id)
          }}
        >
          {tr('选中前')} {Math.min(30, matches.length)} {tr('条')}
        </button>
      </div>
      {hidden > 0 && (
        <small role="status">
          {tr('筛选外仍有已选样本')} · {hidden}
        </small>
      )}
      {results && (paired.length > 0 || (failed.length > 0 && failed.length < results.length)) && (
        <div className="rg-line">
          {paired.length > 0 && (
            <small role="status">
              {tr('可比')} {paired.length} · {tr('转为通过')}{' '}
              {paired.filter((r) => r.passed && !r.was).length}
              {' · '}
              {tr('新增失败')} {paired.filter((r) => !r.passed && r.was).length}
            </small>
          )}
          {failed.length > 0 && failed.length < results.length && (
            <button
              className="rg-text"
              disabled={busy}
              onClick={() => {
                search('')
                filter(false)
                more(Math.max(40, entries.findIndex((row) => row.id === failed[0].id) + 1))
                check(failed.map((r) => r.id))
                inspect(failed[0].id)
              }}
            >
              {tr('只选试跑未通过')} {failed.length}
            </button>
          )}
        </div>
      )}
      <div className="rg-list">
        {matches.slice(0, limit).map((row) => {
          const test = results?.find((r) => r.id === row.id)
          const pair = paired.find((r) => r.id === row.id)
          const selected = checked.includes(row.id)
          return (
            <div className="rg-item" data-active={row.id === active.id} key={row.id}>
              <input
                type="checkbox"
                checked={selected}
                disabled={busy || (!selected && checked.length >= 30)}
                aria-label={tr('选择样本') + ' ' + (row.data.sampleId ?? row.id)}
                onChange={() => {
                  toggle(row.id)
                  inspect(row.id)
                }}
              />
              <button aria-pressed={row.id === active.id} onClick={() => inspect(row.id)}>
                <span>{edits[row.id]?.text ?? row.text}</span>
                <small>
                  <span>{row.data.sampleId ?? row.id.slice(-8)}</span>
                  {test ? (
                    <b className={test.passed ? 'rg-ok' : 'rg-bad'}>
                      {pair && pair.was !== test.passed
                        ? tr(test.passed ? '转为通过' : '新增失败')
                        : tr(test.passed ? '试跑通过' : '试跑未通过')}
                    </b>
                  ) : row.issue ? (
                    <b className="rg-bad">{tr('原始异常')}</b>
                  ) : null}
                </small>
              </button>
            </div>
          )
        })}
        {!matches.length && <p>{tr('没有符合条件的样本')}</p>}
        {matches.length > limit && (
          <button className="btn sm" onClick={() => more(limit + 40)}>
            {tr('加载更多')}
          </button>
        )}
      </div>
    </div>
  )
}
