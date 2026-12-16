import { classifySpeech, speechKey, validateWords, type Interruption } from '../speech.ts'
import { examples, simulateSpeech, type Example } from './interruptionPreview.ts'

export type LabeledSample = Example & {
  expected: 'noise' | 'normal' | 'backchannel' | 'correct' | 'stop'
}

type Vocabulary = 'backchannels' | 'corrections' | 'stops'
type Candidate = {
  config: Interruption
  passed: number
  field: 'threshold' | 'attackMs' | Vocabulary
  phrase?: string
}
type Result = { total: number; passed: number; candidate?: Candidate }

const behavior = {
  noise: '未触发起话',
  normal: '暂停后打断',
  backchannel: '暂停后续播',
  correct: '暂停后打断',
  stop: '暂停后打断',
}

// Proposals can quote only a known conversation cue. In particular, the
// correction list has prefix semantics, so never mine a prefix from a sentence.
const cues = {
  backchannel: {
    field: 'backchannels',
    words:
      '明白啦|明白了|明白了啊|知道啦|知道了|收到啦|收到|了解啦|了解了|懂了|懂啦|嗯哼|对呀|好的呀|好嘞|好哒|谢谢啦|got it|okay|understood'.split(
        '|',
      ),
  },
  correct: {
    field: 'corrections',
    words:
      '纠正一下|更正一下|我说错了|我讲错了|说反了|我说反了|我的意思是|我指的是|我想更正|我要纠正|i meant|let me correct'.split(
        '|',
      ),
  },
  stop: {
    field: 'stops',
    words:
      '别念了|别再念了|不用说了|先别说了|暂停一下|请暂停|请停下|够了|先停下|别继续了|pause|hold on|enough'.split(
        '|',
      ),
  },
} as const

function validGate(cfg: Interruption) {
  return (
    Number.isFinite(cfg.threshold) &&
    cfg.threshold >= 0.003 &&
    cfg.threshold <= 0.2 &&
    Number.isInteger(cfg.attackMs) &&
    cfg.attackMs >= 20 &&
    cfg.attackMs <= 500 &&
    cfg.attackMs % 20 === 0
  )
}

function validConfig(cfg: Interruption) {
  return (
    cfg &&
    ['semantic', 'immediate', 'off'].includes(cfg.mode) &&
    validGate(cfg) &&
    Number.isInteger(cfg.endMs) &&
    cfg.endMs >= 200 &&
    cfg.endMs <= 2000 &&
    cfg.endMs % 20 === 0 &&
    Number.isFinite(cfg.sustainRatio) &&
    cfg.sustainRatio >= 0.5 &&
    cfg.sustainRatio <= 1 &&
    typeof cfg.adaptive === 'boolean' &&
    [cfg.backchannels, cfg.corrections, cfg.stops].every(
      (list) =>
        Array.isArray(list) &&
        list.length <= 128 &&
        list.every((word) => typeof word === 'string' && word.length <= 60),
    ) &&
    !validateWords(cfg)
  )
}

function validSample(s: LabeledSample) {
  return (
    s &&
    typeof s.text === 'string' &&
    s.text.length <= 200 &&
    typeof s.expected === 'string' &&
    Object.hasOwn(behavior, s.expected) &&
    (s.expected === 'noise' || !!speechKey(s.text)) &&
    Number.isFinite(s.volume) &&
    s.volume >= 0.003 &&
    s.volume <= 0.25 &&
    Number.isInteger(s.duration) &&
    s.duration >= 20 &&
    s.duration <= 2400 &&
    s.duration % 20 === 0
  )
}

function passes(cfg: Interruption, sample: LabeledSample, enabled: boolean) {
  const trial = simulateSpeech(cfg, sample, enabled)
  return trial.kind === sample.expected && trial.behavior === behavior[sample.expected]
}

export function tuneInterruption(cfg: Interruption, added: LabeledSample[], enabled: boolean): Result {
  const samples: LabeledSample[] = [...examples, ...added.slice(0, 16)]
  const result: Result = { total: samples.length, passed: 0 }
  if (!validConfig(cfg)) return result
  const valid = samples.map(validSample)
  const before = samples.map((s, i) => valid[i] && passes(cfg, s, enabled))
  result.passed = before.filter(Boolean).length
  if (
    !valid.every(Boolean) ||
    enabled !== true ||
    cfg.mode !== 'semantic' ||
    !added.length ||
    added.length > 16 ||
    result.passed === result.total
  )
    return result

  const labels = new Map<string, LabeledSample['expected']>()
  for (const sample of samples) {
    const key = speechKey(sample.text)
    const known = classifySpeech(sample.text, cfg)
    if (
      sample.expected === 'noise' &&
      key &&
      [...cfg.stops, ...cfg.corrections].some((w) => key.includes(speechKey(w)))
    )
      return result
    if ((known === 'stop' || known === 'correct') && sample.expected !== known) return result
    if (labels.has(key) && labels.get(key) !== sample.expected) return result
    labels.set(key, sample.expected)
  }

  function consider(config: Interruption, field: Candidate['field'], phrase?: string) {
    if (!validGate(config) || result.candidate?.passed === result.total) return
    let passed = 0,
      improved = false
    for (const [i, sample] of samples.entries()) {
      const ok = passes(config, sample, true)
      if (before[i] && !ok) return
      if (ok) {
        passed++
        if (!before[i] && i >= examples.length) improved = true
      }
    }
    if (improved && passed > (result.candidate?.passed ?? result.passed)) {
      if (phrase && validateWords(config)) return
      result.candidate = { config: structuredClone(config), field, passed, ...(phrase && { phrase }) }
    }
  }

  // A narrow word addition wins ties over changing the gate for every caller.
  const tried = new Set<string>()
  for (const { text, expected } of added) {
    if (expected === 'noise' || expected === 'normal') continue
    const { field, words } = cues[expected]
    if (cfg[field].length >= 128) continue
    const phrase = text
      .trim()
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[。.!]$/, '')
    if (!words.includes(phrase) || tried.has(phrase) || classifySpeech(phrase, cfg) !== 'normal') continue
    tried.add(phrase)
    const key = speechKey(phrase)
    if (cfg.stops.some((w) => key.includes(speechKey(w)) || speechKey(w).startsWith(key))) continue
    if (
      field === 'corrections' &&
      (cfg.corrections.some((w) => speechKey(w).startsWith(key)) ||
        [...labels].some(([k, l]) => k.startsWith(key) && l !== 'correct'))
    )
      continue
    consider({ ...cfg, [field]: [...cfg[field], phrase] }, field, phrase)
  }
  // A gate change alone cannot fix a word classification error.
  const canImproveGate = added.some(
    (s, i) =>
      !before[i + examples.length] && (s.expected === 'noise' || classifySpeech(s.text, cfg) === s.expected),
  )
  if (!canImproveGate || result.candidate?.passed === result.total) return result
  // At most three slider steps either way. Test each change independently.
  for (const delta of [1, -1, 2, -2, 3, -3]) {
    consider({ ...cfg, attackMs: cfg.attackMs + delta * 20 }, 'attackMs')
    consider({ ...cfg, threshold: Number((cfg.threshold + delta * 0.001).toFixed(6)) }, 'threshold')
  }
  return result
}
