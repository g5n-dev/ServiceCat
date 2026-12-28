import type { Interruption } from '../speech.ts'
import { keywordScore } from '../intentTerms.ts'
import { feeClarificationCue, parseFeeChange } from './feeFollowUp.ts'
import { feeSignals } from './feeDecision.ts'
import { consultationKind } from './orderConsultation.ts'
import { orderCondition } from './orderCondition.ts'
import { orderReference, unboundOtherOrder } from './orderReference.ts'
import { knowledgeTopic, isPolicyQuestion } from './knowledgeQuery.ts'
import { ordinalWithdrawal } from './ordinalWithdrawal.ts'
import { declinesOrderReply, parseSpeech } from './refusal.ts'
import { resumeKind } from './turnResume.ts'

type Scores = { terms: string[]; score: number }[]
const hasDigit = (word: string) => /[0-9]/.test(word.toLowerCase())

// With an arbitrary prefix, only scores can be shared. A literal
// containing no digits must match entirely in the unchanged prefix. Its
// preceding context is identical, and the English right boundary in
// matchesTerm treats all ASCII digits alike. Recheck the raw words before
// reuse, even after an in-place edit in a knowledge callback.
function scorer(text: string, shared?: Scores) {
  let lower: string | undefined
  const slots = shared ?? []
  return (index: number, terms: string[]) => {
    const entry = slots[index]
    if (entry && entry.terms.length === terms.length) {
      let n = 0
      while (n < terms.length && entry.terms[n] === terms[n]) n++
      if (n === terms.length) return entry.score
    }
    const score = keywordScore((lower ??= text.toLowerCase()), terms)
    if (
      Number.isInteger(index) &&
      index >= 0 &&
      index < 64 &&
      terms.length <= 32 &&
      (!shared || !terms.some(hasDigit))
    )
      slots[index] = { terms: terms.slice(), score }
    return score
  }
}

// The text facts and scoring function belong to one input within this batch.
// Always re-evaluate enabled rules, speech settings and contextual entities.
function inspect(text: string, scores?: Scores) {
  const reference = orderReference(text)
  const topic = knowledgeTopic(text)
  return {
    text,
    reference,
    another: unboundOtherOrder(text, reference.ids),
    condition: orderCondition(text),
    withdrawal: ordinalWithdrawal(text),
    declining: declinesOrderReply(text),
    resume: resumeKind(text),
    topic,
    score: scorer(text, scores),
    consultation: consultationKind(text),
    feeCue: feeClarificationCue(text),
    feeSignals: feeSignals(text),
    informational: isPolicyQuestion(text, topic),
  } as const
}

export type ReplayText = ReturnType<typeof inspect>

// For a bare native number or an exact Chinese lookup phrase, changing
// the eight trailing digits cannot affect any intent cue. Derive those
// cues from the regular parser, not from a second list of defaults.
// Labels, prices, conditions, references to other orders and split digits
// outside this closed grammar always go through the full inspection.
const directLookup =
  /^(?:(?:(?:请(?:帮我)?|帮我)?查(?:询|看|一下)?(?:订单|物流|快递)|订单号?|单号) ?)?[sSＳｓ][cCＣｃ]$/
function lookupTemplate(facts: ReplayText) {
  const { text, score: _, reference, topic, ...fixed } = facts
  const { slotOnly, ambiguous, ids } = reference
  const suffix = text.slice(-8)
  if (ambiguous || ids.length !== 1 || ids[0] !== 'SC' + suffix || !topic.endsWith(suffix)) return
  const normalized = topic.slice(0, -8)
  return (text: string, scores: Scores): ReplayText => {
    const digits = text.slice(-8)
    return {
      ...fixed,
      text,
      reference: { ids: ['SC' + digits], ambiguous, slotOnly },
      topic: normalized + digits,
      score: scorer(text, scores),
    }
  }
}

type Family = { scores: Scores; lookup?: ReturnType<typeof lookupTemplate> }

// A comparison or evaluation batch can share common phrases even when
// every example has a different history. No global customer text cache.
// Prefixes index slots already owned by one of the 128 retained texts.
// When full, another number may use existing slots but its text, entities
// and other facts are transient. Never cache the plan or the current rule.
export function replayTextReader(shareNumericSuffixes = false) {
  const prefixes = new Map<string, Family>()
  const entries = new Map<string, ReplayText>()
  const read = (text: string) => {
    if (text.length > 512) return
    const hit = entries.get(text)
    if (hit) return hit
    let family: Family | undefined
    let buildLookup = false
    if (shareNumericSuffixes && /[0-9]{8}$/.test(text)) {
      const prefix = text.slice(0, -8)
      family = prefixes.get(prefix)
      if (!family && entries.size < 128) {
        family = { scores: [] }
        prefixes.set(prefix, family)
        buildLookup = directLookup.test(prefix)
      }
    }
    if (!family && entries.size >= 128) return
    const facts = family?.lookup ? family.lookup(text, family.scores) : inspect(text, family?.scores)
    if (buildLookup && family) family.lookup = lookupTemplate(facts)
    if (entries.size < 128) entries.set(text, facts)
    return facts
  }
  read.parseFor = replaySpeechReader(entries, prefixes)
  // Only the words in this utterance are reusable. Match the named old
  // qualifier against each conversation separately, even after a hit.
  let changes: Map<string, ReturnType<typeof parseFeeChange>> | undefined
  read.feeChange = (text: string) => {
    if (!entries.has(text)) return parseFeeChange(text)
    changes ??= new Map()
    if (!changes.has(text)) {
      const parsed = parseFeeChange(text)
      if (parsed && 'old' in parsed && parsed.replacement) Object.freeze(parsed.replacement)
      changes.set(text, parsed && Object.freeze(parsed))
    }
    return changes.get(text)
  }
  return read
}

const hasNumber = (word: string) => /[0-9]/.test(word.normalize('NFKC'))

function equalWords(a: string[], b: string[]) {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

type Vocabulary = Pick<Interruption, 'stops' | 'corrections' | 'backchannels'>
function sameWords(a: Vocabulary, b: Vocabulary) {
  return (
    equalWords(a.stops, b.stops) &&
    equalWords(a.corrections, b.corrections) &&
    equalWords(a.backchannels, b.backchannels)
  )
}

// Only a normal result without parts skipped the rule-dependent
// correction and alias checks entirely. All other inputs are parsed
// afresh. Use exact phrase snapshots because callers edit lists in place.
function replaySpeechReader(entries: ReadonlyMap<string, ReplayText>, prefixes: ReadonlyMap<string, Family>) {
  let saved: Vocabulary | undefined
  const plain = new Set<string>()
  // Direct lookups differ only in their eight ASCII digits. Without a
  // digit in the normalized vocabulary, a stop/backchannel cannot match
  // one sibling, and a correction prefix cannot enter those digits.
  // Never remember the transient suffix or share any alias decision.
  let families: Set<Family> | undefined
  let digits: boolean | undefined
  const normal = Object.freeze({ act: 'normal' as const })
  const read: typeof parseSpeech = (text, speech, rules) => {
    if (plain.has(text)) return normal
    let family: Family | undefined
    if (prefixes.size && /[0-9]{8}$/.test(text)) {
      const match = prefixes.get(text.slice(0, -8))
      if (match?.lookup && saved && sameWords(saved, speech)) {
        digits ??=
          saved.stops.some(hasNumber) ||
          saved.corrections.some(hasNumber) ||
          saved.backchannels.some(hasNumber)
        if (!digits) family = match
      }
      if (family && families?.has(family)) {
        if (entries.has(text)) plain.add(text)
        return normal
      }
    }
    const result = parseSpeech(text, speech, rules)
    // Only the same admitted texts can acquire this bit. Overflows, even
    // temporary facts for a known numeric suffix, remain transient.
    if (result.act === 'normal' && !result.parts && !result.processing && !result.aliases) {
      if (entries.has(text)) plain.add(text)
      if (family) (families ??= new Set()).add(family)
    }
    return result
  }
  // Call only at a synchronous replay boundary and after a knowledge
  // callback. Never keep the mutable profile itself as the snapshot.
  return (speech: Interruption) => {
    if (!saved || !sameWords(saved, speech)) {
      const { stops, corrections, backchannels } = speech
      plain.clear()
      families?.clear()
      digits = undefined
      saved = {
        stops: stops.slice(),
        corrections: corrections.slice(),
        backchannels: backchannels.slice(),
      }
    }
    return read
  }
}
