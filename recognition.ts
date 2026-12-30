export type RecognitionDecision = 'accepted' | 'equivalent' | 'low' | 'conflict'
export type RecognitionEvidence = {
  confidence?: number
  minSegmentConfidence?: number
  incompleteAlternatives?: boolean
  alternatives?: { text: string; confidence?: number }[]
}
export type Transcription = { text: string; recognition?: RecognitionEvidence }
export const minimumRecognitionConfidence = 0.7

function confidence(value: unknown) {
  return typeof value === 'number' && value >= 0 && value <= 1 ? value : undefined
}

// Accept only native utterance scores. Token log probabilities, word scores
// and percentages do not share this scale. Never cut off a candidate mid-ID.
export function normalizeRecognition(text: string, raw: unknown): RecognitionEvidence | undefined {
  if (!raw || typeof raw !== 'object') return
  const score = confidence('confidence' in raw ? raw.confidence : undefined)
  const evidence: RecognitionEvidence = score === undefined ? {} : { confidence: score }
  const segment = confidence('minSegmentConfidence' in raw ? raw.minSegmentConfidence : undefined)
  if (segment !== undefined) evidence.minSegmentConfidence = segment
  if ('incompleteAlternatives' in raw && raw.incompleteAlternatives === true)
    evidence.incompleteAlternatives = true
  if ('alternatives' in raw && Array.isArray(raw.alternatives)) {
    const key = (value: string) => value.normalize('NFKC').trim().replace(/\s+/gu, ' ')
    const seen = new Set([key(text)])
    if (raw.alternatives.length > 32) evidence.incompleteAlternatives = true
    for (const item of raw.alternatives.slice(0, 32)) {
      const value = typeof item === 'string' ? item : (item?.text ?? item?.transcript)
      if (typeof value !== 'string' || !value.trim()) continue
      if (value.length > 500) {
        evidence.incompleteAlternatives = true
        continue
      }
      const id = key(value)
      if (seen.has(id)) continue
      if (seen.size > 3) {
        evidence.incompleteAlternatives = true
        break
      }
      seen.add(id)
      const candidate = confidence(item?.confidence)
      const alternatives = (evidence.alternatives ??= [])
      alternatives.push({ text: value.trim(), ...(candidate !== undefined && { confidence: candidate }) })
    }
  }
  return score !== undefined ||
    segment !== undefined ||
    evidence.incompleteAlternatives ||
    evidence.alternatives
    ? evidence
    : undefined
}

export function uncertainRecognition(
  evidence?: RecognitionEvidence,
  threshold = minimumRecognitionConfidence,
): boolean {
  return (
    !!evidence?.alternatives?.length ||
    !!evidence?.incompleteAlternatives ||
    (evidence?.minSegmentConfidence !== undefined && evidence.minSegmentConfidence < threshold) ||
    (evidence?.confidence !== undefined && evidence.confidence < threshold)
  )
}
