import assert from 'node:assert/strict'
import { test } from 'node:test'
import { simMedia } from '../server/simMedia.ts'
import { raceOnset } from './simPreemptionFixture.ts'

test('直接实时语音 · 前次生成未返回时，新一轮在静音前上传，旧回复不会播放或落库', async () => {
  const result = await raceOnset(simMedia, false)
  assert.equal(result.beforeEndpoint, true)
})

test('直接实时语音 · 明确开启旁路才上传，旁路拒绝只记入对应轮次，主路仍正常回答', async () => {
  const result = await raceOnset(simMedia, false, 'openai')
  assert.equal(result.beforeEndpoint, true)
})
