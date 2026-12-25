// Offline ablation on final ASR text. No network, model downloads, playback or workspace writes.
import assert from 'node:assert/strict'
import { cpus } from 'node:os'
import { compareInterruptions } from '../interruptionReplay.ts'
import {
  classifySpeech,
  defaultInterruption,
  interruptionAction,
  speechKey,
  type Interruption,
} from '../speech.ts'
import { examples } from '../web/interruptionPreview.ts'

const labels = ['backchannel', 'stop', 'request'] as const
type Label = (typeof labels)[number]
type Sample = { label: Label; text: string }
type Predictor = (text: string, cfg?: Interruption) => Label
const group = (label: Label, phrases: string) => phrases.split('|').map((text) => ({ label, text }))
const labelFor = (kind: ReturnType<typeof classifySpeech>): Label =>
  kind === 'normal' || kind === 'correct' ? 'request' : kind

// Hand-authored, not recorded calls. Keep all model fitting independent of rule vocabulary and probes.
const train = [
  ...group('backchannel', '对的|行啊|好的好的|好嘞|嗯好|嗯我知道了|明白了|我明白|收到啦|谢谢你|多谢|是呀'),
  ...group(
    'backchannel',
    '我在听呢|听懂了|可以的|你继续说|好我了解|对对|嗯是的|了解了|好呀|哦哦|没问题|知道的',
  ),
  ...group(
    'stop',
    '先别说了|请停止|先停一停|不用再说了|不要讲了|停下吧|先等一等|暂停一下|别再播了|停止执行|紧急停止|算了',
  ),
  ...group(
    'stop',
    '打住|别讲了|先暂停|停下来|你等会儿|先别往下说|不要再继续|取消操作|别再说下去|就说到这里|别再念了|先别办',
  ),
  ...group(
    'request',
    '我想改地址|可以晚点送吗|订单怎么退款|订单查不到|我要看账单|你刚才说的是什么|取消订单需要多久|换个日期送|还有别的套餐吗|电话怎么改|哪里能开票|不是这张卡',
  ),
  ...group(
    'request',
    '我还有个问题|你能说慢一点吗|我想查下余额|先帮我查物流|我要问运费|再说一次号码|好那多少钱|有没有人工客服|不是这个名字|怎么恢复服务|我要申请退货|换个收货人',
  ),
]

// Replay v1 exposes expected labels but keeps its six non-empty transcripts private.
// Mirror them here and assert the version and published label order on every run.
const replay = compareInterruptions(defaultInterruption, defaultInterruption)
assert.equal(replay.suite, 'v1')
const mirrored = ['别说了', '停止', '我指的是另一件', '收到', '还有，能改时间吗', '停止后怎么恢复提醒']
const spoken = replay.rows.flatMap(({ expected }) => (expected === 'noise' ? [] : [expected]))
assert.deepEqual(spoken, ['stop', 'stop', 'correct', 'backchannel', 'normal', 'normal'])
const probes: Sample[] = [
  ...examples.flatMap(({ expected, text }) =>
    expected === 'noise' ? [] : [{ text, label: labelFor(expected) }],
  ),
  ...spoken.map((expected, i) => ({ text: mirrored[i], label: labelFor(expected) })),
]
const holdout = [
  ...probes,
  ...group('backchannel', '嗯|哦|好的|对|是的|行|知道了|谢谢'),
  ...group(
    'backchannel',
    '嗯嗯好|我听着呢|明白明白|对对对|好啊|行行|确实是|哦懂了|没错|嗯可以|好我知道了|是是是|听清楚了|你接着讲',
  ),
  ...group('stop', '不要继续|急停|撤回|取消任务'),
  ...group(
    'stop',
    '停|别念下去了|先不要办了|请你等一下|你先停|先不要说话|可以了，到此为止|打住打住|先放一放|别往下讲了|不要再播报了|请暂停|到这吧|你等会|不要往下说了|现在停止操作|暂停播报',
  ),
  ...group(
    'request',
    '嗯，我要查订单|别取消订单|你说的停止是什么意思|暂停服务要收费吗|不对，应该是明天|好，请转人工|帮我开张发票|能不能快一点|说错了，我住三楼|我要改电话',
  ),
  ...group(
    'request',
    '别停，接着说运费|请把最后一句再念一遍|换一个订单查状态|我不想再收到广告了|好，那退款呢|我要退货|订单号是多少|取消的任务还能恢复吗|听不到了，你可以大声一点吗',
  ),
]
const seen = new Set<string>()
for (const split of [train, holdout]) {
  for (const { text } of split) {
    const key = speechKey(text)
    assert.ok(key && !seen.has(key), 'empty or duplicated after speechKey: ' + text)
    seen.add(key)
  }
  for (const label of labels) assert.equal(split.filter((row) => row.label === label).length, 24, label)
}

// Character unigram + bigram multinomial Bayes, Laplace smoothing. Ignore unknown features.
function features(key: string) {
  const chars = Array.from(key)
  const size = chars.length
  for (let i = 1; i < size; i++) chars.push(chars[i - 1] + chars[i])
  return chars
}
function fit(rows: Sample[]) {
  const weights = new Map<string, number[]>()
  const totals = [0, 0, 0]
  for (const { text, label } of rows) {
    const i = labels.indexOf(label)
    for (const token of features(speechKey(text))) {
      const counts = weights.get(token) || [1, 1, 1]
      counts[i]++
      totals[i]++
      weights.set(token, counts)
    }
  }
  for (const counts of weights.values()) {
    for (let i = 0; i < labels.length; i++) counts[i] = Math.log(counts[i] / (totals[i] + weights.size))
  }
  function predict(key: string, minShare = 0): Label {
    const scores = [0, 0, 0]
    for (const token of features(key)) {
      const row = weights.get(token)
      if (row) for (let i = 0; i < labels.length; i++) scores[i] += row[i]
    }
    const best = Math.max(...scores)
    const index = scores.indexOf(best)
    if (index !== scores.lastIndexOf(best)) return 'request'
    if (minShare && 1 / scores.reduce((sum, score) => sum + Math.exp(score - best), 0) < minShare)
      return 'request'
    return labels[index]
  }
  return { vocabulary: weights.size, predict }
}

const model = fit(train)
// Frozen reference from speech.ts at 075c842. Keep identical matching order and normalization.
function original(text: string, cfg: Interruption = defaultInterruption) {
  const value = speechKey(text)
  if (!value) return 'normal'
  if (cfg.stops.some((w) => value === speechKey(w))) return 'stop'
  if (cfg.corrections.some((w) => value.startsWith(speechKey(w)))) return 'correct'
  if (cfg.backchannels.some((w) => value === speechKey(w))) return 'backchannel'
  return 'normal'
}
const rules = {
  original: (text: string, cfg?: Interruption) => labelFor(original(text, cfg)),
  production: (text: string, cfg?: Interruption) => labelFor(classifySpeech(text, cfg)),
}
const methods: Record<string, Predictor> = {
  ...rules,
  bayes: (text) => model.predict(speechKey(text)),
  hybrid: (text) => {
    const kind = classifySpeech(text)
    return kind === 'normal' ? model.predict(speechKey(text), 0.95) : labelFor(kind)
  },
}
for (const { text } of [...train, ...holdout]) {
  assert.equal(classifySpeech(text), original(text))
  assert.equal(
    interruptionAction('semantic', classifySpeech(text), true),
    methods.production(text) === 'backchannel' ? 'resume' : 'interrupt',
  )
}

function assess(predict: Predictor, rows: Sample[]) {
  const matrix = labels.map(() => [0, 0, 0])
  let correct = 0
  for (const row of rows) {
    const predicted = predict(row.text)
    matrix[labels.indexOf(row.label)][labels.indexOf(predicted)]++
    if (row.label === predicted) correct++
  }
  const [ack, stop, request] = matrix
  const f1 = matrix.map((row, i) => {
    const predicted = matrix.reduce((sum, next) => sum + next[i], 0)
    const actual = row.reduce((a, b) => a + b)
    return predicted + actual ? (2 * row[i]) / (predicted + actual) : 0
  })
  return {
    n: rows.length,
    correct,
    macroF1: +(f1.reduce((a, b) => a + b) / labels.length).toFixed(4),
    matrix,
    falseStop: ack[1] + request[1],
    missedStop: stop[0] + stop[2],
    falseInterrupt: ack[1] + ack[2],
    missedInterrupt: stop[0] + request[0],
    resumedOnStop: stop[0],
  }
}

// Rotate execution order. Predict from raw text in each timed call, consume every prediction.
function timings(mode: 'stable' | 'edit' | 'replace' | 'custom') {
  const samples = Object.entries(mode === 'stable' ? methods : rules).map(([name, predict]) => ({
    name,
    predict,
    times: [] as number[],
  }))
  let checksum = 0
  for (let round = -2; round < 8; round++) {
    samples.push(samples.shift()!)
    for (const { predict, times } of samples) {
      const profile = structuredClone(defaultInterruption)
      if (mode === 'custom') {
        for (const list of [profile.stops, profile.corrections, profile.backchannels])
          for (let i = 0; i < list.length; i++) list[i] = '自定义' + list[i]
      }
      for (let i = 0; i < 32 * holdout.length; i++) {
        const { text } = holdout[(29 * i + round + holdout.length) % holdout.length]
        // The update itself is outside the timed block. Include cache refresh in prediction.
        if (mode === 'edit') profile.stops[0] = i % 2 ? '停止' : '请打住'
        const cfg =
          mode === 'replace'
            ? {
                ...profile,
                stops: [...profile.stops],
                backchannels: [...profile.backchannels],
                corrections: [...profile.corrections],
              }
            : profile
        const start = performance.now()
        const output = predict(text, cfg)
        const us = (performance.now() - start) * 1000
        if (round === -2 && i < holdout.length) assert.equal(classifySpeech(text, cfg), original(text, cfg))
        checksum += output.length
        if (round >= 0) times.push(us)
      }
    }
  }
  assert.ok(checksum > 0)
  return Object.fromEntries(
    samples.map(({ name, times }) => {
      times.sort((a, b) => a - b)
      const q = (p: number) => +times[Math.ceil(p * times.length) - 1].toFixed(3)
      return [name, { calls: times.length, p50Us: q(0.5), p95Us: q(0.95) }]
    }),
  )
}
const novel = holdout.filter(({ text }) => original(text) === 'normal')
console.log(
  JSON.stringify(
    {
      node: process.version,
      cpu: cpus()[0]?.model,
      labels,
      train: train.length,
      repositoryProbes: probes.length,
      vocabulary: model.vocabulary,
      results: Object.fromEntries(
        Object.entries(methods).map(([name, predict]) => [
          name,
          {
            all: assess(predict, holdout),
            unseenByRules: assess(predict, novel),
            probes: assess(predict, probes),
            falseStopExamples: holdout.filter(
              ({ text, label }) => label !== 'stop' && predict(text) === 'stop',
            ),
            missedInterruptExamples: holdout.filter(
              ({ text, label }) => label !== 'backchannel' && predict(text) === 'backchannel',
            ),
          },
        ]),
      ),
      timings: {
        stable: timings('stable'),
        edit: timings('edit'),
        replace: timings('replace'),
        custom: timings('custom'),
      },
    },
    null,
    2,
  ),
)
