import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Message, Session } from '../conversation.ts'
import { buildTurns } from '../turns.ts'
import { answerOf, example } from '../web/trainingDraft.ts'
import {
  changeTrajectorySteps,
  relativeRewards,
  trainingExport,
  trainingFormats,
  trainingInputSchema,
  trainingRows,
  trainingSteps,
  trainingTurns,
  trajectoryIssues,
  type DialogueStep,
  type TrainingFormat,
  type TrainingInput,
  type TrainingLabel,
  type TrainingRecord,
  type TrajectoryMark,
} from '../training.ts'

const prompt = '快递到哪了？'
const response = '已到中转站。'
const sft = { kind: 'sft', response } as const
const pair = { kind: 'pairwise', a: '首选', b: '备选', choice: 'a' } as const
const rollout = { policy: '模型-v2', rolloutId: 'batch-91' }
const steps: DialogueStep[] = [
  { role: 'user', text: prompt },
  { role: 'assistant', text: response },
  { role: 'user', text: '那我可以改地址吗？' },
  { role: 'operator', text: '请确认新地址。' },
]
const dimensions = [
  { name: '共情', score: 4 },
  { name: '人设', score: 5 },
  { name: '逻辑', score: 3 },
]
const input = (label: TrainingLabel): TrainingInput => ({ prompt, label, note: '仅供审核的私有备注' })
const record = (label: TrainingLabel, id = 'r1'): TrainingRecord => ({
  ...trainingInputSchema.parse(input(label)),
  id,
  kind: label.kind,
  scope: 'live',
  source: { sessionId: 'session', messageId: 'message' },
  preview: prompt,
  reviewer: 'reviewer',
  author: 'author',
  updatedAt: 1,
  revision: 2,
})
function reject(label: unknown) {
  assert.equal(
    trainingInputSchema.safeParse({ prompt, label, note: '' }).success,
    false,
    JSON.stringify(label),
  )
}

test('输入去除外层空白；原话、答案、备注、来源和标识符严格限长，拒绝伪造字段', () => {
  const source = { sessionId: 's', messageId: 'm' }
  assert.deepEqual(
    trainingInputSchema.parse({
      prompt: ' ' + prompt + '\n',
      label: { kind: 'sft', response: '\t' + response },
      note: '  ',
      source: { sessionId: ' s', messageId: 'm ' },
    }),
    { prompt, label: sft, note: '', source },
  )
  const full = '字'.repeat(12000)
  const id = 'i'.repeat(120)
  const max = {
    prompt: full,
    label: { kind: 'sft', response: full },
    note: 'n'.repeat(1000),
    source: { sessionId: id, messageId: id },
  }
  assert.deepEqual(trainingInputSchema.parse(max), max)
  for (const patch of [
    { prompt: '' },
    { prompt: full + '字' },
    { prompt: 0 },
    { note: undefined },
    { note: max.note + 'n' },
    { reviewer: 'admin' },
    { author: 'staff' },
    { source: null },
    { source: { sessionId: 's' } },
    { source: { ...source, sessionId: '  ' } },
    { source: { ...source, messageId: id + 'm' } },
    { source: { ...source, tenant: 'other' } },
  ])
    assert.equal(trainingInputSchema.safeParse({ ...max, ...patch }).success, false)
  for (const bad of [
    undefined,
    null,
    {},
    { kind: 'rm' },
    { kind: 'dpo' },
    { ...sft, score: 80 },
    { ...sft, response: ' \n' },
    { ...sft, response: full + '字' },
    { ...sft, response: 12 },
  ])
    reject(bad)
})

test('每种训练格式只导出对应字段，备注、来源和标注员信息仅保留在原始记录中', () => {
  type Projection = Partial<Record<TrainingFormat, Record<string, unknown>[]>>
  const preference = [{ prompt, chosen: pair.a, rejected: pair.b }]
  const metadata = { policy: rollout.policy, rollout_id: rollout.rolloutId }
  const table: [TrainingLabel, Projection][] = [
    [sft, { sft: [{ prompt, response }] }],
    [{ kind: 'pointwise', response, score: 85 }, { pointwise: [{ prompt, response, score: 85 }] }],
    [pair, { rm: preference, dpo: preference }],
    [
      { kind: 'listwise', responses: [pair.a, pair.b] },
      { listwise: [{ prompt, responses: [pair.a, pair.b] }], rm: preference, dpo: preference },
    ],
    [
      { kind: 'dimensions', response, dimensions },
      { dimensions: [{ prompt, response, dimensions: { 共情: 4, 人设: 5, 逻辑: 3 } }] },
    ],
    [
      { kind: 'trajectory', steps, score: 0 },
      { trajectory: [{ messages: steps.map(({ role, text }) => ({ role, content: text })), score: 0 }] },
    ],
    [
      { kind: 'ppo', ...rollout, response, reward: -0.25 },
      { ppo: [{ prompt, response, reward: -0.25, ...metadata }] },
    ],
    [
      {
        kind: 'grpo',
        ...rollout,
        responses: [
          { response: '甲', reward: 0 },
          { response: '乙', reward: 1 },
          { response: '丙', reward: -1 },
        ],
      },
      {
        grpo: [
          {
            prompt,
            responses: ['甲', '乙', '丙'],
            rewards: [0, 1, -1],
            relative_rewards: [0, 1.22474487, -1.22474487],
            ...metadata,
          },
        ],
      },
    ],
  ]
  // Task evaluation is optional metadata on any sourced label.
  const task = { goal: prompt, expectedTools: [], expectedState: 'ok', observedState: '' }
  const tagged: TrainingRecord = {
    ...record(sft),
    task,
    taskEvidence: {
      turns: [{ messageId: 'message', ordinal: 1, tvoiceMs: null, tools: [] }],
      state: 'unknown',
      tools: 'pass',
      verdict: 'unknown',
    },
  }
  assert.deepEqual(trainingRows(tagged, 'task'), [
    { source: tagged.source, task, taskEvidence: tagged.taskEvidence },
  ])
  assert.deepEqual(trainingRows(tagged, 'sft'), [{ prompt, response }])
  const tts = {
    clipId: 'clip-1',
    transcript: response,
    voice: 'v1',
    naturalness: 4,
    emotion: 4,
    pauses: 3,
    pace: 4,
    pronunciation: 5,
    issues: ['机械感'],
  }
  assert.deepEqual(trainingRows({ ...tagged, tts }, 'tts'), [{ source: tagged.source, tts }])
  assert.deepEqual(trainingRows({ ...tagged, tts }, 'sft'), [{ prompt, response }])
  const covered = new Set(['raw', 'task', 'tts'])
  for (const [label, projection] of table) {
    const row = record(label)
    for (const key of Object.keys(projection)) covered.add(key)
    for (const format of trainingFormats)
      assert.deepEqual(
        trainingRows(row, format),
        format === 'raw' ? [row] : (projection[format] ?? []),
        label.kind + '→' + format,
      )
  }
  assert.deepEqual([...covered].sort(), [...trainingFormats].sort())
})

test('绝对评分和轨迹评分接受 0、100，拒绝缺失、越界、小数及非数字', () => {
  for (const base of [
    { kind: 'pointwise', response },
    { kind: 'trajectory', steps },
  ]) {
    for (const score of [0, 100])
      assert.equal(
        trainingInputSchema.safeParse({ prompt, note: '', label: { ...base, score } }).success,
        true,
      )
    for (const score of [-1, 101, 0.1, NaN, Infinity, '0', null, undefined]) reject({ ...base, score })
  }
})

test('成对偏好遵守方向；平局、均不可用和非法重复回答不会构造偏好对', () => {
  for (const format of ['rm', 'dpo'] as const) {
    assert.deepEqual(trainingRows(record({ ...pair, choice: 'b' }), format), [
      { prompt, chosen: pair.b, rejected: pair.a },
    ])
    for (const choice of ['tie', 'neither'] as const) {
      const row = record({ ...pair, choice })
      assert.deepEqual(trainingExport([row], format), { count: 0, used: 0, skipped: 1, jsonl: '' })
      assert.deepEqual(JSON.parse(trainingExport([row], 'raw').jsonl), row)
    }
  }
  reject({ ...pair, choice: 'c' })
  reject({ ...pair, a: '   ' })
  for (const [a, b] of [
    ['答', '答'],
    ['Ａ  B', 'A\nB'],
    ['é', 'e\u0301'],
  ]) {
    reject({ ...pair, a, b })
    reject({ kind: 'listwise', responses: [a, '另一个回答', b] })
  }
})

test('排序偏好保留人工顺序，展开所有严格有序对，区分使用记录数与 JSONL 行数', () => {
  const ranked = record({ kind: 'listwise', responses: ['A', 'C', 'B', 'D'] })
  const expected = ['AC', 'AB', 'AD', 'CB', 'CD', 'BD'].map(([chosen, rejected]) => ({
    prompt,
    chosen,
    rejected,
  }))
  for (const format of ['rm', 'dpo'] as const) {
    assert.deepEqual(trainingRows(ranked, format), expected)
    const result = trainingExport(
      [record(sft, 'r2'), ranked, record({ ...pair, choice: 'neither' }, 'r3')],
      format,
    )
    assert.deepEqual(result, {
      count: 6,
      used: 1,
      skipped: 2,
      jsonl: expected.map((row) => JSON.stringify(row) + '\n').join(''),
    })
    const max = record({ kind: 'listwise', responses: Array.from('abcdefgh') })
    assert.equal(trainingRows(max, format).length, 28)
  }
  for (const responses of [[], ['A'], ['A', ' '], Array.from('abcdefghi')])
    reject({ kind: 'listwise', responses })
  assert.deepEqual(trainingExport([], 'raw'), { count: 0, used: 0, skipped: 0, jsonl: '' })
  const multiline = record({ kind: 'sft', response: '首行\n"后续"\\' })
  const { jsonl } = trainingExport([multiline], 'sft')
  assert.equal(jsonl.split('\n').length, 2)
  assert.deepEqual(JSON.parse(jsonl), { prompt, response: '首行\n"后续"\\' })
})

test('多维评分限定 2–12 个唯一命名维度和 1–5 整数，拒绝归一化后重名', () => {
  const label = { kind: 'dimensions', response, dimensions } as const
  const axis = (name: string, score = 1) => ({ name, score })
  const max = Array.from({ length: 12 }, (_, i) => axis(String(i).padStart(40, '0')))
  record({ ...label, dimensions: max })
  record({ ...label, dimensions: [axis('a'), axis('b', 5)] })
  for (const entries of [
    [],
    [axis('a')],
    [...max, axis('extra')],
    [axis('a'), axis(' ')],
    [axis('a'), axis('x'.repeat(41))],
    [axis('共情'), axis('共  情')],
    [axis('A'), axis('ａ')],
    [axis('𝐃'), axis('d')],
    [axis('foo'), axis('FOO')],
    [axis('a'), { ...axis('b'), comment: '备注' }],
  ])
    reject({ ...label, dimensions: entries })
  for (const score of [0, 6, -1, 1.5, NaN, '5', undefined])
    reject({ ...label, dimensions: [axis('a'), { name: 'b', score }] })
})

test('PPO、GRPO 必须绑定策略和批次，允许有限负奖、零奖与重复采样，组大小限制 2–8', () => {
  const ppo = { kind: 'ppo', ...rollout, response, reward: 0 } as const
  const sample = { response, reward: 0 }
  const group = { kind: 'grpo', ...rollout, responses: [sample, sample] } as const
  for (const reward of [-10000, 0, 0.01, 10000]) {
    record({ ...ppo, reward })
    const rows = trainingRows(record({ ...group, responses: Array(8).fill({ ...sample, reward }) }), 'grpo')
    assert.deepEqual(rows[0].relative_rewards, Array(8).fill(0))
    assert.deepEqual(rows[0].rewards, Array(8).fill(reward))
  }
  for (const reward of [-10000.1, 10000.1, -Infinity, Infinity, NaN, null, undefined, '0']) {
    reject({ ...ppo, reward })
    reject({ ...group, responses: [sample, { ...sample, reward }] })
  }
  for (const base of [ppo, group]) {
    for (const key of ['rolloutId', 'policy']) {
      for (const value of [undefined, '  ', 'x'.repeat(121)]) reject({ ...base, [key]: value })
    }
  }
  for (const responses of [
    [],
    [sample],
    Array(9).fill(sample),
    [sample, { ...sample, response: ' ' }],
    [sample, { ...sample, relative_reward: 5 }],
  ])
    reject({ ...group, responses })
})

test('组内奖励用总体标准差归一化，空组和零方差稳定，等值与顺序不改变', () => {
  assert.deepEqual(relativeRewards([]), [])
  assert.deepEqual(relativeRewards([5]), [0])
  assert.deepEqual(relativeRewards([0, 0, 0]), [0, 0, 0])
  assert.deepEqual(relativeRewards([-4, -4, -4]), [0, 0, 0])
  assert.deepEqual(relativeRewards([1, 1 + 1e-10]), [0, 0])
  assert.deepEqual(relativeRewards([0.1, 0.2, 0.3]), [-1.22474487, 0, 1.22474487])
  const values = [-2, -2, 4]
  assert.deepEqual(relativeRewards(values), [-0.70710678, -0.70710678, 1.41421356])
  assert.deepEqual(relativeRewards([12, 0, 0]), [1.41421356, -0.70710678, -0.70710678])
  assert.deepEqual(values, [-2, -2, 4])
})

test('多轮轨迹必须从原话开始，客服或坐席逐轮作答，系统事件不算回复', () => {
  const label = { kind: 'trajectory', score: 100, steps } as const
  const [question, answer, second, human] = steps
  const system = { role: 'system', text: '转人工' } as const
  record({ ...label, steps: [question, answer, second, system, human] })
  const max = Array.from({ length: 30 }, () => [question, answer]).flat()
  record({ ...label, steps: max })
  for (const path of [
    [],
    [question, answer],
    [answer, question, second, human],
    [second, answer, question, human],
    [question, answer, system, human],
    [question, system, second, human],
    [question, answer, second, system],
    [question, answer, second, human, question],
    [question, answer, second, { role: 'tool', text: 'ok' }],
    [question, answer, second, { ...human, text: ' ' }],
    [question, answer, second, { ...human, model: 'fake' }],
    [...max, system],
  ])
    reject({ ...label, steps: path })
})

function dialogue(messages: Message[]): Session {
  return {
    id: 's',
    name: '轨迹',
    status: 'ended',
    agentId: 'agent',
    channel: 'chat',
    createdAt: 1,
    updatedAt: 2,
    intents: [],
    messages,
  }
}
const message = (id: string, role: Message['role'], text: string, turnId?: string): Message => ({
  id,
  role,
  text,
  turnId,
  createdAt: 1,
})

test('打断片段保留在原轮，不能预填为标准答案、评分或偏好候选，人工补答仍可采用', () => {
  const session = dialogue([
    { ...message('u1', 'user', prompt), caseInfo: { interrupted: true } },
    { ...message('a1', 'assistant', '快递目前在', 'u1'), interrupted: true, streaming: false },
  ])
  const read = () => buildTurns({ sessions: [session], events: [], tasks: [] })[0]
  const turn = read()
  assert.equal(answerOf(turn), '')
  for (const kind of ['pointwise', 'dimensions', 'pairwise', 'listwise'] as const) {
    assert.deepEqual(example(kind, prompt, turn), example(kind, prompt))
  }
  assert.equal(turn.responses[0].text, '快递目前在')
  session.messages.push(message('agent', 'operator', response, 'u1'))
  assert.equal(answerOf(read()), response)
})

test('从选中用户消息提取轨迹，剔除旧轮迟到回执、无关系统消息和附件，仅保留角色与文本', () => {
  const session = dialogue([
    message('before', 'user', '旧轮'),
    {
      ...message('u1', 'user', ' ' + prompt),
      attachments: [{ name: '隐私', mime: 'text/plain', url: 'private' }],
    },
    message('system', 'system', '内部状态'),
    message('late', 'assistant', '旧消息迟到', 'before'),
    message('a1', 'assistant', response, 'u1'),
    message('u2', 'user', steps[2].text),
    message('handoff', 'system', '转人工', 'u2'),
    message('a2', 'operator', steps[3].text + ' '),
  ])
  assert.deepEqual(trainingSteps(session, 'u1'), [
    ...steps.slice(0, 3),
    { role: 'system', text: '转人工' },
    steps[3],
  ])
  assert.deepEqual(trainingSteps(session, 'a1'), [])
  assert.deepEqual(trainingSteps(session, 'missing'), [])
})

test('轨迹内前一轮的迟到回复不能当作下一轮的回答，系统回执也不能补全未回答轮次', () => {
  const start = [
    message('u1', 'user', prompt),
    message('a1', 'assistant', response, 'u1'),
    message('u2', 'user', steps[2].text),
  ]
  for (const role of ['assistant', 'operator'] as const) {
    const session = dialogue([...start, message('late', role, '第一轮的补充', 'u1')])
    assert.deepEqual(trainingSteps(session, 'u1'), [])
    session.messages.push(message('a2', role, '第二轮的回复', 'u2'))
    assert.deepEqual(trainingSteps(session, 'u1'), [])
    assert.deepEqual(trainingSteps(session, 'u2'), [steps[2], { role, text: '第二轮的回复' }])
  }
  const session = dialogue([...start, message('late', 'system', '第一轮回执', 'u1')])
  reject({ kind: 'trajectory', score: 100, steps: trainingSteps(session, 'u1') })
})

test('流式、空文本或超过 60 条的轨迹拒绝整组提取，不静默截断', () => {
  const messages = Array.from({ length: 30 }, (_, i) => [
    message('u' + i, 'user', prompt),
    message('a' + i, 'assistant', response, 'u' + i),
  ]).flat()
  assert.equal(trainingSteps(dialogue(messages), 'u0').length, 60)
  for (const extra of [
    message('late', 'assistant', '额外的回复', 'u29'),
    { ...message('stream', 'assistant', '生成中', 'u0'), streaming: true },
    message('empty', 'operator', ' ', 'u0'),
  ]) {
    const selected = extra.id === 'late' ? messages : messages.slice(0, 2)
    assert.deepEqual(trainingSteps(dialogue([...selected, extra]), 'u0'), [])
  }
})

test('指定轨迹末轮包含该轮回复，排除后续未完成内容，禁止手动样本夹带轮次 ID', () => {
  const session = dialogue([
    message('u1', 'user', prompt),
    message('r1', 'assistant', response, 'u1'),
    message('u2', 'user', steps[2].text),
    message('r2', 'operator', steps[3].text, 'u2'),
    message('u3', 'user', '谢谢'),
    { ...message('r3', 'assistant', '生成中', 'u3'), streaming: true },
  ])
  assert.deepEqual(trainingSteps(session, 'u1', 'u2'), steps)
  assert.deepEqual(trainingSteps(session, 'u1', 'gone'), [])
  assert.deepEqual(trainingSteps(session, 'u2', 'u1'), [])
  assert.deepEqual(trainingSteps(session, 'u1', 'r2'), [])
  assert.deepEqual(trainingSteps(dialogue(session.messages.slice(0, 4)), 'u1', 'u3'), [])
  reject({ kind: 'trajectory', score: 90, steps, endMessageId: 'u2' })
})

const handoff: DialogueStep = { role: 'system', text: '转人工' }
const reviewSteps: DialogueStep[] = [
  ...steps.slice(0, 3),
  { role: 'assistant', text: '本次需要人工处理。' },
  handoff,
  steps[3],
  { role: 'user', text: '新的地址已提交。' },
  { role: 'operator', text: '好的，已为您更新。' },
]
const trajectory = { kind: 'trajectory', steps: reviewSteps, score: 0 } as const
const marks: TrajectoryMark[] = [
  { turn: 3, verdict: 'unsure', note: '待核实处理结果' },
  { turn: 1, verdict: 'pass', note: '核对了物流记录' },
  {
    turn: 2,
    verdict: 'issue',
    key: true,
    issue: 'context',
    correction: '请先确认是否能改址。',
    note: '内部纠错备注',
  },
]

test('轨迹按片段内原话从 1 编号，保持多次回复、系统事件和人工接管的顺序', () => {
  assert.deepEqual(trainingTurns([]), [])
  assert.deepEqual(trainingTurns(reviewSteps), [
    { turn: 1, prompt, replies: [steps[1]] },
    { turn: 2, prompt: steps[2].text, replies: [reviewSteps[3], handoff, steps[3]] },
    { turn: 3, prompt: reviewSteps[6].text, replies: [reviewSteps[7]] },
  ])
  const segment = reviewSteps.slice(2)
  assert.deepEqual(
    trainingTurns(segment).map(({ turn, prompt }) => [turn, prompt]),
    [
      [1, steps[2].text],
      [2, reviewSteps[6].text],
    ],
  )
  assert.deepEqual(trainingTurns([steps[0], steps[1], steps[0]]), [
    { turn: 1, prompt, replies: [steps[1]] },
    { turn: 2, prompt, replies: [] },
  ])
})

test('逐轮标注允许稀疏评分，限制片段范围、唯一轮号、判定和问题分类', () => {
  assert.deepEqual(trajectoryIssues, [
    'intent',
    'context',
    'knowledge',
    'tool',
    'resolution',
    'tone',
    'compliance',
    'other',
  ])
  for (const issue of trajectoryIssues)
    record({ ...trajectory, marks: [{ turn: 3, verdict: 'issue', issue }] })
  for (const outcome of ['resolved', 'partial', 'unresolved', 'unknown'] as const)
    record({ ...trajectory, outcome })
  const pairs = Array.from({ length: 30 }, () => steps.slice(0, 2)).flat()
  const full = Array.from({ length: 30 }, (_, i) => ({ turn: i + 1, verdict: 'pass' as const }))
  record({ ...trajectory, steps: pairs, marks: full })
  reject({ ...trajectory, steps: pairs, marks: [...full, { turn: 31, verdict: 'pass' }] })
  for (const value of ['done', '', 0, null]) reject({ ...trajectory, outcome: value })
  for (const value of [null, {}, [marks[0], { ...marks[1], turn: 3 }]])
    reject({ ...trajectory, marks: value })
  for (const turn of [0, -1, 1.5, 4, '1', NaN, undefined])
    reject({ ...trajectory, marks: [{ turn, verdict: 'pass' }] })
  for (const mark of [
    { turn: 1 },
    { turn: 1, verdict: 'failed' },
    { turn: 1, verdict: 'issue' },
    { turn: 0, verdict: 'issue', issue: 'tone', correction: '改写' },
    { turn: 1, verdict: 'issue', issue: 'invalid' },
    { turn: 1, verdict: 'pass', key: 'yes' },
    { turn: 1, verdict: 'pass', reviewer: 'forged' },
  ])
    reject({ ...trajectory, marks: [mark] })
  for (const verdict of ['pass', 'unsure']) {
    reject({ ...trajectory, marks: [{ turn: 1, verdict, issue: 'tone' }] })
    reject({ ...trajectory, marks: [{ turn: 1, verdict, correction: '改写' }] })
  }
})

test('纠错和备注限制长度，纠错不得照抄本轮任一客服或坐席回复', () => {
  const issue = marks[2]
  record({ ...trajectory, marks: [{ ...issue, correction: '新'.repeat(12000), note: '备'.repeat(500) }] })
  for (const patch of [
    { correction: '  ' },
    { correction: '新'.repeat(12001) },
    { note: '备'.repeat(501) },
    { correction: reviewSteps[3].text },
    { correction: reviewSteps[3].text + '\n   ' + steps[3].text },
    { correction: '  ' + steps[3].text + '\n' },
  ])
    reject({ ...trajectory, marks: [{ ...issue, ...patch }] })
  // The comparison is local to the marked turn and excludes system events.
  record({ ...trajectory, marks: [{ ...issue, correction: handoff.text }] })
  record({ ...trajectory, marks: [{ ...issue, correction: response }] })
})

test('轨迹导出按轮次排序，不夹带来源或备注，原始格式保留私有审阅信息', () => {
  const base = { messages: reviewSteps.map(({ role, text }) => ({ role, content: text })), score: 0 }
  const saved = record({ ...trajectory, marks, outcome: 'partial' })
  const original = structuredClone(saved)
  const output = trainingExport([saved], 'trajectory')
  assert.deepEqual(JSON.parse(output.jsonl), {
    ...base,
    outcome: 'partial',
    turn_reviews: [
      { turn: 1, verdict: 'pass' },
      { turn: 2, verdict: 'issue', key: true, issue: 'context', correction: marks[2].correction },
      { turn: 3, verdict: 'unsure' },
    ],
  })
  assert.deepEqual(saved, original)
  assert.deepEqual(JSON.parse(trainingExport([saved], 'raw').jsonl), original)
  assert.deepEqual(trainingRows(record({ ...trajectory, outcome: 'unknown' }), 'trajectory'), [
    { ...base, outcome: 'unknown' },
  ])
  assert.deepEqual(trainingRows(record({ ...trajectory, marks: [marks[1]] }), 'trajectory'), [
    { ...base, turn_reviews: [{ turn: 1, verdict: 'pass' }] },
  ])
  assert.deepEqual(trainingRows(record(trajectory), 'trajectory'), [base])
  const sourced = trainingInputSchema.parse({
    ...input({ ...trajectory, marks: [], endMessageId: 'u3' }),
    source: { sessionId: 'private', messageId: 'u1' },
  })
  assert.deepEqual(trainingRows(sourced, 'trajectory'), [base])
})

test('修改轨迹只保留连续未变的前缀标注，即使后续文本相同也要重新评判', () => {
  const label = { ...trajectory, marks, outcome: 'resolved' as const }
  const original = structuredClone(label)
  assert.deepEqual(changeTrajectorySteps(label, structuredClone(reviewSteps)), label)
  const edit = (index: number, change: Partial<DialogueStep>) =>
    reviewSteps.map((step, i) => (i === index ? { ...step, ...change } : step))
  const verify = (next: DialogueStep[], turns: number[]) => {
    const changed = changeTrajectorySteps(label, next)
    assert.deepEqual(changed.steps, next)
    assert.equal(changed.outcome, undefined)
    assert.ok(Number.isNaN(changed.score))
    assert.deepEqual((changed.marks ?? []).map((m) => m.turn).sort(), turns)
    for (const mark of changed.marks ?? [])
      assert.deepEqual(
        mark,
        marks.find((m) => m.turn === mark.turn),
      )
    assert.equal(trainingInputSchema.safeParse(input(changed)).success, false)
    assert.deepEqual(label, original)
  }
  verify(edit(1, { text: '新的物流进度' }), [])
  verify(edit(2, { text: '后天再配送可以吗？' }), [1])
  verify(edit(3, { role: 'operator' }), [1])
  verify(edit(4, { text: '转接失败' }), [1])
  verify(edit(5, { text: '请稍后再试。' }), [1])
  verify(
    reviewSteps.filter((_, i) => i !== 4),
    [1],
  )
  verify(reviewSteps.slice(0, 6), [1, 2])
  verify([...reviewSteps, ...steps.slice(0, 2)], [1, 2, 3])
})
