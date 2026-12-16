import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaultInterruption as cfg } from '../speech.ts'
import { compareInterruptions, restoreInterruption } from '../interruptionReplay.ts'
import { tuneInterruption } from '../web/interruptionTuning.ts'

test('调优得分提高仍有可能漏掉停止口令，独立验证不回流到候选搜索', () => {
  for (const [volume, duration, name] of [
    [0.1, 80, '短句停止'],
    [0.016, 380, '轻声停止'],
  ] as const) {
    const noise = { text: '', volume, duration, expected: 'noise' as const }
    const tuning = tuneInterruption(cfg, [noise], true)
    assert.ok(tuning.candidate)
    assert.deepEqual([tuning.passed, tuning.candidate.passed, tuning.total], [5, 6, 6])
    const check = compareInterruptions(cfg, tuning.candidate.config)
    assert.deepEqual([check.baseline, check.passed, check.regressions], [8, 7, [name]])
    assert.equal(check.rows.find((row) => row.regressed)?.after.kind, 'noise')
    assert.deepEqual(tuneInterruption(cfg, [noise], true), tuning)
  }
})

test('三种模式按各自的播放动作验证，分类、底噪、断句失败分别记录', () => {
  for (const mode of ['semantic', 'immediate', 'off'] as const) {
    const result = compareInterruptions(cfg, { ...cfg, mode })
    assert.equal(result.passed, 8)
    assert.equal(
      result.rows.find((r) => r.expected === 'backchannel')?.after.action,
      { semantic: '暂停后续播', immediate: '立即打断', off: '继续原播报' }[mode],
    )
  }
  const check = compareInterruptions(cfg, {
    ...cfg,
    attackMs: 20,
    endMs: 240,
    threshold: 0.011,
    corrections: [],
  })
  assert.deepEqual(check.regressions, ['轻声修正', '句中停顿', '瞬时敲击', '持续底噪'])
  assert.equal(check.rows.find((row) => row.name === '句中停顿')?.after.action, '提前断句')
  assert.equal(restoreInterruption(cfg), cfg)
})
