import { createContext, useContext, useEffect, useState } from 'react'

type Locale = 'zh-CN' | 'en'
export const Language = createContext<Locale>('zh-CN')
export const identity = (message: string) => message
export const Translation = createContext(identity)
export function useT() {
  return useContext(Translation)
}

// Mount the workspace once, even on slow connections. Publish the locale and
// translator together so dates, labels and shortcuts agree during a switch.
export function useLocale(requested: Locale) {
  const [english, load] = useState<typeof identity>()
  const [unavailable, fail] = useState(false)
  useEffect(() => {
    if (requested !== 'en' || english) return
    let active = true
    fail(false)
    import('./english').then(
      ({ translate }) => {
        if (active) load(() => translate)
      },
      () => {
        if (active) fail(true)
      },
    )
    return () => {
      active = false
    }
  }, [requested, english])
  const ready = requested === 'en' && english
  return {
    language: ready ? requested : ('zh-CN' as const),
    translate: ready || identity,
    unavailable: requested === 'en' && unavailable,
  }
}
