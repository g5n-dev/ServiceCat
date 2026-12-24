import { normalizeRecognition, type Transcription } from '../recognition.ts'

type Segment = ArrayLike<{ transcript: string; confidence?: number }>

// Some Web Speech engines use zero to mean unavailable. Never assign a
// segment's score to the concatenation, even when only one score is present.
function score(value?: number) {
  return value !== undefined && value > 0 && value <= 1 ? value : undefined
}

export function browserTranscript(segments: readonly Segment[]): Transcription {
  const raw = segments.map((part) => part[0].transcript).join('')
  const text = raw.trim()
  if (!text) return { text }
  const single = segments.length === 1
  const alternatives: { text: string; confidence?: number }[] = []
  let lowest: number | undefined
  let incompleteAlternatives = false
  let offset = 0
  for (const part of segments) {
    const primary = score(part[0].confidence)
    if (primary !== undefined) lowest = Math.min(lowest ?? 1, primary)
    const end = offset + part[0].transcript.length
    // Replace one segment at a time. Never form a Cartesian product or
    // forward a fragment in isolation as a different customer request.
    for (let i = 1; i < part.length; i++) {
      if (alternatives.length >= 32) {
        incompleteAlternatives = true
        break
      }
      const alternative = part[i]
      const candidate = (raw.slice(0, offset) + alternative.transcript + raw.slice(end)).trim()
      if (!candidate) {
        incompleteAlternatives = true
        continue
      }
      alternatives.push({ text: candidate, ...(single && { confidence: score(alternative.confidence) }) })
    }
    offset = end
  }
  const recognition = normalizeRecognition(text, {
    ...(single ? { confidence: lowest } : { minSegmentConfidence: lowest }),
    alternatives,
    incompleteAlternatives,
  })
  return recognition ? { text, recognition } : { text }
}

export function browserUpdates(results: ArrayLike<Segment & { isFinal: boolean }>, start: number) {
  // An unchanged interim prefix belongs to the updated draft. Previous
  // final segments have already been sent and must not be replayed.
  while (start > 0 && !results[start - 1].isFinal) start--
  const draft: Segment[] = []
  const confirmed: Segment[] = []
  for (let i = start; i < results.length; i++) {
    const part = results[i]
    if (part.isFinal) confirmed.push(part)
    else draft.push(part)
  }
  return { complete: browserTranscript(confirmed), preview: browserTranscript(draft) }
}
