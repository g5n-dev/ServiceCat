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
