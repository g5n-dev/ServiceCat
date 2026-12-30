import { z } from 'zod'
import type { ModelConfig } from './models.ts'
import type { EventRecord } from './execution.ts'

export const ambienceScenes = {
  cafe: '咖啡厅',
  street: '街道',
  shop: '店内收银',
  office: '客服坐席',
  station: '地铁站厅',
  car: '行驶车内',
  home: '居家厨房',
  market: '街边摊市',
} as const
export type AmbienceScene = keyof typeof ambienceScenes

const rating = z.number().int().min(1).max(5)
const text = (limit: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(limit)
    .regex(/^[^\u0000-\u001f\u007f]+$/u)
export const ttsIssues = ['机械感', '情绪不符', '停顿异常', '语速异常', '发音错误', '杂音'] as const
// A reviewer's selection at labeling time, never an inference about the file.
// Project only the four public fields, even when the caller has a full model config.
const publicName = (limit: number) =>
  text(limit).refine((name) => !/\w+:\/\/|^bearer\s|^sk-[a-z0-9_-]{16,}$/i.test(name))
const presetSchema = z.strictObject({
  modelId: z.uuid(),
  provider: z.enum(['openai', 'minimax']),
  model: publicName(200),
  voice: publicName(128),
})
export type TtsPreset = z.infer<typeof presetSchema>

export function ttsPresets(models: readonly ModelConfig[]): TtsPreset[] {
  return models.flatMap(({ kind, active, id, provider, model, voice }) => {
    if (kind !== 'tts' || !active || !voice) return []
    const result = presetSchema.safeParse({ modelId: id, provider, model, voice })
    return result.success ? [result.data] : []
  })
}

export function presetKey({ modelId, provider, model, voice }: TtsPreset) {
  return JSON.stringify([modelId, provider, model, voice])
}

// A trace can span multiple turns. Only an explicit completion for this
// input supplies a historical preset. Chunked playback can repeat a receipt.
export function turnTtsPresets(
  sessionId: string,
  inputId: string,
  events: readonly Pick<EventRecord, 'sessionId' | 'type' | 'data'>[],
): TtsPreset[] {
  if (!sessionId || !inputId) return []
  const presets = new Map<string, TtsPreset>()
  for (const event of events) {
    if (
      event.type !== 'tts.completed' ||
      event.data.manual === true ||
      event.sessionId !== sessionId ||
      event.data.turnId !== inputId
    )
      continue
    const { modelId, provider, model, voice } = event.data
    const preset = presetSchema.safeParse({ modelId, provider, model, voice })
    if (!preset.success) continue
    presets.set(presetKey(preset.data), preset.data)
    if (presets.size === 3) break
  }
  return [...presets.values()]
}

// Persist only the text, clip reference and human judgment. The audio itself
// stays with the reviewer. Gain is relative to the background file, not SNR.
export const ttsLabelSchema = z
  .strictObject({
    clipId: text(120).refine((id) => !id.startsWith('sha256:') || /^sha256:[a-f0-9]{64}$/.test(id)),
    transcript: z.string().trim().min(1).max(12000),
    voice: text(128),
    preset: presetSchema.optional(),
    naturalness: rating,
    emotion: rating,
    pauses: rating,
    pace: rating,
    pronunciation: rating,
    issues: z
      .array(z.string().refine((v) => ttsIssues.some((i) => i === v)))
      .max(ttsIssues.length)
      .refine((a) => new Set(a).size === a.length),
    mix: z
      .strictObject({
        scene: z.enum(Object.keys(ambienceScenes) as AmbienceScene[]),
        gainDb: z.number().int().min(-36).max(0),
      })
      .optional(),
  })
  .refine((label) => !label.preset || label.preset.voice === label.voice, { path: ['preset', 'voice'] })
export type TtsLabel = z.infer<typeof ttsLabelSchema>
