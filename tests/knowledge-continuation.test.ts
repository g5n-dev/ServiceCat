import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { library } from '../server/knowledge.ts'
import { createRuntime } from '../server/runtime.ts'
import { openStore } from '../server/store.ts'

const article = {
  id: 'warranty',
  title: '耳机保修',
  keywords: ['耳机保修'],
  content: '售后凭证编号为 FRESH-987。',
  reviewAfterDays: 1,
  pauseWhenDue: true,
}
async function fixture(t: TestContext, mixed = false) {
  const dir = mkdtempSync(join(tmpdir(), 'sc-knowledge-continuation-'))
  let store = openStore(dir, false)
  const lib = library(dir, 'tenant')
  let now = Date.now()
  lib.save([{ ...article, sourceUpdatedAt: now }], true)
  const contexts: string[] = []
  function start() {
    return createRuntime({
      ...store,
      search: lib.search,
      promptFilter() {
        const filter = lib.promptFilter()
        return {
          filterCopies: (text) => filter.filterCopies(text, now),
          isCurrent: (scope, id, revision) => scope === 'tenant' && filter.isCurrent(id, revision, now),
        }
      },
      decrypt: () => assert.fail(),
      async generate({ messages }) {
        contexts.push(
          messages
            .filter((m) => m.role === 'assistant')
            .map((m) => m.content)
            .join('\n'),
        )
        return { text: '模拟答复', inputTokens: 1, outputTokens: 1 }
      },
    })
  }
  store.state.models.push({
    id: 'model',
    name: '本机模拟',
    provider: 'openai',
    model: 'fixture',
    kind: 'chat',
    baseUrl: 'http://localhost',
    active: true,
    hasKey: false,
    timeoutMs: 1000,
    maxTokens: 100,
    stream: false,
  })
  store.save(true)
  store.startSession({
    id: 's',
    name: '测试',
    agentId: 'mia',
    channel: 'voice',
    status: 'active',
    createdAt: now,
    updatedAt: now,
    messages: [],
    intents: [],
  })
  let runtime = start()
  t.after(() => {
    runtime.close()
    store.close()
    lib.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const pending = runtime.send('s', mixed ? '查订单 SC20260519，耳机保修多久' : '耳机保修多久')
  runtime.interrupt('s')
  await pending
  assert.ok(store.state.tasks.every((job) => job.status === 'completed'))
  assert.equal(store.getSession('s')!.messages.length, 1)
  await runtime.send('s', '继续')
  runtime.close()
  store.close()
  store = openStore(dir, false)
  runtime = start()
  const [original, input, reply] = store.getSession('s')!.messages
  assert.equal(input.caseInfo?.continuedFrom, original.id)
  assert.ok(reply.text.includes(article.content))
  assert.equal(reply.source?.scope, 'tenant')
  assert.equal(store.state.tasks.length, mixed ? 2 : 1)
  assert.ok(store.state.tasks.every((job) => job.attempts === 1))
  assert.deepEqual(
    input.caseInfo?.continuedIntentIds,
    store.getSession('s')!.intents.map((i) => i.id),
  )
  return {
    input,
    reply,
    job: store.state.tasks[0],
    pause() {
      now += 86400000
    },
    async followUp() {
      contexts.length = 0
      await runtime.send('s', '我刚才看到的凭证是什么')
      assert.equal(contexts.length, 1)
      return contexts[0]
    },
  }
}

test('查单和知识查询中断后继续，重开后追问保留有效引用，到期暂停只剔除知识片段', async (t) => {
  const { reply, pause, followUp } = await fixture(t, true)
  assert.ok(reply.card)
  assert.equal(await followUp(), reply.text)
  pause()
  const filtered = await followUp()
  assert.doesNotMatch(filtered, /FRESH-987/)
  assert.match(filtered, /SC20260519.*已发货/)
  assert.ok(reply.text.includes(article.content))
})

test('续接引用缺少来源、指错意图、跨会话或与原文不符时不能进入模型上下文', async (t) => {
  const { input, reply, job, followUp } = await fixture(t)
  const original = input.caseInfo!
  for (const change of [
    { continuedFrom: 'another' },
    { continuedIntentIds: undefined },
    { continuedIntentIds: ['wrong'] },
    { continuedIntentIds: [job.intentId, 'wrong'] },
    { continuedIntentIds: [job.intentId, job.intentId] },
  ]) {
    input.caseInfo = { ...original, ...change }
    assert.doesNotMatch(await followUp(), /FRESH-987/)
  }
  input.caseInfo = original
  job.sessionId = 'another'
  assert.doesNotMatch(await followUp(), /FRESH-987/)
  job.sessionId = 's'
  reply.text = '其他凭证 FRESH-987'
  assert.doesNotMatch(await followUp(), /FRESH-987/)
  reply.text = article.content
  assert.match(await followUp(), /FRESH-987/)
})
