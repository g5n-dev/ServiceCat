import type { Sample } from '../evidence'
import type { IntentRule } from '../routing'
import { sequenceSeparator, validSequence } from '../routing'

export type Source = { kind: 'evidence'; run: string; revision: string } | { kind: 'turn'; sessionId: string }
export type Group = { source: Source; samples: Sample[]; agent?: string; title: string }
export type Candidate = { id: string; text: string; expected: string }

function split(label: string) {
  return label
    .normalize('NFKC')
    .split(/[,、→>|;]/)
    .map((v) => v.trim())
}
// Only a reviewed expectation can supply the target. A recognized route,
// generated reply or ASR guess is never a substitute for a human label.
export function candidates(samples: Sample[], rules: IntentRule[]) {
  const ids = new Set(rules.map((r) => r.type))
  ids.add('unknown')
  const names = new Map<string, string>()
  for (const rule of rules) names.set(rule.name, names.has(rule.name) ? '' : rule.type)
  return samples
    .flatMap(({ id, data }) => {
      const text = data.userText?.trim() || data.reference?.trim() || data.transcript?.trim()
      if (!text) return []
      const labels = split(data.expectedIntent ?? '')
      const mapped = labels.map((v) => (ids.has(v) ? v : names.get(v) || '')).join(sequenceSeparator)
      const expected = validSequence(mapped) ? mapped : ''
      const differed =
        !!data.expectedIntent &&
        !!data.intent &&
        split(data.intent).join(',').toLowerCase() !== labels.join(',').toLowerCase()
      const issue =
        differed ||
        data.taskSuccess === false ||
        data.success === false ||
        (data.expectedInterrupt !== undefined &&
          data.interrupted !== undefined &&
          data.expectedInterrupt !== data.interrupted)
      return [{ id, text, expected, issue, data }]
    })
    .sort((a, b) => Number(b.issue) - Number(a.issue))
}
