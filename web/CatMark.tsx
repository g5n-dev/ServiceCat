import { createContext, useContext } from 'react'

export type CatColor = 'emerald' | 'blue' | 'violet' | 'amber'
// Agent values select bundled palettes only, never a URL.
export function agentCatColor(value?: string): CatColor | undefined {
  const color = value?.startsWith('servicecat:') ? value.slice('servicecat:'.length) : undefined
  if (color === 'emerald' || color === 'blue' || color === 'violet' || color === 'amber') return color
}
export const CatColorContext = createContext<CatColor>('emerald')

// The SVG fragment selects a palette without downloading another copy of the artwork.
export const catUrl = (color: CatColor) => '/cat.svg?v=headset#' + color

export function CatMark({ size, color }: { size?: number; color?: CatColor }) {
  const active = useContext(CatColorContext)
  return <img alt="" width={size} src={catUrl(color ?? active)} />
}
