import { signalAction } from './voiceSignals.ts'
import { voiceObserver } from './voiceObserver.ts'
import { voiceScheduler } from './voiceScheduler.ts'
import { randomUUID } from 'node:crypto'
import { simCapture } from './simCapture.ts'
import type { simPlayback } from './simPlayback.ts'
import type { simDialogue, CallContext } from './simDialogue.ts'
import type { VoiceEvent } from './voiceContext.ts'
import type { Observation } from './store.ts'
import type { Interruption } from '../speech.ts'

type Input = Pick<CallContext, 'plan' | 'session'> & {
  signal: AbortSignal
  settings(): Interruption
  mode(): Interruption['mode']
  recognize: ReturnType<typeof simDialogue>
  playback: Pick<ReturnType<typeof simPlayback>, 'busy' | 'hold' | 'resume'>
  interrupt(stopMs?: number, onset?: Observation): void
  failure(stage: 'capture' | 'realtime' | 'asr', id?: string): void
  event: VoiceEvent
  captured(count: number): void
  canPause: boolean
}

// Per-call ownership of capture and admission. Playback, provider sockets,
// history, ACKs and durable writes each have a separate owner.
export function simInput({
  plan,
  session,
  signal,
  settings,
  mode,
  recognize,
  playback,
  interrupt,
  failure,
  event,
  captured,
  canPause,
}: Input) {
  const { primary, observer: observe } = plan
  let observer: ReturnType<typeof voiceObserver> | undefined
  const capture = simCapture(settings())
  let recognition = new AbortController()
  let started: string | undefined
  let uplink: ReturnType<typeof recognize.open>
  let preview: ReturnType<typeof recognize.preview>
  let operator: ReturnType<typeof recognize.operator>
  let previewAt = 0
  function resetUplink() {
    observer?.cancel()
    observer = undefined
    recognition.abort()
    recognition = new AbortController()
    previewAt = 0
    operator = undefined
    preview?.close()
    preview = undefined
    uplink?.cancel()
    uplink = undefined
  }
  type Job = {
    id: string
    endpoint: number
    source: 'realtime' | 'asr'
    controller: AbortController
    input: Parameters<typeof recognize>[0]
    pipeline: Parameters<typeof recognize>[4]
    candidate: typeof preview
    receipt: ReturnType<typeof recognize.receipt>
  }
  const turns = voiceScheduler<Job>({
    run(job) {
      const { input, id, endpoint, controller, pipeline, receipt } = job
      // A buffered utterance may have moved to a human seat while queued.
      if (Buffer.isBuffer(input) && session.status === 'human') job.source = 'asr'
      return recognize(input, id, endpoint, controller.signal, pipeline, receipt)
    },
    interrupted: ({ id, receipt, source }, running) => {
      if (!running) receipt.finish('')
      recognize.interrupted(id, receipt, source === 'realtime')
    },
    release: ({ candidate }) => candidate?.close(),
    failed: ({ id, source }) => failure(source, id),
  })
  function frame(data: Buffer) {
    const now = performance.now()
    let step: ReturnType<typeof capture.accept>
    try {
      step = capture.accept(data, now)
    } catch {
      return failure('capture', started)
    }
    captured(capture.count())
    if (!step) {
      if (previewAt && capture.count() === previewAt && started)
        preview = recognize.preview(capture.snapshot, started, recognition.signal)
      return
    }
    if (step === 'start') {
      started = randomUUID()
      const policy = mode()
      const action = signalAction(policy, 'onset')
      const onset = {
        type: 'audio.speech.started',
        data: { turnId: started, speechId: started, engine: 'sim', source: 'vad', kind: 'onset', action },
      }
      if (action === 'interrupt') interrupt(undefined, onset)
      else {
        if (action === 'hold' && canPause) playback.hold(started)
        event(onset.type, onset.data)
      }
      operator = recognize.operator(recognition.signal)
      observer?.cancel()
      observer = undefined
      if (observe && session.status === 'active' && turns.ready()) {
        const turnId = started
        observer = voiceObserver(observe, AbortSignal.any([signal, recognition.signal]), (summary) => {
          if (!signal.aborted) event('voice.observed', { turnId, speechId: turnId, ...summary })
        })
        capture.observe(observer.push)
      }
      if (turns.ready() && !operator) {
        uplink = recognize.open(recognition.signal, policy !== 'semantic' || !playback.busy())
        if (uplink) capture.forward(uplink.push)
        else if (recognize.previewFrames) previewAt = capture.count() + recognize.previewFrames
      }
      return
    }
    if (!started) return
    const candidate = preview
    const pipeline = operator ?? candidate?.pipeline
    operator = undefined
    candidate?.finish()
    preview = undefined
    previewAt = 0
    const id = started
    const input = step === 'streamed' ? uplink : step
    uplink = undefined
    if (!input) return failure('capture', id)
    if (!Buffer.isBuffer(input)) {
      input.pipeline.endpoint(now)
      input.finish()
    }
    started = undefined
    const receipt = Buffer.isBuffer(input) ? recognize.receipt() : input.receipt
    if (observer) {
      observer.finish()
      void receipt.result.then(observer.compare)
    }
    const controller = recognition
    recognition = new AbortController()
    const source = primary === 'realtime' && !pipeline ? 'realtime' : 'asr'
    if (!turns.submit({ input, id, source, endpoint: now, controller, pipeline, candidate, receipt })) {
      controller.abort()
      candidate?.close()
      return failure(source, id)
    }
  }
  function reset(gap = false) {
    if (started) playback.resume(started)
    started = undefined
    resetUplink()
    capture.reset(settings(), gap)
  }
  function preempt(onset: boolean) {
    if (!onset && session.status !== 'active') {
      recognize.receipt.revoke()
      observer?.cancel()
      // A buffered capture can still be transcribed for the seat. An
      // already-forwarded prefix must never become a new partial command.
      if (uplink) reset(true)
      else {
        preview?.close()
        preview = undefined
        previewAt = 0
      }
    }
    turns.interrupt()
    if (started && !onset && session.status === 'human') operator ??= recognize.operator(recognition.signal)
    if (started && canPause && mode() === 'semantic') playback.hold(started)
  }
  return {
    frame,
    reset,
    preempt,
    live: capture.live,
    close() {
      resetUplink()
      turns.close()
    },
  }
}
