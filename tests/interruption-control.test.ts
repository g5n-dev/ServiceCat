import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaultInterruption, interruptionAction, interruptionAllowed, speechEvidence } from '../speech.ts'
import { simulateSpeech } from '../web/interruptionPreview.ts'

test('同一条联合策略把声学起话和语义确认串联，半个附和词也不会抢断', () => {
  const cfg = defaultInterruption
  assert.equal(interruptionAction(cfg.mode, 'onset'), 'hold')
  for (const [fragment, expected] of [
    ['知道', 'pending'],
    ['知道了', 'backchannel'],
    ['停一下', 'stop'],
    ['不是这个订单，换一个', 'correct'],
    ['发票怎么开', 'normal'],
  ]) {
    const kind = speechEvidence(fragment, cfg, true)
    assert.equal(kind, expected)
    assert.equal(
      interruptionAction(cfg.mode, kind),
      ['pending', 'backchannel'].includes(kind) ? 'hold' : 'interrupt',
    )
  }
  assert.equal(interruptionAction(cfg.mode, speechEvidence('知道了', cfg), true), 'resume')
  assert.equal(interruptionAction(cfg.mode, speechEvidence('知道', cfg), true), 'interrupt')
  assert.equal(interruptionAction(cfg.mode, 'empty', true), 'resume')
  assert.equal(interruptionAction('immediate', 'onset'), 'interrupt')
  assert.equal(interruptionAction('off', 'stop', true), 'continue')
})
test('续话阈值只在确认起话之后下降，图中的轻声帧与实际门控一致', () => {
  const cfg = { ...defaultInterruption, threshold: 0.04, sustainRatio: 0.5, adaptive: false }
  const report = simulateSpeech(cfg, { duration: 820, text: '嗯嗯', volume: 0.05 }, true)
  assert.ok(report.start)
  const frame = (ms: number) => report.frames[ms / 20 - 1]
  assert.equal(frame(report.start).threshold, 0.04)
  assert.equal(frame(report.start + 20).threshold, 0.02)
  assert.ok(report.frames.some((f) => f.threshold === 0.02 && f.level > 0.02 && f.level < 0.04))
  assert.equal(frame(report.submit! + 20).threshold, 0.04)
  assert.equal(report.behavior, '暂停后续播')
})
test('限定一个智能体关闭打断，其他智能体的联合策略仍可用', () => {
  const rule = { agentId: 'a', allowInterrupt: false }
  assert.equal(interruptionAllowed(rule, 'a'), false)
  assert.equal(interruptionAllowed(rule, 'b'), true)
  assert.equal(interruptionAllowed(rule, undefined), false)
  assert.equal(interruptionAllowed({ allowInterrupt: false }, 'b'), false)
  assert.equal(interruptionAllowed({ allowInterrupt: true }, 'b'), true)
})

test('已使用的词表原地改词、移动、删除和追加后，终稿与增量立即使用新词', () => {
  const cfg = {
    ...defaultInterruption,
    stops: ['停', '等等'],
    corrections: ['改查'],
    backchannels: ['收到啦'],
  }
  const read = (text: string, partial = false) => speechEvidence(text, cfg, partial)
  assert.equal(read('等等'), 'stop')
  assert.equal(read('改查订单'), 'correct')
  assert.equal(read('收到', true), 'pending')
  assert.equal(read('收到啦'), 'backchannel')
  cfg.stops[1] = '暂 停'
  cfg.corrections.splice(0, 1, '不是')
  cfg.backchannels[0] = 'ＯＫ！'
  assert.equal(read('等等'), 'normal')
  assert.equal(read('暂停'), 'stop')
  assert.equal(read('改查订单'), 'normal')
  assert.equal(read('不是这个订单'), 'correct')
  assert.equal(read('收到', true), 'normal')
  assert.equal(read('收到啦'), 'normal')
  assert.equal(read('o', true), 'pending')
  assert.equal(read('o'), 'normal')
  assert.equal(read('ok'), 'backchannel')
  cfg.stops.reverse()
  cfg.stops.pop()
  assert.equal(read('停'), 'normal')
  assert.equal(read('暂停'), 'stop')
  cfg.stops.push('打住')
  assert.equal(read('打住'), 'stop')
  cfg.stops.length = 0
  assert.equal(read('暂停'), 'normal')
  cfg.stops.push('撤销')
  assert.equal(read('撤销'), 'stop')
})

test('替换配置与共享词表相互隔离，保持停止、修正、附和的匹配优先级', () => {
  const first = { ...defaultInterruption, stops: ['停止'], corrections: ['改'], backchannels: ['好的'] }
  const second = { ...first, stops: ['好的'], corrections: ['好'] }
  assert.equal(speechEvidence('好的', first), 'backchannel')
  assert.equal(speechEvidence('好的', second), 'stop')
  second.stops = ['别念了']
  assert.equal(speechEvidence('好的', second), 'correct')
  second.corrections = []
  assert.equal(speechEvidence('好的', second), 'backchannel')
  second.backchannels = ['我知道了']
  Object.freeze(second.backchannels)
  assert.equal(speechEvidence('我知道', second, true), 'pending')
  assert.equal(speechEvidence('好的', second), 'normal')
  assert.equal(speechEvidence('好的', first), 'backchannel')
  assert.equal(speechEvidence('我知道', first, true), 'normal')
  assert.equal(speechEvidence('停止', first), 'stop')
  assert.equal(speechEvidence('停止', second), 'normal')
})

test('自定义词仍按 NFKC、大小写和标点规范化，句中修正和未完成附和保持方向', () => {
  const profile = {
    ...defaultInterruption,
    stops: ['停止abc123', 'ＳＴＯＰ！', 'ﬀ', '暫\t停'],
    corrections: ['找 ＡＢＣ'],
    backchannels: ['Café', '我明白了'],
  }
  for (const text of ['停止ＡＢＣ１２３', 'Stop', 'ff', '暫停'])
    assert.equal(speechEvidence(text, profile), 'stop')
  assert.equal(speechEvidence('找abc，继续', profile), 'correct')
  assert.equal(speechEvidence('找ab', profile, true), 'normal')
  assert.equal(speechEvidence('CAFE\u0301', profile), 'backchannel')
  assert.equal(speechEvidence('我明白', profile, true), 'pending')
  assert.equal(speechEvidence('我明白了还有问题', profile, true), 'normal')
  assert.equal(speechEvidence('！', profile, true), 'normal')
})
