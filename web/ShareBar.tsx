import './charts.css'
import './share-bar.css'

// The adjacent text is the source of truth, including "no data" and values
// over budget. Clamp only the decorative fill, never the reported number.
export function ShareBar({
  value,
  total = 1,
  className = '',
}: {
  value: number
  total?: number
  className?: string
}) {
  const ratio = total > 0 ? value / total : 0
  const width = Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) * 100 : 0
  return (
    <span aria-hidden="true" className={'share-bar ' + className}>
      <i style={{ width: width + '%' }} />
    </span>
  )
}
