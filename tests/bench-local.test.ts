import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import { benchmark, count, unique, verifyOrder, type Fixture } from '../scripts/bench-local.ts'
import type { Session } from '../shared.ts'

function run(script: string, ...args: string[]) {
  // V8 merges parent and child coverage by source URL and character offsets.
  // Keep the same TS transform in both, including the benchmark subprocesses.
  const loader = process.execArgv.includes('--experimental-transform-types')
    ? ['--experimental-transform-types']
    : ['--import', 'tsx']
  return JSON.parse(
    execFileSync(process.execPath, [...loader, 'scripts/' + script + '.ts', ...args], {
      encoding: 'utf8',
      timeout: 30000,
      stdio: ['ignore', 'pipe', 'pipe'],
    }),
  )
}

test('并发数大于会话数时，三阶段的 HTTP 与服务端样本一一对应，嵌套撤单仍待审批', () => {
  const report = run('bench', '3', '8', '--nested', '--timing')
  assert.equal(report.workers, 3)
  assert.deepEqual(report.nested, { turns: 3, completed: 6, waitingApproval: 3 })
  assert.equal(report.verified, 9)
  for (const stage of [report.create, report.partial, report.messages]) {
    assert.equal(stage.n, 3)
    assert.equal(stage.server.n, 3)
    assert.ok(stage.server.maxMs >= stage.server.p95Ms && stage.server.p95Ms >= 0)
    assert.equal('p99Ms' in stage.server, false)
  }
})

test('SSE 基准从首帧到断开核对快照、消息补丁、配置补丁和每份附件', () => {
  const report = run('bench-events', '3')
  assert.deepEqual(
    [report.initial.event, report.message.event, report.config.event],
    ['snapshot', 'patch', 'patch'],
  )
  assert.equal(report.verified.attachments, 3)
  assert.equal(report.verified.messages, 8)
  assert.equal(report.config.threshold, report.verified.threshold)
  assert.notEqual(report.initial.threshold, report.config.threshold)
})

test('独立进程压测核对三阶段分段样本及业务提交，子进程不输出凭证或业务内容', () => {
  const report = run('bench', '24', '4', '--split', '--nested')
  assert.equal(report.client, 'child process')
  assert.equal(report.verified, 72)
  assert.equal(report.nested.waitingApproval, 24)
  for (const stage of [report.create, report.partial, report.messages]) {
    for (const sample of [stage, stage.clientSetup, stage.dispatchWait, stage.fromDispatch, stage.server]) {
      assert.equal(sample.n, 24)
      assert.ok(sample.p95Ms >= 0)
    }
    const tail = stage.slowest5Percent
    assert.equal(tail.n, 2)
    assert.ok(
      Math.abs(tail.clientSetupPercent + tail.dispatchWaitPercent + tail.fromDispatchPercent - 100) < 0.02,
    )
  }
  assert.doesNotMatch(JSON.stringify(report), /cookie|secret|Bearer |SC202605|负载测试/i)
})

async function query({ post, state }: Fixture) {
  const { id } = await post<Session>('/sessions', { agentId: 'mia' })
  assert.deepEqual(await post('/sessions/' + id + '/messages', { text: '查订单 SC20260519' }), { ok: true })
  const session = state.sessions[0]
  const task = state.tasks[0]
  verifyOrder(session, 0, task, 'SC20260519')
  return { session, task }
}

test('benchmark rejects invalid workloads, duplicate IDs and empty IDs', () => {
  for (const value of ['0', '-1', '1.5', '', 'NaN', 'Infinity', '9007199254740992']) {
    assert.throws(() => count(value, 10, 'calls'), /positive integer/)
  }
  assert.equal(count(undefined, 10, 'calls'), 10)
  assert.throws(() => unique([{ id: 'A' }, { id: 'A' }], 'task'), /duplicate task/)
  assert.throws(() => unique([{ id: '' }], 'session'), /Missing/)
})

test('benchmark rejects a wrong status, a cross-session task, a retry and a duplicated reply', async () => {
  await benchmark(async (fixture) => {
    const { session, task } = await query(fixture)
    for (const changed of [
      { ...task, result: { ...(task.result as object), status: '未发货' } },
      { ...task, sessionId: 'other' },
      { ...task, attempts: 2 },
      { ...task, status: 'failed' },
    ])
      assert.throws(() => verifyOrder(session, 0, changed, 'SC20260519'), assert.AssertionError)
    const duplicate = structuredClone(session)
    duplicate.messages[1].text += '\n' + duplicate.messages[1].text
    assert.throws(() => verifyOrder(duplicate, 0, task, 'SC20260519'), assert.AssertionError)
  })
})

test('benchmark rejects success when memory diverges from committed rows and still closes the listener', async () => {
  let origin = ''
  const previous = [process.env.SERVICECAT_ADMIN_PASSWORD, process.env.SERVICECAT_MASTER_KEY]
  await assert.rejects(
    benchmark(async (fixture) => {
      const { session } = await query(fixture)
      origin = fixture.origin
      session.messages[1].text = 'uncommitted reply'
      return { verified: 1 }
    }),
    (error: Error) => error instanceof assert.AssertionError && error.message.includes('uncommitted reply'),
  )
  assert.deepEqual([process.env.SERVICECAT_ADMIN_PASSWORD, process.env.SERVICECAT_MASTER_KEY], previous)
  assert.ok(origin)
  await assert.rejects(fetch(origin + '/api/health', { signal: AbortSignal.timeout(2000) }), TypeError)
})
