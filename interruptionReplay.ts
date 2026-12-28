import {
  defaultInterruption,
  SpeechGate,
  interruptionAction,
  classifySpeech,
  phoneStageLabels,
  type Interruption,
  type PhoneStage,
} from './speech.ts'

export const replayLead = 320

// Shared timing and playback logic. Validation supplies its own level envelopes,
// separate from the waveform and examples used by the tuning sandbox.
export function replaySpeech(
  cfg: Interruption,
  text: string,
  duration: number,
  levelAt: (elapsed: number) => number,
  enabled: boolean,
) {
  const gate = new SpeechGate(cfg)
  const frames: { level: number; threshold: number }[] = []
  const lead = replayLead
  const end = lead + duration
  const length = end + cfg.endMs + 160
  let starts = 0
  let start: number | undefined
  let submit: number | undefined
  for (let t = 20; t <= length; t += 20) {
    const active = t > lead && t <= end
    const level = active ? levelAt(t - lead) : 0.0018 + 0.0009 * Math.cos(t / 53)
    frames.push({ level, threshold: gate.activeThreshold })
    const event = gate.sample(level, t)
    if (event === 'start') {
      starts++
      start ??= t
    }
    if (event === 'submit') submit ??= t
  }
  const kind: 'noise' | 'empty' | ReturnType<typeof classifySpeech> = !start
    ? 'noise'
    : !text.trim()
      ? 'empty'
      : classifySpeech(text, cfg)
  const mode = enabled ? cfg.mode : 'off'
  const onset = interruptionAction(mode, 'onset')
  const outcome = kind === 'noise' ? undefined : interruptionAction(mode, kind, true)
  const behavior =
    kind === 'noise'
      ? '未触发起话'
      : onset === 'continue'
        ? '继续原播报'
        : onset === 'interrupt'
          ? '立即打断'
          : outcome === 'resume'
            ? '暂停后续播'
            : '暂停后打断'
  return { kind, behavior, starts, start, submit, frames, length, lead } as const
}

// Version the corpus and its expectations together. These synthetic 20 ms
// envelopes never enter the proposal search, even when a label repeats a word.
export const interruptionSuite = 'v1'
const scenarios = [
  { name: '短句停止', text: '别说了', expected: 'stop', profile: [[80, 0.06]] },
  {
    name: '轻声停止',
    text: '停止',
    expected: 'stop',
    profile: [
      [60, 0.009],
      [180, 0.014],
      [100, 0.013],
    ],
  },
  {
    name: '轻声修正',
    text: '我指的是另一件',
    expected: 'correct',
    profile: [
      [120, 0.018],
      [60, 0.009],
      [320, 0.017],
    ],
  },
  {
    name: '简短回应',
    text: '收到',
    expected: 'backchannel',
    profile: [
      [80, 0.022],
      [160, 0.039],
    ],
  },
  {
    name: '句中停顿',
    text: '还有，能改时间吗',
    expected: 'normal',
    profile: [
      [180, 0.04],
      [260, 0.002],
      [340, 0.05],
    ],
  },
  {
    name: '近似停止词',
    text: '停止后怎么恢复提醒',
    expected: 'normal',
    profile: [
      [160, 0.047],
      [340, 0.035],
    ],
  },
  {
    name: '瞬时敲击',
    text: '',
    expected: 'noise',
    profile: [
      [20, 0.08],
      [20, 0.04],
    ],
  },
  { name: '持续底噪', text: '', expected: 'noise', profile: [[300, 0.0115]] },
] as const
type Scenario = (typeof scenarios)[number]

function assess(cfg: Interruption, sample: Scenario) {
  const duration = sample.profile.reduce<number>((n, [ms]) => n + ms, 0)
  const trial = replaySpeech(
    cfg,
    sample.text,
    duration,
    (elapsed) => {
      for (const [ms, level] of sample.profile) {
        if (elapsed <= ms) return level
        elapsed -= ms
      }
      return 0
    },
    true,
  )
  const expectedAction =
    sample.expected === 'noise'
      ? '未触发起话'
      : cfg.mode === 'off'
        ? '继续原播报'
        : cfg.mode === 'immediate'
          ? '立即打断'
          : sample.expected === 'backchannel'
            ? '暂停后续播'
            : '暂停后打断'
  const action = trial.starts > 1 ? '提前断句' : trial.behavior
  const passed =
    trial.kind === sample.expected &&
    action === expectedAction &&
    (sample.expected === 'noise' || trial.submit !== undefined)
  return { kind: trial.kind, action, passed }
}

function compareProfiles(saved: Interruption, draft: Interruption, prefix = '') {
  return scenarios.map((sample) => {
    const before = assess(saved, sample)
    const after = assess(draft, sample)
    return {
      name: prefix + sample.name,
      expected: sample.expected,
      before,
      after,
      regressed: before.passed && !after.passed,
    }
  })
}

// A removed override inherits the proposed workspace profile. A newly added
// override is measured against the previous workspace profile. Block each
// regression even if the total passing count improved across stages.
export function compareInterruptions(saved: Interruption, draft: Interruption) {
  const rows = compareProfiles(saved, draft)
  for (const stage of Object.keys(phoneStageLabels) as PhoneStage[]) {
    const before = saved.phone?.[stage]
    const after = draft.phone?.[stage]
    if (before || after)
      rows.push(...compareProfiles(before ?? saved, after ?? draft, phoneStageLabels[stage] + ' · '))
  }
  return {
    suite: interruptionSuite,
    rows,
    baseline: rows.filter((r) => r.before.passed).length,
    passed: rows.filter((r) => r.after.passed).length,
    regressions: rows.filter((r) => r.regressed).map((r) => r.name),
  }
}

// Old snapshots may lack the entire profile or the newer sustain ratio.
// Preview and restore must agree without mutating the historical record.
export function restoreInterruption(live: Interruption, snapshot?: Interruption) {
  if (!snapshot) return live
  return { ...snapshot, sustainRatio: snapshot.sustainRatio ?? defaultInterruption.sustainRatio }
}
