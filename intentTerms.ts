// Discovery and execution must agree on what carries the requested action.
export const actionPrefix =
  /^(?:修改|更改|变更|取消|申请|查询|删除|下载|补办|开具|补开|发送|兑换|激活|开通|关闭|绑定|解绑|重置|更换|查看|撤销|导出|恢复|办理|更新|开|改|查)/

export const englishAction =
  /^(?:get|getting|obtain|issue|request|download|upload|view|send|edit|modify|update|change|check|track|create|delete|remove|cancel|refund|return|activate|reset|replace|need|want)\b/
// ASR may omit the apostrophe or put a token boundary on either side.
// Reuse these spellings for whole-turn refusals and action matching.
export const englishNegativeCommand = /\b(?:don\s*(?:['‘’ʼ＇]\s*)?t|do\s+not|never|no)\b/i
export const englishDenial = new RegExp(
  '(?:' +
    englishNegativeCommand.source +
    String.raw`|\b(?:not|cannot|without|unable|(?:doesn|didn|can|won|wouldn|shouldn|couldn|isn|wasn)['’]?t)\b)`,
  'i',
)

// An intervening object or "but" ends the scope before a second request.
// A pause between the negative and "please" alone is not a new request.
const englishRefusal = new RegExp(
  englishDenial.source +
    String.raw`(?:[\s,，。;；.!！?？、:：…]+(?:please|kindly|ever|just|actually|really|want|need|like|ask|asked|asking|you|to|for|request|get|give|me|a|an|my|the)){0,6}[\s,，。;；.!！?？、:：…]+$`,
)

const refused =
  /(?:不再|不要|不用|无需|不想要?|不需要|不|请勿|禁止|(?<![分区特])别)(?:再|帮我|给我|继续|去|执行|申请|办理|做|进行|\s){0,5}$/

// Reject only this occurrence. A refusal can be followed by a different
// request in the same turn. It must not revoke unrelated pending approvals.
export function matchesTerm(lower: string, word: string) {
  if (!word) return false
  let index = lower.indexOf(word)
  if (index < 0) return false
  if (englishAction.test(word)) {
    do {
      if (
        !/[a-z0-9_]/.test(lower[index - 1] ?? '') &&
        !/[a-z0-9_]/.test(lower[index + word.length] ?? '') &&
        !englishRefusal.test(lower.slice(Math.max(0, index - 80), index))
      )
        return true
      index = lower.indexOf(word, index + 1)
    } while (index >= 0)
    return false
  }
  if (!index || !actionPrefix.test(word)) return true
  do {
    const before = lower.slice(Math.max(0, index - 24), index)
    const prefix = word.startsWith('改') ? before.replace(/[更修变]$/, '') : before
    if (!(word.startsWith('开') && before.endsWith('补')) && !refused.test(prefix)) return true
    index = lower.indexOf(word, index + 1)
  } while (index >= 0)
  return false
}

// Reuse only configuration text. Match each customer input independently.
// The editor can change a term in place. Preserve the original trimmed
// length for ranking even when lowercasing expands a Unicode character.
type Term = { raw: string; word: string; length: number }
const normalized = new WeakMap<string[], Term[]>()
export function keywordScore(lower: string, keywords: string[]) {
  let terms = normalized.get(keywords)
  if (!terms || terms.length !== keywords.length) {
    terms = new Array<Term>(keywords.length)
    normalized.set(keywords, terms)
  }
  let score = 0
  for (let n = 0; n < keywords.length; n++) {
    const raw = keywords[n]
    let term = terms[n]
    if (!term || term.raw !== raw) {
      const trimmed = raw.trim()
      term = terms[n] = { raw, word: trimmed.toLowerCase(), length: trimmed.length }
    }
    if (term.length > score && matchesTerm(lower, term.word)) score = term.length
  }
  return score
}
