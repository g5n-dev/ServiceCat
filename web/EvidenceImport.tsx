import { ButtonGroup } from './ButtonGroup'
import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import {
  AlertTriangle,
  ArrowRight,
  AudioLines,
  CheckCircle2,
  ChevronDown,
  Columns3,
  FileSpreadsheet,
  FileText,
  Link2,
  LoaderCircle,
  Plus,
  Save,
  Search,
  Settings2,
  Sparkles,
  Trash2,
  UploadCloud,
  X,
} from 'lucide-react'
import {
  fields,
  fieldGroups,
  type Field,
  type CustomMetric,
  type EvidenceInput,
  type EvidenceReport,
  type RunInfo,
  type EvidenceProfile,
  type EvidencePreview,
  type EvaluationPlan,
  type SavedProfile,
  type SuggestedField,
} from '../evidence'
import { useT } from './i18n'
import { api, ApiError, Modal, toast } from './ui'
import { EvidenceFetch } from './EvidenceFetch'
import type { State } from '../shared'
import './evidence-import.css'

type ActiveModel = { activeModel?: import('../models').ModelConfig }
type Props = ActiveModel & {
  state: State
  admin: boolean
  initialRun: string
  profiles: SavedProfile[]
  onClose: () => void
  onSaved: (run: string, review?: RunInfo) => void
  refresh: () => void
}
type AudioMeta = Omit<NonNullable<EvidenceInput['audio']>, 'data'>
type EventPair = [string, Field]
type MapFields = NonNullable<EvidenceProfile['mapping']>
const groups = Object.entries(fieldGroups)
const targets = groups.flatMap(([, keys]) => keys)
const ignoreAutomatic = Object.fromEntries(targets.map((key) => [key, '']))
const timepoints = targets.filter((k) => k.endsWith('Ms'))
const audioPattern = /\.(wav|mp3|m4a|ogg|flac|webm)$/i
const acceptText = '.csv,.tsv,.json,.jsonl,.ndjson,.log,.txt'
const acceptAudio = '.wav,.mp3,.m4a,.ogg,.flac,.webm'
const emptyProfile: EvidenceProfile = { format: 'auto' }
const emptyAudio: AudioMeta = {
  sampleId: '',
  sessionId: '',
  traceId: '',
  turnId: '',
  audioId: '',
  channels: 'mixed',
}
const sizes = (bytes: number) =>
  bytes > 1024 * 1024 ? (bytes / 1048576).toFixed(2) + ' MiB' : Math.ceil(bytes / 1024) + ' KiB'
const allowedKey = /^[a-zA-Z0-9_.-]{1,40}$/

// Translate validation messages while leaving column names and metric IDs untouched.
function errorText(tr: (message: string) => string, message: string): string {
  const index = /^第 (\d+) (条 · |行：)(.+)$/.exec(message)
  if (index)
    return (
      tr(index[2] === '行：' ? '第 {n} 行：' : '第 {n} 条 · ').replace('{n}', index[1]) +
      errorText(tr, index[3])
    )
  const conflict = /^字段冲突 · (.+)，请检查标识或改用新批次$/.exec(message)
  if (conflict) return tr('字段冲突 · {key}，请检查标识或改用新批次').replace('{key}', () => conflict[1])
  const metric = /^(同名自定义指标定义不同|自定义指标冲突) · (.+)$/.exec(message)
  if (metric) return tr(metric[1]) + ' · ' + metric[2]
  const missing = /^(未找到映射列|未找到扩展指标列)：(.+)$/.exec(message)
  if (missing) return tr(missing[1] + '：') + (missing[1] === '未找到映射列' ? tr(missing[2]) : missing[2])
  const value =
    /^(.+) (必须为数字|数值超出范围|时间格式无效|时间超出范围|必须为布尔值|列表无效|必须为文本|不能包含控制字符)$/.exec(
      message,
    )
  if (value) return tr(value[1]) + ' ' + tr(value[2])
  const limit = /^(.+) 超过 (\d+) 字符$/.exec(message)
  if (limit) return tr(limit[1]) + ' ' + tr('超过 {n} 字符').replace('{n}', limit[2])
  return tr(message)
}

const readAudio = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',')[1] || '')
    reader.onerror = () => reject(Error('无法读取文件'))
    reader.readAsDataURL(file)
  })
function remap(original: MapFields, detected: MapFields, changes: { column: string; field?: Field }[]) {
  const mapping = { ...original }
  for (const { field, column } of changes) {
    for (const key of targets) if (column && (mapping[key] ?? detected[key]) === column) mapping[key] = ''
    if (field) mapping[field] = column
  }
  return mapping
}

function MapEditor({
  columns,
  detected,
  manual,
  metrics,
  change,
}: {
  columns: string[]
  detected: MapFields
  manual: MapFields
  metrics: CustomMetric[]
  change: (next: MapFields) => void
}) {
  const tr = useT()
  const [group, select] = useState('')
  const [query, search] = useState('')
  const [onlyUnknown, toggle] = useState(false)
  const mapped = { ...detected, ...manual }
  const entry = (column: string) => targets.find((k) => mapped[k] === column)
  const contains = (s: string) => s.toLowerCase().includes(query.trim().toLowerCase())
  const extra = (column: string) => metrics.find((m) => m.column === column)
  const unmapped = (column: string) => !entry(column) && !extra(column)
  const unknown = columns.filter(unmapped).length
  const sources = columns.filter((c) => contains(c) && (!onlyUnknown || unmapped(c)))
  const keys = (fieldGroups[group] || []).filter((k) => contains(k + ' ' + tr(fields[k])))
  return (
    <section className="ei-mapping">
      <div className="ei-filter">
        <select
          aria-label={tr('查看映射方式')}
          value={group}
          onChange={(e) => {
            select(e.target.value)
            search('')
          }}
        >
          <option value="">{tr('按源列')}</option>
          {groups.map(([name]) => (
            <option key={name} value={name}>
              {tr('按层级')} · {tr(name)}
            </option>
          ))}
        </select>
        <label className="ei-search">
          <Search size={14} />
          <input
            type="search"
            aria-label={tr('查找字段')}
            placeholder={tr('查找字段')}
            value={query}
            onChange={(e) => search(e.target.value)}
          />
        </label>
        {!group && (
          <label className="ei-check">
            <input type="checkbox" checked={onlyUnknown} onChange={(e) => toggle(e.target.checked)} />
            {tr('仅未映射')} {unknown}
          </label>
        )}
        <button
          type="button"
          className="btn sm"
          disabled={!Object.keys(manual).length}
          onClick={() => change({})}
        >
          {tr('恢复自动映射')}
        </button>
      </div>
      <div className="ei-map-list">
        {group
          ? keys.map((field) => (
              <label className="ei-pair" key={field}>
                <span>
                  <b>{tr(fields[field])}</b>
                  <code>{field}</code>
                </span>
                <ArrowRight size={14} />
                <select
                  aria-label={tr('来源') + ' ' + tr(fields[field])}
                  value={mapped[field] || ''}
                  onChange={(e) => change(remap(manual, detected, [{ field, column: e.target.value }]))}
                >
                  <option value="">{tr('不映射')}</option>
                  {mapped[field] && !columns.includes(mapped[field]!) && (
                    <option value={mapped[field]}>
                      {tr('缺少源列')} · {mapped[field]}
                    </option>
                  )}
                  {columns.map((c) => (
                    <option key={c}>{c}</option>
                  ))}
                </select>
              </label>
            ))
          : sources.map((column) => {
              const assigned = entry(column)
              return (
                <label className="ei-pair" key={column}>
                  <span>
                    <code title={column}>{column}</code>
                    {assigned && manual[assigned] && <small>{tr('手动')}</small>}
                    {extra(column) && (
                      <small>
                        {tr('自定义指标')} · {extra(column)?.key}
                      </small>
                    )}
                  </span>
                  <ArrowRight size={14} />
                  <select
                    aria-label={tr('映射') + ' ' + column}
                    value={assigned || ''}
                    onChange={(e) =>
                      change(
                        remap(manual, detected, [
                          { field: (e.target.value || undefined) as Field | undefined, column },
                        ]),
                      )
                    }
                  >
                    <option value="">{tr(extra(column) ? '自定义指标' : '不映射')}</option>
                    {groups.map(([name, keys]) => (
                      <optgroup key={name} label={tr(name)}>
                        {keys.map((key) => (
                          <option key={key} value={key}>
                            {tr(fields[key])} · {key}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                </label>
              )
            })}
        {!(group ? keys : sources).length && <p className="ei-no-data">{tr('没有符合条件的字段')}</p>}
      </div>
    </section>
  )
}

function Advanced({
  profile,
  patch,
  events,
  update,
}: {
  profile: EvidenceProfile
  patch: (p: Partial<EvidenceProfile>) => void
  events: EventPair[]
  update: (pairs: EventPair[]) => void
}) {
  const tr = useT()
  return (
    <details className="ei-advanced">
      <summary>
        <Settings2 size={15} />
        {tr('高级设置')}
        <ChevronDown size={15} />
      </summary>
      <div className="ei-settings">
        <label className="field">
          {tr('数据格式')}
          <select
            value={profile.format}
            onChange={(e) => patch({ format: e.target.value as EvidenceProfile['format'] })}
          >
            <option value="auto">{tr('自动识别')}</option>
            {['csv', 'tsv', 'json', 'jsonl'].map((format) => (
              <option key={format} value={format}>
                {format.toUpperCase()}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          {tr('分隔符')}
          <input
            value={profile.delimiter === '\t' ? '\\t' : profile.delimiter || ''}
            placeholder={tr('自动识别')}
            maxLength={2}
            onChange={(e) =>
              patch({ delimiter: e.target.value === '\\t' ? '\t' : e.target.value || undefined })
            }
          />
        </label>
        <label className="field">
          {tr('来源时间单位')}
          <select
            value={profile.unit || 'ms'}
            onChange={(e) => patch({ unit: e.target.value as 'ms' | 's' })}
          >
            <option value="ms">{tr('毫秒 (ms)')}</option>
            <option value="s">{tr('秒 (s)')}</option>
          </select>
        </label>
        <label className="field">
          {tr('JSON 数组路径')}
          <input
            maxLength={160}
            placeholder="data.items"
            value={profile.path || ''}
            onChange={(e) => patch({ path: e.target.value || undefined })}
          />
        </label>
      </div>
      <div className="ei-line">
        <b>{tr('事件名映射')}</b>
        <button
          type="button"
          className="btn sm"
          disabled={events.length >= 32}
          onClick={() => update([...events, ['', timepoints[0]]])}
        >
          <Plus size={14} />
          {tr('添加事件')}
        </button>
      </div>
      <p>{tr('事件名和事件时间分列时，将日志里的事件名对应到时间点。')}</p>
      {events.map(([key, field], i) => (
        <div key={i} className="ei-event">
          <input
            aria-label={tr('原始事件名') + ' ' + (i + 1)}
            maxLength={128}
            placeholder={tr('原始事件名')}
            value={key}
            onChange={(e) => update(events.map((v, j) => (i === j ? [e.target.value, field] : v)))}
          />
          <select
            aria-label={tr('目标时间点') + ' ' + (i + 1)}
            value={field}
            onChange={(e) => update(events.map((v, j) => (i === j ? [key, e.target.value as Field] : v)))}
          >
            {timepoints.map((t) => (
              <option value={t} key={t}>
                {tr(fields[t])} · {t}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="icon-btn"
            aria-label={tr('删除事件') + ' ' + (i + 1)}
            onClick={() => update(events.filter((_, j) => i !== j))}
          >
            <Trash2 size={15} />
          </button>
        </div>
      ))}
    </details>
  )
}

function Metrics({
  items,
  columns,
  change,
}: {
  items: CustomMetric[]
  columns: string[]
  change: (next: CustomMetric[]) => void
}) {
  const tr = useT()
  function update(index: number, values: Partial<CustomMetric>) {
    change(items.map((m, j) => (index === j ? { ...m, ...values } : m)))
  }
  return (
    <section className="ei-metrics">
      <div className="ei-line">
        <p>{tr('选择数值列，设置指标标识、所属层级和单位。最多 8 项。')}</p>
        <button
          type="button"
          className="btn sm"
          disabled={items.length >= 8}
          onClick={() =>
            change([...items, { key: '', column: '', unit: '', layer: '', direction: 'neutral' }])
          }
        >
          <Plus size={15} />
          {tr('添加指标')}
        </button>
      </div>
      {items.map((metric, i) => (
        <div className="ei-metric" key={i}>
          <label className="field">
            {tr('源列')}
            <select value={metric.column} onChange={(e) => update(i, { column: e.target.value })}>
              <option value="">{tr('选择源列')}</option>
              {metric.column && !columns.includes(metric.column) && (
                <option value={metric.column}>
                  {tr('缺少源列')} · {metric.column}
                </option>
              )}
              {columns.map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </label>
          <label className="field">
            {tr('指标标识')}
            <input
              maxLength={40}
              placeholder="latencyP95"
              value={metric.key}
              onChange={(e) => update(i, { key: e.target.value })}
            />
          </label>
          <label className="field">
            {tr('指标层级')}
            <input
              maxLength={24}
              placeholder={tr('例如 语音识别')}
              value={metric.layer}
              onChange={(e) => update(i, { layer: e.target.value })}
            />
          </label>
          <label className="field">
            {tr('指标单位')}
            <input
              maxLength={24}
              placeholder="ms"
              value={metric.unit}
              onChange={(e) => update(i, { unit: e.target.value })}
            />
          </label>
          <label className="field">
            {tr('优化方向')}
            <select
              value={metric.direction}
              onChange={(e) => update(i, { direction: e.target.value as CustomMetric['direction'] })}
            >
              <option value="neutral">{tr('仅观察')}</option>
              <option value="higher">{tr('越高越好')}</option>
              <option value="lower">{tr('越低越好')}</option>
            </select>
          </label>
          <button
            type="button"
            className="icon-btn"
            aria-label={tr('移除指标') + ' ' + (i + 1)}
            onClick={() => change(items.filter((_, j) => i !== j))}
          >
            <Trash2 size={16} />
          </button>
        </div>
      ))}
    </section>
  )
}

function ScannedPlan({ plan }: { plan: EvaluationPlan }) {
  const tr = useT()
  const layers = new Map<string, EvaluationPlan['metrics']>()
  for (const item of plan.metrics) {
    if (!layers.has(item.layer)) layers.set(item.layer, [])
    layers.get(item.layer)!.push(item)
  }
  return (
    <details className="ei-plan">
      <summary>
        <b>{tr('扫描生成的评测方案')}</b>
        <span>
          {tr('合并后样本')} {plan.samples} · {tr('层级')} {layers.size} · {tr('可计算指标')}{' '}
          {plan.metrics.length}
        </span>
        {!!plan.missing.length && (
          <span className="tag orange">
            {tr('待补字段')} {plan.missing.length}
          </span>
        )}
        <ChevronDown size={15} />
      </summary>
      <p>{tr('各项按有效样本计数。确认导入后将打开评测结果。')}</p>
      {!layers.size && <p>{tr('当前没有可计算指标。可调整字段映射，或按相同标识补充记录。')}</p>}
      {Array.from(layers, ([layer, items]) => (
        <div key={layer}>
          <b>{tr(layer)}</b>
          {items.map((item) => (
            <span key={item.key}>
              {item.key.startsWith('custom.') ? item.name : tr(item.name)} · {item.n}
            </span>
          ))}
        </div>
      ))}
      {!!plan.missing.length && (
        <div>
          <b>{tr('待补字段')}</b>
          {plan.missing.map(({ layer, field, n }) => (
            <span key={field}>
              {tr(layer)} · {tr(fields[field])} · {n}
            </span>
          ))}
        </div>
      )}
    </details>
  )
}

function PreviewTable({ preview }: { preview: EvidencePreview }) {
  const tr = useT()
  const columns = targets.filter((field) => preview.rows.some((row) => row[field] !== undefined))
  const extras = [...new Set(preview.rows.flatMap((row) => Object.keys(row.custom || {})))]
  if (!preview.rows.length || (!columns.length && !extras.length))
    return <p className="ei-no-data">{tr('暂无可展示的关联结果，请核对字段和标识。')}</p>
  return (
    <section className="ei-table">
      <table>
        <caption>{tr('前 5 条关联结果，时间统一为毫秒')}</caption>
        <thead>
          <tr>
            {columns.map((k) => (
              <th scope="col" key={k}>
                {tr(fields[k])}
              </th>
            ))}
            {extras.map((k) => (
              <th scope="col" key={k}>
                {k}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {preview.rows.map((row, i) => (
            <tr key={i}>
              {columns.map((k) => (
                <td key={k}>{row[k] === undefined ? '—' : String(row[k])}</td>
              ))}
              {extras.map((k) => (
                <td key={k}>{row.custom?.[k] ?? '—'}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  )
}

function Assistant({
  activeModel,
  input,
  preview,
  onClose,
  apply,
}: ActiveModel & {
  input: EvidenceInput
  preview: EvidencePreview
  onClose: () => void
  apply: (suggestions: SuggestedField[]) => void
}) {
  const tr = useT()
  const [allowed, grant] = useState(false)
  const [model, describe] = useState('')
  const [suggestions, recommend] = useState<SuggestedField[]>()
  const [marked, mark] = useState<number[]>([])
  const [busy, wait] = useState(false)
  const [error, warn] = useState('')
  const request = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => request.current?.abort(), [])
  async function ask() {
    if (!allowed || request.current) return
    const controller = new AbortController()
    request.current = controller
    wait(true)
    warn('')
    try {
      const result = await api<{ suggestions: SuggestedField[]; model: string }>(
        '/evidence/assist',
        { ...input, confirm: true, modelId: activeModel?.id },
        'POST',
        AbortSignal.any([controller.signal, AbortSignal.timeout(125000)]),
      )
      if (controller.signal.aborted) return
      describe(result.model)
      recommend(
        result.suggestions.filter(
          (s) => Object.hasOwn(fields, s.field) && preview.columns.includes(s.column),
        ),
      )
    } catch (e) {
      if (!controller.signal.aborted) warn((e as Error).message)
    } finally {
      request.current = undefined
      if (!controller.signal.aborted) wait(false)
    }
  }
  const checked = (suggestions || []).filter((_, i) => marked.includes(i))
  const manual = input.profile?.mapping || {}
  return (
    <Modal title={tr('AI 小助手')} width={595} onClose={onClose}>
      <div className="ei-ai">
        {!suggestions ? (
          <>
            <p>
              {tr(
                '使用已配置的对话模型推荐字段映射，可能产生模型费用。仅向模型发送下列列名和类型，不发送数据行或录音。请先检查列名是否含敏感信息。',
              )}
            </p>
            {activeModel && (
              <b>
                {activeModel.name} · {activeModel.model}
              </b>
            )}
            <div className="ei-columns">
              {preview.columns.map((column) => (
                <span key={column}>
                  <code>{column}</code>
                  <small>{preview.columnTypes?.[column] || tr('未知类型')}</small>
                </span>
              ))}
            </div>
            <label className="ei-check">
              <input
                type="checkbox"
                checked={allowed}
                disabled={busy}
                onChange={(e) => grant(e.target.checked)}
              />
              {tr('允许发送列名和类型')}
            </label>
          </>
        ) : (
          <>
            <p>
              {tr('建议来自')} <b>{model}</b> · {tr('只应用勾选项，保留手动映射。')}
            </p>
            {!suggestions.length && (
              <p className="ei-no-data">{tr('模型未返回可用建议，请手动设置映射。')}</p>
            )}
            <div className="ei-suggestions">
              {suggestions.map(({ field, column, reason }, i) => {
                const fixed =
                  Object.hasOwn(manual, field) ||
                  Object.values(manual).includes(column) ||
                  input.profile?.custom?.some((m) => m.column === column)
                const disabled =
                  fixed ||
                  (!marked.includes(i) && checked.some((s) => s.field === field || s.column === column))
                return (
                  <label key={i}>
                    <input
                      type="checkbox"
                      checked={marked.includes(i)}
                      disabled={disabled}
                      onChange={(e) =>
                        mark(e.target.checked ? [...marked, i] : marked.filter((j) => i !== j))
                      }
                    />
                    <span>
                      <code>{column}</code> → <b>{tr(fields[field])}</b>
                      <small>{fixed ? tr('已手动设置，请在映射表中修改。') : reason}</small>
                    </span>
                  </label>
                )
              })}
            </div>
          </>
        )}
        {error && (
          <p role="alert" className="ei-error">
            {errorText(tr, error)}
          </p>
        )}
        <div className="ei-actions">
          <button type="button" className="btn" onClick={onClose}>
            {tr('取消')}
          </button>
          {suggestions ? (
            <button
              type="button"
              className="btn primary"
              disabled={!checked.length}
              onClick={() => apply(checked)}
            >
              {tr('应用所选建议')}
            </button>
          ) : (
            <button type="button" className="btn primary" disabled={busy || !allowed} onClick={ask}>
              {busy ? <LoaderCircle size={15} className="spin" /> : <Sparkles size={15} />}
              {tr(busy ? '正在分析…' : '请求建议')}
            </button>
          )}
        </div>
      </div>
    </Modal>
  )
}

function Recording({
  file,
  values,
  patch,
}: {
  file?: File
  values: AudioMeta
  patch: (data: Partial<AudioMeta>) => void
}) {
  const tr = useT()
  const [url, source] = useState('')
  useEffect(() => {
    if (!file) {
      source('')
      return
    }
    const next = URL.createObjectURL(file)
    source(next)
    return () => URL.revokeObjectURL(next)
  }, [file])
  return (
    <div className="ei-recording">
      {url && <audio controls preload="metadata" src={url} />}
      <label className="field">
        {tr('音轨')}
        <select
          value={values.channels}
          onChange={(e) => patch({ channels: e.target.value as AudioMeta['channels'] })}
        >
          <option value="mixed">{tr('混合音轨')}</option>
          <option value="user-left">{tr('用户在左声道')}</option>
          <option value="user-right">{tr('用户在右声道')}</option>
        </select>
      </label>
      {(['sampleId', 'sessionId', 'turnId', 'traceId', 'audioId'] as const).map((k) => (
        <label className="field" key={k}>
          {tr(fields[k])}
          <input
            required={k === 'sampleId'}
            maxLength={128}
            aria-label={tr(fields[k])}
            value={values[k] || ''}
            placeholder={tr(k === 'sampleId' ? '默认使用文件名' : '选填')}
            onChange={(e) => patch({ [k]: e.target.value })}
          />
        </label>
      ))}
      <p>{tr('按样本 ID 关联同一批次中的已有样本，也可以单独导入。')}</p>
    </div>
  )
}

function validate(profile: EvidenceProfile, pairs: EventPair[]) {
  if (profile.delimiter && profile.delimiter.length !== 1) return '分隔符只能是一个字符'
  if (
    pairs.some(([name]) => !name.trim()) ||
    new Set(pairs.map(([name]) => name.trim())).size !== pairs.length
  )
    return '请填写事件名，且不可重复。'
  const items = profile.custom || []
  if (items.some((m) => !m.column || !m.layer.trim())) return '请为每项指标选择源列并填写层级。'
  if (
    items.some((m) => !allowedKey.test(m.key) || ['constructor', '__proto__', 'prototype'].includes(m.key)) ||
    new Set(items.map((m) => m.key)).size !== items.length
  )
    return '指标标识不可重复，请使用 1–40 位英文字母、数字、点号、短横线或下划线。'
  return ''
}

export function EvidenceImport({
  state,
  activeModel,
  admin,
  initialRun,
  profiles,
  onClose,
  onSaved,
  refresh,
}: Props) {
  const tr = useT()
  const [run, changeRun] = useState(initialRun)
  const [reviewAfter, review] = useState(false)
  const [mode, selectMode] = useState<'data' | 'audio'>('data')
  const recording = mode === 'audio'
  const [text, setText] = useState('')
  const [file, setFile] = useState<File>()
  const [voice, setVoice] = useState<File>()
  const [ids, setIds] = useState<AudioMeta>(emptyAudio)
  const [options, setOptions] = useState<EvidenceProfile>(emptyProfile)
  const [pairs, updateEvents] = useState<EventPair[]>([])
  const [profileId, setId] = useState('')
  const [profileName, name] = useState('')
  const [local, retain] = useState<SavedProfile>()
  const [editing, edit] = useState<'save' | 'delete' | 'ai'>()
  const [section, view] = useState<'mapping' | 'data' | 'custom'>('mapping')
  const [result, setResult] = useState<{
    input: EvidenceInput
    data: EvidencePreview
    headersOnly: boolean
  }>()
  const [failed, setFailed] = useState<{ input: EvidenceInput; message: string }>()
  const [error, warn] = useState('')
  const [drag, hover] = useState(false)
  const [busy, setBusy] = useState<'file' | 'save' | 'delete' | 'import' | 'fetch'>()
  const [loading, load] = useState(false)
  const autoScan = useRef(false)
  const picker = useRef<HTMLInputElement>(null)
  const previewBox = useRef<HTMLElement>(null)
  const pending = useRef<AbortController | undefined>(undefined)
  const profile = useMemo<EvidenceProfile>(
    () => ({ ...options, events: Object.fromEntries(pairs.map(([key, field]) => [key.trim(), field])) }),
    [options, pairs],
  )
  const input = useMemo<EvidenceInput>(
    () => ({ run: run.trim(), content: text, profile }),
    [run, text, profile],
  )
  const contentBytes = useMemo(() => new Blob([text]).size, [text])
  const profileError = validate(profile, pairs)
  const readable = !!input.run && !!text.trim() && contentBytes <= 4194304
  const valid = readable && !profileError
  const headersOnly = result?.headersOnly
  const preview = result?.input.content === text ? result.data : undefined
  const ready =
    !!preview && result?.input === input && !headersOnly && !!preview.total && !preview.errors.length && valid
  const failure = failed?.input === input ? failed.message : ''
  const saved = local && local.id === profileId ? local : profiles.find((p) => p.id === profileId)
  const list = local && !profiles.some((p) => p.id === local.id) ? [...profiles, local] : profiles
  const target = recording ? voice : file
  const canSubmit = recording ? !!voice && !!ids.sampleId.trim() && !!input.run : ready
  function patch(data: Partial<EvidenceProfile>) {
    setOptions((old) => ({ ...old, ...data }))
    warn('')
  }
  function loadProfile(record?: SavedProfile) {
    setId(record?.id || '')
    name(record?.name || '')
    setOptions(record?.profile || emptyProfile)
    updateEvents(Object.entries(record?.profile.events || {}))
    warn('')
  }
  function changeContent(value: string, source?: File) {
    pending.current?.abort()
    setResult(undefined)
    setFailed(undefined)
    setFile(source)
    setText(value)
    warn('')
    view('mapping')
  }
  const fetchBlock =
    file || text.length
      ? '请清空已选择的文件和粘贴数据，避免覆盖内容。'
      : !input.run
        ? '请先填写评测批次。'
        : profileError
          ? '请先修正映射配置。'
          : ''
  async function fetchEvidence(capabilityId: string, params: Record<string, string>) {
    if (!admin || busy || recording || fetchBlock || loading) return
    setBusy('fetch')
    warn('')
    const controller = new AbortController()
    pending.current = controller
    try {
      const { content } = await api<{ content: string }>(
        '/evidence/fetch',
        { capabilityId, params },
        'POST',
        AbortSignal.any([controller.signal, AbortSignal.timeout(35000)]),
      )
      if (controller.signal.aborted) return
      if (!content?.trim()) throw Error('接口未返回有效的评测数据')
      autoScan.current = true
      changeContent(content)
    } catch (e) {
      if (!controller.signal.aborted) warn((e as Error).message)
    } finally {
      if (pending.current === controller) pending.current = undefined
      setBusy(undefined)
    }
  }
  async function read(files: FileList | null) {
    if (!files?.length || busy) return
    if (files.length !== 1) {
      warn('请每次选择一个文件')
      return
    }
    const source = files[0]
    const isAudio = audioPattern.test(source.name)
    if (!isAudio && !/\.(csv|tsv|log|txt|json|ndjson|jsonl)$/i.test(source.name)) {
      warn('不支持此文件类型')
      return
    }
    setBusy('file')
    warn('')
    try {
      if (!source.size) throw Error('文件为空')
      if (source.size > (isAudio ? 10 : 4) * 1048576)
        throw Error(isAudio ? '录音文件不能超过 10 MiB' : '输入内容不能超过 4 MiB')
      if (isAudio) {
        setVoice(source)
        setIds({ ...emptyAudio, sampleId: source.name.replace(audioPattern, '').slice(0, 128) })
        selectMode('audio')
      } else {
        const data = new TextDecoder('utf-8', { fatal: true }).decode(await source.arrayBuffer())
        changeContent(data, source)
        selectMode('data')
      }
    } catch (e) {
      warn(e instanceof TypeError ? '请使用 UTF-8 编码的文本文件' : (e as Error).message)
    } finally {
      setBusy(undefined)
    }
  }
  function drop(e: DragEvent) {
    e.preventDefault()
    hover(false)
    void read(e.dataTransfer.files)
  }
  async function parse(source: EvidenceInput, scroll: boolean, columnsOnly = false) {
    pending.current?.abort()
    const controller = new AbortController()
    pending.current = controller
    if (!columnsOnly) setFailed(undefined)
    load(true)
    warn('')
    try {
      const data = await api<EvidencePreview>(
        '/evidence/preview',
        columnsOnly
          ? { ...source, profile: { ...source.profile!, mapping: ignoreAutomatic, custom: [], events: {} } }
          : source,
        'POST',
        AbortSignal.any([controller.signal, AbortSignal.timeout(25000)]),
      )
      if (!controller.signal.aborted) {
        setResult({ input: source, data, headersOnly: columnsOnly })
        if (columnsOnly) view(profileError && profile.custom?.length ? 'custom' : 'mapping')
        if (scroll) requestAnimationFrame(() => previewBox.current?.scrollIntoView({ block: 'nearest' }))
      }
    } catch (e) {
      if (!controller.signal.aborted) setFailed({ input: source, message: (e as Error).message })
    } finally {
      if (pending.current === controller) {
        pending.current = undefined
        load(false)
      }
    }
  }
  useEffect(() => {
    if (recording || !valid) return
    // Parse the exact memoized input. The import button is bound to this
    // instance so changing a profile or batch invalidates the previous plan.
    if (autoScan.current) {
      autoScan.current = false
      void parse(input, true)
      return
    }
    if (!preview || result?.input === input) return
    const tick = setTimeout(() => void parse(input, false), 400)
    return () => clearTimeout(tick)
  }, [recording, input, valid, result])
  useEffect(() => () => pending.current?.abort(), [input, recording])
  async function saveProfile() {
    if (busy) return
    const replace = saved?.name === profileName.trim() ? saved.id : undefined
    const deleting = editing === 'delete'
    setBusy(deleting ? 'delete' : 'save')
    warn('')
    try {
      if (deleting && admin && saved) {
        await api(
          '/evidence/profiles/' + encodeURIComponent(saved.id),
          undefined,
          'DELETE',
          AbortSignal.timeout(15000),
        )
        setId('')
        name('')
        retain(undefined)
      } else if (!deleting) {
        const next = await api<SavedProfile>(
          '/evidence/profiles',
          { id: replace, name: profileName.trim(), profile },
          'POST',
          AbortSignal.timeout(15000),
        )
        retain(next)
        name(next.name)
        setId(next.id)
      }
      edit(undefined)
      refresh()
    } catch (e) {
      warn((e as Error).message)
    } finally {
      setBusy(undefined)
    }
  }
  async function submit() {
    if (!canSubmit || busy || loading) return
    setBusy('import')
    warn('')
    try {
      const payload: EvidenceInput =
        recording && voice
          ? {
              run: input.run,
              audio: {
                channels: ids.channels,
                data: await readAudio(voice),
                sampleId: ids.sampleId.trim(),
                audioId: ids.audioId?.trim() || undefined,
                sessionId: ids.sessionId?.trim() || undefined,
                turnId: ids.turnId?.trim() || undefined,
                traceId: ids.traceId?.trim() || undefined,
              },
            }
          : { ...input, previewRevision: preview?.previewRevision }
      const response = await api<{ report: EvidenceReport }>(
        '/evidence/import',
        payload,
        'POST',
        AbortSignal.timeout(recording ? 125000 : 45000),
      )
      toast('导入成功')
      onSaved(input.run, !recording && preview?.reviewImpact && reviewAfter ? response.report.run : undefined)
    } catch (e) {
      if (!recording && e instanceof ApiError && e.status === 409) setResult(undefined)
      warn((e as Error).message)
    } finally {
      setBusy(undefined)
    }
  }
  function dismiss() {
    if (!busy) onClose()
  }
  const disabled = !!busy
  return (
    <Modal title={tr('导入数据')} width={1080} onClose={dismiss}>
      <div className="ei-import">
        <div className="ei-body" inert={disabled}>
          <div className="ei-top">
            <ButtonGroup variant="segment" className="ei-tabs">
              {(['data', 'audio'] as const).map((key) => (
                <button
                  key={key}
                  type="button"
                  aria-pressed={mode === key}
                  onClick={() => {
                    selectMode(key)
                    warn('')
                  }}
                >
                  {key === 'data' ? <FileSpreadsheet size={15} /> : <AudioLines size={15} />}
                  {tr(key === 'data' ? '数据文件' : '录音文件')}
                </button>
              ))}
            </ButtonGroup>
            <label className="ei-run">
              {tr('评测批次')}
              <input
                value={run}
                maxLength={64}
                placeholder={tr('输入批次名称')}
                onChange={(e) => {
                  changeRun(e.target.value)
                  warn('')
                }}
              />
            </label>
          </div>
          {admin && !recording && (
            <EvidenceFetch
              state={state}
              fetching={busy === 'fetch'}
              unavailable={fetchBlock}
              read={fetchEvidence}
            />
          )}
          <section
            className={'ei-source' + (recording ? ' audio' : '') + (drag ? ' over' : '')}
            onDragOver={(e) => {
              e.preventDefault()
              hover(true)
            }}
            onDragLeave={(e) => {
              if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)))
                hover(false)
            }}
            onDrop={drop}
          >
            <div className="ei-drop">
              {target ? <FileText size={24} /> : <UploadCloud size={25} />}
              <b>{target ? target.name : tr('拖放文件到此处')}</b>
              <small>
                {target
                  ? sizes(target.size)
                  : recording
                    ? 'WAV · MP3 · M4A · FLAC · OGG · WebM'
                    : 'CSV · TSV · JSON · JSONL · ' + tr('日志')}
              </small>
              <small>{tr(recording ? '最多 10 MiB、300 秒' : 'UTF-8，最多 4 MiB、1000 行')}</small>
              <div className="ei-inline">
                <button type="button" className="btn sm" onClick={() => picker.current?.click()}>
                  {tr(target ? '更换文件' : '选择文件')}
                </button>
                {target && (
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={tr('移除文件')}
                    onClick={() => (recording ? setVoice(undefined) : changeContent(''))}
                  >
                    <X size={15} />
                  </button>
                )}
              </div>
              <input
                hidden
                ref={picker}
                type="file"
                accept={recording ? acceptAudio : acceptText}
                onChange={(e) => {
                  void read(e.target.files)
                  e.target.value = ''
                }}
              />
            </div>
            {recording ? (
              <Recording
                file={voice}
                values={ids}
                patch={(data) => {
                  setIds({ ...ids, ...data })
                  warn('')
                }}
              />
            ) : (
              <label className="field ei-paste">
                <span>
                  {tr('粘贴数据')} <small>{sizes(contentBytes)}</small>
                </span>
                <textarea
                  aria-label={tr('粘贴数据')}
                  rows={5}
                  value={text}
                  spellCheck={false}
                  placeholder={
                    'sampleId,sessionId,transcript,asrLatencyMs\nA01,session-1,' + tr('示例文本') + ',320'
                  }
                  onChange={(e) => changeContent(e.target.value)}
                />
              </label>
            )}
          </section>
          {!recording && (
            <>
              <div className="ei-options">
                <label>
                  {tr('选择方案')}
                  <select
                    aria-label={tr('选择方案')}
                    value={profileId}
                    onChange={(e) => loadProfile(list.find((p) => p.id === e.target.value))}
                  >
                    <option value="">{tr('自动解析')}</option>
                    {list.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </label>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => {
                    name(saved?.name || '')
                    warn('')
                    edit('save')
                  }}
                >
                  <Save size={14} />
                  {tr('保存方案')}
                </button>
                {admin && saved && (
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={tr('删除方案')}
                    title={tr('删除方案')}
                    onClick={() => {
                      warn('')
                      edit('delete')
                    }}
                  >
                    <Trash2 size={15} />
                  </button>
                )}
              </div>
              <Advanced
                profile={profile}
                patch={patch}
                events={pairs}
                update={(next) => {
                  warn('')
                  updateEvents(next)
                }}
              />
              {!preview && (
                <aside className="ei-guide">
                  <p>
                    <Link2 size={16} />
                    {tr('建议提供样本 ID。同批次也可按链路 ID、录音 ID 或会话与轮次 ID 组合关联。')}
                  </p>
                  <p>
                    <Sparkles size={16} />
                    {tr('预览后可调整字段映射、添加指标，或请 AI 小助手根据列名推荐映射。')}
                  </p>
                </aside>
              )}
              {preview && (
                <section className="ei-preview" ref={previewBox}>
                  <div className="ei-stats" aria-live="polite">
                    <span className="tag green">{preview.format.toUpperCase()}</span>
                    <span>
                      {preview.total === 1 ? (
                        tr('1 行数据')
                      ) : (
                        <>
                          <b>{preview.total}</b> {tr('行数据')}
                        </>
                      )}
                    </span>
                    {!headersOnly && (
                      <>
                        <span>
                          {tr('新增')} <b>{preview.added}</b>
                        </span>
                        <span>
                          {tr('补充')} <b>{preview.updated}</b>
                        </span>
                        <span>
                          {tr('无变化')} <b>{preview.unchanged}</b>
                        </span>
                        {!!preview.errors.length && (
                          <span className="tag red">
                            {tr('冲突或错误')} {preview.errors.length}
                          </span>
                        )}
                      </>
                    )}
                    {(headersOnly || result?.input !== input) && (
                      <span className="tag orange">{tr('待更新')}</span>
                    )}
                    <button
                      type="button"
                      className="btn sm ei-assist"
                      disabled={headersOnly || result?.input !== input || !preview.columns.length || loading}
                      onClick={() => edit('ai')}
                    >
                      <Sparkles size={15} />
                      {tr('AI 小助手')}
                    </button>
                  </div>
                  {ready && preview.reviewImpact && (
                    <div className="ei-impact">
                      <span role="status">
                        <b>{tr('预计新增复核')}</b>
                        <span>
                          {tr('样本')} {preview.reviewImpact.samples}
                        </span>
                        <span>
                          {tr('本体标签')} {preview.reviewImpact.labels}
                        </span>
                        <span>
                          {tr('样本例外')} {preview.reviewImpact.overrides}
                        </span>
                      </span>
                      <label>
                        <input
                          type="checkbox"
                          checked={reviewAfter}
                          onChange={(e) => review(e.target.checked)}
                        />
                        {tr('导入后查看待复核样本')}
                      </label>
                    </div>
                  )}
                  {headersOnly && (
                    <div className="ei-line">
                      <p className="ei-hint">
                        {tr('当前仅读取列名。请检查映射和自定义指标，然后重新预览。')}
                      </p>
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => patch({ mapping: { ...ignoreAutomatic, ...profile.mapping } })}
                      >
                        {tr('关闭自动映射')}
                      </button>
                    </div>
                  )}
                  {!headersOnly && !!preview.errors.length && (
                    <details className="ei-problems">
                      <summary>
                        <AlertTriangle size={15} />
                        {errorText(tr, preview.errors[0])}
                        <ChevronDown size={15} />
                      </summary>
                      {preview.errors.slice(1).map((message, i) => (
                        <p key={i}>{errorText(tr, message)}</p>
                      ))}
                    </details>
                  )}
                  {ready && preview.plan && <ScannedPlan plan={preview.plan} />}
                  <div className="ei-nav">
                    {(['mapping', 'data', 'custom'] as const).map((key) => (
                      <button
                        type="button"
                        key={key}
                        aria-pressed={section === key}
                        onClick={() => view(key)}
                      >
                        {key === 'mapping' ? (
                          <Columns3 size={15} />
                        ) : key === 'data' ? (
                          <Link2 size={15} />
                        ) : (
                          <Settings2 size={15} />
                        )}
                        {tr(key === 'mapping' ? '字段映射' : key === 'data' ? '关联预览' : '自定义指标')}
                      </button>
                    ))}
                  </div>
                  {section === 'mapping' ? (
                    <MapEditor
                      columns={preview.columns}
                      detected={preview.mapping}
                      manual={profile.mapping || {}}
                      metrics={profile.custom || []}
                      change={(mapping) => patch({ mapping })}
                    />
                  ) : section === 'data' ? (
                    <>
                      {!!preview.layers.length && (
                        <p className="ei-hint">{preview.layers.map((layer) => tr(layer)).join(' · ')}</p>
                      )}
                      <PreviewTable preview={preview} />
                    </>
                  ) : (
                    <Metrics
                      columns={preview.columns}
                      items={profile.custom || []}
                      change={(custom) => patch({ custom })}
                    />
                  )}
                </section>
              )}
            </>
          )}
        </div>
        <footer className="ei-footer">
          {(error || (!recording && (failure || profileError || contentBytes > 4194304))) && !editing && (
            <div role="alert" className="ei-error">
              <AlertTriangle size={15} />
              <span>{errorText(tr, error || failure || profileError || '输入内容不能超过 4 MiB')}</span>
              {!recording && readable && !headersOnly && (failure || (!preview && profileError)) && (
                <button
                  type="button"
                  className="btn sm"
                  disabled={disabled || loading}
                  onClick={() => void parse(input, true, true)}
                >
                  {tr('仅读取列名')}
                </button>
              )}
            </div>
          )}
          <div className="ei-actions">
            <p>{tr(recording ? '录音会上传到当前工作区。' : '预览不会写入报告或调用模型。')}</p>
            <button type="button" className="btn" disabled={disabled} onClick={dismiss}>
              {tr('取消')}
            </button>
            {!recording && (
              <button
                type="button"
                className={'btn' + (!preview ? ' primary' : '')}
                disabled={disabled || !valid || loading}
                onClick={() => void parse(input, true)}
              >
                {loading && <LoaderCircle size={14} className="spin" />}
                {tr('预览解析')}
              </button>
            )}
            <button
              type="button"
              className={'btn' + (preview || recording ? ' primary' : '')}
              disabled={disabled || !canSubmit || loading}
              onClick={submit}
            >
              {busy === 'import' ? <LoaderCircle className="spin" size={14} /> : <CheckCircle2 size={14} />}
              {tr('确认导入')}
            </button>
          </div>
        </footer>
      </div>
      {editing === 'ai' && preview && (
        <Assistant
          key={activeModel?.id}
          activeModel={activeModel}
          input={input}
          preview={preview}
          onClose={() => edit(undefined)}
          apply={(suggestions) => {
            patch({ mapping: remap(profile.mapping || {}, preview.mapping, suggestions) })
            view('mapping')
            edit(undefined)
          }}
        />
      )}
      {(editing === 'save' || editing === 'delete') && (
        <Modal
          title={tr(editing === 'save' ? '保存方案' : '删除方案')}
          width={430}
          onClose={() => {
            if (!busy) {
              warn('')
              edit(undefined)
            }
          }}
        >
          <div className="ei-sub">
            {editing === 'save' ? (
              <>
                <label className="field">
                  {tr('方案名称')}
                  <input
                    data-initial-focus
                    maxLength={48}
                    value={profileName}
                    onChange={(e) => {
                      name(e.target.value)
                      warn('')
                    }}
                  />
                </label>
                <p>{tr('仅保存解析设置和映射，不包含导入的数据。')}</p>
                {saved && (
                  <p>{tr(profileName.trim() === saved.name ? '将覆盖当前方案。' : '将另存为新方案。')}</p>
                )}
                {(profileError || error) && (
                  <p className="ei-error" role="alert">
                    {tr(error || profileError)}
                  </p>
                )}
              </>
            ) : (
              <>
                <p>{tr('确认删除此方案？已导入的数据不受影响。')}</p>
                <b>{saved?.name}</b>
                {error && (
                  <p className="ei-error" role="alert">
                    {tr(error)}
                  </p>
                )}
              </>
            )}
            <div className="ei-actions">
              <button
                type="button"
                className="btn"
                disabled={disabled}
                onClick={() => {
                  warn('')
                  edit(undefined)
                }}
              >
                {tr('取消')}
              </button>
              <button
                type="button"
                className={'btn ' + (editing === 'delete' ? 'danger' : 'primary')}
                disabled={disabled || (editing === 'save' && (!profileName.trim() || !!profileError))}
                onClick={saveProfile}
              >
                {tr(editing === 'save' ? '确认保存' : '确认删除')}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </Modal>
  )
}
