import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classifySpeech, defaultInterruption, validateWords, type Interruption } from '../speech.ts'
import { examples, simulateSpeech } from '../web/interruptionPreview.ts'
import { tuneInterruption, type LabeledSample } from '../web/interruptionTuning.ts'

const cfg = defaultInterruption
const label = (
  text: string,
  expected: LabeledSample['expected'],
  duration = 240,
  volume = 0.04,
): LabeledSample => ({ text, expected, duration, volume })
const cue = label('明白啦', 'backchannel')

test('附和标注只给出单项建议，真实试验从 5/6 到 6/6，未应用前不影响输入', () => {
  const input = structuredClone(cfg)
  const added = [{ ...cue }]
  const result = tuneInterruption(input, added, true)
  assert.equal(result.total, 6)
  assert.equal(result.passed, 5)
  const next = result.candidate
  assert.ok(next)
  assert.deepEqual(next, {
    field: 'backchannels',
    phrase: '明白啦',
    passed: 6,
    config: { ...cfg, backchannels: [...cfg.backchannels, '明白啦'] },
  })
  assert.equal(validateWords(next.config), undefined)
  assert.equal(simulateSpeech(input, cue, true).behavior, '暂停后打断')
  assert.equal(simulateSpeech(next.config, cue, true).behavior, '暂停后续播')
  assert.deepEqual(tuneInterruption(next.config, added, true), { total: 6, passed: 6 })
  assert.deepEqual(tuneInterruption(input, added, true), result)
  next.config.stops.length = 0
  assert.deepEqual(input, cfg)
  assert.deepEqual(added, [cue])
})

test('停止按整词生效，修正按明确前缀生效；英文只提议标准短语', () => {
  for (const [sample, field, phrase] of [
    [label('别念了！', 'stop'), 'stops', '别念了'],
    [label('纠正一下', 'correct'), 'corrections', '纠正一下'],
    [label('Got It.', 'backchannel'), 'backchannels', 'got it'],
  ] as const) {
    const candidate = tuneInterruption(cfg, [sample], true).candidate
    assert.ok(candidate)
    assert.equal(candidate.field, field)
    assert.equal(candidate.phrase, phrase)
    assert.deepEqual(candidate.config, { ...cfg, [field]: [...cfg[field], phrase] })
    assert.equal(classifySpeech(sample.text, candidate.config), sample.expected)
    assert.equal(
      classifySpeech(phrase + '，请继续', candidate.config),
      sample.expected === 'correct' ? 'correct' : 'normal',
    )
    assert.equal(validateWords(candidate.config), undefined)
  }
})

test('短促噪声延长连续起话，长背景声只小幅调高阈值，轻声反向调整', () => {
  for (const [sample, field, value] of [
    [label('', 'noise', 80, 0.1), 'attackMs', 100],
    [label('', 'noise', 380, 0.016), 'threshold', 0.015],
    [label('查询物流', 'normal', 400, 0.014), 'threshold', 0.011],
  ] as const) {
    const result = tuneInterruption(cfg, [sample], true)
    assert.equal(result.passed, 5)
    assert.deepEqual(result.candidate, { field, config: { ...cfg, [field]: value }, passed: 6 })
    for (const s of [...examples, sample]) {
      const trial = simulateSpeech(result.candidate!.config, s, true)
      assert.equal(trial.kind, s.expected)
      assert.equal(
        trial.behavior,
        s.expected === 'noise' ? '未触发起话' : s.expected === 'backchannel' ? '暂停后续播' : '暂停后打断',
      )
    }
  }
})

test('即使总分改善也不能漏掉已覆盖的短停止或修正，不允许把受保护表达当噪声', () => {
  for (const protectedSample of [label('停止', 'stop', 80, 0.09), label('改查昨天', 'correct', 80, 0.09)]) {
    const added = [label('', 'noise', 80, 0.09), label('', 'noise', 80, 0.08), protectedSample]
    assert.deepEqual(tuneInterruption(cfg, added, true), { total: 8, passed: 6 })
    assert.equal(
      tuneInterruption(cfg, [{ ...protectedSample, expected: 'noise' }], true).candidate,
      undefined,
    )
  }
  assert.equal(tuneInterruption(cfg, [label('先停一下', 'noise', 80)], true).candidate, undefined)
})

test('拒绝敏感文本、停词、长句、无关动作、宽泛前缀及会覆盖已有规则的提议', () => {
  for (const text of [
    '明白啦13800138000',
    '收到啦 １２３',
    '张某',
    '密码',
    'a@example.test',
    '删除订单',
    '停止',
    '收到啦，停止',
    '明白啦？',
    '明白啦，帮我改地址',
    '收到啦'.repeat(9),
  ]) {
    assert.equal(tuneInterruption(cfg, [label(text, 'backchannel')], true).candidate, undefined, text)
  }
  for (const text of ['我', '改', '帮我', '我要', '更正', '我想', '我说的是这笔转账']) {
    assert.equal(tuneInterruption(cfg, [label(text, 'correct')], true).candidate, undefined, text)
  }
  const correction = label('纠正一下', 'correct')
  const restricted = { ...cfg, corrections: [...cfg.corrections, '纠正一下收货地址'] }
  assert.equal(tuneInterruption(restricted, [correction], true).candidate, undefined)
  assert.equal(
    tuneInterruption({ ...cfg, backchannels: [...cfg.backchannels, '纠正一下吧'] }, [correction], true)
      .candidate,
    undefined,
  )
  assert.equal(tuneInterruption({ ...cfg, stops: [...cfg.stops, '明白'] }, [cue], true).candidate, undefined)
})

test('归一化后标注矛盾、与内置样本冲突、无解或不包含标注时不建议', () => {
  assert.deepEqual(tuneInterruption(cfg, [], true), { total: 5, passed: 5 })
  for (const samples of [
    [cue, label('明 白 啦！', 'normal')],
    [cue, label('嗯嗯', 'normal')],
    [label('', 'noise', 320, 0.12)],
    [label('纠正一下', 'correct'), label('纠正一下发票', 'normal')],
    [label('是的', 'backchannel')],
    [label('', 'noise', 20, 0.08)],
    [label('查询订单', 'normal', 20)],
  ])
    assert.equal(tuneInterruption(cfg, samples, true).candidate, undefined)
})

test('语义模式被策略禁止或模式切换时不能只凭分类正确计分', () => {
  for (const [mode, enabled] of [
    ['semantic', false],
    ['immediate', true],
    ['off', true],
  ] as const) {
    assert.deepEqual(tuneInterruption({ ...cfg, mode }, [cue], enabled), { total: 6, passed: 1 })
  }
})

test('控制样本与搜索上限，拒绝异常帧和冲突配置，不向已满词表追加', () => {
  const max = Array.from({ length: 16 }, () => ({ ...cue }))
  assert.equal(tuneInterruption(cfg, max, true).candidate?.passed, 21)
  const over = tuneInterruption(cfg, [...max, cue], true)
  assert.equal(over.total, 21)
  assert.equal(over.candidate, undefined)
  for (const sample of [
    { duration: Infinity },
    { duration: 33 },
    { duration: 2420 },
    { volume: NaN },
    { volume: -0.1 },
    { text: '' },
    { expected: 'other' },
  ]) {
    assert.equal(
      tuneInterruption(cfg, [cue, { ...cue, ...sample } as LabeledSample], true).candidate,
      undefined,
    )
  }
  for (const config of [
    { ...cfg, threshold: 0 },
    { ...cfg, endMs: Infinity },
    { ...cfg, sustainRatio: 1.5 },
    { ...cfg, attackMs: 21 },
    { ...cfg, stops: ['嗯嗯'] },
    { ...cfg, backchannels: Array.from({ length: 128 }, (_, i) => '附和' + i) },
  ] satisfies Interruption[])
    assert.equal(tuneInterruption(config, [cue], true).candidate, undefined)
})

test('同一轮建议只改一项，优先改善更多标注，同分时优先较窄的词表变化', () => {
  const noise = label('', 'noise', 80, 0.09)
  const one = tuneInterruption(cfg, [cue, noise], true)
  assert.equal(one.candidate?.field, 'backchannels')
  assert.equal(one.candidate?.passed, 6)
  const two = tuneInterruption(cfg, [cue, noise, { ...noise, volume: 0.08 }], true)
  assert.equal(two.candidate?.field, 'attackMs')
  assert.equal(two.candidate?.passed, 7)
  assert.deepEqual(two.candidate?.config.backchannels, cfg.backchannels)
})
