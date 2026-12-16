import { useEffect, useMemo, useRef, useState } from 'react'
import {
  CircleAlert,
  CornerDownRight,
  GitBranch,
  ListOrdered,
  LoaderCircle,
  Play,
  RotateCcw,
  Save,
} from 'lucide-react'
import type { Intent, IntentRule, State } from '../shared'
import { api, Modal, Status, toast } from './ui'
import { useT } from './i18n'
import { SearchField } from './StudioControls'
import './intent-priority.css'

type Relation = Pick<IntentRule, 'id' | 'parentId'>
type Row = Relation & { priority: string }

export function ParentHelp() {
  const tr = useT()
  return (
    <p className="st-muted ip-help">
      {tr('同轮命中时，先办理父意图。父意图未成功，子意图不执行。只命中子意图时可独立办理。')}{' '}
      {tr('最多支持八层意图。')}
    </p>
  )
}

function childrenByParent(rows: Relation[]) {
  const children = new Map<string, string[]>()
  for (const { id, parentId } of rows) {
    if (!parentId) continue
    const ids = children.get(parentId) || []
    ids.push(id)
    children.set(parentId, ids)
  }
  return children
}
function excluded(id: string, children: Map<string, string[]>) {
  const seen = new Set([id])
  for (const parent of seen) for (const child of children.get(parent) || []) seen.add(child)
  return seen
}
export function ParentSelect({
  rule,
  rules,
  tree,
  disabled,
  label,
  change,
}: {
  rule: Relation
  rules: IntentRule[]
  tree?: Map<string, string[]>
  disabled?: boolean
  label?: string
  change: (parentId?: string) => void
}) {
  const tr = useT()
  const blocked = excluded(rule.id, tree || childrenByParent(rules))
  return (
    <select
      aria-label={label || tr('父意图')}
      disabled={disabled}
      value={rule.parentId || ''}
      onChange={(e) => change(e.target.value || undefined)}
    >
      <option value="">{tr('无父意图')}</option>
      {rules
        .filter((r) => !blocked.has(r.id))
        .map((r) => (
          <option key={r.id} value={r.id}>
            {r.name} · {r.type}
            {r.enabled ? '' : tr('（已停用）')}
          </option>
        ))}
    </select>
  )
}

const prepare = (rules: IntentRule[]): Row[] =>
  rules.map(({ id, parentId, priority }) => ({ id, parentId, priority: String(priority) }))
const valid = (v: string) => /^\d+$/.test(v) && Number(v) <= 1000

export function IntentPriority({
  state,
  initial,
  onClose,
}: {
  state: State
  initial?: { agentId: string; text: string }
  onClose: () => void
}) {
  const tr = useT()
  const [base, baseline] = useState(state.rules)
  const [rows, setRows] = useState(() => prepare(base))
  const [query, search] = useState('')
  const [agentId, select] = useState(initial?.agentId ?? state.agents.find((a) => a.enabled)?.id ?? '')
  const [text, write] = useState(initial?.text ?? '先查昨天的订单，再帮我修改地址')
  const [result, preview] = useState<Intent[]>()
  const [operation, wait] = useState<'preview' | 'apply'>()
  const [error, warn] = useState('')
  const [discard, confirm] = useState<'close' | 'reload'>()
  const pending = useRef<AbortController | null>(null)
  useEffect(() => () => pending.current?.abort(), [])
  const busy = operation === 'apply'
  const stale = useMemo(() => JSON.stringify(base) !== JSON.stringify(state.rules), [base, state.rules])
  const rules = useMemo(() => new Map(base.map((r) => [r.id, r])), [base])
  const children = useMemo(() => childrenByParent(rows), [rows])
  const changed = rows.filter((r) => {
    const source = rules.get(r.id)!
    return Number(r.priority) !== source.priority || r.parentId !== source.parentId || !valid(r.priority)
  })
  const invalid = rows.find((r) => !valid(r.priority))
  const agents = state.agents.filter((a) => a.enabled)
  const hasAgent = agents.some((a) => a.id === agentId)
  const canPreview = !!text.trim() && text.length <= 2000 && hasAgent
  const invalidField = useRef<HTMLInputElement>(null)
  // Keep a row in place while its number is being typed. Sorting the inputs
  // on every keystroke makes editing adjacent rows error-prone.
  const visible = rows
    .filter((row) => {
      const rule = rules.get(row.id)!
      return [rule.name, rule.type, ...rule.keywords]
        .join(' ')
        .toLowerCase()
        .includes(query.trim().toLowerCase())
    })
    .sort((a, b) => rules.get(b.id)!.priority - rules.get(a.id)!.priority)
  function clearPreview() {
    if (operation === 'preview') {
      pending.current?.abort()
      pending.current = null
      wait(undefined)
    }
    preview(undefined)
    warn('')
  }
  function update(id: string, next: Partial<Pick<Row, 'priority' | 'parentId'>>) {
    if (busy) return
    clearPreview()
    confirm(undefined)
    setRows((old) => old.map((row) => (row.id === id ? { ...row, ...next } : row)))
  }
  function reset(source: IntentRule[]) {
    clearPreview()
    baseline(source)
    setRows(prepare(source))
    search('')
    confirm(undefined)
  }
  function close() {
    if (busy) return
    if (discard) confirm(undefined)
    else if (changed.length) confirm('close')
    else onClose()
  }
  async function submit(action: 'preview' | 'apply') {
    if (pending.current || invalid || stale || (action === 'preview' ? !canPreview : !changed.length)) return
    const controller = new AbortController()
    pending.current = controller
    wait(action)
    warn('')
    if (action === 'preview') preview(undefined)
    try {
      const body = {
        rules: rows.map(({ id, priority, parentId }) => ({ id, priority: Number(priority), parentId })),
        base,
        agentId,
        text: text.trim(),
      }
      const data = await api<{ intents: Intent[] }>(
        '/rules/priority/' + action,
        body,
        'POST',
        AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
      )
      if (controller.signal.aborted) return
      if (action === 'apply') {
        toast(tr('已保存意图优先级与层级'))
        onClose()
      } else preview(data.intents)
    } catch (e) {
      if (!controller.signal.aborted) warn(e instanceof Error ? e.message : '操作失败，请稍后重试。')
    } finally {
      if (pending.current === controller) {
        pending.current = null
        wait(undefined)
      }
    }
  }
  return (
    <Modal title={tr('优先级管理')} width={1050} onClose={close}>
      <div className="st ip">
        <div className="ip-intro">
          <GitBranch size={17} />
          <div>
            <strong>{tr('同级按优先级从高到低办理，优先级相同时，命中关键词更长的意图在前。')}</strong>
            <ParentHelp />
          </div>
        </div>
        {stale && (
          <div role="alert" className="ip-stale">
            {tr('规则已在其他位置修改，请重新载入后再编辑。')}
            <button
              className="btn sm"
              onClick={() => (changed.length ? confirm('reload') : reset(state.rules))}
            >
              {tr('重新载入')}
            </button>
          </div>
        )}
        <div className="ip-grid">
          <section className="ip-editor">
            <header>
              <SearchField value={query} onChange={search} placeholder={tr('搜索意图或关键词')} />
              <span className="st-muted">
                {visible.length} / {rows.length}
              </span>
            </header>
            <div className="ip-scroll">
              <div className="ip-columns ip-captions">
                <span>{tr('意图名称')}</span>
                <span>{tr('优先级')}</span>
                <span>{tr('父意图')}</span>
              </div>
              {!visible.length && <p className="st-empty">{tr('没有符合条件的意图')}</p>}
              {visible.map((row) => {
                const rule = rules.get(row.id)!
                const modified = changed.includes(row)
                return (
                  <div
                    className={'ip-columns ip-row' + (modified ? ' ip-modified' : '')}
                    key={row.id}
                    role="group"
                    aria-label={rule.name}
                  >
                    <div>
                      <strong>
                        {rule.name} {!rule.enabled && <small>{tr('已停用')}</small>}
                      </strong>
                      <code>{rule.type}</code>
                    </div>
                    <label>
                      <span>{tr('优先级')}</span>
                      <input
                        aria-label={tr('优先级') + ' · ' + rule.name}
                        type="number"
                        min={0}
                        max={1000}
                        step={1}
                        required
                        disabled={busy}
                        value={row.priority}
                        aria-invalid={!valid(row.priority)}
                        ref={invalid === row ? invalidField : undefined}
                        onChange={(e) => update(row.id, { priority: e.target.value })}
                      />
                    </label>
                    <label>
                      <span>{tr('父意图')}</span>
                      <ParentSelect
                        tree={children}
                        rule={row}
                        rules={base}
                        disabled={busy}
                        label={tr('父意图') + ' · ' + rule.name}
                        change={(parentId) => update(row.id, { parentId })}
                      />
                    </label>
                  </div>
                )
              })}
            </div>
            <div className="ip-edit-foot">
              <span className="st-muted">{tr('优先级（0 至 1000）')}</span>
              <button
                type="button"
                className="ip-link"
                disabled={busy || !changed.length}
                onClick={() => confirm('reload')}
              >
                <RotateCcw size={13} />
                {tr('还原修改')}
              </button>
            </div>
          </section>
          <aside className="ip-preview">
            <h3>
              <ListOrdered size={17} />
              {tr('办理顺序预览')}
            </h3>
            <label className="field">
              {tr('选择智能体')}
              <select
                value={hasAgent ? agentId : ''}
                disabled={busy}
                onChange={(e) => {
                  clearPreview()
                  select(e.target.value)
                }}
              >
                {!hasAgent && (
                  <option value="">
                    {agents.length ? tr('请选择已启用的智能体') : tr('未启用任何智能体')}
                  </option>
                )}
                {agents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              {tr('测试语句')}
              <textarea
                rows={3}
                maxLength={2000}
                disabled={busy}
                value={text}
                onChange={(e) => {
                  clearPreview()
                  write(e.target.value)
                }}
              />
              {text.length > 2000 && <small role="alert">{tr('请将预览语句缩短至 2000 字以内。')}</small>}
            </label>
            <button
              className="btn"
              disabled={!!operation || stale || !!invalid || !canPreview}
              onClick={() => void submit('preview')}
            >
              {operation === 'preview' ? <LoaderCircle className="spin" size={14} /> : <Play size={14} />}
              {tr('预览排序')}
            </button>
            {result && !stale && hasAgent ? (
              <OrderPreview rules={rules} rows={rows} intents={result} />
            ) : (
              <p className="st-muted">{tr('预览使用当前修改，不会执行任务或调用模型。')}</p>
            )}
          </aside>
        </div>
        {invalid && (
          <div className="st-error" role="alert">
            <CircleAlert size={15} />
            {rules.get(invalid.id)?.name} · {tr('请输入 0 至 1000 的整数')}
            <button
              className="ip-link"
              onClick={() => {
                search('')
                requestAnimationFrame(() => invalidField.current?.focus())
              }}
            >
              {tr('定位输入框')}
            </button>
          </div>
        )}
        {error && !stale && (
          <div className="st-error" role="alert">
            <CircleAlert size={15} />
            {tr(error)}
          </div>
        )}
        <footer className="ip-footer">
          {discard ? (
            <>
              <span>{tr('确认放弃本次修改？')}</span>
              <button className="btn" onClick={() => confirm(undefined)}>
                {tr('继续编辑')}
              </button>
              <button
                className="btn danger"
                onClick={() => (discard === 'close' ? onClose() : reset(state.rules))}
              >
                {tr('放弃修改')}
              </button>
            </>
          ) : (
            <>
              <span className="st-muted">
                {tr('已修改')} <b>{changed.length}</b> / {rows.length}
              </span>
              <button className="btn" disabled={busy} onClick={close}>
                {tr('取消')}
              </button>
              <button
                className="btn primary"
                disabled={!!operation || stale || !!invalid || !changed.length}
                onClick={() => void submit('apply')}
              >
                {busy ? <LoaderCircle className="spin" size={15} /> : <Save size={15} />}
                {tr('保存全部')}
              </button>
            </>
          )}
        </footer>
      </div>
    </Modal>
  )
}

function OrderPreview({
  rules,
  rows,
  intents,
}: {
  rules: Map<string, IntentRule>
  rows: Row[]
  intents: Intent[]
}) {
  const tr = useT()
  const matches = intents.filter((i) => i.type !== 'unknown')
  if (!matches.length) return <p className="ip-none">{tr('没有匹配的意图规则')}</p>
  const byId = new Map(matches.map((i) => [i.id, i]))
  function lookup(i: Intent) {
    return rules.get(i.ruleId || '') || [...rules.values()].find((r) => r.type === i.type)
  }
  return (
    <ol className="ip-results" aria-label={tr('办理顺序')}>
      {matches.map((intent, n) => {
        const rule = lookup(intent)
        const row = rows.find((r) => r.id === rule?.id)
        const parent = byId.get(intent.parentIntentId || '')
        const lineage = new Set<string>()
        let node = parent
        while (node && !lineage.has(node.id)) {
          lineage.add(node.id)
          node = byId.get(node.parentIntentId || '')
        }
        return (
          <li key={intent.id} style={{ marginInlineStart: Math.min(lineage.size, 4) * 12 }}>
            <span className="ip-rank">{intent.rank || n + 1}</span>
            <div>
              <strong>{rule?.name || intent.type}</strong>
              <span className="ip-data">
                {tr('优先级')} {intent.priority ?? row?.priority} <Status value={intent.status} />
              </span>
              {parent ? (
                <small>
                  <CornerDownRight size={12} />
                  {tr('父意图')} · {lookup(parent)?.name || parent.type}
                </small>
              ) : row?.parentId ? (
                <small>{tr('本轮独立办理')}</small>
              ) : null}
              {intent.reason && <p>{tr(intent.reason)}</p>}
            </div>
          </li>
        )
      })}
    </ol>
  )
}
