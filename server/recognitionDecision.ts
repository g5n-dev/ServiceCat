import type { SpeechAssessment } from '../conversation.ts'
import type { Clarification } from '../clarification.ts'
import { normalizeRecognition, type RecognitionEvidence } from '../recognition.ts'
import type { Plan } from './intentPlan.ts'

// Only collapse alternatives for a single equivalent, explicit read. Keep
// denials, free text, missing slots, flow overrides and all writes conservative.
function readKey(plans: Plan[]) {
  if (plans.length !== 1) return
  const { intent, calls, handoff, model, reply } = plans[0]
  if (
    !['order.query', 'logistics.query'].includes(intent.type) ||
    intent.risk !== 'low' ||
    !intent.entities.orderId ||
    intent.disambiguation ||
    intent.status !== 'matched' ||
    handoff !== undefined ||
    model !== undefined ||
    reply ||
    !calls.length ||
    !calls.every((c) => !c.approval && ['order.query', 'logistics.query'].includes(c.id))
  )
    return
  return JSON.stringify([
    intent.type,
    intent.ruleId,
    intent.entities,
    intent.resumesId,
    calls.map((c) => c.id),
  ])
}

// No transport, tools or store. The caller injects its side-effect-free
// planner, with no knowledge search. Do not persist secondary transcripts.
export function assessSpeech(
  text: string,
  raw: RecognitionEvidence | undefined,
  { minConfidence: threshold, mergeReads }: Clarification,
  previewRead: (candidate: string) => Plan[],
): SpeechAssessment | undefined {
  const evidence = raw && normalizeRecognition(text, raw)
  if (!evidence) return
  const { confidence, minSegmentConfidence, incompleteAlternatives, alternatives = [] } = evidence
  const info = {
    confidence,
    threshold,
    alternatives: alternatives.length,
    ...(minSegmentConfidence !== undefined && { minSegmentConfidence }),
    ...(incompleteAlternatives && { incompleteAlternatives }),
  }
  if (
    (confidence !== undefined && confidence < threshold) ||
    (minSegmentConfidence !== undefined && minSegmentConfidence < threshold)
  )
    return { ...info, decision: 'low' }
  if (incompleteAlternatives) return { ...info, decision: 'conflict' }
  if (!alternatives.length) return { ...info, decision: 'accepted' }
  if (!mergeReads) return { ...info, decision: 'conflict' }
  const primary = readKey(previewRead(text))
  const same = primary && alternatives.every((a) => readKey(previewRead(a.text)) === primary)
  return { ...info, decision: same ? 'equivalent' : 'conflict' }
}
