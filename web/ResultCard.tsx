import { useT } from './i18n'
import { useState, type CSSProperties } from 'react'
import {
  Check,
  CircleCheck,
  Clock,
  Copy,
  Headset,
  MapPin,
  Package,
  ReceiptText,
  Send,
  Truck,
} from 'lucide-react'
import type { CardBlock, CardSnapshot } from '../cards'
import { toast } from './ui'
import './cards.css'

export const cardIcons = {
  truck: Truck,
  package: Package,
  check: CircleCheck,
  headset: Headset,
  receipt: ReceiptText,
  clock: Clock,
  pin: MapPin,
}

type Props = {
  card: CardSnapshot
  onSend?: (text: string) => void
  onSelect?: (id: string) => void
  selected?: string
}

function CopyText({ value, label }: { value: string; label?: string }) {
  const tr = useT()
  const [copied, set] = useState(false)
  async function copy() {
    try {
      await navigator.clipboard.writeText(value)
      set(true)
      toast(tr('已复制'))
    } catch {
      toast(tr('无法访问剪贴板，请选中文字复制'), true)
    }
  }
  return (
    <button
      type="button"
      className="rc-copy"
      title={tr('复制')}
      aria-label={tr('复制 ') + (label || value)}
      onMouseLeave={() => set(false)}
      onBlur={() => set(false)}
      onClick={() => void copy()}
    >
      <span>{label || value}</span>
      {copied ? <Check size={12} /> : <Copy size={12} />}
    </button>
  )
}

function Progress({ block }: { block: CardBlock }) {
  const items = block.items || []
  const index = items.findIndex((i) => i.value === block.value)
  const count = items.length
  if (!count) return null
  const vertical = count > 5 || items.some((i) => Array.from(i.label).length > 5)
  return (
    <div
      className={'rc-progress' + (vertical ? ' rc-vertical' : '')}
      style={{ '--steps': count } as CSSProperties}
    >
      {items.map((item, n) => (
        <div
          key={n}
          aria-current={n === index ? 'step' : undefined}
          className={'rc-stop' + (n <= index ? ' rc-done' : '')}
        >
          <i />
          <span>{item.label}</span>
        </div>
      ))}
    </div>
  )
}

function Component({ block: b, onSend }: { block: CardBlock; onSend: Props['onSend'] }) {
  const Icon = b.icon && cardIcons[b.icon]
  const icon = Icon ? <Icon size={b.type === 'header' ? 17 : 13} /> : null
  const items = b.items || []
  switch (b.type) {
    case 'header':
      return (
        <>
          <div className="rc-title">
            <strong>
              {icon}
              <span>{b.title}</span>
            </strong>
            {b.value && <span className="rc-badge">{b.value}</span>}
          </div>
          {b.subtitle && <div className="rc-sub">{b.subtitle}</div>}
        </>
      )
    case 'text':
      return (
        <div className="rc-text">
          {icon}
          <span>{b.value}</span>
        </div>
      )
    case 'copy':
      return b.value ? <CopyText value={b.value} /> : null
    case 'progress':
      return <Progress block={b} />
    case 'divider':
      return <div role="separator" className="rc-line" />
    case 'timeline':
      return (
        <div className="rc-timeline">
          {items.map((item, i) => (
            <div key={i}>
              <strong>{item.label}</strong>
              <span>{item.value}</span>
            </div>
          ))}
        </div>
      )
    case 'fields':
      return (
        <div className="rc-fields">
          {items.map((item, i) => (
            <div key={i}>
              <span>{item.label}</span>
              <strong>{item.value}</strong>
            </div>
          ))}
        </div>
      )
    case 'actions':
      return (
        <div className="rc-actions">
          {items.map((item, i) =>
            item.action === 'copy' ? (
              <CopyText key={i} value={item.value} label={item.label} />
            ) : (
              <button
                key={i}
                type="button"
                disabled={!onSend || !item.value}
                onClick={() => onSend?.(item.value)}
              >
                {item.label}
                <Send size={12} />
              </button>
            ),
          )}
        </div>
      )
  }
}

export function ResultCard({ card, onSend, onSelect, selected }: Props) {
  const tr = useT()
  if (!card?.blocks?.length) return null
  return (
    <div
      className={'result-card' + (onSelect ? ' rc-edit' : '')}
      data-tone={card.theme}
      role="group"
      aria-label={card.blocks.find((b) => b.type === 'header')?.title || tr('服务卡片')}
    >
      {card.blocks.map((b) => (
        <div
          key={b.id}
          data-block={b.type}
          className={'rc-block' + (selected === b.id ? ' rc-selected' : '')}
          onClick={onSelect ? () => onSelect(b.id) : undefined}
        >
          <Component block={b} onSend={onSend} />
        </div>
      ))}
    </div>
  )
}
