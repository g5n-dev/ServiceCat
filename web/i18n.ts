import { createContext, useContext, useEffect, useState } from 'react'

type Locale = 'zh-CN' | 'en'
export const Language = createContext<Locale>('zh-CN')
export const identity = (message: string) => message
type English = typeof import('./english')
export const Translation = createContext<English | undefined>(undefined)
export function useT(scope?: keyof English['scoped']) {
  const dictionary = useContext(Translation)
  if (!dictionary) return identity
  return scope ? dictionary.scoped[scope] : dictionary.translate
}

// Mount the workspace once, even on slow connections. Publish the locale and
// translator together so dates, labels and shortcuts agree during a switch.
export function useLocale(requested: Locale) {
  const [english, load] = useState<English>()
  const [unavailable, fail] = useState(false)
  useEffect(() => {
    if (requested !== 'en' || english) return
    let active = true
    fail(false)
    import('./english').then(
      (dictionary) => {
        if (active) load(dictionary)
      },
      () => {
        if (active) fail(true)
      },
    )
    return () => {
      active = false
    }
  }, [requested, english])
  const ready = requested === 'en' ? english : undefined
  return {
    language: ready ? requested : ('zh-CN' as const),
    dictionary: ready,
    unavailable: requested === 'en' && unavailable,
  }
}
