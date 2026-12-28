// Render the first literal match as text, including punctuation and user input.
export function MatchText({ text, term }: { text: string; term: string }) {
  if (!term) return text
  const at = text.toLowerCase().indexOf(term.toLowerCase())
  if (at === -1) return text
  return (
    <>
      {text.slice(0, at)}
      <mark className="search-mark">{text.slice(at, at + term.length)}</mark>
      {text.slice(at + term.length)}
    </>
  )
}
