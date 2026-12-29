import { randomUUID } from 'node:crypto'
import { generationFields, type Generate } from '../models.ts'
import type { Session } from '../shared.ts'
import type { VoiceDecision } from '../sim.ts'
import { transcriptKey } from '../speech.ts'
import type { VoiceEstimate, VoiceMethod } from '../workspaceContracts.ts'
import type { createApp } from './app.ts'
import { voiceIntentPreview } from './intentPreview.ts'
import { voiceLabels } from './intentProbe.ts'
import type { PreviewPlan } from '../conversation.ts'
import { previewHistory } from './previewHistory.ts'
import { effectivePolicy } from './intent.ts'
import { pcmWave } from './pcm.ts'
import { realtimeTurn, type RealtimeProvider } from './realtime.ts'
import { realtimeInput } from './realtimeInput.ts'
import { createReplyGuard, detectInjection } from './turnSafety.ts'
import { activeVoiceModel } from './voicePolicy.ts'

type Workspace = Pick<Awaited<ReturnType<typeof createApp>>, 'guestVoice' | 'store'>
const previewTypes = new Map(Object.entries(voiceLabels).map(([key, label]) => [label, key]))
type Options = Workspace & {
  session: Session
  customerId: string
  method: Exclude<VoiceMethod, 'cascade'>
  provider: RealtimeProvider
  early: boolean
  check: () => boolean
  send: (type: string, text: string, speechId: string, extra?: object) => void
  fail: (message?: string) => void
}

// The local Rust segmenter returns cumulative WAVs. Verify the prefix before
// streaming the suffix so no frame is uploaded twice, including on correction.
const header = pcmWave(0)
function nextAudio(wav: Buffer, prefix: Buffer) {
  if (
    wav.length <= 44 ||
    wav.length > 44 + 60 * 32000 ||
    (wav.length - 44) % 640 ||
    !wav.subarray(0, 4).equals(header.subarray(0, 4)) ||
    wav.readUInt32LE(4) !== wav.length - 8 ||
    !wav.subarray(8, 40).equals(header.subarray(8, 40)) ||
    wav.readUInt32LE(40) !== wav.length - 44 ||
    !wav.subarray(44, 44 + prefix.length).equals(prefix)
  )
    throw Error('Invalid speech segment')
  return wav.subarray(44 + prefix.length)
}

export function guestRealtime(options: Options) {
  const { session, store, guestVoice, customerId, method, provider, early, check, send, fail } = options
  const { state } = store
  let current: ReturnType<typeof open> | undefined
  // Never let the next onset erase an already submitted input. Wait in
  // capture order and omit speculative prefixes while the upstream is busy.
  type Waiting = { speechId: string; wav?: Buffer; endpoint?: number }
  const waiting: Waiting[] = []
  let retained = 0
  function advance(speechId: string) {
    if (current?.speechId !== speechId) return
    current = undefined
    const next = waiting.shift()
    if (!next || !check()) return
    current = open(next.speechId)
    if (next.wav) {
      retained -= next.wav.length
      try {
        current.accept(next.wav, true, next.endpoint)
      } catch {
        fail('语音片段无效，请重新连接。')
      }
    }
  }

  function open(speechId: string) {
    const receipt = guestVoice.receipt(session.id, customerId, speechId)
    const agent = session.agentId
    const previousInput = session.messages.findLast((m) => m.role === 'user')
    const controller = new AbortController()
    const { signal } = controller
    const capture = realtimeInput(3000)
    let prefix: Buffer = Buffer.alloc(0)
    let endpoint: number | undefined
    let model = ''
    let estimate: VoiceEstimate | undefined
    let prepared: ReturnType<typeof guestVoice.guideVoice>
    let attempts = 0
    let lastKey = ''
    const valid = () =>
      !signal.aborted &&
      check() &&
      session.agentId === agent &&
      session.messages.findLast((m) => m.role === 'user') === previousInput
    const metered: Generate = async (input) => {
      const binding = state.models.find((m) => m.active && m.id === input.modelId && m.kind === 'chat')
      if (!binding || !valid() || endpoint !== undefined) throw Error('Expired intent preview')
      const start = performance.now()
      const result = await guestVoice.generate(input)
      if (!signal.aborted)
        store.appendEvent('model.completed', session.id, {
          source: 'intent.preview',
          scene: 'other',
          speechId,
          modelId: binding.id,
          model: binding.model,
          ...generationFields(binding.provider, result),
          durationMs: Math.round(performance.now() - start),
        })
      return result
    }
    // Keep public categories, field names and version numbers. No partial text or provisional
    // value goes to the staff journal, and the observer cannot enqueue work.
    let signature = ''
    let revision = 0
    function observe(hint?: VoiceEstimate, slots?: Record<string, number>, plan?: PreviewPlan) {
      const key = hint ? JSON.stringify([hint, slots, plan]) : ''
      if (key === signature || revision >= 25) return
      // End observation explicitly at the cap. A recorder limit is
      // not evidence that the user withdrew a request.
      const limited = revision === 24 && !!hint
      if (limited) hint = undefined
      const labels = hint?.labels
      try {
        store.appendEvent('voice.intent', session.id, {
          speechId,
          turnId: receipt.id,
          revision: revision + 1,
          ...(limited && { limited: true }),
          type: labels?.map((label) => previewTypes.get(label) ?? label).join(' / ') ?? '',
          ...(hint && { labels, source: hint.source }),
          ...(hint && slots && { slots }),
          ...(hint && plan && { plan }),
          ...(hint?.missing && {
            missing: hint.missing.map((s) => (s === '订单号' ? 'orderId' : 'address')),
          }),
        })
        signature = hint ? key : ''
        revision++
      } catch {
        // Optional telemetry cannot turn a valid voice input into a failure.
      }
    }
    const preview = voiceIntentPreview({
      state,
      session,
      generate: early && process.env.SERVICECAT_VOICE_INTENT_MODEL ? metered : undefined,
      onEstimate(text, hint, versions, plan) {
        if (!valid()) return
        send('partial', text, speechId, { estimate: hint })
        observe(hint, versions, plan)
      },
    })
    function partial(text: string) {
      if (!valid()) return
      preview.partial(text)
      if (!early || endpoint !== undefined) return
      const key = transcriptKey(text)
      if (key === lastKey) return
      lastKey = key
      prepared = undefined
      if (!/\d{3}/.test(text) || attempts >= 16) return
      attempts++
      // The estimate (including a model suggestion) never supplies tool arguments.
      prepared = guestVoice.guideVoice(session, text, true)
      store.appendEvent('voice.prefetch', session.id, {
        speechId,
        turnId: receipt.id,
        attempt: attempts,
        outcome: prepared?.takeRead ? 'prepared' : 'miss',
      })
    }
    function nativeAllowed(text: string) {
      // Only allow vetted conversational phrases. Pending slots, an approval,
      // an agent flow or any business intent must stay in the workspace.
      return (
        method === 'native' &&
        !estimate &&
        valid() &&
        guestVoice.guideVoice(session, text)?.steps.includes('guidance') === true
      )
    }
    function gate(text: string) {
      if (!valid() || endpoint === undefined) throw Error('Expired voice turn')
      estimate = preview.final(text)
      return nativeAllowed(text)
    }
    const reply = realtimeTurn(
      capture,
      signal,
      provider,
      [],
      false,
      (name) => {
        model = name
      },
      false,
      gate,
      undefined,
      { early, partial },
    )
    async function deliver() {
      const result = await reply
      if (signal.aborted) return
      if (endpoint === undefined || !valid()) throw Error('Expired voice turn')
      const text = result.transcript
      const native =
        'audio' in result &&
        nativeAllowed(text) &&
        result.text.length <= 512 &&
        !detectInjection(result.text) &&
        createReplyGuard({ evidence: () => [] }).verify(result.text) === 'ok'
          ? result
          : undefined
      const durationMs = Math.round(performance.now() - endpoint)
      const voiceRouting: VoiceDecision = {
        mode: 'realtime',
        primary: 'realtime',
        provider,
        input: 'realtime',
        output: native ? 'native' : 'workspace',
        engine: native ? 'realtime' : 'cascade',
        trigger: native ? 'realtime' : 'transcript',
        playback: native ? 'audio' : activeVoiceModel(state, 'tts') ? 'tts' : 'none',
        reason: native || method === 'hybrid' ? 'configured' : 'intent',
        durationMs,
        historyMessages: 0,
        candidates: [
          {
            engine: 'realtime',
            provider,
            model,
            requested: true,
            durationMs,
            status: native ? 'selected' : 'transcribed',
          },
        ],
      }
      store.appendEvents(session.id, [
        {
          type: 'asr.completed',
          data: { turnId: receipt.id, speechId, realtime: true, model, latencyMs: durationMs },
        },
        { type: 'voice.arbitrated', data: { turnId: receipt.id, speechId, method, routing: voiceRouting } },
      ])
      if (!valid()) throw Error('Expired voice turn')
      const confirm = () => send('final', text, speechId, { routed: voiceRouting.output, estimate })
      const read = prepared?.takeRead?.(text)
      if (!native) {
        const response = guestVoice.send(
          session.id,
          text,
          [],
          receipt,
          voiceRouting,
          undefined,
          undefined,
          customerId,
          read,
        )
        // send() commits the receipt synchronously, before tools or model
        // completion. Never acknowledge a rejected or rolled-back input.
        if (!session.messages.some((m) => m.id === receipt.id)) {
          await response
          throw Error('Missing voice receipt')
        }
        confirm()
        if (state.interruption.mode !== 'off' && effectivePolicy(state, agent, session.brief).allowInterrupt)
          advance(speechId)
        await response
        return
      }
      const messageId = randomUUID()
      store.commitSession(
        session,
        () => {
          const createdAt = Date.now()
          session.updatedAt = createdAt
          session.latencyMs = durationMs
          const previews = previewHistory(state.events, session.id, receipt.id)
          session.messages.push(
            {
              ...receipt,
              turnId: receipt.id,
              role: 'user',
              createdAt,
              text,
              caseInfo: { voiceRouting, latency: durationMs, ...(previews && { previews }) },
            },
            {
              id: messageId,
              turnId: receipt.id,
              role: 'assistant',
              createdAt,
              text: native.text,
              nativeVoice: true,
              model: provider + ' Realtime',
            },
          )
          store.emit('message.received', session.id, { messageId: receipt.id, turnId: receipt.id })
          store.emit('response.generated', session.id, { messageId, turnId: receipt.id, durationMs })
        },
        receipt.id,
      )
      confirm()
      if (check())
        send('audio', '', speechId, {
          messageId,
          audio: 'data:audio/wav;base64,' + native.audio.toString('base64'),
        })
    }
    void deliver()
      .then(() => advance(speechId))
      .catch(() => {
        if (!signal.aborted && (!current || current.speechId === speechId))
          fail('实时语音处理未完成，请检查会话记录后重新连接。')
      })
      .finally(() => {
        preview.close()
        if (signature && !session.messages.some((m) => m.id === receipt.id)) observe()
      })
    return {
      speechId,
      accept(wav: Buffer, final: boolean, received = performance.now()) {
        if (!valid() || endpoint !== undefined) throw Error('Stale segment')
        if (!final && !early) return
        const pcm = nextAudio(wav, prefix)
        prefix = final ? Buffer.alloc(0) : wav.subarray(44)
        if (final) {
          endpoint = received
          preview.endpoint()
        }
        for (let i = 0; i < pcm.length; i += 640) capture.push(pcm.subarray(i, i + 640))
        if (final) capture.finish()
      },
      cancel() {
        controller.abort()
        preview.close()
        capture.close()
      },
    }
  }

  return {
    begin(speechId: string) {
      if (!current) current = open(speechId)
      else if (waiting.length < 8) waiting.push({ speechId })
      else fail('语音识别积压，请稍后重新开启麦克风。')
    },
    accept(speechId: string, wav: Buffer, final: boolean) {
      try {
        if (current?.speechId === speechId) return current.accept(wav, final)
        const last = waiting.at(-1)
        if (!last || last.speechId !== speechId || last.wav) return fail('语音话段不一致，请重新连接。')
        if (!final) return
        retained += wav.length
        if (retained > 2 * 1024 * 1024) return fail('语音识别积压，请稍后重新开启麦克风。')
        last.wav = wav
        last.endpoint = performance.now()
      } catch {
        fail('语音片段无效，请重新连接。')
      }
    },
    close() {
      waiting.length = 0
      retained = 0
      current?.cancel()
      current = undefined
    },
  }
}
