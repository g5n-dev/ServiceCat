import type { KeyboardEvent, ReactNode } from 'react'
import './button-group.css'

// Only move focus. Enter/Space still activate a native button, so merely
// exploring the options cannot change a filter or discard an editor draft.
export function moveButtonFocus(event: KeyboardEvent<HTMLElement>) {
  const { key, target, currentTarget } = event
  if (
    event.defaultPrevented ||
    event.altKey ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.nativeEvent.isComposing ||
    !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key) ||
    !(target instanceof HTMLButtonElement) ||
    target.parentElement !== currentTarget
  )
    return
  const buttons = Array.from(
    currentTarget.querySelectorAll<HTMLButtonElement>(':scope > button:enabled:not([aria-disabled="true"])'),
  ).filter((button) => button.getClientRects().length > 0)
  const index = buttons.indexOf(target)
  if (index < 0) return
  const next =
    key === 'Home' ? 0 : key === 'End' ? buttons.length - 1 : index + (key === 'ArrowRight' ? 1 : -1)
  event.preventDefault()
  buttons[next]?.focus()
}

type Props = {
  children: ReactNode
  className: string
  variant?: 'underline' | 'segment' | 'chip'
  as?: 'div' | 'nav'
  'aria-label'?: string
}

export function ButtonGroup({
  children,
  className,
  variant,
  as: Element = 'div',
  'aria-label': label,
}: Props) {
  return (
    <Element
      role={Element === 'div' ? 'group' : undefined}
      aria-label={label}
      className={className}
      data-button-group={variant ?? 'plain'}
      onKeyDown={moveButtonFocus}
    >
      {children}
    </Element>
  )
}
