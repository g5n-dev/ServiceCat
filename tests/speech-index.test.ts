import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  classifySpeech,
  defaultInterruption,
  interruptionFor,
  speechEvidence,
  speechKey,
  validateWords,
  type Interruption,
} from '../speech.ts'

// Independent linear scan preserves exact stop / prefix correction / exact
// acknowledgement precedence, including partially edited invalid profiles.
function scan(text: string, config: Interruption, partial: boolean) {
  const key = speechKey(text)
  if (!key) return 'normal'
  if (config.stops.some((word) => speechKey(word) === key)) return 'stop'
  if (config.corrections.some((word) => key.startsWith(speechKey(word)))) return 'correct'
  if (config.backchannels.some((word) => speechKey(word) === key)) return 'backchannel'
  if (partial && config.backchannels.some((word) => speechKey(word).startsWith(key))) return 'pending'
  return 'normal'
}

test('词组按配置独立复用，同长替换、移动、清空、恢复及通话阶段变化立即生效', () => {
  const config = structuredClone(defaultInterruption)
  const local = { ...config, stops: ['ＳＴＯＰ！'], backchannels: ['嗯，好的', 'YES'], corrections: ['改查'] }
  const remote = { ...local, stops: ['别念了'], corrections: ['重来'] }
  config.phone = { inbound: local, outbound: remote }
  const inbound = interruptionFor(config, { direction: 'inbound', phase: 'connected' })
  const outbound = interruptionFor(config, { direction: 'outbound', phase: 'connected' })
  function compare() {
    for (const cfg of [config, inbound, outbound]) {
      for (const text of [
        '',
        '!',
        '嗯',
        '嗯好',
        '嗯 好的',
        'ST OP',
        '别念了',
        '别念啦',
        'YeS!',
        '好',
        '改查',
        '改查昨天的订单',
        '重来',
        '话费',
        '查物流 SC20260519',
        'STOP now',
      ]) {
        assert.equal(classifySpeech(text, cfg), scan(text, cfg, false), text)
        assert.equal(speechEvidence(text, cfg, true), scan(text, cfg, true), text)
      }
    }
  }
  compare()
  inbound.stops[0] = '别念啦'
  inbound.backchannels[0] = '话费'
  inbound.corrections.splice(0, 1, '重来')
  compare()
  assert.equal(speechEvidence('嗯', outbound, true), 'normal')
  outbound.stops.push('重来')
  assert.match(validateWords(outbound)!, /冲突/)
  assert.equal(classifySpeech('重来', outbound), 'stop')
  compare()
  outbound.stops.pop()
  inbound.corrections.length = 0
  outbound.backchannels = ['嗯，好的']
  compare()
  inbound.stops = ['ST OP']
  compare()
})

test('三组各 128 词时，新旧分类、部分转写判定和修正前缀一致且不改原配置', () => {
  const group = (key: string) => Array.from({ length: 128 }, (_, i) => key + String(i).padStart(3, '0'))
  const cfg = {
    ...defaultInterruption,
    stops: group('静音'),
    corrections: group('改办'),
    backchannels: group('收到'),
  }
  const before = structuredClone(cfg)
  assert.equal(validateWords(cfg), undefined)
  for (const text of [
    ...cfg.stops,
    ...cfg.corrections,
    ...cfg.backchannels,
    'ＳＴＯＰ',
    '收到',
    '收到0',
    '改办１２７，查订单',
    '静音127，谢谢',
  ]) {
    for (const partial of [true, false])
      assert.equal(speechEvidence(text, cfg, partial), scan(text, cfg, partial), text)
  }
  assert.deepEqual(cfg, before)
})
