import { ButtonGroup } from './ButtonGroup'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Search, Send, UserRound, UsersRound } from 'lucide-react'
import { dispatchLimit, type ChallengeHub, type Dispatch, type Mission, type Staff } from '../challenges'
import { problemTurn, turnStatus, type Turn } from '../turns'
import { useT } from './i18n'
import { messageText } from './turnView'
import { api, Modal, tenantPrefix } from './ui'
import { DeliveryOptions, type RuleSelection } from './MissionDelivery'
import './dispatch.css'

const roles = { admin: '管理员', operator: '运营', agent: '坐席' }
export const eligible = (t: Turn) =>
  (t.input.text.trim() || t.input.attachments?.length) &&
  t.session.pendingReply?.turnId !== t.input.id &&
  !t.responses.some((m) => m.streaming)
function toggle<T>(list: T[], item: T) {
  return list.includes(item) ? list.filter((t) => t !== item) : [...list, item]
}

export function DispatchDialog({
  turns,
  canAddStaff,
  onClose,
  onCreated,
}: {
  canAddStaff: boolean
  turns: Turn[]
  onClose: () => void
  onCreated: (id: string) => void
}) {
  const tr = useT()
  const [all] = useState(() => turns.filter(eligible))
  const [chosen, select] = useState(() => all.slice(0, dispatchLimit))
  const [title, name] = useState(
    () =>
      tr('对话质检') +
      ' · ' +
      new Date().toLocaleDateString(document.documentElement.lang, { month: 'numeric', day: 'numeric' }),
  )
  const [copies, mode] = useState<1 | 2>(1)
  const [staff, set] = useState<Staff[]>([])
  const [assignees, assign] = useState<string[]>([])
  const [q, search] = useState('')
  const [limit, more] = useState(80)
  const [problem, filter] = useState(false)
  const [busy, lock] = useState(false)
  const [loadingRules, setLoadingRules] = useState(true)
  const [delivery, setDelivery] = useState<RuleSelection>({ deliveryIds: [] })
  const [error, fail] = useState('')
  const [epoch, retry] = useState(0)
  const pending = useRef<{ signature: string; id: string }>(undefined)
  const active = useRef(true)
  useEffect(() => {
    active.current = true
    const controller = new AbortController()
    fail('')
    api<ChallengeHub>(
      '/challenges',
      undefined,
      'GET',
      AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]),
    )
      .then(({ staff }) => {
        if (controller.signal.aborted) return
        set(staff)
        assign((old) =>
          staff.length === 1 ? [staff[0].id] : old.filter((id) => staff.some((p) => p.id === id)),
        )
      })
      .catch((e) => {
        if (!controller.signal.aborted) fail(e.message)
      })
    return () => {
      active.current = false
      controller.abort()
    }
  }, [epoch])
  const matches = useMemo(
    () =>
      all.filter(
        (t) =>
          (!problem || problemTurn(t)) &&
          [t.session.name, t.session.id, messageText(t.input)].some((v) =>
            v.toLowerCase().includes(q.trim().toLowerCase()),
          ),
      ),
    [all, q, problem],
  )
  const hidden = useMemo(() => {
    if (!q.trim() && !problem) return 0
    const visible = new Set(matches)
    return chosen.filter((turn) => !visible.has(turn)).length
  }, [chosen, matches, problem, q])
  const slots = chosen.length * copies
  const count = (id: string) => {
    const i = assignees.indexOf(id)
    return i < 0 ? 0 : Math.ceil((slots - i) / assignees.length)
  }
  const valid =
    !loadingRules &&
    title.trim() &&
    chosen.length > 0 &&
    assignees.length >= copies &&
    assignees.length <= slots
  async function submit() {
    if (busy || !valid) return
    const payload = {
      title: title.trim(),
      turns: chosen.map((t) => ({ sessionId: t.session.id, messageId: t.input.id })),
      assignees,
      copies,
      ...delivery,
    }
    const signature = JSON.stringify(payload)
    if (pending.current?.signature !== signature) pending.current = { signature, id: crypto.randomUUID() }
    const body: Dispatch = { ...payload, requestId: pending.current.id }
    lock(true)
    fail('')
    try {
      const result = await api<Mission>('/challenges', body, 'POST', AbortSignal.timeout(15000))
      if (active.current) onCreated(result.id)
    } catch (e) {
      if (active.current) fail((e as Error).message)
    } finally {
      if (active.current) lock(false)
    }
  }
  return (
    <Modal width={830} title={tr('分发评测')} onClose={() => !busy && onClose()}>
      <fieldset className="dsp" disabled={busy}>
        <label className="field">
          {tr('挑战名称')}
          <input value={title} onChange={(e) => name(e.target.value)} maxLength={80} />
        </label>
        <div className="dsp-grid">
          <section>
            <div className="between">
              <h3>
                {tr('选择轮次')}{' '}
                <small>
                  {chosen.length} / {all.length}
                </small>
              </h3>
              <button
                className="dsp-link"
                onClick={() => select(chosen.length ? [] : matches.slice(0, dispatchLimit))}
              >
                {tr(
                  chosen.length
                    ? '清空选择'
                    : matches.length > dispatchLimit
                      ? '选择前 50 题'
                      : '选择筛选结果',
                )}
              </button>
            </div>
            <div className="dsp-filter">
              <Search size={15} />
              <input
                type="search"
                aria-label={tr('搜索轮次')}
                placeholder={tr('客户或原话')}
                value={q}
                onChange={(e) => {
                  search(e.target.value)
                  more(80)
                }}
              />
              <label>
                <input type="checkbox" checked={problem} onChange={() => filter(!problem)} />
                {tr('仅需关注')}
              </label>
            </div>
            {hidden > 0 && (
              <div className="dsp-hidden">
                <span>
                  {tr('筛选外已选')} {hidden}
                </span>
                <button
                  className="dsp-link"
                  disabled={!matches.length}
                  onClick={() => select(matches.slice(0, dispatchLimit))}
                >
                  {tr(matches.length > dispatchLimit ? '仅选前 50 条匹配项' : '仅选匹配项')}
                </button>
              </div>
            )}
            <div className="dsp-list">
              {matches.slice(0, limit).map((t) => {
                const checked = chosen.includes(t)
                return (
                  <label key={t.session.id + '/' + t.input.id}>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={!checked && chosen.length >= dispatchLimit}
                      onChange={() => select(toggle(chosen, t))}
                    />
                    <span>
                      <b className="ellipsis" title={messageText(t.input)}>
                        {messageText(t.input)}
                      </b>
                      <small className="ellipsis">
                        {t.session.name} · {tr('轮次')} {t.ordinal} · {tr(turnStatus(t))}
                      </small>
                    </span>
                    {problemTurn(t) && <i title={tr('需关注')} />}
                  </label>
                )
              })}
              {!matches.length && <div className="empty">{tr('没有匹配的轮次')}</div>}
              {matches.length > limit && (
                <button className="btn sm" onClick={() => more(limit + 80)}>
                  {tr('加载更多')}
                </button>
              )}
            </div>
            <small>
              {tr('每个轮次一题，最多 50 题。')}
              {turns.length !== all.length && tr('已略过空白或生成中的轮次。')}
            </small>
          </section>
          <section>
            <h3>{tr('分发方式')}</h3>
            <ButtonGroup variant="chip" className="dsp-mode">
              {([1, 2] as const).map((n) => (
                <button key={n} aria-pressed={copies === n} onClick={() => mode(n)}>
                  {n === 1 ? <UserRound size={15} /> : <UsersRound size={15} />}
                  {tr(n === 1 ? '单人评测' : '双人盲评')}
                </button>
              ))}
            </ButtonGroup>
            <div className="between">
              <h3>
                {tr('分给谁')} <small>{assignees.length}</small>
              </h3>
              <small>{tr('预计题量')}</small>
            </div>
            <div className="dsp-list">
              {staff.map((s) => (
                <label key={s.id}>
                  <input
                    type="checkbox"
                    checked={assignees.includes(s.id)}
                    disabled={!assignees.includes(s.id) && assignees.length >= 100}
                    onChange={() => assign(toggle(assignees, s.id))}
                  />
                  <span className="ellipsis">
                    {s.name} <small>{tr(roles[s.role])}</small>
                  </span>
                  <strong>{count(s.id) || '—'}</strong>
                </label>
              ))}
            </div>
            <small>
              {tr(
                copies === 1
                  ? '轮流分配，每题一人。拿不准的题交给运营。'
                  : '每题两人独立判断，分歧交给运营裁决。',
              )}
            </small>
            {copies === 2 && assignees.length < 2 && (
              <div className="dsp-warn">
                {tr('请至少选择两名评审。')}
                {staff.length === 1 && (
                  <>
                    {canAddStaff ? (
                      <a
                        className="dsp-link"
                        target="_blank"
                        rel="noopener"
                        href={tenantPrefix + '/studio#settings'}
                      >
                        {tr('添加员工')}
                      </a>
                    ) : (
                      tr('请联系管理员添加员工。')
                    )}
                    {!error && (
                      <button type="button" className="dsp-link" onClick={() => retry(epoch + 1)}>
                        {tr('更新名单')}
                      </button>
                    )}
                  </>
                )}
              </div>
            )}
            {assignees.length > slots && !!slots && (
              <p className="dsp-warn">{tr('请减少评审人数或增加题量。')}</p>
            )}
          </section>
        </div>
        <DeliveryOptions
          loading={loadingRules}
          setLoading={setLoadingRules}
          admin={canAddStaff}
          staff={staff}
          assignees={assignees}
          selection={delivery}
          change={setDelivery}
        />
        <footer>
          {error ? (
            <div className="danger" role="alert">
              {tr(error)}{' '}
              <button className="dsp-link" onClick={() => retry(epoch + 1)}>
                {tr('更新名单')}
              </button>
            </div>
          ) : (
            <span>
              {tr('已选题数')} <b>{chosen.length}</b> · {tr('评审任务')} <b>{slots}</b>
            </span>
          )}
          <button className="btn primary" onClick={submit} disabled={busy || !valid}>
            <Send size={15} />
            {tr(busy ? '分发中' : '确认分发')}
          </button>
        </footer>
      </fieldset>
    </Modal>
  )
}
