import { createContext, useContext } from 'react'

export const identity = (message: string) => message
export const Translation = createContext(identity)
export const Language = createContext<'zh-CN' | 'en'>('zh-CN')
export function useT() {
  return useContext(Translation)
}
