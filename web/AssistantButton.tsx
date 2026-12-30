import type { Ref } from 'react'
import { Check, LoaderCircle, Sparkles } from 'lucide-react'
import { useT } from './i18n'

type Props = {
  ref?: Ref<HTMLButtonElement>
  open?: boolean
  busy?: boolean
  ready?: boolean
  onClick: () => void
}

// Keep the same toolbar control while the assistant panel is loading and after it mounts.
export function AssistantButton({ ref, open = false, busy = false, ready = false, onClick }: Props) {
  const tr = useT()
  const name = tr('运营助手')
  return (
    <button
      ref={ref}
      type="button"
      className="icon-btn ops-launch"
      aria-label={name}
      title={name}
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-controls={open ? 'ops-panel' : undefined}
      aria-busy={busy}
      onClick={onClick}
    >
      {busy ? <LoaderCircle className="ops-spin" size={18} /> : <Sparkles size={18} />}
      {ready && !busy && <Check className="ops-ready" size={12} />}
    </button>
  )
}
