import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SpeechGate, rms, defaultInterruption, classifySpeech } from '../speech.ts'

test('语音分段 · 高能量脉冲和背景噪声不会触发识别，静音只轮换缓冲区', () => {
  const gate = new SpeechGate()
  assert.equal(gate.sample(0.001, 0), undefined)
  assert.equal(gate.sample(0.6, 30), undefined)
  assert.equal(gate.sample(0.001, 60), undefined)
  assert.equal(gate.sample(0.001, 3100), 'discard')
  assert.equal(gate.sample(0.001, 3130), undefined)
  assert.equal(rms(Float32Array.from([0.5, -0.5])), 0.5)
})

test('语音分段 · 说话中短暂停顿不提交，持续静音仅提交一次，长句强制分段', () => {
  const gate = new SpeechGate({ ...defaultInterruption, attackMs: 80, endMs: 620 })
  gate.sample(0.08, 0)
  assert.equal(gate.sample(0.08, 90), 'start')
  assert.equal(gate.sample(0.001, 400), undefined)
  assert.equal(gate.sample(0.1, 600), undefined)
  assert.equal(gate.sample(0.001, 1219), undefined)
  assert.equal(gate.sample(0.001, 1220), 'submit')
  assert.equal(gate.sample(0.001, 1250), undefined)
  gate.sample(0.05, 1300)
  assert.equal(gate.sample(0.05, 1400), 'start')
  assert.equal(gate.sample(0.05, 21300), 'submit')
})

test('语音打断 · 简短附和不会停止播报，修正或新请求会打断', () => {
  for (const text of ['嗯嗯。', '好的', '谢谢!', '收到', '明白了', 'ok'])
    assert.equal(classifySpeech(text), 'backchannel')
  for (const text of ['不是这个订单', '好的，帮我办退款', '嗯，我来说', '停一下', '等一下'])
    assert.notEqual(classifySpeech(text), 'backchannel')
})

test('语音分段 · 首个 20 ms 帧计入起话时长，短噪声不会累积，静音满指定帧数即提交', () => {
  const gate = new SpeechGate()
  assert.equal(gate.sample(0.07, 20), undefined)
  assert.equal(gate.sample(0.001, 40), undefined)
  assert.equal(gate.sample(0.07, 60), undefined)
  assert.equal(gate.sample(0.07, 80), undefined)
  assert.equal(gate.sample(0.07, 100), 'start')
  for (let t = 120; t < 580; t += 20) assert.equal(gate.sample(0.001, t), undefined)
  assert.equal(gate.sample(0.001, 580), 'submit')
  const instant = new SpeechGate({ ...defaultInterruption, threshold: 0.15, attackMs: 20 })
  assert.equal(instant.sample(0.1, 20), undefined)
  assert.equal(instant.sample(0.18, 40), 'start')
})

test('语音分段 · 自适应噪声门限和词组优先级', () => {
  const adaptive = new SpeechGate(),
    fixed = new SpeechGate({ ...defaultInterruption, adaptive: false })
  for (let t = 20; t < 1500; t += 20) {
    adaptive.sample(0.009, t)
    fixed.sample(0.009, t)
  }
  assert.ok(adaptive.threshold > 0.022)
  assert.equal(fixed.threshold, defaultInterruption.threshold)
  const words = {
    ...defaultInterruption,
    stops: ['别念了'],
    corrections: ['换一个'],
    backchannels: ['继续吧'],
  }
  assert.equal(classifySpeech('别念了！', words), 'stop')
  assert.equal(classifySpeech('换一个订单', words), 'correct')
  assert.equal(classifySpeech('继续吧。', words), 'backchannel')
  assert.equal(classifySpeech('继续吧，再查一下物流', words), 'normal')
  for (const stop of ['紧急停止', '停止执行', '撤回', '取消任务']) {
    assert.equal(classifySpeech(stop), 'stop')
    assert.equal(classifySpeech(stop, words), 'normal')
  }
})

import { examples, simulateSpeech, validateWords } from '../web/interruptionPreview.ts'

test('语音打断试验使用相同帧门控、词表和三种打断模式', () => {
  for (const sample of examples) {
    const semantic = simulateSpeech(defaultInterruption, sample, true)
    assert.equal(semantic.kind, sample.expected)
    if (sample.expected === 'noise') {
      assert.equal(semantic.start, undefined)
      continue
    }
    assert.equal(semantic.start! - semantic.lead, defaultInterruption.attackMs)
    assert.equal(semantic.submit! - semantic.lead - sample.duration, defaultInterruption.endMs)
    assert.equal(semantic.behavior, sample.expected === 'backchannel' ? '暂停后续播' : '暂停后打断')
    assert.equal(
      simulateSpeech({ ...defaultInterruption, mode: 'immediate' }, sample, true).behavior,
      '立即打断',
    )
    assert.equal(simulateSpeech({ ...defaultInterruption, mode: 'off' }, sample, true).behavior, '继续原播报')
    assert.equal(simulateSpeech(defaultInterruption, sample, false).behavior, '继续原播报')
  }
  assert.match(validateWords({ ...defaultInterruption, backchannels: ['停一下！'] })!, /冲突/)
  assert.match(validateWords({ ...defaultInterruption, backchannels: ['改查一下'] })!, /覆盖/)
})
test('续话阈值只影响确认起话后的轻声，短暂停顿后的尾音延续同一段', () => {
  const speech = new SpeechGate({
    ...defaultInterruption,
    adaptive: false,
    threshold: 0.1,
    attackMs: 40,
    endMs: 200,
    sustainRatio: 0.6,
  })
  for (let t = 0; t <= 300; t += 20) assert.equal(speech.sample(0.08, t), undefined)
  assert.equal(speech.sample(0.12, 320), undefined)
  assert.equal(speech.sample(0.12, 340), 'start')
  for (let t = 360; t <= 520; t += 20) assert.equal(speech.sample(0, t), undefined)
  for (let t = 540; t <= 780; t += 20) assert.equal(speech.sample(0.08, t), undefined)
  assert.equal(speech.sample(0, 960), undefined)
  assert.equal(speech.sample(0, 980), 'submit')
})
