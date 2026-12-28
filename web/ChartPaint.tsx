import './charts.css'

// Both plots use 1,000 horizontal SVG units. User space keeps a completely
// flat series visible (an object bounding box would have zero height).
export function ChartPaint({ id }: { id: string }) {
  return (
    <defs>
      <linearGradient id={id + '-line'} gradientUnits="userSpaceOnUse" x1="0" x2="1000" y1="0" y2="0">
        <stop stopColor="var(--line-start, var(--glow))" />
        <stop offset=".62" stopColor="var(--tone, var(--accent2))" />
        <stop offset="1" stopColor="var(--line-end, var(--accent))" />
      </linearGradient>
      <linearGradient id={id} x1="0" x2="0" y1="0" y2="1">
        <stop stopColor="var(--tone, var(--accent))" stopOpacity=".24" />
        <stop offset=".6" stopColor="var(--tone-light, var(--glow))" stopOpacity=".085" />
        <stop offset="1" stopColor="var(--tone-light, var(--glow))" stopOpacity=".015" />
      </linearGradient>
    </defs>
  )
}

export function ChartLine({ path, paint, single }: { path: string; paint: string; single?: boolean }) {
  return (
    <path
      d={path}
      stroke={'url(#' + paint + '-line)'}
      strokeWidth={single ? 4 : 1.6}
      vectorEffect="non-scaling-stroke"
      fill="none"
      strokeLinecap="round"
    />
  )
}
