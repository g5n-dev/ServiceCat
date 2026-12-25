import type { VoiceWindow } from '../conversation.ts'

// Count UTF-16 units as the draft does. A target is a minimum batch size,
// never permission to cut a word, a number, markup or an unterminated sentence.
export const defaultWindows = [4, 8, 16, 32, 48] as const
export const maxPhrases = defaultWindows.length
export const drainMs = 120
export function voiceWindow(
  text: string,
  stage: number,
  windows?: readonly number[],
  drain = false,
): { stop?: boolean; pending?: boolean; batch?: VoiceWindow } {
  const target = windows ? windows[stage] : 8
  if (target === undefined) return { stop: true }
  const limit = windows && stage >= 2 ? 96 : 48
  const head = text.slice(0, limit)
  if (/\b(?:https?|www|tool|function|arguments)\b|工具调用|调用函数/i.test(head)) return { stop: true }
  let letters = 0,
    boundary = 0
  function pick(characters: number, reason: VoiceWindow['reason']) {
    return { batch: { target, characters, reason } }
  }
  for (let i = 0; i < head.length; i++) {
    const char = head[i]
    if (/\p{L}/u.test(char)) letters++
    else if (char === "'" || char === '’' || char === ' ') continue
    else {
      if (char === '.') {
        // A packet ending in a dot can still turn into a hostname.
        if (i + 1 === text.length) break
        if (!/\s/.test(text[i + 1]) || !head.slice(0, i).includes(' ')) return { stop: true }
      } else if (!'，,。！？!?；;'.includes(char)) return { stop: true }
      if (i >= 3 && letters >= 3) boundary = i + 1
      if (i + 1 >= target && letters >= Math.min(5, target - 1)) return pick(i + 1, 'target')
    }
  }
  if (text.length > limit) return windows && boundary ? pick(boundary, 'limit') : { stop: true }
  if (windows && stage > 0 && boundary) return drain ? pick(boundary, 'drain') : { pending: true }
  return {}
}

export function firstVoicePhrase(text: string) {
  const match = voiceWindow(text, 0)
  if (match.batch) return text.slice(0, match.batch.characters)
}
