import { ButtonGroup } from './ButtonGroup'
import { CatMark } from './CatMark'
import { navigateHash, useVisitState, visit } from './navigation'
import { useT } from './i18n'
import { useEffect, useRef, useState, type DragEvent } from 'react'
import {
  AlignLeft,
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  CircleAlert,
  CloudUpload,
  Copy,
  CopyPlus,
  Database,
  Ellipsis,
  Eye,
  GripVertical,
  Heading,
  Layers,
  List,
  ListTree,
  Minus,
  Monitor,
  MousePointerClick,
  PanelTop,
  Plus,
  Redo2,
  RotateCcw,
  Save,
  SlidersHorizontal,
  Smartphone,
  Trash2,
  Undo2,
  Variable,
  Waypoints,
  type LucideIcon,
} from 'lucide-react'
import {
  cardError,
  cardIcons as icons,
  cardThemes,
  defaultCards,
  fieldsFor,
  renderCard,
  sampleData,
  type CardBlock,
  type CardBlockType,
  type CardDesign,
  type CardIcon,
  type CardItem,
  type CardTemplate,
  type CardTheme,
} from '../cards'
import { api, format, Modal, toast, type PageProps } from './ui'
import { ResultCard, cardIcons } from './ResultCard'
import './cards.css'

const parts: Record<CardBlockType, [string, LucideIcon]> = {
  header: ['标题栏', Heading],
  text: ['文本', AlignLeft],
  copy: ['可复制文本', Copy],
  progress: ['进度条', Waypoints],
  fields: ['字段列表', List],
  timeline: ['时间线', ListTree],
  actions: ['操作按钮', MousePointerClick],
  divider: ['分割线', Minus],
}
const colors: Record<CardTheme, string> = {
  green: '青绿',
  blue: '蓝色',
  orange: '橙色',
  purple: '紫色',
  slate: '灰蓝',
}
const iconNames: Record<CardIcon, string> = {
  truck: '货车',
  package: '包裹',
  check: '完成',
  headset: '客服',
  receipt: '票据',
  clock: '时间',
  pin: '位置',
}
const fields: Record<string, string> = {
  carrier: '承运公司',
  tracking: '运单号',
  location: '当前位置',
  eta: '预计送达',
  orderId: '订单号',
  status: '状态',
  message: '结果描述',
  title: '标题',
  description: '描述',
  text: '文本',
  amount: '金额',
  currency: '币种',
  product: '商品',
  quantity: '数量',
  refundId: '退款编号',
  ticketId: '工单编号',
  updatedAt: '更新时间',
}
const initial = defaultCards(0)
const uid = () => crypto.randomUUID()
const keyName = (key: string) => fields[key] || key
const bind = (key: string) => '{{' + key + '}}'
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

function newBlock(type: CardBlockType, capability: string): CardBlock {
  const fields = fieldsFor(capability)
  const status = fields.includes('status') ? '{{status}}' : '处理中'
  const key = fields.includes('orderId') ? 'orderId' : fields[0]
  const info = fields.includes('message') ? '{{message}}' : bind(key)
  const value = sampleData(capability).status
  const descriptions: Record<CardBlockType, Partial<CardBlock>> = {
    header: { title: '服务结果', icon: 'package', value: fields.includes('status') ? status : '' },
    copy: { value: bind(key) },
    text: { value: info },
    fields: { items: [{ label: keyName(key), value: bind(key) }] },
    timeline: { items: [{ label: '最新进展', value: info }] },
    progress: {
      value: status,
      items: ['已受理', String(value || status), '已完成'].map((label) => ({ label, value: label })),
    },
    actions: { items: [{ label: '转人工', action: 'send', value: '转人工客服' }] },
    divider: {},
  }
  return { id: uid(), type, ...descriptions[type] }
}

function template(design: CardDesign): CardTemplate {
  return { id: uid(), draft: design, version: 0, updatedAt: 0 }
}

function move<T>(list: T[], from: number, to: number) {
  if (from === to || from < 0 || from >= list.length || to < 0 || to >= list.length) return list
  const result = list.slice()
  result.splice(to, 0, ...result.splice(from, 1))
  return result
}

function ToolbarButton({
  icon: Icon,
  label,
  disabled,
  action,
}: {
  icon: LucideIcon
  label: string
  disabled?: boolean
  action: () => void
}) {
  return (
    <button
      type="button"
      className="icon-btn"
      title={label}
      aria-label={label}
      disabled={disabled}
      onClick={action}
    >
      <Icon size={15} />
    </button>
  )
}

function Binding({
  label,
  value = '',
  keys,
  change,
  item = false,
  multi = false,
}: {
  label: string
  value?: string
  keys: string[]
  change: (v: string) => void
  item?: boolean
  multi?: boolean
}) {
  const tr = useT()

  const input = useRef<HTMLInputElement | null>(null)
  const area = useRef<HTMLTextAreaElement | null>(null)
  const maxLength = item ? 200 : 500
  function add(key: string) {
    const el = input.current || area.current
    if (!key || !el) return
    const start = el.selectionStart ?? value.length
    const end = el.selectionEnd ?? start
    const replace = start === end && /^\{\{\s*\w+\s*\}\}$/.test(value)
    const text = bind(key)
    const next = replace ? text : value.slice(0, start) + text + value.slice(end)
    if (next.length > maxLength) return toast('内容过长，无法插入字段', true)
    change(next)
    requestAnimationFrame(() => {
      const caret = replace ? text.length : start + text.length
      el.focus()
      el.setSelectionRange(caret, caret)
    })
  }
  return (
    <div className="field cd-binding">
      <span>{label}</span>
      <div>
        {multi ? (
          <textarea
            rows={3}
            aria-label={label}
            ref={area}
            value={value}
            maxLength={maxLength}
            onChange={(e) => change(e.target.value)}
          />
        ) : (
          <input
            aria-label={label}
            ref={input}
            value={value}
            maxLength={maxLength}
            onChange={(e) => change(e.target.value)}
          />
        )}
        <div className="cd-variable" title={tr('插入字段')}>
          <Variable size={17} />
          <select aria-label={tr('绑定') + label + tr('字段')} value="" onChange={(e) => add(e.target.value)}>
            <option value="" disabled>
              {tr('插入返回字段')}
            </option>
            {keys.map((k) => (
              <option key={k} value={k}>
                {tr(keyName(k))} · {k}
              </option>
            ))}
          </select>
        </div>
      </div>
    </div>
  )
}

function Properties({
  block: b,
  keys,
  update,
}: {
  block: CardBlock
  keys: string[]
  update: (patch: Partial<CardBlock>) => void
}) {
  const tr = useT()

  const items = b.items || []
  function change(index: number, patch: Partial<CardItem>) {
    update({ items: items.map((item, i) => (i === index ? { ...item, ...patch } : item)) })
  }
  const steps = b.type === 'progress',
    actions = b.type === 'actions'
  const itemLabel = tr(steps ? '阶段' : actions ? '按钮' : b.type === 'timeline' ? '事件' : '字段')
  return (
    <div className="cd-form">
      {['header', 'text'].includes(b.type) && (
        <div className="field">
          <span>{tr('图标')}</span>
          <div className="cd-icons">
            <button
              title={tr('无图标')}
              aria-label={tr('无图标')}
              aria-pressed={!b.icon}
              onClick={() => update({ icon: undefined })}
            >
              <Minus size={15} />
            </button>
            {icons.map((name) => {
              const Icon = cardIcons[name]
              return (
                <button
                  key={name}
                  title={tr(iconNames[name])}
                  aria-label={tr(iconNames[name])}
                  aria-pressed={b.icon === name}
                  onClick={() => update({ icon: name })}
                >
                  <Icon size={15} />
                </button>
              )
            })}
          </div>
        </div>
      )}
      {b.type === 'header' && (
        <>
          <Binding label={tr('标题')} keys={keys} value={b.title} change={(title) => update({ title })} />
          <Binding label={tr('状态标签')} keys={keys} value={b.value} change={(value) => update({ value })} />
          <Binding
            label={tr('副标题')}
            keys={keys}
            value={b.subtitle}
            change={(subtitle) => update({ subtitle })}
          />
        </>
      )}
      {['text', 'copy', 'progress'].includes(b.type) && (
        <Binding
          label={steps ? tr('当前进度') : b.type === 'text' ? tr('文本内容') : tr('复制内容')}
          multi={b.type === 'text'}
          keys={keys}
          value={b.value}
          change={(value) => update({ value })}
        />
      )}
      {b.type === 'divider' ? (
        <p>{tr('分隔相邻内容。位于首尾或连续重复的分割线会自动隐藏。')}</p>
      ) : (
        <p>
          {steps
            ? tr('当前进度与阶段值相符时显示进度条。')
            : actions
              ? tr('发送操作会以客户身份提交按钮内容。')
              : tr('可直接填写文字，或点击右侧图标插入字段。没有返回值的内容会自动隐藏。')}
        </p>
      )}
      {['actions', 'timeline', 'progress', 'fields'].includes(b.type) && (
        <>
          {items.map((item, i) => (
            <div key={i} className="cd-item">
              <div className="between">
                <strong>
                  {itemLabel} {i + 1}
                </strong>
                <div className="row">
                  <ToolbarButton
                    icon={ArrowUp}
                    label={tr('上移') + itemLabel + (i + 1)}
                    disabled={!i}
                    action={() => update({ items: move(items, i, i - 1) })}
                  />
                  <ToolbarButton
                    icon={ArrowDown}
                    label={tr('下移') + itemLabel + (i + 1)}
                    disabled={i === items.length - 1}
                    action={() => update({ items: move(items, i, i + 1) })}
                  />
                  <ToolbarButton
                    icon={Trash2}
                    label={tr('删除') + itemLabel + (i + 1)}
                    action={() => update({ items: items.filter((_, n) => n !== i) })}
                  />
                </div>
              </div>
              <Binding
                item
                label={itemLabel + tr('名称')}
                value={item.label}
                keys={keys}
                change={(label) => change(i, { label })}
              />
              {actions && (
                <label className="field">
                  {tr('点击操作')}
                  <select
                    value={item.action}
                    onChange={(e) => change(i, { action: e.target.value as CardItem['action'] })}
                  >
                    <option value="send">{tr('发送消息')}</option>
                    <option value="copy">{tr('复制内容')}</option>
                  </select>
                </label>
              )}
              <Binding
                item
                label={
                  actions ? (item.action === 'copy' ? tr('复制内容') : tr('发送内容')) : itemLabel + tr('值')
                }
                value={item.value}
                keys={keys}
                change={(value) => change(i, { value })}
              />
            </div>
          ))}
          <button
            className="btn sm"
            disabled={items.length >= 12}
            onClick={() =>
              update({
                items: [...items, { label: '', value: '', ...(actions ? { action: 'send' as const } : {}) }],
              })
            }
          >
            <Plus size={14} />
            {tr('添加')}
            {itemLabel}
          </button>
        </>
      )}
    </div>
  )
}

type Dialog = 'create' | 'manage' | 'sample' | 'publish' | 'unpublish' | 'delete' | 'restore'

export function CardDesigner({ state, id, go }: PageProps) {
  const tr = useT()

  const { cards = [], capabilities } = state
  const entryKey = visit()?.key
  const [base, setBase] = useVisitState<CardTemplate>(
    'card.base',
    () =>
      cards.find((t) => t.id === id) ||
      cards.find((t) => t.id === 'logistics.query') ||
      cards[0] ||
      template(initial[0].draft),
  )
  const [draft, edit] = useVisitState('card.draft', base.draft)
  const [past, setPast] = useVisitState<CardDesign[]>('card.past', [])
  const [future, setFuture] = useVisitState<CardDesign[]>('card.future', [])
  const [selection, select] = useVisitState('card.selection', '')
  const [compact, size] = useVisitState('card.compact', false)
  const [mode, panel] = useVisitState<'parts' | 'properties'>('card.mode', 'parts')
  const [custom, setCustom] = useVisitState<Record<string, string>>('card.sample', {})
  const [dialog, open] = useState<Dialog>()
  const [error, setError] = useState('')
  const [busy, wait] = useState(false)
  const [over, setOver] = useState<number>()
  const [creation, setCreation] = useState('current')
  const [name, setName] = useState('')
  const [restore, setRestore] = useState('')
  const [feedback, showFeedback] = useState('')
  const propertyPanel = useRef<HTMLElement>(null)
  const dirty = !base.updatedAt || !same(draft, base.draft)
  const released = !!base.published && same(base.published, draft)
  const blocks = draft.blocks
  const index = blocks.findIndex((b) => b.id === selection)
  const selected = blocks[index]
  const source = capabilities.find((c) => c.id === draft.capabilityId)
  const keys = fieldsFor(draft.capabilityId)
  const sample = { ...sampleData(draft.capabilityId), ...custom }
  const preview = renderCard(draft, sample)
  const valid = !!draft.name.trim() && !!source && blocks.length > 0
  const issue = !draft.name.trim() ? '请填写卡片名称' : !source ? '请选择关联能力' : cardError(draft)
  const replacement = cards.find((t) => t.id !== base.id && t.published?.capabilityId === draft.capabilityId)
  const progress = blocks.find(
    (b) => b.type === 'progress' && b.value && keys.some((k) => bind(k) === b.value),
  )
  const progressKey = keys.find((k) => bind(k) === progress?.value)
  const latest = cards.find((t) => t.id === base.id)
  function pick(id: string) {
    select(id)
    panel('properties')
    if (propertyPanel.current) propertyPanel.current.scrollTop = 0
  }
  function load(entry: CardTemplate, route = false) {
    setBase(entry)
    edit(entry.draft)
    setPast([])
    setFuture([])
    select('')
    setCustom({})
    showFeedback('')
    setError('')
    panel('parts')
    if (route && visit()?.key === entryKey) go('cards', entry.id)
  }
  function allowSwitch() {
    return !dirty || window.confirm(tr('当前卡片有未保存的修改。放弃修改并继续？'))
  }
  useEffect(() => {
    const entry = cards.find((c) => c.id === id)
    if (entry && entry.id !== base.id) {
      if (allowSwitch()) load(entry)
      else go('cards', base.id)
    }
  }, [id])
  useEffect(() => {
    if (latest && !dirty && latest.updatedAt > base.updatedAt) load(latest)
  }, [latest?.updatedAt])
  useEffect(() => {
    if (!dirty) return
    function warn(e: BeforeUnloadEvent) {
      e.preventDefault()
      e.returnValue = true
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirty])
  function change(patch: Partial<CardDesign>) {
    const next = { ...draft, ...patch }
    if (same(draft, next)) return
    if (next.capabilityId !== draft.capabilityId) setCustom({})
    setPast([...past.slice(-69), draft])
    setFuture([])
    edit(next)
    setError('')
    showFeedback('')
  }
  function history(redo: boolean) {
    const stack = redo ? future : past
    const next = stack.at(-1)
    if (!next) return
    if (redo) {
      setPast([...past, draft])
      setFuture(future.slice(0, -1))
    } else {
      setFuture([...future, draft])
      setPast(past.slice(0, -1))
    }
    if (next.capabilityId !== draft.capabilityId) setCustom({})
    if (next.blocks.every((b) => b.id !== selection)) select('')
    edit(next)
    setError('')
    showFeedback('')
  }
  function add(type: CardBlockType, at = blocks.length, copy?: CardBlock) {
    if (blocks.length >= 24) return toast('最多添加 24 个组件', true)
    const block = copy ? { ...copy, id: uid() } : newBlock(type, draft.capabilityId)
    const list = blocks.slice()
    list.splice(at, 0, block)
    change({ blocks: list })
    pick(block.id)
  }
  function drop(event: DragEvent, at: number) {
    event.preventDefault()
    setOver(undefined)
    const value = event.dataTransfer.getData('text/plain')
    if (value.startsWith('component:')) {
      const type = value.slice(10) as CardBlockType
      if (Object.hasOwn(parts, type)) add(type, at)
    } else if (value.startsWith('layer:')) {
      const from = blocks.findIndex((b) => b.id === value.slice(6))
      if (from < 0) return
      change({ blocks: move(blocks, from, Math.min(at, blocks.length - 1)) })
      pick(blocks[from].id)
    }
  }
  function show(next?: Dialog) {
    setError('')
    open(next)
  }
  async function commit(action: 'save' | 'publish' | 'unpublish' | 'delete') {
    if (busy) return
    wait(true)
    setError('')
    try {
      const path = '/cards/' + base.id
      if (action === 'delete') {
        await api(path, { updatedAt: base.updatedAt }, 'DELETE')
        const entry = cards.find((t) => t.id !== base.id) || template(initial[0].draft)
        load(entry, true)
        show()
        toast('已删除卡片')
        return
      }
      let entry = base
      if (dirty && action !== 'unpublish') {
        entry = await api<CardTemplate>('/cards', {
          id: base.id,
          draft,
          ...(base.updatedAt ? { updatedAt: base.updatedAt } : {}),
        })
        setBase(entry)
        edit(entry.draft)
        if (id !== entry.id && visit()?.key === entryKey)
          navigateHash('cards/' + encodeURIComponent(entry.id), true)
      }
      if (action !== 'save') {
        entry = await api<CardTemplate>(path + '/' + action, { updatedAt: entry.updatedAt })
        setBase(entry)
      }
      show()
      toast(action === 'save' ? '草稿已保存' : action === 'publish' ? '卡片已发布' : '卡片已停用')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '操作失败，请稍后重试')
    } finally {
      wait(false)
    }
  }

  const errors = error && (
    <div className="cd-error" role="alert">
      <CircleAlert size={15} />
      {tr(error)}
    </div>
  )
  const selectedVisible = preview.blocks.some((b) => b.id === selection)
  const caps = capabilities.map((c) => (
    <option key={c.id} value={c.id}>
      {c.name}
      {c.enabled ? '' : tr('（已停用）')}
    </option>
  ))
  return (
    <section className="cd">
      <header className="cd-bar">
        <div className="cd-switch" title={tr('切换卡片')}>
          <PanelTop size={19} />
          <strong className="ellipsis">{draft.name || tr('未命名卡片')}</strong>
          <ChevronDown size={15} />
          <select
            aria-label={tr('选择卡片')}
            disabled={busy}
            value={base.id}
            onChange={(e) => {
              const entry = cards.find((t) => t.id === e.target.value)
              if (entry && allowSwitch()) load(entry, true)
            }}
          >
            {!latest && <option value={base.id}>{draft.name}</option>}
            {cards.map((template) => (
              <option key={template.id} value={template.id}>
                {template.draft.name}
              </option>
            ))}
          </select>
        </div>
        <span className={'tag ' + (dirty ? 'orange' : released ? 'green' : '')}>
          {dirty ? tr('未保存') : released ? tr('已发布 v') + base.version : tr('草稿')}
        </span>
        <button
          className="btn sm cd-create"
          disabled={busy}
          onClick={() => {
            setCreation('current')
            setName((draft.name + ' 副本').slice(0, 60))
            show('create')
          }}
        >
          <Plus size={14} />
          {tr('新建卡片')}
        </button>
        <div className="cd-tools row">
          <ToolbarButton
            icon={Undo2}
            label={tr('撤销')}
            disabled={busy || !past.length}
            action={() => history(false)}
          />
          <ToolbarButton
            icon={Redo2}
            label={tr('重做')}
            disabled={busy || !future.length}
            action={() => history(true)}
          />
          <ToolbarButton
            icon={Ellipsis}
            label={tr('管理卡片')}
            disabled={busy}
            action={() => show('manage')}
          />
        </div>
        <button
          className="btn cd-save"
          disabled={!valid || busy || !dirty}
          onClick={() => void commit('save')}
        >
          <Save size={15} />
          {tr('保存草稿')}
        </button>
        <button
          className="btn primary"
          disabled={!!issue || busy || released}
          onClick={() => show('publish')}
        >
          <CloudUpload size={16} />
          {tr('发布卡片')}
        </button>
      </header>
      {!dialog && errors}
      {latest && dirty && latest.updatedAt !== base.updatedAt && (
        <div className="cd-error">
          {tr('线上草稿已更新。')}
          <button
            className="btn sm"
            onClick={() => {
              if (allowSwitch()) load(latest)
            }}
          >
            {tr('载入最新草稿')}
          </button>
        </div>
      )}
      <div className="cd-board" data-mobile={mode} aria-busy={busy} inert={busy}>
        <aside className="cd-left">
          <section className="cd-layers">
            <h3>
              <Layers size={16} />
              {tr('卡片结构')}
              <small>{blocks.length} / 24</small>
            </h3>
            <div
              className="cd-list"
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node)) setOver(undefined)
              }}
              onDragEnd={() => setOver(undefined)}
            >
              {blocks.map((b, i) => {
                const [title, Icon] = parts[b.type]
                const hidden = !preview.blocks.some((x) => x.id === b.id)
                return (
                  <button
                    key={b.id}
                    className={'cd-layer' + (over === i ? ' cd-over' : '')}
                    draggable
                    onDragStart={(e) => e.dataTransfer.setData('text/plain', 'layer:' + b.id)}
                    onDragOver={(e) => {
                      e.preventDefault()
                      setOver(i)
                    }}
                    onDrop={(e) => drop(e, i)}
                    aria-pressed={selection === b.id}
                    onClick={() => pick(b.id)}
                  >
                    <GripVertical size={13} />
                    <Icon size={16} />
                    <span>{tr(title)}</span>
                    {hidden ? (
                      <CircleAlert size={14} aria-label={tr('样例中隐藏')} />
                    ) : (
                      <small>{i + 1}</small>
                    )}
                  </button>
                )
              })}
              <div
                className={'cd-drop' + (over === blocks.length ? ' cd-over' : '')}
                onDragOver={(e) => {
                  e.preventDefault()
                  setOver(blocks.length)
                }}
                onDrop={(e) => drop(e, blocks.length)}
              >
                {blocks.length ? tr('拖动组件调整顺序') : tr('从下方添加组件')}
              </div>
            </div>
          </section>
          <section className="cd-parts">
            <h3>
              <Plus size={17} />
              {tr('添加组件')}
            </h3>
            <div>
              {(Object.keys(parts) as CardBlockType[]).map((type) => {
                const [label, Icon] = parts[type]
                return (
                  <button
                    key={type}
                    disabled={blocks.length >= 24}
                    draggable
                    onDragStart={(e) => e.dataTransfer.setData('text/plain', 'component:' + type)}
                    onDragEnd={() => setOver(undefined)}
                    onClick={() => add(type)}
                    aria-label={tr('添加') + tr(label)}
                  >
                    <Icon size={17} />
                    {tr(label)}
                  </button>
                )
              })}
            </div>
          </section>
        </aside>
        <main className="cd-preview">
          <div className="cd-preview-head">
            <span>
              <Eye size={15} />
              {tr('实时预览')}
            </span>
            <div>
              <button
                title={tr('桌面预览')}
                aria-label={tr('桌面预览')}
                aria-pressed={!compact}
                onClick={() => size(false)}
              >
                <Monitor size={15} />
              </button>
              <button
                title={tr('手机预览')}
                aria-label={tr('手机预览')}
                aria-pressed={compact}
                onClick={() => size(true)}
              >
                <Smartphone size={15} />
              </button>
            </div>
            <button className="btn sm" onClick={() => show('sample')}>
              <Database size={13} />
              {tr('示例数据')}
            </button>
          </div>
          <div
            className="cd-surface"
            onClick={(e) => {
              if (e.currentTarget === e.target) pick('')
            }}
          >
            <div className={'cd-stage' + (compact ? ' cd-narrow' : '')}>
              <div className="cd-prompt">
                <CatMark size={22} />
                {tr('智能客服')}
                <span>AI</span>
              </div>
              {preview.blocks.length ? (
                <ResultCard
                  card={preview}
                  onSelect={pick}
                  selected={selection}
                  onSend={(text) => showFeedback('将发送「' + text + '」')}
                />
              ) : (
                <div className="cd-none">
                  <PanelTop size={25} />
                  {tr('暂无可展示内容')}
                </div>
              )}
              {feedback && (
                <div className="cd-feedback" role="status">
                  {feedback}
                </div>
              )}
            </div>
          </div>
          {issue ? (
            <div className="cd-warning">
              <CircleAlert size={14} />
              {tr(issue)}
            </div>
          ) : (
            progress &&
            progressKey && (
              <div className="cd-scenarios">
                <span>{tr('模拟进度')}</span>
                {progress.items?.map((item, i) => (
                  <button
                    key={i}
                    aria-pressed={sample[progressKey] === item.value}
                    onClick={() => setCustom({ ...custom, [progressKey]: item.value })}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            )
          )}
          <div className="cd-note">{tr('仅使用示例数据，操作不会发送消息')}</div>
        </main>
        <div className="cd-mobile">
          <button aria-pressed={mode === 'parts'} onClick={() => panel('parts')}>
            {tr('组件与结构')}
          </button>
          <button aria-pressed={mode === 'properties' && !selected} onClick={() => pick('')}>
            {tr('卡片设置')}
          </button>
          <button
            aria-pressed={mode === 'properties' && !!selected}
            disabled={!blocks.length}
            onClick={() => pick(selected?.id || blocks[0].id)}
          >
            {tr('组件属性')}
          </button>
        </div>
        <aside ref={propertyPanel} className="cd-right">
          <ButtonGroup variant="underline" className="cd-tabs">
            <button aria-pressed={!selected} onClick={() => pick('')}>
              <SlidersHorizontal size={15} />
              {tr('卡片设置')}
            </button>
            <button
              aria-pressed={!!selected}
              disabled={!blocks.length}
              onClick={() => pick(selected?.id || blocks[0].id)}
            >
              <Layers size={15} />
              {tr('组件属性')}
            </button>
          </ButtonGroup>
          {selected ? (
            <div className="cd-settings">
              <div className="cd-operations">
                <h3>{tr(parts[selected.type][0])}</h3>
                <ToolbarButton
                  icon={ArrowUp}
                  label={tr('上移组件')}
                  disabled={index === 0}
                  action={() => change({ blocks: move(blocks, index, index - 1) })}
                />
                <ToolbarButton
                  icon={ArrowDown}
                  label={tr('下移组件')}
                  disabled={index === blocks.length - 1}
                  action={() => change({ blocks: move(blocks, index, index + 1) })}
                />
                <ToolbarButton
                  icon={CopyPlus}
                  label={tr('复制组件')}
                  disabled={blocks.length >= 24}
                  action={() => add(selected.type, index + 1, selected)}
                />
                <ToolbarButton
                  icon={Trash2}
                  label={tr('删除组件')}
                  action={() => {
                    change({ blocks: blocks.filter((b) => b.id !== selection) })
                    pick(blocks[index + 1]?.id || blocks[index - 1]?.id || '')
                  }}
                />
              </div>
              {!selectedVisible && (
                <div className="cd-warning">
                  <CircleAlert size={14} />
                  {tr('当前示例中此组件未显示')}
                </div>
              )}
              <Properties
                key={selected.id}
                block={selected}
                keys={keys}
                update={(patch) =>
                  change({ blocks: blocks.map((b) => (b === selected ? { ...b, ...patch } : b)) })
                }
              />
            </div>
          ) : (
            <div className="cd-settings cd-form">
              <label className="field">
                {tr('卡片名称')}
                <input value={draft.name} maxLength={60} onChange={(e) => change({ name: e.target.value })} />
              </label>
              <label className="field">
                {tr('关联能力')}
                <select
                  aria-label={tr('关联能力')}
                  value={draft.capabilityId}
                  onChange={(e) => change({ capabilityId: e.target.value })}
                >
                  {!source && (
                    <option disabled value={draft.capabilityId}>
                      {tr('能力不可用')}
                    </option>
                  )}
                  {caps}
                </select>
              </label>
              <div className="field">
                <span>{tr('主题色')}</span>
                <div className="cd-colors">
                  {cardThemes.map((color) => (
                    <button
                      title={tr(colors[color])}
                      aria-label={tr(colors[color])}
                      aria-pressed={draft.theme === color}
                      key={color}
                      data-color={color}
                      onClick={() => change({ theme: color })}
                    >
                      {draft.theme === color && <Check size={15} />}
                    </button>
                  ))}
                </div>
              </div>
              <div className="cd-data">
                <h3>
                  <Database size={15} />
                  {tr('可绑定字段')}
                  <small>{keys.length}</small>
                </h3>
                {keys.map((key) => (
                  <div key={key}>
                    <span>{tr(keyName(key))}</span>
                    <code>{bind(key)}</code>
                  </div>
                ))}
                <p>{tr('选择左侧组件，在属性中插入能力返回的字段。发布后仅影响新的回复。')}</p>
              </div>
              <button
                className="btn sm"
                onClick={() => {
                  setRestore(initial.find((t) => t.id === draft.capabilityId)?.id || initial[0].id)
                  show('restore')
                }}
              >
                <RotateCcw size={14} />
                {tr('恢复模板')}
              </button>
            </div>
          )}
        </aside>
      </div>
      {dialog && (
        <Modal
          title={
            {
              create: tr('新建卡片'),
              manage: tr('管理卡片'),
              sample: tr('示例数据'),
              publish: tr('发布卡片'),
              unpublish: tr('停用卡片'),
              delete: tr('删除卡片'),
              restore: tr('恢复模板'),
            }[dialog]
          }
          onClose={() => {
            if (!busy) show()
          }}
          width={450}
        >
          <div className="cd-dialog form">
            {dialog === 'sample' ? (
              <>
                <p>{tr('仅用于此处预览。清空字段可测试能力未返回数据时的显示效果。')}</p>
                {keys.map((key) => (
                  <label className="field" key={key}>
                    {tr(keyName(key))} · {key}
                    <input
                      value={String(sample[key] ?? '')}
                      maxLength={500}
                      onChange={(e) => setCustom({ ...custom, [key]: e.target.value })}
                    />
                  </label>
                ))}
                <div className="foot">
                  <button className="btn" onClick={() => setCustom({})}>
                    {tr('重置示例')}
                  </button>
                  <button className="btn primary" onClick={() => show()}>
                    {tr('完成')}
                  </button>
                </div>
              </>
            ) : dialog === 'create' ? (
              <>
                <label className="field">
                  {tr('新卡片名称')}
                  <input
                    data-initial-focus
                    maxLength={60}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                  />
                </label>
                <label className="field">
                  {tr('起始模板')}
                  <select
                    aria-label={tr('起始模板')}
                    value={creation}
                    onChange={(e) => setCreation(e.target.value)}
                  >
                    <option value="current">{tr('复制当前卡片')}</option>
                    <option value="blank">{tr('空白卡片')}</option>
                    {initial.map((t) => (
                      <option value={t.id} key={t.id}>
                        {t.draft.name}
                      </option>
                    ))}
                  </select>
                </label>
                <p>{tr('新卡片以草稿形式创建，发布前不会影响会话。')}</p>
                <div className="foot">
                  <button className="btn" onClick={() => show()}>
                    {tr('取消')}
                  </button>
                  <button
                    className="btn primary"
                    disabled={!name.trim()}
                    onClick={() => {
                      if (!allowSwitch()) return
                      const source = initial.find((t) => t.id === creation)?.draft || draft
                      const design = {
                        ...source,
                        name: name.trim(),
                        blocks: creation === 'blank' ? [] : source.blocks,
                      }
                      load(template(design))
                      show()
                    }}
                  >
                    {tr('开始编辑')}
                  </button>
                </div>
              </>
            ) : dialog === 'manage' ? (
              <>
                <h3>{draft.name}</h3>
                <p>
                  {base.updatedAt ? tr('上次保存于 ') + format(base.updatedAt) : tr('当前草稿尚未保存')}
                  {base.published ? tr('，线上版本 v') + base.version : ''}
                </p>
                <button
                  className="btn"
                  onClick={() => {
                    setRestore(base.published ? 'published' : initial[0].id)
                    show('restore')
                  }}
                >
                  <RotateCcw size={15} />
                  {tr('恢复模板')}
                </button>
                {base.published ? (
                  <button className="btn" onClick={() => show('unpublish')}>
                    {tr('停用卡片')}
                  </button>
                ) : (
                  !!base.updatedAt && (
                    <button className="btn danger" onClick={() => show('delete')}>
                      {tr('删除卡片')}
                    </button>
                  )
                )}
                {dirty && base.updatedAt > 0 && (
                  <button
                    className="btn"
                    onClick={() => {
                      load(base)
                      show()
                    }}
                  >
                    {tr('放弃未保存修改')}
                  </button>
                )}
              </>
            ) : dialog === 'restore' ? (
              <>
                <label className="field">
                  {tr('恢复来源')}
                  <select
                    aria-label={tr('恢复来源')}
                    value={restore}
                    onChange={(e) => setRestore(e.target.value)}
                  >
                    {base.published && (
                      <option value="published">
                        {tr('已发布版本 v')}
                        {base.version}
                      </option>
                    )}
                    {initial.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.draft.name} {tr('· 内置模板')}
                      </option>
                    ))}
                  </select>
                </label>
                <p>{tr('替换当前草稿的组件、主题色和关联能力。恢复后可撤销，线上版本保持不变。')}</p>
                <div className="foot">
                  <button className="btn" onClick={() => show()}>
                    {tr('取消')}
                  </button>
                  <button
                    className="btn primary"
                    onClick={() => {
                      const original =
                        restore === 'published'
                          ? base.published
                          : initial.find((t) => t.id === restore)?.draft
                      if (original)
                        change({ ...original, name: restore === 'published' ? original.name : draft.name })
                      setCustom({})
                      pick('')
                      show()
                    }}
                  >
                    {tr('确认恢复')}
                  </button>
                </div>
              </>
            ) : (
              <>
                {dialog === 'publish' ? (
                  <>
                    <p>
                      {tr('发布「')}
                      {draft.name}
                      {tr('」后，「')}
                      {source?.name}
                      {tr('」执行成功时会在新回复中展示此卡片。')}
                    </p>
                    {replacement && (
                      <p className="cd-warning">
                        {tr('将替换该能力正在使用的卡片「')}
                        {replacement.published?.name}」。
                      </p>
                    )}
                    <ResultCard card={preview} />
                  </>
                ) : (
                  <p>
                    {dialog === 'delete'
                      ? tr('确认删除草稿「') + base.draft.name + tr('」？删除后无法恢复。')
                      : tr('停用后，新回复不再展示这张卡片，历史消息保持不变。')}
                  </p>
                )}
                {errors}
                <div className="foot">
                  <button className="btn" disabled={busy} onClick={() => show()}>
                    {tr('取消')}
                  </button>
                  <button
                    className={'btn ' + (dialog === 'publish' ? 'primary' : 'danger')}
                    disabled={busy}
                    onClick={() => void commit(dialog)}
                  >
                    {dialog === 'publish'
                      ? tr('确认发布')
                      : dialog === 'delete'
                        ? tr('确认删除')
                        : tr('确认停用')}
                  </button>
                </div>
              </>
            )}
          </div>
        </Modal>
      )}
    </section>
  )
}
