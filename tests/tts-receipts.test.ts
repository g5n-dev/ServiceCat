import { test } from 'node:test'
import assert from 'node:assert/strict'
import { turnTtsPresets } from '../trainingTts.ts'

const preset = {
  modelId: 'df45d073-d52e-40c4-b91b-6213a62d3748',
  model: 'original-model',
  voice: 'original-voice',
  provider: 'openai',
}
const receipt = {
  sessionId: 's',
  type: 'tts.completed',
  data: { ...preset, turnId: 'u', bytes: 500, latencyMs: 12 },
}

test('本轮合成只读同会话、同输入的成功回执，缺少模型或音色时不猜测', () => {
  assert.deepEqual(
    turnTtsPresets('s', 'u', [
      { ...receipt, sessionId: 'other' },
      { ...receipt, type: 'tts.failed' },
      { ...receipt, data: { ...receipt.data, manual: true } },
      { ...receipt, data: { ...receipt.data, turnId: 'other' } },
      { ...receipt, data: preset },
      { ...receipt, data: { ...receipt.data, modelId: undefined } },
      { ...receipt, data: { ...receipt.data, voice: '' } },
      { ...receipt, data: { ...receipt.data, model: 'https://private.example' } },
    ]),
    [],
  )
})

test('分段重复回执去重后最多三项，同音色不同型号可独立选择，只投影公开快照', () => {
  const other = { ...preset, model: 'another-model' }
  const third = { ...preset, voice: 'another-voice' }
  const items = [preset, preset, other, third, { ...preset, voice: 'fourth' }]
  const events = items.map((item) => ({
    ...receipt,
    data: { ...receipt.data, ...item, baseUrl: 'https://private.example', extra: 'ignored' },
  }))
  assert.deepEqual(turnTtsPresets('s', 'u', events), [preset, other, third])
})
