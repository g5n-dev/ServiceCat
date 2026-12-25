import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Message, Intent, Session, Task } from '../shared.ts'
import { frequencyQuery, frequencyReport } from '../server/frequency.ts'
import { prepareQuestions, type Corpus } from '../server/frequencyFacts.ts'
import { frequencyPageSize, type FrequencyQuery } from '../frequency.ts'

const now = 1_800_000_000_000
const day = 86_400_000
function message(id: string, text = '查订单 SC20260518', createdAt = now): Message {
  return { id, text, role: 'user', createdAt, turnId: id }
}
function session(id: string, messages: Message[]): Session {
  return {
    id,
    name: '示例',
    channel: 'sim',
    status: 'active',
    agentId: 'mia',
    intents: [],
    messages,
    createdAt: now,
    updatedAt: now,
  }
}
function corpus(...sessions: Session[]): Corpus {
  return { sessions, tasks: [], agents: [], rules: [], capabilities: [] }
}
function report(state: Corpus, overrides: Partial<FrequencyQuery> = {}) {
  return frequencyReport(state, frequencyQuery.parse({ dimension: 'question', ...overrides }), now)
}
function intent(id: string, messageId?: string): Intent {
  return {
    id,
    messageId,
    revision: 1,
    createdAt: now,
    status: 'completed',
    risk: 'low',
    confidence: 1,
    entities: {},
    type: 'order.query',
  }
}
function task(id: string, attempts: number, status: string, capabilityId = 'order.query'): Task {
  return {
    id,
    attempts,
    status,
    capabilityId,
    createdAt: now,
    updatedAt: now,
    input: {},
    intentId: 'i',
    sessionId: 'a',
  }
}

test('重试只增加执行次数，同轮多任务、迟到状态和同名跨会话意图按原输入归属', () => {
  const a = session('a', [message('1')])
  const b = session('b', [message('2', '发票怎么开')])
  a.intents.push(intent('i', '1'))
  b.intents.push(intent('i', '2'))
  const state = corpus(a, b)
  state.tasks.push(
    task('a', 3, 'failed'),
    task('b', 1, 'completed'),
    task('c', 1, 'uncertain'),
    task('d', 0, 'waiting_approval'),
    task('e', 1, 'completed', 'shipping.query'),
  )
  const first = report(state, { dimension: 'tool' })
  const row = first.rows[0]
  assert.deepEqual(
    [row.count, row.tasks, row.turns, row.sessions, row.failed, row.completed, row.uncertain],
    [5, 3, 1, 1, 1, 1, 1],
  )
  assert.equal(first.totals.attempts, 6)
  assert.deepEqual(
    first.related.question.map((x) => [x.key, x.count]),
    [['查询订单', 1]],
  )
  assert.equal(first.related.tool.length, 0)
  state.tasks[0].status = 'completed'
  a.intents[0].status = 'cancelled'
  const second = report(state, { dimension: 'tool' })
  assert.equal(second.rows[0].completed, 2)
  assert.equal(second.rows[0].failed, 0)
  assert.equal(second.related.intent.length, 0)
})

test('时间窗以提问为准，比较期和本期边界只计一次，样本最近六条，全部时间没有对照', () => {
  const a = session(
    'a',
    Array.from({ length: 9 }, (_, i) => message('m' + i, undefined, now - i * day)),
  )
  for (const days of [14, 15, -1]) a.messages.push(message('d' + days, undefined, now - days * day))
  a.messages.push({ ...message('hidden'), injected: true }, { ...message('clone'), inherited: true })
  const state = corpus(a)
  const result = report(state)
  assert.equal(result.totals.turns, 8)
  assert.equal(result.rows[0].previous, 2)
  assert.equal(result.rows[0].sessions, 1)
  assert.deepEqual(
    result.samples.map((m) => m.id),
    ['m0', 'm1', 'm2', 'm3', 'm4', 'm5'],
  )
  const all = report(state, { days: 0 })
  assert.equal(all.rows[0].previous, undefined)
  assert.equal(all.rows[0].turns, 11)
  assert.equal(report(state, { agentId: 'other' }).totals.turns, 0)
})

test('模型只统计有证据的工作区与已选语音模型；ASR 后到、更正与附和都不沿用旧问法', async () => {
  const input = message('m', '')
  input.caseInfo = {
    model: { id: 'chat1', name: 'Main', failed: false },
    voiceRouting: {
      mode: 'parallel',
      engine: 'cascade',
      provider: 'workspace',
      reason: 'disagreement',
      historyMessages: 0,
      durationMs: 6,
      candidates: [
        { engine: 'realtime', provider: 'dashscope', model: 'alt', status: 'discarded' },
        { engine: 'cascade', provider: 'workspace', model: 'myASR', status: 'selected' },
      ],
    },
  }
  const state = corpus(session('a', [input]))
  assert.equal(report(state).rows.length, 0)
  assert.deepEqual(
    report(state, { dimension: 'model' })
      .rows.map((x) => x.key)
      .sort(),
    ['ASR/myASR', 'chat/chat1'],
  )
  input.text = '查询订单 SC20260519'
  await prepareQuestions(state.sessions, { dimension: 'question' }, now, () => false)
  assert.equal(report(state).selected?.label, '查询订单')
  input.text = '不要取消订单'
  assert.equal(report(state).selected?.label, '不要取消订单')
  input.caseInfo.backchannel = true
  assert.equal(report(state).rows.length, 0)
  assert.equal(report(state, { dimension: 'agent' }).rows[0].turns, 1)
})

test('旧示例意图归属没有显式轮次 ID 的示例输入，后续消息不抢走归属', () => {
  const demo = session('a', [{ ...message('legacy'), turnId: undefined }, message('next', '如何开票')])
  demo.demo = true
  demo.intents.push(intent('intent-SC-1'))
  const state = corpus(demo)
  state.tasks.push({ ...task('1', 1, 'completed'), intentId: 'intent-SC-1' })
  assert.equal(report(state).totals.turns, 0)
  const result = report(state, { dimension: 'tool', source: 'demo' })
  assert.equal(result.samples[0].id, 'legacy')
  assert.equal(result.related.question[0].key, '查询订单')
})

test('翻页与反向选择定位到当前名次，关联只取五项，不把查询条件当作新的总量范围', () => {
  const a = session(
    'a',
    Array.from({ length: frequencyPageSize + 2 }, (_, i) =>
      message('m' + i, '商品' + String.fromCharCode(0x4e20 + i) + '怎么退货'),
    ),
  )
  const state = corpus(a)
  const first = report(state)
  assert.equal(first.pages, 2)
  assert.equal(first.rows.length, frequencyPageSize)
  const tail = report(state, { page: 999 })
  assert.equal(tail.page, 1)
  assert.equal(tail.rows.length, 2)
  const selected = tail.rows[1].key
  const pinned = report(state, { selected })
  assert.equal(pinned.page, 1)
  assert.equal(pinned.selected?.key, selected)
  const search = report(state, { query: selected })
  assert.equal(search.groups, 1)
  assert.equal(search.totals.turns, frequencyPageSize + 2)
  assert.equal(report(state, { dimension: 'agent' }).related.question.length, 5)
})

test('第六名以后的关联问法仍可通过范围筛选查看，跨工具和比较期都按同一范围核对', () => {
  const a = session(
    'a',
    Array.from({ length: 15 }, (_, i) =>
      message('m' + i, '货品' + String.fromCharCode(0x4e20 + i) + '怎么退货'),
    ),
  )
  a.messages.push(message('prior', a.messages[0].text, now - day * 10))
  const state = corpus(a)
  for (const [i, input] of a.messages.entries()) {
    const id = 'i' + i
    a.intents.push(intent(id, input.id))
    state.tasks.push({ ...task('t' + i, 1, 'completed', i === 14 ? 'other' : 'order.query'), intentId: id })
  }
  const within = { dimension: 'tool' as const, key: 'order.query' }
  const summary = report(state, { dimension: 'tool', selected: within.key })
  assert.equal(summary.related.question.length, 5)
  const list = report(state, { dimension: 'question', within })
  assert.equal(list.groups, 14)
  assert.equal(list.totals.turns, 14)
  assert.equal(list.rows[0].previous, 1)
  const next = report(state, { dimension: 'question', within, page: 1 })
  assert.equal(next.rows.length, 2)
  assert.equal(next.related.tool[0].key, within.key)
  assert.equal(report(state, { within: { ...within, key: 'missing' } }).groups, 0)
})

test('并行轮次只统计实际采用的对话模型，排除全失败时的主路错误记录', () => {
  const input = message('m', '您好')
  const state = corpus(session('a', [input]))
  input.caseInfo = {
    modelDecision: {
      preferMs: 0,
      durationMs: 5,
      reason: 'first',
      candidates: [
        { id: 'big', name: 'larger', provider: 'openai', status: 'cancelled', durationMs: 5 },
        { id: 'small', name: 'smaller', provider: 'ollama', status: 'selected', durationMs: 5 },
      ],
    },
    interrupted: true,
  }
  const keys = () => report(state, { dimension: 'model' }).rows.map((x) => x.key)
  assert.deepEqual(keys(), ['chat/small'])
  input.caseInfo.modelDecision!.reason = 'failed'
  for (const candidate of input.caseInfo.modelDecision!.candidates) candidate.status = 'failed'
  input.caseInfo.model = { id: 'big', name: 'larger', failed: true }
  assert.deepEqual(keys(), [])
})

test('采用的转写计入模型统计，跳过和取消的候选不计入', () => {
  const input = message('handed-off')
  input.caseInfo = {
    voiceRouting: {
      mode: 'realtime',
      primary: 'realtime',
      output: 'workspace',
      engine: 'cascade',
      provider: 'workspace',
      reason: 'intent',
      historyMessages: 0,
      durationMs: 15,
      candidates: [
        { engine: 'cascade', provider: 'workspace', status: 'skipped', requested: false },
        { engine: 'realtime', provider: 'dashscope', model: 'rt', status: 'transcribed', requested: true },
      ],
    },
  }
  const data = corpus(session('handoff', [input]))
  assert.deepEqual(
    report(data, { dimension: 'model' }).rows.map((r) => r.key),
    ['dashscope/rt'],
  )
  input.caseInfo.voiceRouting!.candidates[1].status = 'cancelled'
  assert.equal(report(data, { dimension: 'model' }).rows.length, 0)
})
