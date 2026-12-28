import { ButtonGroup } from './ButtonGroup'
import { useEffect, useRef, useState } from 'react'
import {
  ArrowUpRight,
  BellRing,
  Check,
  CircleAlert,
  Clock3,
  MessagesSquare,
  Plus,
  RefreshCw,
  Send,
} from 'lucide-react'
import type { Staff } from '../challenges'
import {
  deliveryEvents,
  newDeliveryDraft,
  type DeliveryDraft,
  type DeliveryEvent,
  type DeliveryRule,
  type DeliveryState,
} from '../missionDelivery'
import { useT } from './i18n'
import { api, format, Modal, toast } from './ui'
import { useChallengeHub } from './challengeHub'
import './mission-delivery.css'

const path = '/challenges/delivery'
const channel = { feishu: '飞书', wecom: '企业微信' }
const events = {
  assigned: '首次分发',
  reassigned: '任务转派',
  reminder: '待办提醒',
  disputed: '出现分歧',
  completed: '评测完成',
  test: '测试发送',
}
const statuses = {
  pending: '等待发送',
  sending: '发送中',
  sent: '已送达机器人',
  failed: '发送失败',
  cancelled: '已取消',
}
function toggle<T>(list: T[], item: T) {
  return list.includes(item) ? list.filter((x) => x !== item) : [...list, item]
}
export type DeliveryPrefill = { draft: DeliveryDraft; version: number }
type Permissions = { admin: boolean; staff: Staff[] }
export type RuleSelection = { deliveryIds: string[]; deliveryVersion?: number }

export function DeliveryOptions({
  admin,
  staff,
  assignees,
  selection,
  loading,
  setLoading,
  change,
}: Permissions & {
  assignees: string[]
  loading: boolean
  setLoading: (loading: boolean) => void
  selection: RuleSelection
  change: (next: RuleSelection) => void
}) {
  const tr = useT()
  const [state, set] = useState<DeliveryState>()
  const [edit, show] = useState(false)
  const [attempt, reload] = useState(0)
  const [failed, fail] = useState(false)
  const { deliveryIds: ids } = selection
  useEffect(() => {
    const c = new AbortController()
    fail(false)
    api<DeliveryState>(path, undefined, 'GET', AbortSignal.any([c.signal, AbortSignal.timeout(8000)]))
      .then((next) => {
        if (c.signal.aborted) return
        set(next)
        const active = next.rules.filter((r) => r.enabled).map((r) => r.id)
        // Keep an explicit opt-out across edits. Never pick a new destination on retry.
        const picked = state ? active.filter((id) => selection.deliveryIds.includes(id)) : active
        change({ deliveryIds: picked, ...(picked.length ? { deliveryVersion: next.version } : {}) })
      })
      .catch(() => {
        if (!c.signal.aborted) {
          fail(true)
          change({ deliveryIds: [] })
        }
      })
      .finally(() => {
        if (!c.signal.aborted) setLoading(false)
      })
    return () => c.abort()
  }, [attempt])
  const enabled = state?.rules.filter((r) => r.enabled) || []
  const refresh = () => {
    setLoading(true)
    reload((n) => n + 1)
  }
  return (
    <div className="md-options">
      <div className="md-line">
        <strong>
          <BellRing size={14} />
          {tr('卡片通知')}
        </strong>
        <span>
          {tr(loading ? '加载中' : ids.length ? '已选通知规则' : '仅站内分发')}
          {ids.length ? ' · ' + ids.length : ''}
        </span>
        <button type="button" className="dsp-link" onClick={() => show(true)}>
          {tr('管理通知')}
        </button>
        {state && (
          <button type="button" className="dsp-link" onClick={refresh}>
            {tr('更新规则')}
          </button>
        )}
      </div>
      {loading ? null : failed ? (
        <small role="alert">
          {tr('通知加载失败，仍可站内分发。')}{' '}
          <button className="dsp-link" onClick={refresh}>
            {tr('重试')}
          </button>
        </small>
      ) : (
        enabled.map((r) => (
          <label className="md-check" key={r.id}>
            <input
              type="checkbox"
              checked={ids.includes(r.id)}
              onChange={() => {
                const picked = toggle(ids, r.id)
                change({ deliveryIds: picked, ...(picked.length ? { deliveryVersion: state!.version } : {}) })
              }}
            />
            <span>
              {r.name} · {tr(channel[r.provider])}
            </span>
            <small>{r.events.map((e) => tr(events[e])).join(' / ')}</small>
            {assignees.length > 0 &&
              r.reviewerIds.length > 0 &&
              !r.reviewerIds.some((id) => assignees.includes(id)) && (
                <small className="md-warn">{tr('当前评审未匹配')}</small>
              )}
          </label>
        ))
      )}
      {!!ids.length && <small>{tr('挑战名称与说明会发到所选群，请勿填写客户资料。')}</small>}
      {edit && (
        <DeliveryDialog
          admin={admin}
          staff={staff}
          onClose={() => {
            show(false)
            refresh()
          }}
        />
      )}
    </div>
  )
}

type Confirm = { action: 'test' | 'delete' | 'retry'; id: string; name: string }
const warning = {
  test: '将向该群发送一张真实测试卡片，不含评测样本。',
  delete: '删除后停止该群后续通知，已发送的卡片不会撤回。',
  retry: '若上次回执丢失，群内可能已收到卡片。请核对后重试。',
}
export function DeliveryDialog({
  admin,
  staff,
  onClose,
  onOpen,
  prefill,
}: Permissions & {
  prefill?: DeliveryPrefill
  onClose: () => void
  onOpen?: (id: string) => void
}) {
  const tr = useT()
  const { data } = useChallengeHub()
  const [state, set] = useState<DeliveryState>()
  const [draft, edit] = useState<DeliveryDraft>()
  const [confirm, ask] = useState<Confirm>()
  const [history, logs] = useState(false)
  const [problemOnly, filter] = useState(false)
  const [error, fail] = useState('')
  const [busy, lock] = useState(false)
  const [revision, reload] = useState(0)
  const serial = useRef(0)
  const seed = useRef(prefill)
  const refresh = () => reload((v) => v + 1)
  const paused = !!draft || !!confirm || busy
  useEffect(() => {
    if (paused) return
    const c = new AbortController()
    let timer: number
    function load() {
      const seq = ++serial.current
      api<DeliveryState>(path, undefined, 'GET', AbortSignal.any([c.signal, AbortSignal.timeout(10000)]))
        .then((next) => {
          if (c.signal.aborted || seq !== serial.current) return
          set(next)
          if (seed.current) {
            const { draft: suggested, version } = seed.current
            seed.current = undefined
            if (next.version !== version) fail('通知规则已变化，请重新生成建议')
            else if (admin || suggested.id) edit(suggested)
          }
          if (
            next.logs.some(
              (l) => l.status === 'sending' || (l.status === 'pending' && l.dueAt < Date.now() + 3000),
            )
          )
            timer = window.setTimeout(load, 1800)
        })
        .catch((e) => {
          if (!c.signal.aborted && seq === serial.current) fail(e.message)
        })
    }
    load()
    return () => {
      c.abort()
      clearTimeout(timer)
    }
  }, [revision, paused, data])
  function back() {
    if (busy) return
    fail('')
    if (confirm) ask(undefined)
    else if (draft) edit(undefined)
    else onClose()
  }
  async function update(action: 'save' | Confirm['action'], body: unknown) {
    if (busy) return
    lock(true)
    fail('')
    try {
      const next = await api<DeliveryState>(path + '/' + action, body, 'POST', AbortSignal.timeout(15000))
      set(next)
      edit(undefined)
      ask(undefined)
      logs(action === 'retry' || action === 'test')
      filter(false)
      toast(
        tr(action === 'save' ? '通知规则已保存' : action === 'delete' ? '通知规则已删除' : '已加入发送队列'),
        action === 'retry' || action === 'test' ? 'info' : 'success',
      )
    } catch (e) {
      fail((e as Error).message)
    } finally {
      lock(false)
    }
  }
  const rules = state?.rules || []
  const list = state?.logs || []
  const failed = list.filter((l) => l.status === 'failed')
  const matching = problemOnly ? failed : list
  const add = () => {
    edit(newDeliveryDraft(location.protocol === 'https:' ? location.origin : ''))
    fail('')
  }
  return (
    <Modal title={tr('卡片通知')} width={draft ? 880 : 790} onClose={back}>
      <fieldset className="md-body" disabled={busy}>
        {error && (
          <div className="md-error" role="alert">
            <CircleAlert size={15} />
            {tr(error)}
            {!draft && !confirm && (
              <button
                className="btn sm"
                onClick={() => {
                  fail('')
                  refresh()
                }}
              >
                {tr('重试')}
              </button>
            )}
          </div>
        )}
        {confirm ? (
          <div className="md-stack">
            <strong>{confirm.name}</strong>
            <p>{tr(warning[confirm.action])}</p>
            <div className="md-actions">
              <button className="btn" onClick={back}>
                {tr('取消')}
              </button>
              <button
                className={'btn ' + (confirm.action === 'delete' ? 'danger' : 'primary')}
                onClick={() =>
                  update(
                    confirm.action,
                    confirm.action === 'retry'
                      ? { id: confirm.id }
                      : { version: state!.version, id: confirm.id },
                  )
                }
              >
                {tr(
                  confirm.action === 'delete'
                    ? '确认删除'
                    : confirm.action === 'test'
                      ? '确认发送'
                      : '确认重试',
                )}
              </button>
            </div>
          </div>
        ) : draft ? (
          <RuleEditor
            admin={admin}
            staff={staff}
            value={draft}
            original={rules.find((r) => r.id === draft.id)}
            change={edit}
            cancel={back}
            save={() => update('save', { rule: draft, version: state!.version })}
          />
        ) : !state ? (
          !error && <p className="muted">{tr('加载中')}</p>
        ) : (
          <>
            <div className="md-toolbar">
              <ButtonGroup variant="segment" className="md-tabs">
                <button aria-pressed={!history} onClick={() => logs(false)}>
                  {tr('分发规则')} · {rules.length}
                </button>
                <button aria-pressed={history} onClick={() => logs(true)}>
                  {tr('发送记录')} {!!failed.length && <b>{failed.length}</b>}
                </button>
              </ButtonGroup>
              <button
                type="button"
                className="icon-btn"
                aria-label={tr('刷新通知')}
                onClick={() => {
                  fail('')
                  refresh()
                }}
              >
                <RefreshCw size={15} />
              </button>
              {!history && admin && rules.length > 0 && (
                <button className="btn primary sm" disabled={rules.length >= 8} onClick={add}>
                  <Plus size={14} />
                  {tr('新增规则')}
                </button>
              )}
            </div>
            {!history ? (
              <div className="md-stack">
                {!rules.length ? (
                  <div className="md-empty">
                    <MessagesSquare size={30} />
                    <h3>{tr('把评测发到工作群')}</h3>
                    <p>
                      {tr(
                        admin
                          ? '连接飞书或企业微信群机器人。评审从卡片进入工作台，登录后完成自己的任务。'
                          : '请联系管理员添加群机器人，之后可设置提醒和分发范围。',
                      )}
                    </p>
                    {admin && (
                      <button className="btn primary" onClick={add}>
                        <Plus size={15} />
                        {tr('新增规则')}
                      </button>
                    )}
                  </div>
                ) : (
                  <>
                    <small>
                      {tr('每条规则对应一个群。可在分发时单独选择，群成员仍需登录并具备评测权限。')}
                    </small>
                    {rules.map((r) => (
                      <section key={r.id} className="md-rule">
                        <div className="md-line">
                          <strong>{r.name}</strong>
                          <span className="md-chip">{tr(channel[r.provider])}</span>
                          <span className={'md-chip ' + (r.enabled ? 'on' : '')}>
                            {tr(r.enabled ? '已启用' : '已停用')}
                          </span>
                        </div>
                        <small>
                          {tr(r.reviewerIds.length ? '指定评审' : '全部评审')}
                          {r.reviewerIds.length ? ' × ' + r.reviewerIds.length : ''} ·{' '}
                          {r.events
                            .map(
                              (e) =>
                                tr(events[e]) + (e === 'reminder' ? ' ' + r.reminderMinutes + ' min' : ''),
                            )
                            .join(' / ')}
                        </small>
                        <div className="md-line">
                          <small>{r.origin}</small>
                          <button
                            className="btn sm"
                            onClick={() => {
                              const { signed: _, ...copy } = r
                              edit(copy)
                              fail('')
                            }}
                          >
                            {tr('编辑')}
                          </button>
                          {admin && (
                            <>
                              <button
                                className="btn sm"
                                onClick={() => ask({ action: 'test', id: r.id, name: r.name })}
                              >
                                <Send size={13} />
                                {tr('测试发送')}
                              </button>
                              <button
                                className="btn sm danger"
                                onClick={() => ask({ action: 'delete', id: r.id, name: r.name })}
                              >
                                {tr('删除')}
                              </button>
                            </>
                          )}
                        </div>
                      </section>
                    ))}
                  </>
                )}
              </div>
            ) : (
              <div className="md-stack">
                <div className="md-line">
                  <small>{tr('机器人接收成功不代表评审已读。时间为预计发送时间。')}</small>
                  <label className="md-check">
                    <input type="checkbox" checked={problemOnly} onChange={() => filter(!problemOnly)} />
                    {tr('只看失败')}
                  </label>
                </div>
                {!matching.length && <p className="empty">{tr('暂无匹配的发送记录')}</p>}
                {matching.map((l) => {
                  const title = data?.missions.find((m) => m.id === l.missionId)?.title
                  const rule = rules.find((r) => r.id === l.ruleId)
                  return (
                    <section key={l.id} className="md-log">
                      <div className="md-line">
                        <strong>
                          {rule?.name || tr('已删除规则')} · {tr(events[l.event])}
                        </strong>
                        <span className={'md-chip ' + l.status}>{tr(statuses[l.status])}</span>
                        {l.status === 'failed' && rule && (admin || l.event !== 'test') && (
                          <button
                            className="btn sm"
                            onClick={() => ask({ action: 'retry', id: l.id, name: rule.name })}
                          >
                            {tr('重试')}
                          </button>
                        )}
                      </div>
                      <div className="md-line">
                        {title && onOpen ? (
                          <button className="dsp-link" onClick={() => onOpen(l.missionId)}>
                            {title} <ArrowUpRight size={13} />
                          </button>
                        ) : (
                          <span>{title}</span>
                        )}
                        <small>
                          {format(l.dueAt)} · {tr('已尝试')} {l.attempts}
                        </small>
                      </div>
                      {l.error && <small className="md-warn">{tr(l.error)}</small>}
                    </section>
                  )
                })}
              </div>
            )}
          </>
        )}
      </fieldset>
    </Modal>
  )
}

function RuleEditor({
  admin,
  staff,
  value: r,
  original,
  change,
  save,
  cancel,
}: Permissions & {
  value: DeliveryDraft
  original?: DeliveryRule
  change: (next: DeliveryDraft) => void
  save: () => void
  cancel: () => void
}) {
  const tr = useT()
  const patch = (changes: Partial<DeliveryDraft>) => change({ ...r, ...changes })
  const [specific, limit] = useState(!!r.reviewerIds.length)
  const [keyword, search] = useState('')
  const [minutes, setMinutes] = useState(String(r.reminderMinutes))
  const [preview, view] = useState<DeliveryEvent>(r.events[0] || 'assigned')
  const selected = r.events.includes(preview) ? preview : r.events[0]
  const needsHook = !original || original.provider !== r.provider
  const feishu = r.provider === 'feishu'
  const reminder = r.events.includes('reminder')
  const minutesOK = !reminder || (Number.isInteger(+minutes) && +minutes >= 1 && +minutes <= 10080)
  const valid =
    r.name.trim() &&
    r.origin.trim() &&
    (!needsHook || r.webhook?.trim()) &&
    r.events.length &&
    (!specific || r.reviewerIds.length) &&
    minutesOK
  const obsolete = r.reviewerIds.filter((id) => !staff.some((s) => s.id === id))
  return (
    <div className="md-edit">
      <div className="md-form">
        <div className="md-cols">
          <label className="field">
            {tr('规则名称')}
            <input
              value={r.name}
              placeholder={tr('例如，售后质检群')}
              maxLength={40}
              onChange={(e) => patch({ name: e.target.value })}
            />
          </label>
          <label className="field">
            {tr('通知渠道')}
            <select
              aria-label={tr('通知渠道')}
              value={r.provider}
              disabled={!admin || !!original}
              onChange={(e) =>
                patch({
                  provider: e.target.value as DeliveryRule['provider'],
                  webhook: undefined,
                  secret: undefined,
                })
              }
            >
              <option value="feishu">{tr('飞书')}</option>
              <option value="wecom">{tr('企业微信')}</option>
            </select>
          </label>
        </div>
        <label className="field">
          {tr('工作台地址')}
          <input
            type="url"
            readOnly={!admin}
            maxLength={512}
            value={r.origin}
            placeholder="https://service.example.com"
            onChange={(e) => patch({ origin: e.target.value })}
          />
        </label>
        <small>{tr('填写评审可访问的 HTTPS 根地址，链接自动带上当前租户。')}</small>
        {admin && (
          <>
            <label className="field">
              {tr('机器人 Webhook')}
              <input
                type="password"
                value={r.webhook || ''}
                maxLength={2048}
                autoComplete="new-password"
                placeholder={
                  !needsHook
                    ? tr('已加密保存，留空保留')
                    : feishu
                      ? 'https://open.feishu.cn/open-apis/bot/v2/hook/…'
                      : 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=…'
                }
                onChange={(e) => patch({ webhook: e.target.value || undefined })}
              />
            </label>
            {feishu && (
              <>
                <label className="field">
                  {tr('签名密钥')}
                  <input
                    type="password"
                    value={r.secret || ''}
                    maxLength={256}
                    autoComplete="new-password"
                    placeholder={tr(original?.signed ? '已加密保存，留空保留' : '可选，启用签名校验时填写')}
                    disabled={r.secret === ''}
                    onChange={(e) => patch({ secret: e.target.value || undefined })}
                  />
                </label>
                {original?.signed && (
                  <label className="md-check">
                    <input
                      type="checkbox"
                      checked={r.secret === ''}
                      onChange={(e) => patch({ secret: e.target.checked ? '' : undefined })}
                    />
                    {tr('移除已存签名')}
                  </label>
                )}
              </>
            )}
          </>
        )}
        <section className="md-stack">
          <h3>{tr('发送时机')}</h3>
          <div className="md-events">
            {deliveryEvents.map((event) => (
              <label key={event} className="md-check">
                <input
                  type="checkbox"
                  checked={r.events.includes(event)}
                  onChange={(e) => {
                    patch({ events: toggle(r.events, event) })
                    if (e.target.checked) view(event)
                  }}
                />
                {tr(events[event])}
              </label>
            ))}
          </div>
          {!r.events.length && <small className="md-warn">{tr('请选择通知事件')}</small>}
          {reminder && (
            <>
              <label className="md-time">
                {tr('提醒间隔（分钟）')}
                <input
                  type="number"
                  min={1}
                  max={10080}
                  value={minutes}
                  aria-invalid={!minutesOK}
                  onChange={(e) => {
                    const n = e.target.value
                    setMinutes(n)
                    if (+n >= 1 && +n <= 10080 && Number.isInteger(+n)) patch({ reminderMinutes: +n })
                  }}
                />
              </label>
              <small className={!minutesOK ? 'md-warn' : ''}>
                {tr('分发后仅提醒一次，限 1 到 10080 分钟。全部交卷后自动取消。')}
              </small>
            </>
          )}
        </section>
        <section className="md-stack">
          <h3>{tr('评审范围')}</h3>
          <div className="md-line">
            <label className="md-check">
              <input
                type="radio"
                checked={!specific}
                onChange={() => {
                  limit(false)
                  patch({ reviewerIds: [] })
                }}
              />
              {tr('全部评审')}
            </label>
            <label className="md-check">
              <input type="radio" checked={specific} onChange={() => limit(true)} />
              {tr('指定评审')}
            </label>
          </div>
          {specific && (
            <>
              <input
                type="search"
                aria-label={tr('搜索评审')}
                placeholder={tr('搜索评审')}
                value={keyword}
                onChange={(e) => search(e.target.value)}
              />
              <div className="md-reviewers">
                {staff
                  .filter((s) => s.name.toLowerCase().includes(keyword.trim().toLowerCase()))
                  .map((s) => (
                    <label className="md-check" key={s.id}>
                      <input
                        type="checkbox"
                        checked={r.reviewerIds.includes(s.id)}
                        disabled={!r.reviewerIds.includes(s.id) && r.reviewerIds.length >= 100}
                        onChange={() => patch({ reviewerIds: toggle(r.reviewerIds, s.id) })}
                      />
                      {s.name}
                    </label>
                  ))}
                {obsolete.length > 0 && (
                  <button
                    className="btn sm"
                    onClick={() =>
                      patch({ reviewerIds: r.reviewerIds.filter((id) => !obsolete.includes(id)) })
                    }
                  >
                    {tr('移除停用评审')} · {obsolete.length}
                  </button>
                )}
              </div>
              <small>
                {tr('已选评审')} {r.reviewerIds.length} / 100
              </small>
            </>
          )}
          <small>{tr('范围用来匹配任务。卡片发到群内，群成员都能看到。')}</small>
        </section>
        <label className="field">
          {tr('卡片说明')}
          <textarea
            aria-label={tr('卡片说明')}
            value={r.note}
            rows={2}
            maxLength={120}
            placeholder={tr('例如，请在当天下班前完成评测。')}
            onChange={(e) => patch({ note: e.target.value })}
          />
        </label>
      </div>
      <aside className="md-aside">
        <div className="md-line">
          <strong>{tr('卡片预览')}</strong>
          <small>{tr(channel[r.provider])}</small>
        </div>
        {!!selected && (
          <select
            aria-label={tr('预览事件')}
            value={selected}
            onChange={(e) => view(e.target.value as DeliveryEvent)}
          >
            {r.events.map((e) => (
              <option key={e} value={e}>
                {tr(events[e])}
              </option>
            ))}
          </select>
        )}
        <div className="md-preview">
          <strong>
            <BellRing size={15} />
            ServiceCat · {selected ? tr(events[selected]) : tr('评测挑战')}
          </strong>
          <div>
            <b>{tr('售后回复质检 · 示例')}</b>
            <small>
              <Clock3 size={13} />
              {selected === 'reminder' ? tr('示例剩余 3 题') : tr('示例共 10 题')}
            </small>
            {r.note && <p>{r.note}</p>}
          </div>
          <span>
            {tr(selected === 'disputed' ? '查看分歧' : selected === 'completed' ? '查看结果' : '打开评测')}{' '}
            <ArrowUpRight size={14} />
          </span>
        </div>
        <small>{tr('预览使用示例题量。群卡片不含原话、评分或评审姓名。')}</small>
        <label className="md-check md-enable">
          <input type="checkbox" checked={r.enabled} onChange={() => patch({ enabled: !r.enabled })} />
          {tr('启用规则')}
        </label>
        <small>
          {tr(
            r.enabled ? '保存后对新分发生效，请确认群及外发内容。' : '停用时不会自动发卡，可先保存并测试。',
          )}
        </small>
        {original && (
          <small>
            {tr('保存会取消原有待发通知。停用或更换群、站点、评审范围后，历史挑战不再触发该规则。')}
          </small>
        )}
      </aside>
      <div className="md-actions">
        <button className="btn" onClick={cancel}>
          {tr('取消')}
        </button>
        <button className="btn primary" disabled={!valid} onClick={save}>
          <Check size={15} />
          {tr('保存规则')}
        </button>
      </div>
    </div>
  )
}
