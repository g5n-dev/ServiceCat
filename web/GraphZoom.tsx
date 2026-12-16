import { Focus, Minus, Plus } from 'lucide-react'
import { useT } from './i18n'
export function GraphZoom({
  value,
  zoomIn,
  zoomOut,
  reset,
  fit,
  className,
}: {
  value: number
  zoomIn?: () => void
  zoomOut?: () => void
  reset: () => void
  fit?: () => void
  className: string
}) {
  const tr = useT()
  return (
    <div className={'graph-zoom ' + className}>
      <button
        className="icon-btn"
        title={tr('缩小')}
        aria-label={tr('缩小')}
        disabled={!zoomOut}
        onClick={zoomOut}
      >
        <Minus size={15} />
      </button>
      <button className="graph-zoom-value" title={tr('还原比例')} onClick={reset}>
        {value}%
      </button>
      <button
        className="icon-btn"
        title={tr('放大')}
        aria-label={tr('放大')}
        disabled={!zoomIn}
        onClick={zoomIn}
      >
        <Plus size={15} />
      </button>
      {fit && (
        <button className="icon-btn" aria-label={tr('适应画布')} title={tr('适应画布')} onClick={fit}>
          <Focus size={16} />
        </button>
      )}
    </div>
  )
}
