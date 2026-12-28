import { ButtonGroup } from './ButtonGroup'
import { useState } from 'react'
import {
  ArrowUpRight,
  ArrowRightLeft,
  ChevronDown,
  CircleStop,
  Flag,
  Scale,
  CheckCircle2,
} from 'lucide-react'
import {
  issueOptions,
  type Issue,
  type Mission,
  type Staff,
  type Verdict,
  type ReviewItem,
  type Vote,
} from '../challenges'
import { api, Modal, type PageProps } from './ui'
import { messageText } from './turnView'
import { useT } from './i18n'
import { seedVisitState, useVisitState } from './navigation'
import { useChallengeHub } from './challengeHub'
import { ResultCard } from './ResultCard'
type Props = PageProps & {
  mission: Mission
  staff: Staff[]
  onUpdate: (m: Mission) => void
  onBusy: (busy: boolean) => void
}
const labels: Record<Verdict, string> = { pass: '通过', fail: '有问题', unsure: '待复核' }
type Command = 'close' | 'reassign' | 'resolve'
export function ChallengeDetail({ mission: m, staff, user, state, go, onUpdate, onBusy }: Props) {
  const tr = useT()
  const { refresh } = useChallengeHub()
  const manage = user?.role !== 'agent'
  const [person, focus] = useVisitState('challenge.person', '')
  const [filter, select] = useVisitState('challenge.filter', 'all')
  const [expanded, expand] = useVisitState('challenge.row', '')
  const [action, choose] = useState<Command>()
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [itemId, pick] = useState('')
  const [issue, mark] = useState<Issue | ''>('')
  const [note, annotate] = useState('')
  const [error, fail] = useState('')
  const [busy, lock] = useState(false)
  const open = !m.closed && m.decided < m.total
  const name = (id: string) =>
    staff.find((s) => s.id === id)?.name ||
    (id === user?.id ? user.name : tr('已停用成员') + ' · ' + id.slice(0, 6))
  const voters = [...new Set(m.items.flatMap((i) => i.assigned))]
  const pending = m.items.filter((i) => !i.disputed && !i.result)
  const unsubmitted = (id: string) =>
    pending.filter((i) => i.assigned.includes(id) && !i.submitted.includes(id))
  const sources = voters.filter((id) => unsubmitted(id).length)
  const targets = staff.filter((s) => !unsubmitted(from).some((i) => i.assigned.includes(s.id)))
  const current = m.items.find((i) => i.id === itemId)
  const mineOnly = (i: ReviewItem) => !person || i.assigned.includes(person)
  const scope = m.items.filter(mineOnly)
  const tabs = [
    { key: 'all', label: '全部题目', count: scope.length },
    {
      key: 'pending',
      label: m.closed ? '未交齐' : manage ? '待交齐' : '等待结论',
      count: pending.filter(mineOnly).length,
    },
    { key: 'conflict', label: m.closed ? '未裁决' : '待裁决', count: scope.filter((i) => i.disputed).length },
    { key: 'failed', label: '有问题', count: scope.filter((i) => i.result?.verdict === 'fail').length },
  ]
  const rows = scope.filter(
    (i) =>
      filter === 'all' ||
      (filter === 'pending'
        ? pending.includes(i)
        : filter === 'conflict'
          ? i.disputed
          : i.result?.verdict === 'fail'),
  )
  const explain = (v: Vote) =>
    [tr(labels[v.verdict]), v.issue && tr(issueOptions[v.issue]), v.note].filter(Boolean).join(' · ')
  const caseFor = (i: ReviewItem) =>
    state.badCases?.find((c) => c.messageId === i.messageId && c.sessionId === i.sessionId)
  function collect(i: ReviewItem) {
    const known = caseFor(i)
    if (known) return go('quality', known.id, 'cases')
    const id = 'm:' + i.sessionId + ':' + i.messageId
    go('quality', id, 'cases')
    seedVisitState('bc.challenge.' + id, {
      cause: i.result?.issue || 'other',
      notes: [
        tr('评测挑战') + ' · ' + m.title,
        ...i.votes.map((v) => name(v.by) + ' · ' + explain(v)),
        i.result && tr('最终结论') + ' · ' + explain(i.result),
      ]
        .filter(Boolean)
        .join('\n')
        .slice(0, 4000),
    })
  }
  function show(cmd: Command, i?: ReviewItem) {
    fail('')
    choose(cmd)
    pick(i?.id || '')
    setFrom(sources[0] || '')
    setTo('')
    mark('')
    annotate('')
  }
  async function submit(verdict?: 'pass' | 'fail') {
    if (busy || !action) return
    const payload =
      action === 'reassign'
        ? { from, to }
        : action === 'close'
          ? {}
          : { itemId, verdict, issue: verdict === 'fail' ? issue : undefined, note: note.trim() }
    lock(true)
    onBusy(true)
    fail('')
    try {
      const next = await api<Mission>(
        '/challenges/' + m.id + '/' + action,
        payload,
        'POST',
        AbortSignal.timeout(12000),
      )
      onUpdate(next)
      choose(undefined)
      refresh()
      if (filter === 'conflict' && !next.disputed) select('all')
      if (action === 'resolve') expand(itemId)
    } catch (e) {
      fail((e as Error).message)
      refresh()
    } finally {
      lock(false)
      onBusy(false)
    }
  }
  return (
    <>
      <section className="ch-run-head panel">
        <div className="ch-pace">
          <h3>
            {tr('已定论')} {m.decided} / {m.total}
          </h3>
          <progress aria-label={tr('已定论')} value={m.decided} max={m.total} />
        </div>
        <div className="ch-stats">
          <div>
            <small>{tr('我的进度')}</small>
            <b>
              {m.done} / {m.mine}
            </b>
          </div>
          <div>
            <small>{tr('本次积分')}</small>
            <b>{m.points}</b>
          </div>
          <div>
            <small>{tr('有问题')}</small>
            <b>{m.failed}</b>
          </div>
        </div>
        {manage && open && (
          <div className="ch-actions">
            {!!sources.length && (
              <button className="btn sm" onClick={() => show('reassign')}>
                <ArrowRightLeft size={14} />
                {tr('转派任务')}
              </button>
            )}
            <button className="btn sm" onClick={() => show('close')}>
              <CircleStop size={14} />
              {tr('终止挑战')}
            </button>
          </div>
        )}
        {manage && (
          <div className="ch-people">
            {voters.map((id) => (
              <button
                type="button"
                className={'tag' + (person === id ? ' green' : '')}
                key={id}
                aria-pressed={person === id}
                onClick={() => {
                  focus(person === id ? '' : id)
                  select('all')
                }}
              >
                {name(id)}{' '}
                <b>
                  {m.items.filter((i) => i.submitted.includes(id)).length} /{' '}
                  {m.items.filter((i) => i.assigned.includes(id)).length}
                </b>
              </button>
            ))}
            {person && (
              <button
                className="ch-link"
                onClick={() => {
                  focus('')
                  select('all')
                }}
              >
                {tr('全部标注员')}
              </button>
            )}
          </div>
        )}
      </section>
      <nav className="ch-filter">
        <ButtonGroup variant="underline" className="ch-tabs">
          {tabs.map((t) => (
            <button key={t.key} aria-pressed={filter === t.key} onClick={() => select(t.key)}>
              {tr(t.label)} <span>{t.count}</span>
            </button>
          ))}
        </ButtonGroup>
      </nav>
      <section className="panel ch-list">
        {rows.map((i) => {
          const mine = i.votes.find((v) => v.by === user?.id)
          const resolved =
            i.result?.origin === 'manual' ||
            (!!i.result && i.votes.some((v) => v.verdict !== i.result!.verdict))
          const result = i.result
            ? labels[i.result.verdict]
            : i.disputed
              ? m.closed
                ? '未裁决'
                : '待裁决'
              : m.closed
                ? '未交齐'
                : mine
                  ? '等待结论'
                  : '待评测'
          return (
            <article key={i.id} className="ch-item">
              <div className="ch-line">
                <button
                  className="ch-expand"
                  aria-expanded={expanded === i.id}
                  onClick={() => expand(expanded === i.id ? '' : i.id)}
                >
                  <ChevronDown size={15} />
                  <span className="ch-n">{String(m.items.indexOf(i) + 1).padStart(2, '0')}</span>
                  <span className="ellipsis">
                    <b>{messageText(i.input)}</b>
                    <small className="ellipsis">
                      {manage
                        ? i.assigned.map(name).join(' · ') +
                          '　' +
                          i.submitted.length +
                          ' / ' +
                          i.assigned.length
                        : mine
                          ? tr('我的判断') + ' · ' + tr(labels[mine.verdict])
                          : tr('待评测')}
                    </small>
                  </span>
                </button>
                <span
                  className={
                    'tag ' +
                    (i.result?.verdict === 'fail' ? 'red' : i.disputed ? 'orange' : i.result ? 'green' : '')
                  }
                >
                  {tr(result)}
                </span>
                {manage && (
                  <div className="ch-actions">
                    {i.disputed && open ? (
                      <button className="btn primary sm" onClick={() => show('resolve', i)}>
                        <Scale size={14} />
                        {tr('裁决')}
                      </button>
                    ) : (
                      i.result?.verdict === 'fail' && (
                        <button className="btn sm" onClick={() => collect(i)}>
                          <Flag size={13} />
                          {tr(caseFor(i) ? '查看案例' : '收录 Badcase')}
                        </button>
                      )
                    )}
                    <button className="ch-link" onClick={() => go('quality', i.messageId, 'metrics')}>
                      {tr('查看轮次')}
                      <ArrowUpRight size={13} />
                    </button>
                  </div>
                )}
              </div>
              {expanded === i.id && (
                <div className="ch-evidence">
                  <Snapshot item={i} />
                  {manage && i.input.text.trim() && (
                    <button
                      className="ch-link"
                      onClick={() => {
                        go('quality', undefined, 'training')
                        seedVisitState('training.source', { sessionId: i.sessionId, messageId: i.messageId })
                      }}
                    >
                      {tr('训练标注')}
                      <ArrowUpRight size={13} />
                    </button>
                  )}
                  <div className="ch-votes">
                    <h3>{tr('评审记录')}</h3>
                    {i.votes.map((v) => (
                      <p key={v.by}>
                        <b>{name(v.by)}</b> · {explain(v)}
                      </p>
                    ))}
                    {!i.result && !i.disputed && <small>{tr('独立评测结束前仅展示自己的判断。')}</small>}
                    {i.result && (
                      <p>
                        <b>{tr('最终结论')}</b> · {explain(i.result)}
                        {manage && resolved ? ' · ' + tr('裁决人') + ' ' + name(i.result.by) : ''}
                      </p>
                    )}
                  </div>
                </div>
              )}
            </article>
          )
        })}
        {!rows.length && <p className="empty">{tr('该分类暂无题目')}</p>}
      </section>
      {action && (
        <Modal
          title={tr(action === 'close' ? '终止挑战' : action === 'reassign' ? '转派任务' : '裁决分歧')}
          width={action === 'resolve' ? 650 : 465}
          onClose={() => !busy && choose(undefined)}
        >
          <div className="form ch-confirm">
            {action === 'reassign' ? (
              <>
                <label className="field">
                  {tr('原评审')}
                  <select
                    value={from}
                    onChange={(e) => {
                      setFrom(e.target.value)
                      setTo('')
                    }}
                  >
                    {sources.map((id) => (
                      <option value={id} key={id}>
                        {name(id)} · {unsubmitted(id).length}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  {tr('新评审')}
                  <select value={to} onChange={(e) => setTo(e.target.value)}>
                    <option value="">{tr('请选择')}</option>
                    {targets.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                </label>
                <p className="muted">
                  {tr(
                    targets.length
                      ? '只转派未提交的题目，已交卷的结果保留。'
                      : '没有可接手的其他员工，已排除同题评审。',
                  )}
                </p>
              </>
            ) : action === 'close' ? (
              <p>{tr('终止后无法继续答题或裁决，已提交的记录和积分会保留。')}</p>
            ) : current?.disputed && open ? (
              <>
                <Snapshot item={current} />
                <div className="ch-votes">
                  {current.votes.map((v) => (
                    <p key={v.by}>
                      <b>{name(v.by)}</b> · {explain(v)}
                    </p>
                  ))}
                </div>
                <label className="field">
                  {tr('裁决说明')}
                  <textarea
                    rows={2}
                    value={note}
                    maxLength={300}
                    placeholder={tr('选填')}
                    onChange={(e) => annotate(e.target.value)}
                  />
                </label>
                <label className="field">
                  {tr('判为有问题时选择原因')}
                  <select value={issue} onChange={(e) => mark(e.target.value as Issue)}>
                    <option value="">{tr('请选择')}</option>
                    {Object.entries(issueOptions).map(([v, text]) => (
                      <option value={v} key={v}>
                        {tr(text)}
                      </option>
                    ))}
                  </select>
                </label>
              </>
            ) : (
              <p>{tr('题目状态已经变化，请关闭后查看。')}</p>
            )}
            {error && (
              <p className="danger" role="alert">
                {tr(error)}
              </p>
            )}
            <div className="foot">
              <button className="btn" disabled={busy} onClick={() => choose(undefined)}>
                {tr('取消')}
              </button>
              {action === 'resolve' ? (
                current?.disputed &&
                open && (
                  <>
                    <button className="btn danger" disabled={busy || !issue} onClick={() => submit('fail')}>
                      <Flag size={14} />
                      {tr('判为有问题')}
                    </button>
                    <button className="btn primary" disabled={busy || !!issue} onClick={() => submit('pass')}>
                      <CheckCircle2 size={14} />
                      {tr('判为通过')}
                    </button>
                  </>
                )
              ) : (
                <button
                  className={'btn ' + (action === 'close' ? 'danger' : 'primary')}
                  disabled={
                    busy ||
                    (action === 'reassign' && (!sources.includes(from) || !targets.some((t) => t.id === to)))
                  }
                  onClick={() => submit()}
                >
                  {tr(action === 'close' ? '确认终止' : '确认转派')}
                </button>
              )}
            </div>
          </div>
        </Modal>
      )}
    </>
  )
}
function Snapshot({ item }: { item: ReviewItem }) {
  const tr = useT()
  return (
    <div className="ch-snapshot">
      <small>
        {tr('用户原话')} · {tr('轮次')} {item.ordinal}
      </small>
      <b>{item.input.text}</b>
      {item.input.attachments?.map((a) => (
        <a href={a.url} download={a.name} key={a.url}>
          {a.name}
        </a>
      ))}
      <small>
        {tr('识别意图')} · {item.intents.join(' → ') || '—'}
      </small>
      {item.responses.map((r) => (
        <div key={r.id}>
          <p>{r.text}</p>
          {r.card && <ResultCard card={r.card} />}
          {r.attachments?.map((a) => (
            <a key={a.url} href={a.url} download={a.name}>
              {a.name}
            </a>
          ))}
        </div>
      ))}
      {!item.responses.length && <p>{tr('本轮没有回复记录')}</p>}
    </div>
  )
}
