type Part = { before: string; after: string }
const maxCells = 96_000
const maxEdits = 32
let segmenter: Intl.Segmenter | undefined

// Diff displayed text only. Keep combining marks, skin tones and ZWJ sequences
// together, including at the edges of the unchanged prefix and suffix.
function graphemes(text: string) {
  // Ordinary CJK and ASCII prompts can reach 50,000 characters per side.
  // These ranges contain only standalone graphemes (no CR/LF pairs).
  if (/^[\x20-\x7e\n\u3400-\u9fff]*$/.test(text)) return text.split('')
  segmenter ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  return Array.from(segmenter.segment(text), (part) => part.segment)
}

export function changedText(before: string, after: string): Part[] {
  if (before === after || !before || !after || before.length + after.length > 100_000 || !Intl.Segmenter)
    return [{ before, after }]
  const a = graphemes(before)
  const b = graphemes(after)
  let start = 0,
    endA = a.length,
    endB = b.length
  while (start < endA && a[start] === b[start]) start++
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--
    endB--
  }
  const parts: Part[] = []
  const append = (fromA: number, toA: number, fromB: number, toB: number) => {
    if (fromA !== toA || fromB !== toB)
      parts.push({ before: a.slice(fromA, toA).join(''), after: b.slice(fromB, toB).join('') })
  }
  append(0, start, 0, start)
  // Bound both the LCS table and the number of DOM marks. Large rewrites
  // keep the common edges and show one changed block in the middle.
  const rows = endA - start + 1,
    cols = endB - start + 1
  if (rows > 1 && cols > 1 && rows * cols <= maxCells) {
    const lengths = new Uint16Array(rows * cols)
    for (let i = rows - 2; i >= 0; i--) {
      for (let j = cols - 2; j >= 0; j--) {
        const at = i * cols + j
        lengths[at] =
          a[start + i] === b[start + j]
            ? lengths[at + cols + 1] + 1
            : Math.max(lengths[at + cols], lengths[at + 1])
      }
    }
    let i = start,
      j = start,
      edits = 0
    while (i < endA || j < endB) {
      const x = i,
        y = j
      while (i < endA && j < endB && a[i] !== b[j]) {
        const at = (i - start) * cols + j - start
        if (lengths[at + cols] >= lengths[at + 1]) i++
        else j++
      }
      if (i === endA || j === endB || ++edits === maxEdits) {
        append(x, endA, y, endB)
        break
      }
      append(x, i, y, j)
      const same = i
      while (i < endA && j < endB && a[i] === b[j]) {
        i++
        j++
      }
      append(same, i, j - (i - same), j)
    }
  } else append(start, endA, start, endB)
  append(endA, a.length, endB, b.length)
  return parts
}
