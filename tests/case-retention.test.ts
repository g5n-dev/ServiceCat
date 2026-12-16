import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../server/store.ts'
import { createRuntime } from '../server/runtime.ts'
import { projectSession } from '../server/access.ts'
import { buildTurns, turnStatus } from '../turns.ts'
import { indexCases } from '../ruleCases.ts'

test('3,000 条事件滚出并重启后保留轮次版本和真实模型结果，客户与坐席不可见', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'servicecat-cases-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = openStore(dir, false)
  let calls = 0
  const runtime = createRuntime({
    ...store,
    decrypt: (s) => s,
    generate: async () => {
      if (calls++) throw new Error('仅限内测错误')
      return { text: '本地测试回答', inputTokens: 3, outputTokens: 4 }
    },
  })
  const summarize = (state: typeof store.state) => {
    const turns = buildTurns(state).sort((a, b) => a.ordinal - b.ordinal)
    const { buckets } = indexCases(turns)
    return {
      prompt: [...buckets.prompt.keys()],
      policy: [...buckets.policy.keys()],
      models: [...buckets.model].map(([id, group]) => [id, group.map((t) => t.ordinal)]),
      status: turns.map(turnStatus),
      latencies: turns.map((t) => t.latency),
    }
  }
  const before = await (async () => {
    try {
      store.startSession({
        id: 'rec',
        name: '回放',
        channel: 'chat',
        agentId: 'mia',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        status: 'active',
        messages: [],
        intents: [],
      })
      store.state.models.push({
        id: 'internal-test-id',
        name: '测试模型',
        model: 'test-model',
        provider: 'openai',
        baseUrl: 'http://localhost',
        kind: 'chat',
        active: true,
        hasKey: false,
        maxTokens: 128,
        timeoutMs: 5000,
        stream: true,
      })
      await runtime.send('rec', '你好')
      const mia = store.state.agents.find((a) => a.id === 'mia')!
      mia.prompt += '仅限内测提示词'
      store.state.policy.minConfidence = 0.11
      await runtime.send('rec', '下午好')
      await runtime.send('rec', '嗯嗯')
      const original = summarize(store.state)
      assert.equal(original.prompt.length, 2)
      assert.equal(original.policy.length, 2)
      assert.deepEqual(original.models, [['internal-test-id', [1, 2]]])
      assert.equal(original.status[1], '异常')
      assert.equal(original.status[2], '短回应')
      assert.ok(original.latencies.slice(0, 2).every((v) => typeof v === 'number'))
      for (let n = 0; n < 3002; n++) store.emit('fixture.rotation')
      store.save()
      assert.equal(store.state.events.length, 3000)
      return original
    } finally {
      runtime.close()
      store.close()
    }
  })()
  const reopened = openStore(dir, false)
  try {
    const { state } = reopened
    assert.ok(state.events.every((e) => e.type === 'fixture.rotation'))
    assert.deepEqual(summarize(state), before)
    const session = state.sessions[0]
    for (const role of ['agent', 'customer'] as const) {
      const view = JSON.stringify(projectSession({ id: 'viewer', name: 'viewer', role }, session))
      for (const secret of [
        ...before.prompt,
        ...before.policy,
        'internal-test-id',
        'test-model',
        '仅限内测',
        'caseInfo',
      ])
        assert.equal(view.includes(secret), false, secret)
    }
    assert.ok(!JSON.stringify(session.messages.filter((m) => m.role === 'user')).includes('仅限内测'))
  } finally {
    reopened.close()
  }
})
