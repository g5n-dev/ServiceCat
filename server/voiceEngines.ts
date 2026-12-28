import { voiceReceipts, type VoiceReceipt } from './voiceReceipt.ts'
import { simUplinks, type Uplink } from './simUplink.ts'
import { voicePipeline, type VoicePipeline } from './voicePipeline.ts'
import type { CallContext, VoiceEvent } from './voiceContext.ts'
import { realtimeTurn } from './realtime.ts'
import { arbitrate } from './simArbitration.ts'
import { voiceRecognition } from './voiceRecognition.ts'

type EngineInput = Buffer<ArrayBuffer> | (Uplink & { pipeline: VoicePipeline })

// Both buffered and streaming transports use the same processors. Opening
// the provider at speech onset must not create a second pipeline at VAD end.
export function voiceEngines(
  options: CallContext & { pcm24: boolean; event: VoiceEvent },
  connection: AbortSignal | undefined,
) {
  const { d, store, session, runtime, pcm24, event } = options
  const { primary } = options.plan
  const receipt = voiceReceipts(connection ?? new AbortController().signal)
  const asr = voiceRecognition(options, event)
  const processors = { guide: runtime.guideVoice }
  const uplinks = connection && simUplinks(d, session, connection, runtime.historyFilter)
  const incremental = () => pcm24 && process.env.SERVICECAT_REALTIME_INCREMENTAL !== '0'
  // A phrase spoken to the seat stays transcript-only if automation
  // resumes during capture, queuing or slow recognition.
  function operator(turn: AbortSignal) {
    if (session.status === 'human') return voicePipeline(d, store.state, session, turn, processors)
  }
  function open(turn: AbortSignal, early: boolean) {
    if (!uplinks || !incremental() || primary !== 'realtime' || session.status !== 'active') return
    const pipeline = voicePipeline(d, store.state, session, turn, processors)
    return { ...uplinks(turn, early, pipeline.gate, receipt()), pipeline }
  }
  function run(
    wav: EngineInput,
    speechId: string,
    endpoint: number,
    signal: AbortSignal,
    preview?: VoicePipeline,
    record?: VoiceReceipt,
  ) {
    return arbitrate({
      ...processors,
      endpoint,
      pipeline: Buffer.isBuffer(wav) ? preview : wav.pipeline,
      device: d,
      state: store.state,
      session,
      signal,
      // An incremental uplink has already submitted its filtered history.
      historyFilter: Buffer.isBuffer(wav) ? runtime.historyFilter : false,
      realtime: (requestSignal, context, submitted, gate) =>
        !Buffer.isBuffer(wav)
          ? wav.reply(submitted)
          : realtimeTurn(
              wav,
              requestSignal,
              d.provider,
              context,
              pcm24,
              submitted,
              incremental(),
              gate,
              primary === 'realtime' ? record : undefined,
            ),
      recognize: async (selected) => {
        if (!Buffer.isBuffer(wav)) throw Error('Capture no longer current')
        try {
          return await asr.read(wav, speechId, endpoint, signal, selected, record)
        } finally {
          record?.finish('')
        }
      },
    })
  }
  return { open, operator, run, receipt, preview: asr.preview, previewFrames: asr.previewFrames }
}
