import { useState, useEffect, useMemo, useRef } from 'react'
import { ArrowLeft, ArrowRight, Scale, History, RefreshCw } from 'lucide-react'
import { comparable, question, type Choice, type PreferenceBoard, type RewardModel } from '../preference'
import type { EvidenceReport } from '../evidence'
import type { RuleHistory, RuleVersion } from '../evidenceRules'
import { api, Modal, toast } from './ui'
import { navigateHash, seedVisitState } from './navigation'
import { useT } from './i18n'
import './preference-lab.css'

const decisions = { a: 'A 更好', b: 'B 更好', tie: '同样好', neither: '都不合格' }
type Props = {
  report: EvidenceReport
  history?: RuleHistory
  admin: boolean
  connect: () => void
  importMore: () => void
}
export function PreferenceLab({ report, history, admin, connect, importMore }: Props) {
  const tr = useT()
  const [current, pick] = useState('')
  const versions = history?.versions.filter((v) => v.checks?.some((c) => c.enabled !== false)) ?? []
  const version = versions.find((v) => v.id === current) ?? versions[0]
  const pairs = useMemo(() => comparable(report), [report])
  return (
    <div className="pl-lab ev-stack">
      <div className="ev-actions">
        <Scale size={16} />
        <b>{tr('人工偏好')}</b>
        {version && (
          <select aria-label={tr('偏好规则版本')} value={version.id} onChange={(e) => pick(e.target.value)}>
            {versions.map((v) => (
              <option key={v.id} value={v.id}>
                V{v.seq} · {v.note.slice(0, 42)}
              </option>
            ))}
          </select>
        )}
        <button
          className="ev-link"
          onClick={() => document.querySelector<HTMLButtonElement>('[data-edit-rules]')?.click()}
        >
          {tr('配置质检策略')} →
        </button>
      </div>
      {!version ? (
        <p>{tr('请先启用回复检查项')}</p>
      ) : !report.other ? (
        <div className="ev-actions">
          {tr('请选择对比批次 B，或导入另一组回答。')}
          <button className="btn sm" onClick={importMore}>
            {tr('导入数据')}
          </button>
        </div>
      ) : !pairs.length ? (
        <div className="ev-actions">
          {tr('未找到同题不同回答的配对。请核对原话、预期意图和关联。')}
          <button className="btn sm" onClick={connect}>
            {tr('样本关联')}
          </button>
        </div>
      ) : (
        <Lab key={version.id} r={report} version={version} pairs={pairs} admin={admin} />
      )}
    </div>
  )
}
type LabProps = {
  r: EvidenceReport
  version: RuleVersion
  pairs: ReturnType<typeof comparable>
  admin: boolean
}
function Lab({ r, version, pairs, admin }: LabProps) {
  const tr = useT()
  const [board, set] = useState<PreferenceBoard>()
  const [cursor, move] = useState(0),
    [reason, write] = useState(''),
    [error, warn] = useState(''),
    [busy, wait] = useState(false)
  const [minTrain, learn] = useState(10),
    [minTest, test] = useState(5),
    [target, rate] = useState(75)
  const [confirm, ask] = useState<RewardModel | null>()
  const [reveal, show] = useState(false)
  const controller = useRef<AbortController | null>(null)
  const scope = useMemo(
    () => ({
      run: r.run.run,
      other: r.other!.run,
      revA: r.run.revision,
      revB: r.other!.revision,
      version: version.id,
    }),
    [r, version],
  )
  const [nonce, refresh] = useState(0)
  const path = '/evidence/preference'
  const advance = (idx: number) => {
    move(idx)
    write('')
    show(false)
  }
  useEffect(() => {
    const c = new AbortController()
    warn('')
    api<PreferenceBoard>(path, scope, 'POST', c.signal)
      .then((b) => {
        if (c.signal.aborted) return
        set(b)
        const mine = new Set(b.votes.filter((v) => v.mine).map((v) => v.a))
        advance(
          Math.max(
            0,
            pairs.findIndex((p) => !mine.has(p.x.id)),
          ),
        )
      })
      .catch((e) => {
        if (!c.signal.aborted) warn(e.message)
      })
    return () => {
      c.abort()
      controller.current?.abort()
    }
  }, [nonce, scope, pairs])
  const { x, y } = pairs[cursor] ?? pairs[0]
  const votes = board?.votes.filter((v) => v.a === x.id) ?? []
  const mine = votes.find((v) => v.mine)
  const done = board?.votes.filter((v) => v.mine).length ?? 0
  const active = board?.models.find((m) => m.active)
  const next = board?.choices[x.id]
  const counts = new Map<string, number>()
  board?.votes.forEach((v) => counts.set(v.author, (counts.get(v.author) ?? 0) + 1))
  const request = async (action: 'vote' | 'train' | 'release', body: object) => {
    if (busy) return
    const c = new AbortController()
    controller.current = c
    wait(true)
    warn('')
    try {
      const out = await api<PreferenceBoard>(path + '/' + action, { ...scope, ...body }, 'POST', c.signal)
      if (c.signal.aborted) return
      set(out)
      ask(undefined)
      if (action === 'vote') {
        const voted = new Set(out.votes.filter((v) => v.mine).map((v) => v.a))
        for (let i = 1; i < pairs.length; i++) {
          const idx = (cursor + i) % pairs.length
          if (!voted.has(pairs[idx].x.id)) {
            advance(idx)
            return
          }
        }
        write('')
        toast(tr('本组偏好已标完'))
      } else toast(tr(action === 'train' ? '偏好模型已评测' : '排序建议已更新'))
    } catch (e) {
      if (!c.signal.aborted) warn((e as Error).message)
    } finally {
      if (!c.signal.aborted) wait(false)
    }
  }
  const vote = (choice: Choice) =>
    request('vote', {
      a: x.id,
      b: y.id,
      choice,
      reason: reason.trim() || mine?.reason || '',
      previous: mine?.id ?? null,
    })
  const label = (s: Choice) => tr(decisions[s])
  const ready = board && board.train >= minTrain && board.test >= minTest
  const num = (name: string, value: number, min: number, max: number, set: (v: number) => void) => (
    <label>
      {tr(name)}{' '}
      <input
        type="number"
        min={min}
        max={max}
        required
        value={value || ''}
        onChange={(e) => set(Number(e.target.value))}
      />
    </label>
  )
  return (
    <>
      {error && (
        <div className="ev-actions" role="alert">
          {tr(error)}
          <button className="ev-link" onClick={() => refresh((n) => n + 1)}>
            {tr('重新加载')}
          </button>
        </div>
      )}
      {!board ? (
        !error && <p>{tr('正在读取评测数据…')}</p>
      ) : (
        <>
          <div className="ev-actions">
            <b>
              {tr('我的进度')} {done} / {pairs.length}
            </b>
            <progress value={done} max={pairs.length} />
            <small>
              {tr('已配对')} {r.matches.length} · {tr('同题不同回答')} {pairs.length}
            </small>
            <span className="space" />
            <button
              className="icon-btn"
              title={tr('上一题')}
              disabled={busy || cursor <= 0}
              onClick={() => advance(cursor - 1)}
            >
              <ArrowLeft size={15} />
            </button>
            <span>
              {cursor + 1} / {pairs.length}
            </span>
            <button
              className="icon-btn"
              title={tr('下一题')}
              disabled={busy || cursor + 1 >= pairs.length}
              onClick={() => advance(cursor + 1)}
            >
              <ArrowRight size={15} />
            </button>
          </div>
          <div className="pl-question">
            <small>
              {x.data.expectedIntent || y.data.expectedIntent || x.data.intent}　{x.data.sampleId}
            </small>
            <h3>{question(x)}</h3>
            <button
              className="ev-link"
              disabled={busy}
              onClick={() => {
                navigateHash('quality?tab=training')
                seedVisitState('training.pair', {
                  prompt: question(x),
                  label: { kind: 'pairwise', a: x.data.reply!, b: y.data.reply!, choice: mine?.choice ?? '' },
                  note: mine?.reason ?? '',
                })
              }}
            >
              {tr('带入训练标注')} →
            </button>
          </div>
          <div className="pl-pair">
            {([x, y] as const).map((s, i) => {
              const side = i ? 'b' : 'a'
              return (
                <button
                  key={side}
                  type="button"
                  className="pl-answer"
                  aria-label={label(side)}
                  aria-pressed={mine?.choice === side}
                  disabled={busy}
                  onClick={() => vote(side)}
                >
                  <b>{side.toUpperCase()}</b>
                  <span>{s.data.reply}</span>
                  <strong>{label(side)} →</strong>
                </button>
              )
            })}
          </div>
          <div className="ev-actions">
            <input
              className="pl-note"
              aria-label={tr('偏好理由')}
              value={reason}
              onChange={(e) => write(e.target.value)}
              maxLength={180}
              placeholder={tr('偏好理由，可选。点击回答即保存并前进。')}
            />
            {(['tie', 'neither'] as const).map((c) => (
              <button
                className="btn"
                aria-pressed={mine?.choice === c}
                disabled={busy}
                key={c}
                onClick={() => vote(c)}
              >
                {label(c)}
              </button>
            ))}
            {next && !mine && !reveal && (
              <button className="ev-link" onClick={() => show(true)}>
                {tr('查看排序建议')}
              </button>
            )}
          </div>
          {(mine || reveal) && (
            <div className="ev-actions">
              {next && (
                <b>
                  {tr('排序建议')} · {next === 'tie' ? tr('无明显差异') : label(next)}
                </b>
              )}
              {votes.map((v) => (
                <span key={v.id}>
                  {v.author} · {label(v.choice)} {v.reason}
                </span>
              ))}
            </div>
          )}
          <details className="pl-metrics">
            <summary>
              <History size={14} /> {tr('标注统计')} · {counts.size} {tr('人')} · {board.votes.length}{' '}
              {tr('票')}
            </summary>
            {Array.from(counts).map(([name, count]) => (
              <p key={name}>
                {name} · {count}　
                {(Object.keys(decisions) as Choice[])
                  .map(
                    (c) =>
                      label(c) + ' ' + board.votes.filter((v) => v.author === name && v.choice === c).length,
                  )
                  .join('　')}
              </p>
            ))}
          </details>
          <div className="pl-model ev-stack">
            <div className="ev-actions">
              <b>{tr('偏好模型')}</b>
              <span>
                {tr('训练问题')} {board.train}　{tr('留出验证')} {board.test}　{tr('未参与学习')}{' '}
                {board.excluded}
              </span>
              <button
                className="icon-btn"
                title={tr('刷新')}
                disabled={busy}
                onClick={() => refresh((n) => n + 1)}
              >
                <RefreshCw size={14} />
              </button>
            </div>
            <p>
              {tr(
                '根据人工选择学习检查项权重。同一问题只计一次，平票、无差异或缺少可比结果时跳过。只为本规则版本提供排序建议，不改变质检结论或在线回复。',
              )}
            </p>
            <form
              className="ev-actions"
              onSubmit={(e) => {
                e.preventDefault()
                if (ready) request('train', { minTrain, minTest, target, fingerprint: board.fingerprint })
              }}
            >
              {num('最少训练题', minTrain, 3, 1000, learn)}
              {num('最少验证题', minTest, 2, 500, test)}
              {num('最低一致率 %', target, 50, 100, rate)}
              <button className="btn primary" disabled={!ready || busy}>
                {tr('训练并验证')}
              </button>
            </form>
            {!ready && <small>{tr('有效训练或留出问题数不足')}</small>}
            {board.models.map((m) => (
              <section className="pl-model-row" key={m.id}>
                <div className="ev-actions">
                  <b>{m.id.slice(0, 8)}</b>
                  <span className={'tag ' + (m.active ? 'green' : m.eligible ? '' : 'orange')}>
                    {tr(m.active ? '使用中' : m.eligible ? '可发布' : '未达标')}
                  </span>
                  <span>
                    {tr('验证一致率')} {m.accuracy.toFixed(1)}%　{tr('等权基线')} {m.baseline.toFixed(1)}%　
                    {tr('门槛')} {m.target}%
                  </span>
                  {admin && (m.eligible || m.active) && (
                    <button className="btn sm" disabled={busy} onClick={() => ask(m.active ? null : m)}>
                      {tr(m.active ? '停用建议' : m.activatedAt ? '恢复此模型' : '发布排序建议')}
                    </button>
                  )}
                </div>
                <small>
                  {m.author} · {new Date(m.at).toLocaleString()} · {tr('训练问题')} {m.train} /{' '}
                  {tr('留出验证')} {m.test} {m.activatedBy && ' · ' + tr('发布人') + ' ' + m.activatedBy}
                </small>
                <p>{m.weights.map((w, i) => version.checks![i].name + ' ' + w.toFixed(3)).join('　')}</p>
              </section>
            ))}
          </div>
          {confirm !== undefined && (
            <Modal title={tr(confirm ? '发布排序建议' : '停用建议')} onClose={() => !busy && ask(undefined)}>
              <div className="ev-stack">
                <p>
                  V{version.seq} · {confirm?.id.slice(0, 8) ?? active?.id.slice(0, 8)}　
                  {tr('此操作影响该规则版本下所有批次的排序建议，可随时停用或切回历史模型。')}
                </p>
                {error && <div role="alert">{tr(error)}</div>}
                <button
                  className="btn primary"
                  disabled={busy}
                  onClick={() =>
                    request('release', { id: confirm?.id ?? null, previous: active?.id ?? null })
                  }
                >
                  {tr('确认变更')}
                </button>
              </div>
            </Modal>
          )}
        </>
      )}
    </>
  )
}
