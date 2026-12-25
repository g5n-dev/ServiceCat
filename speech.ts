// Microphone RMS readings are in [0, 1]. Require sustained energy above a rolling
// noise floor and a quiet tail before submitting a complete speech segment.
export class SpeechGate {
  private floor = 0.003
  private onset?: number
  private speaking = false
  private lastLoud = 0
  private opened?: number

  constructor(private readonly config: Interruption = defaultInterruption) {}

  get threshold() {
    return this.config.adaptive
      ? Math.max(this.config.threshold, Math.min(this.floor * 2.8, 0.09))
      : this.config.threshold
  }

  // The sample timestamp is the end of a 20 ms frame, including the first voiced frame.
  get activeThreshold() {
    return this.threshold * (this.speaking ? this.config.sustainRatio : 1)
  }

  sample(rms: number, now: number) {
    this.opened ??= now
    if (rms > this.activeThreshold) {
      this.onset ??= now - 20
      this.lastLoud = now
      if (!this.speaking && now - this.onset >= this.config.attackMs) {
        this.speaking = true
        return 'start'
      }
    } else if (!this.speaking) {
      this.onset = undefined
      this.floor = this.floor * 0.96 + rms * 0.04
    }
    if (this.speaking && (now - this.lastLoud >= this.config.endMs || now - this.onset! >= 20000)) {
      this.speaking = false
      this.onset = undefined
      this.opened = now
      return 'submit'
    }
    if (!this.speaking && this.onset === undefined && now - this.opened > 3000) {
      this.opened = now
      return 'discard'
    }
  }
}

export function rms(samples: Float32Array) {
  let power = 0
  for (const value of samples) power += value * value
  return samples.length ? Math.sqrt(power / samples.length) : 0
}

export interface Interruption {
  threshold: number
  attackMs: number
  endMs: number
  adaptive: boolean
  sustainRatio: number
  mode: 'immediate' | 'semantic' | 'off'
  backchannels: string[]
  corrections: string[]
  stops: string[]
}
export const defaultInterruption: Interruption = {
  threshold: 0.012,
  attackMs: 60,
  endMs: 480,
  adaptive: true,
  sustainRatio: 1,
  mode: 'semantic',
  backchannels: [
    '嗯',
    '嗯嗯',
    '哦',
    '好',
    '好的',
    '对',
    '对的',
    '是的',
    '行',
    '明白了',
    '知道了',
    '谢谢',
    '收到',
    'OK',
    'yes',
    'uh huh',
  ],
  corrections: ['不对', '说错了', '不是这个订单', '我指的是', '改查', '换一个订单', '我的意思是'],
  stops: [
    '停止',
    '停一下',
    '别说了',
    '不要继续',
    '急停',
    '紧急停止',
    '停止执行',
    '撤回',
    '取消任务',
    '取消操作',
    '算了',
    'stop',
  ],
}
// ASR can append sentence punctuation when committing an utterance.
// Keep identifiers and all punctuation inside the sentence byte-for-byte.
export function transcriptKey(text: string) {
  const value = text.trim()
  let end = value.length
  while (end && '。！？，,.!?'.includes(value[end - 1])) end--
  return end === value.length ? value : value.slice(0, end).trimEnd()
}

export const speechKey = (s: string) =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s,.，。!！?？、…]+/g, '')
// Precompute only the built-in spellings. Read the live profile on every
// match so replacements and in-place edits need no invalidation or user cache.
const builtInKeys = new Map(
  [...defaultInterruption.stops, ...defaultInterruption.corrections, ...defaultInterruption.backchannels].map(
    (word) => [word, speechKey(word)],
  ),
)
// Basic Han characters and lowercase ASCII letters/digits are already speech keys.
const needsNormalization = /[^a-z0-9\u4e00-\u9fff]/
const ruleKey = (word: string) =>
  builtInKeys.get(word) ?? (needsNormalization.test(word) ? speechKey(word) : word)

function classifyKey(value: string, cfg: Interruption) {
  if (!value) return 'normal'
  if (cfg.stops.some((word) => value === ruleKey(word))) return 'stop'
  if (cfg.corrections.some((word) => value.startsWith(ruleKey(word)))) return 'correct'
  if (cfg.backchannels.some((word) => value === ruleKey(word))) return 'backchannel'
  return 'normal'
}
export function classifySpeech(text: string, cfg: Interruption = defaultInterruption) {
  return classifyKey(speechKey(text), cfg)
}

// Partial acknowledgements must not cancel speech while ASR is still completing the phrase.
export type SpeechKind = ReturnType<typeof classifySpeech> | 'pending'
export function speechEvidence(text: string, cfg: Interruption, partial = false): SpeechKind {
  const key = speechKey(text)
  const kind = classifyKey(key, cfg)
  if (partial && kind === 'normal' && key && cfg.backchannels.some((word) => ruleKey(word).startsWith(key)))
    return 'pending'
  return kind
}

// "semantic" is the existing wire value for acoustic onset followed by a
// semantic decision. Keep the lifecycle common to preview and real playback.
export function interruptionAction(
  mode: Interruption['mode'],
  signal: 'onset' | 'empty' | SpeechKind,
  final = false,
) {
  if (mode === 'off') return 'continue'
  if (mode === 'immediate') return signal === 'empty' ? 'continue' : 'interrupt'
  if (signal === 'empty') return 'resume'
  if (signal === 'onset' || signal === 'pending') return 'hold'
  if (signal === 'backchannel') return final ? 'resume' : 'hold'
  return 'interrupt'
}

export function interruptionAllowed(policy: { allowInterrupt: boolean; agentId?: string }, agentId?: string) {
  return policy.allowInterrupt || (!!policy.agentId && !!agentId && policy.agentId !== agentId)
}

export function validateWords(cfg: Interruption) {
  const seen = new Set<string>()
  for (const list of [cfg.stops, cfg.corrections, cfg.backchannels]) {
    if (list.length > 128) return '每组最多填写 128 个词组。'
    for (const text of list) {
      if (text.length > 60) return '单个词组不能超过 60 个字符。'
      const key = speechKey(text)
      if (!key) return '词组不能只包含标点。'
      if (seen.has(key)) return '词组「' + text + '」重复或归属冲突。'
      seen.add(key)
    }
  }
  const conflict = cfg.backchannels.find((word) => classifySpeech(word, cfg) !== 'backchannel')
  if (conflict) return '附和词「' + conflict + '」会被修正前缀覆盖，请调整。'
}
