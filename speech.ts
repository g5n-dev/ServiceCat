// Microphone RMS readings are in [0, 1]. Require sustained energy above a rolling
// noise floor and a quiet tail before submitting a complete speech segment.
export class SpeechGate {
  private floor = 0.003
  private onset?: number
  private speaking = false
  private lastLoud = 0
  private opened?: number

  constructor(private config: InterruptionProfile = defaultInterruption) {}

  // A change in call phase must not reset the microphone, the learned noise
  // floor or the current speaker's segment. Re-test an incomplete onset.
  configure(next: InterruptionProfile) {
    const before = this.threshold
    const previous = this.config
    this.config = next
    if (
      !this.speaking &&
      (before !== this.threshold ||
        previous.attackMs !== next.attackMs ||
        previous.threshold !== next.threshold ||
        previous.adaptive !== next.adaptive)
    )
      this.onset = undefined
  }

  get threshold() {
    return this.config.adaptive
      ? Math.max(
          this.config.threshold,
          Math.min(this.floor * (this.config.noiseMultiplier ?? 2.8), this.config.noiseCeiling ?? 0.09),
        )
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

export interface InterruptionProfile {
  threshold: number
  attackMs: number
  endMs: number
  adaptive: boolean
  noiseMultiplier?: number
  noiseCeiling?: number
  sustainRatio: number
  mode: 'immediate' | 'semantic' | 'off'
  backchannels: string[]
  corrections: string[]
  stops: string[]
}
export const phoneStageLabels = { inbound: '电话呼入', opening: '呼出开场', outbound: '呼出通话' } as const
export type PhoneStage = keyof typeof phoneStageLabels
export interface Interruption extends InterruptionProfile {
  phone?: Partial<Record<PhoneStage, InterruptionProfile>>
}
type PhoneContext = { direction: 'inbound' | 'outbound'; phase: string; confirmedAt?: number }

export function phoneStage(call?: PhoneContext): PhoneStage | undefined {
  if (!call) return undefined
  if (call.direction === 'inbound') return 'inbound'
  return call.phase === 'connected' || call.confirmedAt !== undefined ? 'outbound' : 'opening'
}

// Return the stored instance: a live audio connection can compare references
// and avoid pushing unchanged configuration on every conversation event.
export function interruptionFor(config: Interruption, call?: PhoneContext): Interruption {
  const stage = phoneStage(call)
  return (stage && config.phone?.[stage]) || config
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

// Only a final customer utterance may end a simulated call. This decision
// precedes any configured backchannel, stop word or deferred playback queue.
export function phoneExit(call: PhoneContext | undefined, text: string) {
  if (call?.direction !== 'outbound' || !['confirming', 'connected'].includes(call.phase)) return
  const trim = (value: string) => speechKey(value).replace(/^(?:谢谢|麻烦|请|你们?|我|也|就|了|都){1,6}/, '')
  const key = trim(text)
  // "现在不方便，以后别打了" includes both a temporary and a lasting request.
  // Match whole clauses only. A bare "别打了" ends just this call.
  const optOut = (value: string) =>
    /^(?:(?:(?:以后|再也|永远)(?:都)?(?:不要|别|不许|不用|不需要)再?|(?:不要|别|不许|不用|不需要)再)(?:给我|跟我|向我)?(?:打(?:电话|过来)?|来电|致电|联系我?|拨打)(?:给我|我的电话|电话)?|退订)(?:了|谢谢|好吗|行吗)*$|^(?:please)?(?:donot|don't)call(?:me)?(?:again)?$|^(?:unsubscribe|stopcalling(?:me)?)$/.test(
      value,
    )
  if (optOut(key) || text.split(/[，。！、,!.；;]+/).some((clause) => optOut(trim(clause))))
    return 'opted_out'
  if (/^(?:不要|别|不用)(?:给我)?(?:打(?:电话)?|来电)(?:了|谢谢)*$/.test(key)) return 'declined'
  if (
    /^(?:现在|暂时|今天|这会儿)?(?:不方便|没空|稍后再打|下次吧|挂了|挂断|不想聊|先不聊|有事|忙着呢)(?:了|谢谢|再见|稍后再打|晚点再打)?$|^(?:notnow|callmelater)$/.test(
      key,
    )
  )
    return 'declined'
  if (
    call.phase === 'confirming' &&
    /^(?:不用了?|不需要|不可以|不行|不愿意|不了|算了|拒绝|再见|no|nothanks)(?:谢谢)?$/.test(key)
  )
    return 'declined'
}
export function phoneConfirmation(text: string) {
  const key = speechKey(text)
  return /^(?:现在|我现在)?(?:方便|可以|好的?|行|没问题|请讲|你说|您说|请说|继续|yes|ok|okay|goahead)(?:的|请讲|请说|你说|您说|继续)?$/.test(
    key,
  )
}

// Normalize configured phrases once, never cache customer utterances.
// The editor and tuning candidates may mutate a list in place, including
// replacing a word without changing its length or the profile identity.
const lexicons = new WeakMap<string[], { source: string[]; keys: string[]; exact: Set<string> }>()
function lexicon(words: string[]) {
  const cached = lexicons.get(words)
  if (cached && cached.source.length === words.length) {
    let i = 0
    while (i < words.length && cached.source[i] === words[i]) i++
    if (i === words.length) return cached
  }
  const keys = words.map(speechKey)
  const next = { source: words.slice(), keys, exact: new Set(keys) }
  lexicons.set(words, next)
  return next
}

function classifyKey(value: string, cfg: Interruption) {
  if (!value) return 'normal'
  if (lexicon(cfg.stops).exact.has(value)) return 'stop'
  if (lexicon(cfg.corrections).keys.some((word) => value.startsWith(word))) return 'correct'
  if (lexicon(cfg.backchannels).exact.has(value)) return 'backchannel'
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
  if (
    partial &&
    kind === 'normal' &&
    key &&
    lexicon(cfg.backchannels).keys.some((word) => word.startsWith(key))
  )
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
