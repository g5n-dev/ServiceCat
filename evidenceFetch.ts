import type { Capability, State } from './shared.ts'

import { isWrite, overridesMethod } from './capabilityRules.ts'
export { isWrite, overridesMethod } from './capabilityRules.ts'

// Both the import picker and the server enforce the read-only subset of HTTP trials.
export function canFetchEvidence(state: State, cap: Capability): boolean {
  return (
    state.policy.approval !== 'all' &&
    cap.enabled &&
    cap.kind === 'http' &&
    cap.method === 'GET' &&
    cap.risk === 'low' &&
    !isWrite(cap.id) &&
    (cap.connectionId === undefined ||
      !!state.connections?.some(
        (item) => item.id === cap.connectionId && item.enabled && item.kind === 'http',
      ))
  )
}

export const sensitiveField = (name: string) => {
  const key = name
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s_.-]/gu, '')
  return (
    name.includes('[已隐藏]') ||
    /(?:authorization|password|passwd|passphrase|apikey|accesskey|privatekey|secret|credential|cookie|signature|密钥|密码|口令|令牌|凭证)/.test(
      key,
    ) ||
    (/token(?:value|secret|key)?$/.test(key) && !key.endsWith('firsttoken')) ||
    key === 'key' ||
    key === 'auth'
  )
}

export function validFetchParam(key: string, text: string): boolean {
  return (
    /^[\w.-]{1,80}$/.test(key) &&
    !sensitiveField(key) &&
    !overridesMethod(key) &&
    !/^(?:__proto__|constructor|prototype|url|endpoint|uri|baseurl)$/i.test(key) &&
    typeof text === 'string' &&
    text.length <= 1024 &&
    !/[\x00-\x1f\x7f]|:\/\/|^\/\/|^\.{1,2}$/.test(text)
  )
}
