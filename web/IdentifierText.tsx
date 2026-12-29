import { usePreferences } from './Preferences'
import { fold, tokens, publicCode } from './dialogueCodes'
import './identifier-text.css'

// The visitor and agent workspaces receive no staff vocabulary or private
// intent data. Emphasize only identifiers already present in their text.
export function IdentifierText({ text }: { text: string }) {
  const { entityMarks } = usePreferences()
  if (!entityMarks) return text
  const parts = []
  let end = 0
  for (const hit of tokens(fold(text))) {
    if (!publicCode(hit[0])) continue
    parts.push(text.slice(end, hit.index))
    end = hit.index + hit[0].length
    parts.push(
      <mark className="portal-code" key={end}>
        {text.slice(hit.index, end)}
      </mark>,
    )
    if (parts.length === 96) break
  }
  return (
    <>
      {parts}
      {text.slice(end)}
    </>
  )
}
