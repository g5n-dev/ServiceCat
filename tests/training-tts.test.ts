import { test } from 'node:test'
import assert from 'node:assert/strict'
import { environment } from './httpFixture.ts'
import { ttsLabelSchema, ambienceScenes, type TtsLabel } from '../trainingTts.ts'
import { trainingInputSchema, type TrainingRecord } from '../training.ts'

const example: TtsLabel = {
  clipId: 'clip-1',
  transcript: '您好，很高兴为您服务。',
  voice: '测试音色',
  naturalness: 4,
  emotion: 4,
  pauses: 3,
  pace: 5,
  pronunciation: 4,
  issues: ['停顿异常'],
}
const input = {
  prompt: '你好',
  label: { kind: 'sft', response: example.transcript },
  note: '内审意见',
  tts: example,
}
test('听评严格校验评分、环境、指纹和缺陷，不接受音频、未知维度与非整数增益', () => {
  for (const scene of Object.keys(ambienceScenes))
    for (const gainDb of [-36, 0])
      assert.equal(ttsLabelSchema.safeParse({ ...example, mix: { scene, gainDb } }).success, true)
  for (const patch of [
    { voice: '' },
    { clipId: 'sha256:1' },
    { transcript: ' ' },
    { url: 'file:///x' },
    { data: 'audio' },
    { issues: ['杂音', '杂音'] },
    { issues: ['none'] },
    { pace: 5.2 },
    { emotion: 0 },
    { pauses: 6 },
    { naturalness: null },
    { pronunciation: '5' },
    { mix: { scene: 'other', gainDb: -3 } },
    { mix: { scene: 'cafe', gainDb: 1 } },
    { mix: { scene: 'street', gainDb: -37 } },
    { mix: { scene: 'shop', gainDb: -0.1 } },
  ]) {
    assert.equal(trainingInputSchema.safeParse({ ...input, tts: { ...example, ...patch } }).success, false)
  }
})
test('同一录音在不同环境可独立保存，重试不增加记录。独立听评导出不带提示词、原文备注或模型凭据', async (t) => {
  const { admin } = await environment(t)
  const save = async (tts: TtsLabel) =>
    admin.call('/training', { input: { ...input, tts }, previous: null }) as Promise<TrainingRecord>
  const dry = await save(example)
  const noisy = { ...example, mix: { scene: 'shop' as const, gainDb: -12 }, naturalness: 3 }
  const wet = await save(noisy)
  const second = await save({ ...noisy, mix: { ...noisy.mix, gainDb: -6 } })
  assert.equal(new Set([dry.id, wet.id, second.id]).size, 3)
  assert.equal((await save(noisy)).revision, 1)
  await admin.call(
    '/training',
    { input: { ...input, tts: { ...noisy, naturalness: 5 } }, previous: null },
    409,
  )
  const records = [dry, wet].map(({ id, revision }) => ({ id, revision }))
  const result = await admin.call('/training/export', { records, format: 'tts' })
  assert.deepEqual(
    result.jsonl
      .trim()
      .split('\n')
      .map((v: string) => JSON.parse(v)),
    [{ tts: example }, { tts: noisy }],
  )
})

test('旧客户端携带原记录引用修改试听条件时拒绝覆盖，同一条件的修订和重试仍然幂等', async (t) => {
  const { admin } = await environment(t)
  const original: TrainingRecord = await admin.call('/training', { input, previous: null })
  const previous = { id: original.id, revision: original.revision }
  for (const tts of [
    undefined,
    { ...example, clipId: 'clip-2' },
    { ...example, voice: '另一音色' },
    { ...example, mix: { scene: 'shop', gainDb: -12 } },
  ]) {
    const failure = await admin.call('/training', { input: { ...input, tts }, previous }, 409)
    assert.match(failure.error, /另存/)
  }
  assert.deepEqual(await admin.call('/training/' + original.id), original)
  const update = { input: { ...input, tts: { ...example, naturalness: 5 } }, previous }
  const revised = await admin.call('/training', update)
  assert.equal(revised.id, original.id)
  assert.equal(revised.revision, 2)
  assert.deepEqual(await admin.call('/training', update), revised)
})

test('所选音色与模型快照一致，禁止附带请求地址、密钥或非语音提供商', () => {
  const preset = {
    modelId: '45133ed4-b308-4db1-ba3e-64c29cab2a03',
    provider: 'minimax',
    model: 'speech-02-turbo',
    voice: example.voice,
  }
  assert.equal(ttsLabelSchema.safeParse({ ...example, preset }).success, true)
  for (const patch of [
    { voice: '另一音色' },
    { modelId: '' },
    { provider: 'anthropic' },
    { baseUrl: 'https://example.com' },
    { apiKey: 'secret' },
    { model: 'https://example.com' },
    { model: 'sk-' + 'a'.repeat(24) },
  ])
    assert.equal(ttsLabelSchema.safeParse({ ...example, preset: { ...preset, ...patch } }).success, false)
})

test('同音色不同模型、手工录入和混音分别建档，修改配置不回写历史，导出只含公开快照', async (t) => {
  const { admin } = await environment(t)
  const create = async (name: string) =>
    admin.call(
      '/models',
      {
        kind: 'tts',
        provider: 'openai',
        model: 'fixture',
        voice: example.voice,
        baseUrl: 'http://127.0.0.1:1/v1',
        apiKey: 'private',
        active: true,
        name,
      },
      201,
    )
  const first = await create('原音色')
  const preset = { modelId: first.id, provider: 'openai' as const, model: first.model, voice: first.voice }
  const save = (tts: TtsLabel) =>
    admin.call('/training', { input: { ...input, tts }, previous: null }) as Promise<TrainingRecord>
  const old = await save({ ...example, preset })
  const previous = { id: old.id, revision: old.revision }
  await admin.call('/models/' + first.id, { model: 'fixture-v2' }, 200, 'PUT')
  const changed = { ...example, preset: { ...preset, model: 'fixture-v2' } }
  await admin.call('/training', { input: { ...input, tts: changed }, previous }, 409)
  const updated = await save(changed)
  const second = await create('另一配置')
  const other = await save({ ...example, preset: { ...preset, modelId: second.id } })
  const manual = await save(example)
  const wet = await save({ ...example, preset, mix: { scene: 'street', gainDb: -16 } })
  assert.equal(new Set([old.id, updated.id, other.id, manual.id, wet.id]).size, 5)
  assert.deepEqual(await admin.call('/training/' + old.id), old)
  const result = await admin.call('/training/export', { format: 'tts', records: [previous] })
  assert.deepEqual(JSON.parse(result.jsonl), { tts: { ...example, preset } })
})
