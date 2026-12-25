import { seedVisitState, useVisitState, visit } from './navigation'
import { routeResult, validSequence } from '../routing'
import { IntentSequence } from './IntentSequence'
import { SandboxEvaluationDialog } from './SandboxEvaluation'
import { useT } from './i18n'
import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import {
  ArrowUpRight,
  CheckCircle2,
  CircleDashed,
  FlaskConical,
  LoaderCircle,
  Pencil,
  Play,
  Plus,
  Trash2,
  XCircle,
} from 'lucide-react'
import type { Evaluation, Intent, State } from '../shared'
import { api, navigateHash, Empty, failed, format, Modal, toast, type PageProps } from './ui'
import { SearchBox, Tabs, includes } from './OperationControls'
import './evaluations.css'

// Keep case browsing on the non-destructive controls only.
function browseCases(event: KeyboardEvent<HTMLDivElement>) {
  const { key, target } = event
  if (
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    event.nativeEvent.isComposing ||
    event.nativeEvent.keyCode === 229 ||
    !(target instanceof HTMLButtonElement) ||
    !target.classList.contains('op-stack')
  )
    return
  const row = target.closest('.op-example')
  const sibling =
    key === 'ArrowDown' ? row?.nextElementSibling : key === 'ArrowUp' ? row?.previousElementSibling : null
  const next = sibling?.querySelector<HTMLButtonElement>('button.op-stack')
  if (next) {
    event.preventDefault()
    next.focus()
  }
}

function useSubTab({ sub, onSub }: PageProps, allowed: string[]) {
  const current = sub && allowed.includes(sub) ? sub : 'all'
  const [tab, setTab] = useState(current)
  useEffect(() => setTab(current), [current])
  return [
    tab,
    (key: string) => {
      setTab(key)
      onSub?.(key)
    },
  ] as const
}
function mark(e: Evaluation) {
  return e.passed === undefined ? 'idle' : e.passed ? 'pass' : 'fail'
}

export default function Evaluations(props: PageProps) {
  const tr = useT()
  const { state, go } = props
  const all = state.evaluations
  const [tab, pick] = useSubTab(props, ['all', 'pass', 'fail', 'idle'])
  const [q, search] = useVisitState('evaluations.query', '')
  const [agent, choose] = useVisitState('evaluations.agent', '')
  function changeTab(key: string) {
    pick(key)
    seedVisitState('evaluations.query', q)
    seedVisitState('evaluations.agent', agent)
  }
  const [edit, show] = useState<Evaluation | undefined>(() => all.find((item) => item.id === props.id))
  const [remove, ask] = useState<Evaluation>()
  const directSandbox = props.sub === 'sandbox' && !props.id
  const [sandbox, showSandbox] = useState(directSandbox && all.length > 0)
  const [running, run] = useState(false)
  const [error, setError] = useState('')
  const names = new Map(state.agents.map((a) => [a.id, a.name]))
  const rows: Evaluation[] = []
  let pass = 0,
    tested = 0,
    last = 0
  const counts = { all: 0, fail: 0, pass: 0, idle: 0 }
  for (const item of all) {
    if (item.passed) pass++
    if (item.at) {
      tested++
      last = Math.max(last, item.at)
    }
    if (agent && item.agentId !== agent) continue
    if (q && !includes([names.get(item.agentId), item.text, item.expected, item.actual].join(' '), q))
      continue
    const outcome = mark(item)
    counts.all++
    counts[outcome]++
    if (tab === 'all' || outcome === tab) rows.push(item)
  }
  const tabs = [
    { key: 'all', name: tr('全部用例'), count: counts.all },
    { key: 'fail', name: tr('未通过'), count: counts.fail },
    { key: 'pass', name: tr('已通过'), count: counts.pass },
    { key: 'idle', name: tr('未运行'), count: counts.idle },
  ]
  async function evaluate() {
    run(true)
    try {
      const result = await api<Evaluation[]>('/evaluations/run', {})
      const count = result.filter((e) => e.passed).length
      toast(tr('评估完成 · ') + count + ' / ' + result.length + tr(' 通过'), count !== result.length)
      pick(count === result.length ? 'all' : 'fail')
      search('')
      choose('')
    } catch (err) {
      failed(err)
    } finally {
      run(false)
    }
  }
  return (
    <div className="page op-page">
      <div className="page-head">
        <div>
          <h1>{tr('测试评估')}</h1>
          <p>{tr('用已保存的规则和流程回归意图路由。测试不会调用模型或执行外部操作。')}</p>
        </div>
        <div className="op-actions">
          <button className="btn" onClick={() => props.go('evaluations', undefined, 'evidence')}>
            {tr('分层评测')}
          </button>
          <button
            className="btn"
            onClick={() =>
              show({
                id: crypto.randomUUID(),
                text: '',
                expected: '',
                agentId: agent || state.agents.find((a) => a.enabled)?.id || '',
              })
            }
          >
            <Plus size={16} />
            {tr('新增用例')}
          </button>
          <button className="btn" disabled={running || !all.length} onClick={() => showSandbox(true)}>
            <FlaskConical size={15} />
            {tr('沙盒评估')}
          </button>
          <button className="btn primary" disabled={running || !all.length} onClick={evaluate}>
            {running ? <LoaderCircle className="spin" size={15} /> : <Play size={15} />}
            {tr('运行全部测试')}
          </button>
        </div>
      </div>
      <section className="panel op-main op-tests" aria-busy={running}>
        <div className="op-summary">
          <div>
            <FlaskConical size={18} />
            <strong>{tr('回归结果')}</strong>
            <span className="muted">{last ? tr('上次运行于 ') + format(last) : tr('等待首次运行')}</span>
          </div>
          {tested > 0 && (
            <div>
              <strong>{((100 * pass) / tested).toFixed(1)}%</strong>
              <span className="muted">{tr('已测通过率')}</span>
            </div>
          )}
          <div key={last} className="op-strip" data-results={tested || undefined} aria-hidden="true">
            {all.length <= 64 ? (
              all.map((e) => <i key={e.id} title={e.text} className={mark(e)} />)
            ) : (
              <>
                {!!pass && <i className="pass" style={{ flex: pass }} />}
                {tested > pass && <i className="fail" style={{ flex: tested - pass }} />}
                {all.length > tested && <i className="idle" style={{ flex: all.length - tested }} />}
              </>
            )}
          </div>
          <div className="op-totals">
            <span>
              <CheckCircle2 size={15} />
              {tr('通过')} {pass}
            </span>
            <span>
              <XCircle size={15} />
              {tr('未通过')} {tested - pass}
            </span>
            <span>
              <CircleDashed size={15} />
              {tr('未运行')} {all.length - tested}
            </span>
          </div>
        </div>
        <div className="op-tools">
          <Tabs tabs={tabs} selected={tab} onChange={changeTab} />
          <SearchBox value={q} set={search} placeholder={tr('搜索语句或意图')} />
          <select value={agent} aria-label={tr('筛选智能体')} onChange={(e) => choose(e.target.value)}>
            <option value="">{tr('所有智能体')}</option>
            {state.agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </div>
        <div className="op-rows" onKeyDown={browseCases}>
          <div className="op-grid op-example op-labels">
            <span>{tr('用户输入')}</span>
            <span>{tr('预期意图')}</span>
            <span>{tr('识别结果')}</span>
            <span>{tr('状态')}</span>
            <span>{tr('操作')}</span>
          </div>
          {rows.map((e) => (
            <div key={e.id} className="op-grid op-example" data-outcome={mark(e)}>
              <button className="op-stack" aria-keyshortcuts="ArrowUp ArrowDown" onClick={() => show(e)}>
                <strong className="ellipsis" title={e.text}>
                  {e.text}
                </strong>
                <small>{names.get(e.agentId) || tr('智能体已移除')}</small>
              </button>
              <code className="ellipsis" title={e.expected}>
                {e.expected}
              </code>
              <code className="ellipsis" title={e.actual}>
                {e.actual || '–'}
              </code>
              <span className={'tag ' + (e.passed ? 'green' : e.passed === false ? 'red' : '')}>
                {e.passed ? tr('已通过') : e.passed === false ? tr('未通过') : tr('未运行')}
              </span>
              <div className="row">
                <button
                  className="icon-btn"
                  aria-label={tr('编辑 ') + e.text}
                  title={tr('编辑并试跑')}
                  onClick={() => show(e)}
                >
                  <Pencil size={15} />
                </button>
                <button
                  className="icon-btn"
                  aria-label={tr('删除 ') + e.text}
                  title={tr('删除')}
                  onClick={() => {
                    setError('')
                    ask(e)
                  }}
                >
                  <Trash2 size={15} />
                </button>
              </div>
            </div>
          ))}
          {!rows.length && (
            <Empty>{all.length ? tr('没有匹配的用例') : tr('添加一条用户输入和预期意图，开始测试。')}</Empty>
          )}
        </div>
        <footer className="between">
          <p className="muted">{tr('识别与预期一致且未被策略拦截时，用例通过。')}</p>
          <button className="op-link" onClick={() => go('deployment')}>
            {tr('版本发布')}
            <ArrowUpRight size={14} />
          </button>
        </footer>
      </section>
      {sandbox && (
        <SandboxEvaluationDialog
          state={state}
          close={() => (directSandbox ? navigateHash('evaluations', true) : showSandbox(false))}
        />
      )}
      {edit && (
        <EvaluationForm
          item={edit}
          state={state}
          close={() => {
            show(undefined)
            if (props.id && visit()?.previous?.endsWith('?tab=policy')) history.back()
            else if (props.id)
              navigateHash('evaluations' + (props.sub ? '?tab=' + encodeURIComponent(props.sub) : ''), true)
          }}
        />
      )}
      {remove && (
        <Modal title={tr('删除测试用例')} onClose={() => ask(undefined)}>
          <div className="form">
            <p className="op-break">
              {tr('确认删除「')}
              {remove.text}
              {tr('」及其上次运行结果？')}
            </p>
            {error && (
              <p className="op-error" role="alert">
                {error}
              </p>
            )}
            <div className="foot">
              <button className="btn" onClick={() => ask(undefined)}>
                {tr('返回')}
              </button>
              <button
                className="btn danger"
                onClick={async () => {
                  try {
                    await api('/evaluations/' + remove.id, undefined, 'DELETE')
                    ask(undefined)
                    toast(tr('已删除用例'))
                  } catch (err) {
                    setError(err instanceof Error ? err.message : tr('删除失败'))
                  }
                }}
              >
                {tr('确认删除')}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  )
}

function EvaluationForm({ item, state, close }: { item: Evaluation; state: State; close: () => void }) {
  const tr = useT()
  const [draft, update] = useState({ ...item })
  const [result, set] = useState<{ intent: Intent; intents: Intent[]; steps: string[] }>()
  const [busy, lock] = useState<'preview' | 'save'>()
  const revision = useRef(0)
  const disabled = !!busy || !draft.text.trim() || !draft.agentId || !validSequence(draft.expected)
  const [error, setError] = useState('')
  const exists = state.evaluations.some((e) => e.id === draft.id)
  function patch(data: Partial<Evaluation>) {
    revision.current++
    update({ ...draft, ...data })
    set(undefined)
    setError('')
  }
  async function submit(preview = false) {
    if (disabled) return
    const version = revision.current
    lock(preview ? 'preview' : 'save')
    setError('')
    try {
      const { id, text, expected, agentId } = draft
      if (preview) {
        const response = await api<NonNullable<typeof result>>('/preview', { text: text.trim(), agentId })
        if (version === revision.current) set(response)
      } else {
        await api('/evaluations', { id, text: text.trim(), expected, agentId })
        toast(tr('用例已保存，请运行全部测试更新回归结果'))
        close()
      }
    } catch (err) {
      if (version === revision.current) setError(err instanceof Error ? err.message : tr('保存失败'))
    } finally {
      lock(undefined)
    }
  }
  const { passed, actual } = routeResult(result?.intents ?? [], draft.expected)
  return (
    <Modal title={exists ? tr('编辑测试用例') : tr('新增测试用例')} onClose={() => !busy && close()}>
      <form
        className="form eval-editor"
        aria-busy={!!busy}
        onKeyDown={(event) => {
          if (
            event.key !== 'Enter' ||
            !(event.ctrlKey || event.metaKey) ||
            event.altKey ||
            event.shiftKey ||
            event.nativeEvent.isComposing ||
            event.nativeEvent.keyCode === 229
          )
            return
          event.preventDefault()
          if (!event.repeat) void submit(true)
        }}
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
      >
        <fieldset disabled={busy === 'save'}>
          <label className="field">
            {tr('智能体')}
            <select required value={draft.agentId} onChange={(e) => patch({ agentId: e.target.value })}>
              <option value="">{tr('选择智能体')}</option>
              {state.agents.map((a) => (
                <option key={a.id} disabled={!a.enabled} value={a.id}>
                  {a.name}
                  {!a.enabled && tr('（未启用）')}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            {tr('用户输入')}
            <textarea
              data-initial-focus
              rows={3}
              value={draft.text}
              required
              placeholder={tr('例如，帮我查一下昨天的订单')}
              onChange={(e) => patch({ text: e.target.value })}
            />
          </label>
          <IntentSequence
            value={draft.expected}
            rules={state.rules}
            change={(expected) => patch({ expected })}
          />
        </fieldset>
        {result && (
          <div className="op-trial" data-passed={passed} aria-live="polite">
            <div className="between">
              <code>{actual}</code>
              <span className={'tag ' + (passed ? 'green' : 'red')}>
                {passed ? tr('试跑通过') : tr('试跑未通过')}
              </span>
            </div>
            <p>{result.steps.join(' → ')}</p>
          </div>
        )}
        {error && (
          <p role="alert" className="op-error">
            {error}
          </p>
        )}
        <div className="foot">
          <button
            type="button"
            className="btn"
            disabled={disabled}
            aria-keyshortcuts="Control+Enter Meta+Enter"
            title={tr('试跑') + ' · Ctrl / ⌘ + Enter'}
            onClick={() => submit(true)}
          >
            {busy === 'preview' ? <LoaderCircle className="spin" size={15} /> : <Play size={15} />}
            {tr('试跑')}
          </button>
          <button type="submit" className="btn primary" disabled={disabled}>
            {busy === 'save' && <LoaderCircle className="spin" size={15} />}
            {tr('保存用例')}
          </button>
        </div>
      </form>
    </Modal>
  )
}
