import { RangeInput } from './RangeInput'
import { ButtonGroup } from './ButtonGroup'
import { useT } from './i18n'
import { useVisitState } from './navigation'
import { useMemo, useState } from 'react'
import {
  AudioLines,
  Check,
  CheckCircle2,
  CircleAlert,
  Ear,
  FlaskConical,
  MessageCircle,
  PauseCircle,
  RotateCcw,
  Save,
  SlidersHorizontal,
  Zap,
} from 'lucide-react'
import { defaultInterruption, interruptionAllowed, type Interruption } from '../speech'
import { compareInterruptions } from '../interruptionReplay'
import { api, toast, type PageProps } from './ui'
import { examples, simulateSpeech, validateWords, type Example } from './interruptionPreview'
import { tuneInterruption, type LabeledSample } from './interruptionTuning'
import './interruptions.css'

const lexicons = {
  backchannels: { label: '短暂附和', hint: '整句匹配，保留当前意图和播报进度。' },
  corrections: { label: '意图修正', hint: '匹配句首，重新判断用户意图。' },
  stops: { label: '紧急停止', hint: '整句匹配，优先结束当前表达。' },
}
const labels = {
  noise: '未起话',
  empty: '无有效文字',
  backchannel: '短暂附和',
  correct: '意图修正',
  stop: '紧急停止',
  normal: '普通表达',
}
const modes = {
  semantic: { title: '联合打断', hint: '声学起话先暂停，语义判断后续播或打断。', icon: MessageCircle },
  immediate: { title: '声学即时打断', hint: '检测到用户开始说话便打断，包括短暂附和。', icon: Zap },
  off: { title: '关闭打断', hint: '等待当前回复结束，再处理后续输入。', icon: PauseCircle },
}
const controls = [
  {
    key: 'threshold',
    label: '起话阈值',
    unit: 'RMS',
    min: 0.003,
    max: 0.2,
    step: 0.001,
    hint: '越低越容易识别轻声，也更容易受背景声影响。',
  },
  {
    key: 'attackMs',
    label: '连续起话时长',
    unit: 'ms',
    min: 20,
    max: 500,
    step: 20,
    hint: '持续超过阈值后确认起话，可过滤瞬时杂音。',
  },
  {
    key: 'sustainRatio',
    label: '续话阈值比例',
    unit: '×',
    min: 0.5,
    max: 1,
    step: 0.05,
    hint: '仅在确认起话后生效。调低能保留较轻的尾音，也可能延迟噪声环境中的断句。',
  },
  {
    key: 'endMs',
    label: '结束静音时长',
    unit: 'ms',
    min: 200,
    max: 2000,
    step: 20,
    hint: '停顿达到此时长后，提交这一段语音。',
  },
] as const

type Lexicon = keyof typeof lexicons
const phrases = (text: string) =>
  text
    .split(/[，,、;；\n]/)
    .map((s) => s.trim())
    .filter(Boolean)
function same(a: Interruption, b: Interruption) {
  return (Object.keys(defaultInterruption) as (keyof Interruption)[]).every(
    (key) => JSON.stringify(a[key]) === JSON.stringify(b[key]),
  )
}

export function Interruptions({ state, go }: PageProps) {
  const tr = useT()

  const saved = state.interruption || defaultInterruption
  const [edits, setEdits] = useVisitState<Partial<Interruption>>('edits', {})
  const [texts, setTexts] = useVisitState<Partial<Record<Lexicon, string>>>('texts', {})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [tab, setTab] = useVisitState<Lexicon>('tab', 'backchannels')
  const [base, remember] = useVisitState<Interruption | undefined>('interruption.base', undefined)
  const config = useMemo(() => ({ ...(base ?? saved), ...edits }), [base, saved, edits])
  const stale = !!base && !same(base, saved)
  const issue = validateWords(config)
  const dirty = !same(saved, config)
  const protection = !!state.release?.config.protectInterruptions
  const check = useMemo(
    () => (dirty ? compareInterruptions(saved, config) : undefined),
    [dirty, saved, config],
  )
  const blocked = protection && !!check?.regressions.length
  const [selected, select] = useVisitState(
    'interruption.preview.agent',
    state.policy.agentId || state.agents.find((a) => a.enabled)?.id || '',
  )
  const agent = state.agents.find((a) => a.id === selected) ?? state.agents[0]
  const enabled = interruptionAllowed(state.policy, agent?.id)
  const target = state.agents.find((agent) => agent.id === state.policy.agentId)
  const update = (change: Partial<Interruption>) => {
    const next = { ...edits, ...change }
    if (same(saved, { ...saved, ...next })) {
      remember(undefined)
      setEdits({})
    } else {
      if (!base) remember(saved)
      setEdits(next)
    }
    setError('')
  }
  function reset(values: Partial<Interruption> = {}) {
    remember(Object.keys(values).length && !same(saved, { ...saved, ...values }) ? saved : undefined)
    setEdits(values)
    setTexts({})
    setError('')
  }
  async function save() {
    if (issue || stale || busy || blocked || !dirty) return
    setBusy(true)
    setError('')
    try {
      await api('/interruption', { ...config, previous: base ?? saved })
      reset()
      toast(tr('已保存打断设置'))
    } catch (err) {
      setError(err instanceof Error ? err.message : tr('保存失败'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="page ip">
      <header className="page-head">
        <div>
          <h1>{tr('打断策略')}</h1>
          <p>{tr('声学检测和语义判断共同控制插话。保存后在当前工作空间生效。')}</p>
        </div>
        <div className="ip-row">
          <button
            className="btn"
            disabled={busy || stale || same(config, defaultInterruption)}
            onClick={() => reset(defaultInterruption)}
          >
            <RotateCcw size={15} />
            {tr('恢复默认')}
          </button>
          <button
            className="btn primary"
            disabled={busy || stale || !!issue || blocked || !dirty}
            onClick={save}
          >
            <Save size={15} />
            {busy ? tr('保存中…') : tr('保存设置')}
          </button>
        </div>
      </header>
      {!state.policy.allowInterrupt && (
        <div className="ip-alert">
          <CircleAlert size={16} />
          {target
            ? tr('运行策略已关闭「') + target.name + tr('」的打断。可切换试验对象核对实际行为。')
            : tr('运行策略已关闭用户打断，当前保存的设置不会触发抢话。')}
        </div>
      )}
      {stale && (
        <p className="ip-alert" role="alert">
          {tr('打断策略已更新，请放弃修改后重新核对。')}
        </p>
      )}
      {error && (
        <p role="alert" className="ip-error">
          {tr(error)}
        </p>
      )}
      {check && (
        <DraftCheck
          report={check}
          protection={protection}
          openGate={() => go('policies', undefined, 'release')}
        />
      )}
      <div className="ip-layout" inert={busy}>
        <div className="ip-stack">
          <section className="panel">
            <div className="ip-between">
              <h2>
                <Ear size={17} />
                {tr('插话策略')}
              </h2>
              {dirty || stale ? (
                <button className="ip-link" onClick={() => reset()}>
                  {tr('放弃修改')}
                </button>
              ) : (
                <span className="tag green">{tr('已保存')}</span>
              )}
            </div>
            <div className="ip-options">
              {(Object.keys(modes) as Interruption['mode'][]).map((mode) => {
                const { title, hint, icon: Icon } = modes[mode]
                return (
                  <button key={mode} aria-pressed={mode === config.mode} onClick={() => update({ mode })}>
                    <span>
                      <Icon size={16} />
                      {tr(title)}
                      {mode === config.mode && <Check size={15} />}
                    </span>
                    <small>{tr(hint)}</small>
                  </button>
                )
              })}
            </div>
            <p className="ip-hint">{tr('打断不撤销已提交的业务操作，后台任务按各自状态继续运行。')}</p>
            <button className="ip-link ip-policy" onClick={() => go('policies')}>
              {tr('查看运行策略')}
            </button>
          </section>
          <section className="panel">
            <div className="ip-between">
              <h2>
                <SlidersHorizontal size={17} />
                {tr('声学检测')}
              </h2>
              <label className="ip-row">
                <input
                  type="checkbox"
                  checked={config.adaptive}
                  onChange={(e) => update({ adaptive: e.target.checked })}
                />
                {tr('自适应底噪')}
              </label>
            </div>
            {controls.map(({ key, label, unit, min, max, step, hint }) => (
              <div className="ip-control" key={key}>
                <div className="ip-between">
                  <b>{tr(label)}</b>
                  <code>
                    {key === 'threshold' ? config[key].toFixed(3) : config[key]} {unit}
                  </code>
                </div>
                <div className="ip-row">
                  <small>{min}</small>
                  <RangeInput
                    aria-label={tr(label)}
                    min={min}
                    max={max}
                    step={step}
                    aria-valuetext={(key === 'threshold' ? config[key].toFixed(3) : config[key]) + ' ' + unit}
                    value={config[key]}
                    onChange={(e) => update({ [key]: Number(e.target.value) })}
                  />
                  <small>{max}</small>
                </div>
                <small>{tr(hint)}</small>
              </div>
            ))}
            {config.adaptive && (
              <p className="ip-hint">
                {tr('开启后以起话阈值为下限，随底噪调整检测门限。降噪和麦克风增益也会影响实际效果。')}
              </p>
            )}
          </section>
          <section className="panel">
            <h2>
              <MessageCircle size={17} />
              {tr('语义词组')}
            </h2>
            <ButtonGroup variant="segment" className="ip-tabs">
              {(Object.keys(lexicons) as Lexicon[]).map((key) => (
                <button key={key} aria-pressed={key === tab} onClick={() => setTab(key)}>
                  {tr(lexicons[key].label)} <small>{config[key].length}</small>
                </button>
              ))}
            </ButtonGroup>
            <label className="field">
              {tr(lexicons[tab].hint)}
              <textarea
                aria-label={tr(lexicons[tab].label) + tr('词组')}
                rows={4}
                value={texts[tab] ?? config[tab].join('，')}
                onChange={(e) => {
                  const value = e.target.value
                  setTexts({ ...texts, [tab]: value })
                  update({ [tab]: phrases(value) })
                }}
              />
            </label>
            <p className="ip-hint">
              {tr('逗号或换行分隔。匹配时忽略大小写、空格及常用标点。每组最多 128 项。')}
            </p>
            {issue && (
              <p role="alert" className="ip-error">
                {issue}
              </p>
            )}
          </section>
        </div>
        <Preview
          config={config}
          enabled={enabled}
          dirty={dirty}
          disabled={!!issue || stale}
          choose={
            <label className="field">
              {tr('试验智能体')}
              <select value={agent?.id ?? ''} onChange={(e) => select(e.target.value)}>
                {state.agents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            </label>
          }
          apply={(next) => {
            update(next)
            setTexts({})
          }}
        />
      </div>
    </div>
  )
}

type CheckReport = ReturnType<typeof compareInterruptions>

function Score({ report }: { report: CheckReport }) {
  return (
    <code>
      {report.baseline} / {report.rows.length} → {report.passed} / {report.rows.length}
    </code>
  )
}

function DraftCheck({
  report,
  protection,
  openGate,
}: {
  report: CheckReport
  protection: boolean
  openGate: () => void
}) {
  const tr = useT()
  return (
    <section className="panel ip-validation">
      <div className="ip-between">
        <h2>
          {tr('独立验证 · 线上 → 草稿')} <Score report={report} />
        </h2>
        <div className="ip-row">
          <span className={'tag' + (protection ? ' green' : '')}>
            {tr(protection ? '打断保护已启用' : '打断保护未启用')}
          </span>
          <button className="ip-link" onClick={openGate}>
            {tr('前往上线门禁')}
          </button>
        </div>
      </div>
      {!!report.regressions.length && (
        <p className="ip-regression" role="status">
          <b>{report.regressions.map((name) => tr(name)).join(' · ')}</b>
          {tr(protection ? '出现退步，已禁止保存。' : '出现退步，当前仅提示，仍可保存。')}
        </p>
      )}
      <details>
        <summary>
          {tr('查看固定场景明细')} · {report.suite}
        </summary>
        <p className="ip-hint">
          {tr('独立合成样本只验证工作空间打断设置，不参与调优，也不套用智能体策略。')}
        </p>
        <ul>
          {report.rows.map(({ name, expected, before, after, regressed }) => (
            <li key={name} data-regressed={regressed}>
              <div className="ip-between">
                <b>{tr(name)}</b>
                <span className={'tag ' + (after.passed ? 'green' : regressed ? 'red' : 'orange')}>
                  {tr(regressed ? '新增退步' : after.passed ? '已通过' : '未通过')}
                </span>
              </div>
              <small>
                {tr('预期分类')} · {tr(labels[expected])}
              </small>
              <div>
                {tr('已保存设置')} · {tr(labels[before.kind])} · {tr(before.action)}
              </div>
              <div>
                {tr('当前草稿')} · {tr(labels[after.kind])} · {tr(after.action)}
              </div>
            </li>
          ))}
        </ul>
      </details>
    </section>
  )
}

function Preview({
  config,
  enabled,
  dirty,
  disabled,
  apply,
  choose,
}: {
  config: Interruption
  enabled: boolean
  dirty: boolean
  disabled: boolean
  apply: (next: Interruption) => void
  choose: React.ReactNode
}) {
  const tr = useT()

  const [sample, setSample] = useVisitState<Example>('interruption.sample', examples[0])
  const [selected, setSelected] = useVisitState<number | undefined>('interruption.index', 0)
  const result = simulateSpeech(config, sample, enabled)
  const scale = Math.max(0.016, sample.volume, config.threshold) * 1.12
  const review = examples.map((example) => ({ ...example, trial: simulateSpeech(config, example, enabled) }))
  const correct = review.filter((t) => t.expected === t.trial.kind).length
  function change(patch: Partial<Example>) {
    setSample({ ...sample, ...patch })
    setSelected(undefined)
  }
  return (
    <aside className="ip-stack">
      <section className="panel">
        <div className="ip-between">
          <h2>
            <AudioLines size={18} />
            {tr('打断试验')}
          </h2>
          <span className="tag">{dirty ? tr('当前草稿') : tr('已保存设置')}</span>
        </div>
        <p className="ip-hint">{tr('用 20 ms 合成音量帧和输入文字模拟插话，不采集麦克风或调用模型。')}</p>
        {choose}
        <label className="field">
          {tr('模拟用户表达')}
          <input
            maxLength={200}
            value={sample.text}
            placeholder={tr('输入一句话')}
            onChange={(e) => change({ text: e.target.value })}
          />
        </label>
        <div className="ip-wave" aria-label={tr('音量和阈值示意')} role="img">
          {result.frames.map(({ level, threshold }, index) => (
            <span key={index}>
              <i
                className={level > threshold ? 'loud' : ''}
                style={{ height: Math.max(2, (level / scale) * 100) + '%' }}
              />
              <b style={{ bottom: (threshold / scale) * 100 + '%' }} />
            </span>
          ))}
          {result.start !== undefined && (
            <i className="ip-mark" style={{ left: (100 * result.start) / result.length + '%' }} />
          )}
          {result.submit !== undefined && (
            <i className="ip-mark end" style={{ left: (100 * result.submit) / result.length + '%' }} />
          )}
        </div>
        <div className="ip-between ip-wave-key">
          <small>0 ms</small>
          <small>{tr('门限')}</small>
          <small>{result.length} ms</small>
        </div>
        <label className="ip-adjust">
          {tr('峰值')}
          <RangeInput
            aria-label={tr('峰值')}
            min=".003"
            max=".25"
            step=".001"
            aria-valuetext={sample.volume.toFixed(3) + ' RMS'}
            value={sample.volume}
            onChange={(e) => change({ volume: +e.target.value })}
          />
          <code>{sample.volume.toFixed(3)} RMS</code>
        </label>
        <label className="ip-adjust">
          {tr('时长')}
          <RangeInput
            aria-label={tr('时长')}
            min="20"
            max="2400"
            step="20"
            aria-valuetext={sample.duration + ' ms'}
            value={sample.duration}
            onChange={(e) => change({ duration: +e.target.value })}
          />
          <code>{sample.duration} ms</code>
        </label>
        <div className="ip-result" aria-live="polite">
          <ol className="ip-decision">
            <li>
              <small>{tr('声学')}</small>
              <b>
                {tr(
                  !result.start
                    ? '未起话'
                    : !enabled || config.mode === 'off'
                      ? '已检测'
                      : config.mode === 'immediate'
                        ? '立即打断'
                        : '暂停播报',
                )}
              </b>
            </li>
            <li>
              <small>{tr('语义')}</small>
              <b>
                {tr(
                  !result.start || !enabled || config.mode !== 'semantic'
                    ? '不参与决策'
                    : labels[result.kind],
                )}
              </b>
            </li>
            <li>
              <small>{tr('最终动作')}</small>
              <strong>{tr(result.behavior)}</strong>
            </li>
          </ol>
          {!enabled && <small>{tr('该智能体的运行策略已禁止自动打断。')}</small>}
          <small>
            {result.start === undefined
              ? tr('没有连续达到起话条件。')
              : tr('输入后 ') +
                (result.start - result.lead) +
                tr(' ms 确认起话') +
                (result.submit ? tr('，第 ') + result.submit + tr(' ms 提交语音。') : '。')}
          </small>
        </div>
      </section>
      <Tuning sample={sample} config={config} enabled={enabled} disabled={disabled} apply={apply} />
      <section className="panel">
        <div className="ip-between">
          <h2>
            <FlaskConical size={17} />
            {tr('场景识别测试')}
          </h2>
          <span className={'tag ' + (correct === review.length ? 'green' : 'orange')}>
            {correct} / {review.length} {tr('通过')}
          </span>
        </div>
        <p className="ip-hint">{tr('按当前声学参数和词组进行分类。选择一项查看试验结果。')}</p>
        {review.map((t, index) => {
          const pass = t.trial.kind === t.expected
          return (
            <button
              key={tr(t.name)}
              className="ip-case"
              aria-pressed={index === selected}
              onClick={() => {
                setSample(t)
                setSelected(index)
              }}
            >
              {pass ? <CheckCircle2 size={16} /> : <CircleAlert className="ip-fail" size={16} />}
              <span>
                {tr(t.name)}
                <small>{t.text || tr('40 ms 音量脉冲')}</small>
              </span>
              <small>{pass ? tr('符合预期') : tr(labels[t.trial.kind])}</small>
            </button>
          )
        })}
      </section>
    </aside>
  )
}

function Tuning({
  sample,
  config,
  enabled,
  disabled,
  apply,
}: {
  sample: Example
  config: Interruption
  enabled: boolean
  disabled: boolean
  apply: (next: Interruption) => void
}) {
  const tr = useT()
  const [cases, change] = useVisitState<LabeledSample[]>('interruption.cases', [])
  const [expected, label] = useState<LabeledSample['expected'] | ''>('')
  const [accepted, applied] = useState<Interruption>()
  const report = useMemo(() => tuneInterruption(config, cases, enabled), [config, cases, enabled])
  const proposal = disabled ? undefined : report.candidate
  const holdout = useMemo(
    () => (proposal ? compareInterruptions(config, proposal.config) : undefined),
    [config, proposal],
  )
  const unsafe = !!holdout?.regressions.length
  const supported = enabled && config.mode === 'semantic'
  const { text, volume, duration } = sample
  const existing = cases.findIndex(
    (t) => t.text === text.trim() && t.duration === duration && t.volume === volume,
  )
  const full = cases.length >= 16 && existing < 0
  function add() {
    if (!expected || full) return
    const next = { text: text.trim(), volume, duration, expected }
    change(existing < 0 ? [...cases, next] : cases.map((t, i) => (i === existing ? next : t)))
    applied(undefined)
    label('')
  }
  return (
    <section className="panel ip-tune">
      <div className="ip-between">
        <h2>
          <FlaskConical size={17} />
          {tr('标注与策略回放')}
        </h2>
        <span className="tag">{cases.length} / 16</span>
      </div>
      <p className="ip-hint">
        {tr('标注上方试验的预期分类，与 5 个内置场景一起回放。标注仅保留在本次访问中。')}
      </p>
      <div className="ip-label">
        <select
          aria-label={tr('预期分类')}
          value={expected}
          onChange={(e) => label(e.target.value as typeof expected)}
        >
          <option value="">{tr('预期分类')}</option>
          {(['backchannel', 'correct', 'stop', 'normal', 'noise'] as const).map((v) => (
            <option key={v} value={v}>
              {tr(labels[v])}
            </option>
          ))}
        </select>
        <button
          className="btn"
          disabled={!expected || full || (expected !== 'noise' && !text.trim())}
          onClick={add}
        >
          {tr(existing < 0 ? '加入回放' : '更新标注')}
        </button>
      </div>
      {cases.map((t, i) => (
        <div key={i} className="ip-labeled">
          <div>
            <b>{t.text || tr('短促噪声')}</b>
            <small>
              {t.duration} ms · {t.volume.toFixed(3)} RMS · {tr(labels[t.expected])}
            </small>
          </div>
          <button
            className="ip-link"
            aria-label={tr('移除样本') + ' ' + (i + 1)}
            onClick={() => {
              change(cases.filter((_, n) => n !== i))
              applied(undefined)
            }}
          >
            {tr('移除样本')}
          </button>
        </div>
      ))}
      {cases.length > 0 && (
        <div aria-live="polite" className="ip-feedback">
          <div className="ip-between">
            <b>{tr('分类与动作均正确')}</b>
            <code>
              {report.passed} / {report.total}
              {proposal && ' → ' + proposal.passed + ' / ' + report.total}
            </code>
          </div>
          {accepted && same(accepted, config) && <p>{tr('已填入草稿，保存设置后生效。')}</p>}
          {!supported ? (
            <p>{tr('请在允许插话的智能体上试验联合打断。')}</p>
          ) : proposal ? (
            <>
              <p>
                {proposal.field === 'threshold' || proposal.field === 'attackMs'
                  ? tr(proposal.field === 'threshold' ? '起话阈值' : '连续起话时长') +
                    ' ' +
                    config[proposal.field] +
                    ' → ' +
                    proposal.config[proposal.field] +
                    (proposal.field === 'threshold' ? ' RMS' : ' ms')
                  : tr(lexicons[proposal.field].label) + ' + ' + proposal.phrase}
              </p>
              {holdout && (
                <div className="ip-holdout">
                  <div className="ip-between">
                    <b>{tr('留出验证 · 草稿 → 建议')}</b>
                    <Score report={holdout} />
                  </div>
                  {unsafe ? (
                    <p className="ip-regression">
                      <b>{holdout.regressions.map((name) => tr(name)).join(' · ')}</b>
                      {tr('建议会使独立场景退步，不能填入草稿。')}
                    </p>
                  ) : (
                    <p>{tr('建议只改一处，已通过的样本全部保留。请核对其他业务场景。')}</p>
                  )}
                </div>
              )}
              <button
                className="btn"
                disabled={unsafe}
                onClick={() => {
                  if (unsafe) return
                  apply(proposal.config)
                  applied(proposal.config)
                }}
              >
                {tr('填入策略草稿')}
              </button>
            </>
          ) : (
            <p>
              {tr(
                disabled
                  ? '请先处理设置冲突。'
                  : report.passed === report.total
                    ? '当前回放全部通过。'
                    : '暂无能提升通过数且不造成退步的单项调整。',
              )}
            </p>
          )}
        </div>
      )}
    </section>
  )
}
