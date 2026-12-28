import type { ReactNode } from 'react'

// Literal, non-overlapping matches only. Keep the original indices even
// when case folding would change the length of a preceding character.
export function MatchText({ text, term }: { text: string; term: string }) {
  if (!term || term.length > text.length) return text
  const literal = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const parts: ReactNode[] = []
  let end = 0
  for (const match of text.matchAll(new RegExp(literal, 'giu'))) {
    const start = match.index
    parts.push(
      text.slice(end, start),
      <mark key={start} className="search-mark">
        {match[0]}
      </mark>,
    )
    end = start + match[0].length
    // One-character searches in a long message should not create a DOM node
    // per character. The full text remains selectable after the last mark.
    if (parts.length >= 32) break
  }
  if (!end) return text
  parts.push(text.slice(end))
  return <>{parts}</>
}
