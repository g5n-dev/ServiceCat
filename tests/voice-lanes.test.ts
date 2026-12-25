import { strict as assert } from 'node:assert'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { interruptionAction } from '../speech.ts'
import { signalAction, speechVerdict } from '../server/voiceSignals.ts'
import { voiceScheduler } from '../server/voiceScheduler.ts'
import { voiceReceipts } from '../server/voiceReceipt.ts'
import { voiceJournal } from '../server/voiceJournal.ts'
import { voiceHistory } from '../server/voiceRouting.ts'
import { voicePlan, type SimDevice } from '../sim.ts'
import type { Session } from '../conversation.ts'

test('两类主链路独立选择转写复核，问候候选只绑定级联预设', () => {
  for (const engine of ['cascade', 'realtime', 'parallel'] as const) {
    for (const observerProvider of [undefined, 'openai', 'dashscope'] as const) {
      const plan = voicePlan({ engine, observerProvider } as SimDevice)
      assert.equal(plan.primary, engine === 'realtime' ? engine : 'cascade')
      assert.equal(plan.greetingCandidate, engine === 'parallel')
      assert.equal(plan.observer, observerProvider)
    }
  }
})

test('Rust 的起声与终稿策略和浏览器规则对齐，语义判定一次且迟到不能重放', () => {
  for (const mode of ['semantic', 'immediate', 'off'] as const)
    for (const kind of ['onset', 'backchannel', 'stop', 'correct', 'normal', 'pending', 'empty'] as const)
      assert.equal(signalAction(mode, kind), interruptionAction(mode, kind, true))
  for (const mode of ['semantic', 'immediate', 'off'] as const)
    for (const kind of ['backchannel', 'correct', 'normal'] as const) {
      const actions: string[] = []
      const turn = new AbortController()
      const decide = speechVerdict(
        turn.signal,
        () => ({ mode, kind }),
        () => actions.push('discard'),
        () => actions.push('release'),
      )
      const first = decide('原始意图')
      assert.equal(decide('迟到的冲突'), first)
      turn.abort()
      decide('新消息')
      assert.deepEqual(
        actions,
        mode === 'semantic' && kind !== 'backchannel' ? ['discard', 'release'] : ['release'],
      )
      const stale = speechVerdict(turn.signal, () => ({ mode, kind }), assert.fail, assert.fail)
      assert.equal(stale('过期'), undefined)
    }
})

function job(id: string) {
  let release!: () => void
  const done = new Promise<void>((resolve) => {
    release = resolve
  })
  return { id, done, release, controller: new AbortController() }
}
test('慢请求不配合取消也不能锁住新上行，保留容量上限和新队列次序', async () => {
  const effects: string[] = []
  const lane = voiceScheduler<ReturnType<typeof job>>({
    async run({ id, done, controller }) {
      effects.push('run ' + id)
      await done
      controller.signal.throwIfAborted()
      effects.push('ok ' + id)
    },
    release(item) {
      effects.push('release ' + item.id)
    },
    interrupted(item, running) {
      effects.push('keep ' + item.id + ' ' + running)
    },
    failed() {
      assert.fail()
    },
  })
  const [a, b, c, d, e] = ['a', 'b', 'c', 'd', 'e'].map(job)
  assert.ok(lane.submit(a))
  assert.ok(lane.submit(b))
  lane.interrupt()
  assert.ok(lane.ready())
  assert.ok(a.controller.signal.aborted && b.controller.signal.aborted)
  assert.ok(lane.submit(c))
  assert.ok(lane.submit(d))
  assert.ok(!lane.submit(e))
  a.release()
  await setImmediate()
  assert.ok(lane.submit(e))
  assert.deepEqual(effects, ['run a', 'release a', 'release b', 'keep a true', 'keep b false', 'run c'])
  c.release()
  await setImmediate()
  lane.close()
  d.release()
  await setImmediate()
  assert.deepEqual(effects.slice(6), ['ok c', 'release c', 'run d', 'release d', 'release e'])
  assert.ok(!lane.ready() && !lane.submit(job('closed')))
})

test('迟到终稿只补原位，容量淘汰、人工替换和挂断后均不能回填或冒充业务提交', async () => {
  const session = { id: 's', messages: [], status: 'active' } as unknown as Session
  const events: string[] = []
  const journal = voiceJournal(
    session,
    {
      commitSession: (_, stage) => stage(),
      emit: (name) => {
        events.push(name)
      },
    },
    assert.fail,
  )
  const call = new AbortController()
  const create = voiceReceipts(call.signal)
  const entries = ['a', 'b', 'c'].map((id) => {
    const receipt = create()
    journal.interrupted(id, receipt, true)
    receipt.grace(() => receipt.finish(''))
    return receipt
  })
  assert.equal(entries[0].current(), '')
  session.messages[1].text = '手工校正'
  entries[2].finish('新问题')
  entries[2].finish('第二次结果')
  entries[1].finish('不能覆盖')
  await setImmediate()
  const late = create()
  journal.interrupted('d', late, true)
  call.abort()
  late.finish('不能回填')
  await setImmediate()
  assert.deepEqual(
    session.messages.map((m) => [m.role, m.text]),
    [
      ['user', ''],
      ['user', '手工校正'],
      ['user', '新问题'],
      ['user', ''],
    ],
  )
  assert.equal(events.filter((n) => n === 'asr.failed').length, 1)
  assert.equal(events.filter((n) => n === 'asr.completed').length, 1)
  assert.equal(events.filter((n) => n === 'runtime.interrupted').length, 4)
  assert.deepEqual(voiceHistory(session, { engine: 'realtime', provider: 'openai' } as SimDevice), [])
})

test('接管撤销旧回填权，即使坐席立即恢复自动也不能复活，后续录音仍可接收', async () => {
  const call = new AbortController()
  const receipts = voiceReceipts(call.signal)
  const prior = receipts()
  let expired = 0
  prior.grace(() => {
    expired++
  })
  receipts.revoke()
  assert.equal(expired, 1)
  assert.ok(prior.call.aborted)
  const fresh = receipts()
  assert.ok(!fresh.call.aborted)
  call.abort()
  assert.ok(fresh.call.aborted)
})
