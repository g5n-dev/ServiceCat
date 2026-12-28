import { z } from 'zod'
import { enginePreset, simGreetings } from '../sim.ts'
import { maxPhrases } from './voiceWindow.ts'
import { briefSchema } from './brief.ts'

// Dispatch on the discriminator before validating the payload. In particular
// a frequent consumed ACK must not run through every other control schema.
const number = z.string().regex(/^\+[1-9]\d{6,14}$/)
const engine = z.enum(['cascade', 'realtime', 'parallel'])
const arbitrationMs = z.number().int().min(0).max(2000)
// The device wire format is stable. Normalize only at the configuration
// boundary and check authorization against the exact resulting preset.
const primary = z.enum(['cascade', 'realtime'])
const routeFields = {
  engine: engine.optional(),
  primary: primary.optional(),
  greetingCandidate: z.boolean().optional(),
}
type RouteFields = {
  engine?: z.infer<typeof engine>
  primary?: z.infer<typeof primary>
  greetingCandidate?: boolean
}
function routeValid(v: RouteFields) {
  if (v.engine !== undefined) return v.primary === undefined && v.greetingCandidate === undefined
  if (v.primary === undefined) return v.greetingCandidate === undefined
  return v.primary === 'cascade' || !v.greetingCandidate
}
function normalize<T extends RouteFields>({ engine, primary, greetingCandidate, ...other }: T) {
  return { ...other, engine: engine ?? enginePreset(primary ?? 'cascade', greetingCandidate ?? false) }
}
export const configure = z
  .strictObject({
    action: z.literal('configure'),
    ...routeFields,
    arbitrationMs,
    preferDeviceTts: z.boolean().optional(),
  })
  .refine((v) => routeValid(v) && !!(v.engine || v.primary))
  .transform(normalize)
const bindings = z
  .array(
    z
      .strictObject({
        tenant: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
        id: z.string().regex(/^[a-z0-9-]{1,40}$/),
        agentId: z.string().min(1).max(128),
        token: z.string().regex(/^[a-zA-Z0-9_-]{32,128}$/),
        autoAnswer: z.boolean().default(false),
        handoff: z.boolean().default(false),
        preferDeviceTts: z.boolean().default(false),
        arbitrationMs: arbitrationMs.default(350),
        hybridBudgetMs: z.int().min(0).max(1500).optional(),
        initialBytes: z.int().min(2048).max(8192).optional(),
        computeWindows: z
          .array(z.int().min(4).max(48))
          .min(1)
          .max(maxPhrases)
          .refine((sizes) => sizes.every((size, i) => i === 0 || size >= sizes[i - 1]))
          .optional(),
        historyLimit: z.int().min(0).max(6).optional(),
        greetings: z.array(z.enum(simGreetings)).max(simGreetings.length).optional(),
        ...routeFields,
        // Permission to pass final realtime input to the workspace is deployment-only.
        realtimeRouting: z.enum(['direct', 'intent', 'guided']).default('direct'),
        allowedEngines: z.array(engine).min(1).max(3).optional(),
        observerProvider: z.enum(['openai', 'dashscope']).optional(),
        provider: z.enum(['openai', 'dashscope']).default('openai'),
        allowDial: z.array(number).max(100).default([]),
      })
      .refine(routeValid)
      .transform(normalize),
  )
  .max(64)
export const command = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('dial'), number, brief: briefSchema.optional() }),
  z.strictObject({ action: z.literal('answer'), callId: z.uuid(), brief: briefSchema.optional() }),
  z.strictObject({ action: z.literal('hangup'), callId: z.uuid() }),
  z.strictObject({
    action: z.literal('speak'),
    callId: z.uuid(),
    text: z.string().trim().min(1).max(4000),
  }),
])
export const report = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('capabilities'), pause: z.boolean(), tts: z.boolean().optional() }),
  z.strictObject({ type: z.literal('ring') }),
  z.strictObject({ type: z.enum(['connected', 'ended']), callId: z.uuid() }),
  z.strictObject({
    type: z.literal('consumed'),
    callId: z.uuid(),
    clipId: z.uuid(),
    bytes: z.int().min(0).max(8388608),
  }),
  z.strictObject({ type: z.literal('uplink'), callId: z.uuid(), frames: z.int().min(4).max(16) }),
  z.strictObject({ type: z.literal('gap'), callId: z.uuid(), dropped: z.int().positive().max(90000) }),
  z.strictObject({
    type: z.literal('barge'),
    callId: z.uuid(),
    clipId: z.uuid(),
    stopMs: z.number().min(0).max(120000).optional(),
  }),
  z.strictObject({ type: z.literal('played'), callId: z.uuid(), clipId: z.uuid() }),
])

export function loadBindings(tenant: string) {
  try {
    const rows = bindings.parse(JSON.parse(process.env.SERVICECAT_SIM_DEVICES || '[]'))
    if (
      new Set(rows.map((x) => x.tenant + '/' + x.id)).size !== rows.length ||
      new Set(rows.map((x) => x.token)).size !== rows.length ||
      rows.some(
        ({ engine, allowedEngines }) =>
          allowedEngines &&
          (!allowedEngines.includes(engine) || new Set(allowedEngines).size !== allowedEngines.length),
      )
    )
      throw new Error()
    return rows.filter((x) => x.tenant === tenant)
  } catch {
    // Never log a JSON parse error that could contain credentials or phone numbers.
    throw new Error('SERVICECAT_SIM_DEVICES 配置无效或设备、令牌重复')
  }
}

export type Action = z.infer<typeof command>
export type Binding = z.infer<typeof bindings>[number]
