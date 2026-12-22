import { createContext, use, useContext } from 'react'

export type Translator = (message: string) => string

const identity: Translator = (message) => message
let cached: Translator | null = null
let pending: Promise<Translator> | null = null

export function preloadEnglish(): Promise<Translator> {
  if (cached) return Promise.resolve(cached)
  return (pending ??= import('./locales/en').then(({ translate }) => {
    cached = translate
    return translate
  }))
}

export const Language = createContext<'zh-CN' | 'en'>('zh-CN')
export function useT(): Translator {
  if (useContext(Language) !== 'en') return identity
  return cached ?? use(preloadEnglish())
}
