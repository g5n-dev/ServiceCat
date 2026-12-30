// One attempt can span multiple synthesis requests. A completed request is
// not a playback receipt. Report the first actual start and one terminal phase.
export type PlaybackPhase = 'synthesizing' | 'playing' | 'paused' | 'ended' | 'interrupted' | 'failed'
export type PlaybackEvent = {
  sessionId: string
  messageId: string
  source: 'auto' | 'manual' | 'native'
  part?: 'lead'
  phase: PlaybackPhase
  manualPause: boolean
}

// Keep one already committed segment in memory. It has its own cancellation
// scope because the prefix may have finished by the time the bytes arrive.
export function prepareSpeech(load: (attemptId: string, signal: AbortSignal) => Promise<Blob>) {
  const attemptId = crypto.randomUUID()
  const controller = new AbortController()
  const cancel = () => controller.abort()
  const audio = load(attemptId, controller.signal)
  // A failure can arrive before playback reaches this item. Surface that
  // same failure on consumption without a second billable request.
  void audio.catch(() => {})
  return {
    attemptId,
    cancel,
    async take(signal: AbortSignal) {
      if (signal.aborted) cancel()
      signal.throwIfAborted()
      signal.addEventListener('abort', cancel, { once: true })
      try {
        const blob = await audio
        controller.signal.throwIfAborted()
        return blob
      } finally {
        signal.removeEventListener('abort', cancel)
      }
    },
  }
}

export class VoicePlayback {
  readonly controller = new AbortController()
  private held = false
  private manualPause = false
  private control?: (pause: boolean) => void
  private phase?: PlaybackPhase
  private timer?: number
  private done = false
  private onPlaying?: () => void

  constructor(
    private readonly notify: (phase: PlaybackPhase, manualPause: boolean, error?: string) => void,
    readonly leadId?: string,
  ) {}

  whenPlaying(start: () => void) {
    if (this.done) return
    if (this.phase === 'playing') start()
    else this.onPlaying = start
  }

  private get paused() {
    return this.held || this.manualPause
  }

  private progress() {
    clearTimeout(this.timer)
    if (this.done || this.manualPause) return
    this.timer = window.setTimeout(
      () => this.finish('failed', '语音播放超时，请重试'),
      this.phase === 'synthesizing' ? 30000 : 60000,
    )
  }

  private change(phase: PlaybackPhase) {
    if (this.done) return
    this.phase = phase
    this.progress()
    this.notify(phase, this.manualPause)
    if (phase === 'playing') {
      this.onPlaying?.()
      this.onPlaying = undefined
    }
  }

  finish(phase: 'ended' | 'interrupted' | 'failed', error?: string) {
    if (this.done) return
    this.done = true
    this.onPlaying = undefined
    clearTimeout(this.timer)
    if (phase !== 'ended') this.controller.abort()
    this.notify(phase, false, error)
  }

  // Detection and the pause button hold independent leases on playback.
  // Muting or a backchannel final can release only the detector's lease.
  hold(active: boolean, manual = false) {
    if (this.done || (manual ? this.manualPause : this.held) === active) return
    const wasPaused = this.paused
    if (manual) this.manualPause = active
    else this.held = active
    this.change(this.paused ? 'paused' : 'synthesizing')
    if (this.paused !== wasPaused) this.control?.(this.paused)
  }

  preparing() {
    this.change(this.paused ? 'paused' : 'synthesizing')
  }

  async play(data: string | Blob) {
    const { signal } = this.controller
    signal.throwIfAborted()
    if (data instanceof Blob && !data.size) throw Error('语音合成服务未返回音频，请重试')
    const url = typeof data === 'string' ? data : URL.createObjectURL(data)
    const audio = new Audio(url)
    let attempt = 0
    let position = 0
    try {
      await new Promise<void>((resolve, reject) => {
        const cancel = () => {
          audio.pause()
          resolve()
        }
        signal.addEventListener('abort', cancel, { once: true })
        audio.onended = () => {
          signal.removeEventListener('abort', cancel)
          resolve()
        }
        audio.onerror = () => reject(Error('浏览器无法播放返回的音频'))
        audio.ontimeupdate = () => {
          if (!this.paused && audio.currentTime > position) {
            position = audio.currentTime
            this.progress()
          }
        }
        this.control = (hold) => {
          // Pausing can reject an older play() after a successful resume.
          const ticket = ++attempt
          if (hold) return audio.pause()
          void audio.play().then(
            () => {
              if (ticket === attempt) this.change('playing')
            },
            (e) => {
              if (ticket === attempt)
                reject(
                  Error(
                    e?.name === 'NotAllowedError' ? '自动播放被阻止，请手动重试' : '浏览器无法播放返回的音频',
                  ),
                )
            },
          )
        }
        if (!this.paused) this.control(false)
      })
    } finally {
      ++attempt
      this.control = undefined
      audio.onended = audio.onerror = audio.ontimeupdate = null
      if (typeof data !== 'string') URL.revokeObjectURL(url)
    }
  }

  async read(text: string) {
    const { signal } = this.controller
    signal.throwIfAborted()
    if (!window.speechSynthesis) throw Error('浏览器不支持朗读，请在模型接入中配置语音合成服务')
    const message = new SpeechSynthesisUtterance(text)
    message.lang = 'zh-CN'
    let submitted = false
    let started = false
    try {
      await new Promise<void>((resolve, reject) => {
        const cancel = () => {
          if (submitted) {
            speechSynthesis.cancel()
            if (speechSynthesis.paused) speechSynthesis.resume()
          }
          resolve()
        }
        signal.addEventListener('abort', cancel, { once: true })
        message.onstart = () => {
          started = true
          if (!this.paused) this.change('playing')
        }
        message.onboundary = () => this.progress()
        message.onend = () => {
          signal.removeEventListener('abort', cancel)
          resolve()
        }
        message.onerror = () => reject(Error('语音播放失败，请检查系统中文语音包'))
        this.control = (hold) => {
          if (hold) {
            if (submitted) speechSynthesis.pause()
          } else if (submitted) {
            speechSynthesis.resume()
            if (started) this.change('playing')
          } else {
            submitted = true
            speechSynthesis.speak(message)
          }
        }
        if (!this.paused) this.control(false)
      })
    } finally {
      this.control = undefined
      message.onstart = message.onboundary = message.onend = message.onerror = null
    }
  }
}
