import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import type { Generate } from '../models.ts'
import type { Session } from '../conversation.ts'
import type { KnowledgePrompt } from '../server/knowledgeQuery.ts'
import { createRuntime } from '../server/runtime.ts'
import { openStore } from '../server/store.ts'
import { firstVoicePhrase, type VoicePhrase } from '../server/turnVoice.ts'

const prefix = '您好，欢迎致电服务中心，'
const tail = '可以继续了。'
const full = prefix + tail
const output = (text = full) => ({ text, inputTokens: 5, outputTokens: 12 })
const stream: Generate = async ({ onToken }) => {
  onToken('您好，', 'stream')
  onToken('欢迎致电服务中心，', 'stream')
  onToken(tail, 'stream')
  return output()
}

function setup(t: TestContext, generate: Generate = stream, promptFilter?: () => KnowledgePrompt) {
  const dir = mkdtempSync(join(tmpdir(), 'turn-voice-'))
  const store = openStore(dir, false)
  const db = new DatabaseSync(join(dir, 'studio.sqlite'))
  const session: Session = {
    id: 's',
    name: 'sim',
    agentId: 'mia',
    channel: 'sim',
    status: 'active',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    intents: [],
    messages: [],
  }
  const { state } = store
  state.models.push({
    id: 'chat',
    provider: 'openai',
    kind: 'chat',
    model: 'fixture',
    name: 'test',
    stream: true,
    timeoutMs: 2000,
    baseUrl: 'http://localhost',
    maxTokens: 300,
    active: true,
    hasKey: false,
  })
  store.startSession(session)
  const runtime = createRuntime({ ...store, decrypt: (s) => s, generate, promptFilter })
  t.after(() => {
    runtime.close()
    db.close()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const saved = (): Session =>
    JSON.parse(String(db.prepare("SELECT body FROM sessions WHERE id='s'").get()!.body))
  const offered: string[] = []
  const send = (
    deliver: VoicePhrase = (_id, _turn, phrase) => {
      offered.push(phrase)
      return true
    },
    text = '您好',
  ) => runtime.send(session.id, text, [], { id: 'turn' }, undefined, deliver)
  const count = (type: string) => state.events.filter((e) => e.type === type).length
  return { state, db, session, runtime, send, offered, count, saved }
}

test('首短语 · 只拆可独立朗读的完整前缀，不误切小数、网址、工具或结构化内容', () => {
  assert.equal(firstVoicePhrase(full), prefix)
  assert.equal(firstVoicePhrase('Hello, welcome back, how can I help?'), 'Hello, welcome back,')
  assert.equal(firstVoicePhrase('Thanks for calling. Welcome!'), 'Thanks for calling.')
  assert.equal(firstVoicePhrase('这是一个完整的句子。'), '这是一个完整的句子。')
  for (const unsafe of [
    '太短了。',
    '很'.repeat(48) + '，',
    '订单金额是123.45元，',
    '请支付人民币9,999元，',
    '请访问https://example.com，',
    'customerservices.com,',
    '请访问customerservices.',
    '{"text":"您好，欢迎致电服务中心，"}',
    '<tool>您好，欢迎致电服务中心，',
    '调用函数读取数据，',
    'function arguments,',
    '[引用]第一章相关说明，',
  ])
    assert.equal(firstVoicePhrase(unsafe), undefined, unsafe)
})

test('首短语 · 先落库再同步转交，尾段在模型完成前不入库，早到下行与最终耗时均保留', async (t) => {
  let release!: () => void
  const wait = new Promise<void>((resolve) => {
    release = resolve
  })
  const f = setup(t, async (args) => {
    const answer = await stream(args)
    await wait
    return answer
  })
  const seen: { messageId: string; turnId: string; phrase: string; at: Session }[] = []
  const sent = f.send((messageId, turnId, phrase) => {
    seen.push({ messageId, turnId, phrase, at: f.saved() })
    return true
  })
  assert.equal(seen.length, 1)
  const first = seen[0]
  assert.equal(first.phrase, prefix)
  assert.equal(first.turnId, 'turn')
  assert.equal(first.at.messages[1].id, first.messageId)
  assert.equal(first.at.messages[1].text, prefix)
  assert.equal(first.at.messages[1].streaming, true)
  assert.equal(f.session.messages[1].text, prefix)
  const user = f.session.messages[0]
  user.caseInfo = { ...user.caseInfo, simDownlinkMs: 80 }
  release()
  await sent
  const [input, answer] = f.saved().messages
  assert.equal(answer.id, first.messageId)
  assert.equal(answer.text, full)
  assert.equal(answer.streaming, false)
  assert.equal(input.caseInfo?.voicePhrase?.characters, prefix.length)
  assert.equal(typeof input.caseInfo?.voicePhrase?.durationMs, 'number')
  assert.equal(input.caseInfo?.simDownlinkMs, 80)
  assert.equal(input.caseInfo?.model?.failed, false)
  assert.equal(typeof input.caseInfo?.latency, 'number')
  for (const name of ['voice.phrase_ready', 'model.first_token', 'response.generated', 'model.completed'])
    assert.equal(f.count(name), 1)
})

test('首短语 · 明确拒收后正常提交整段，不再尝试或计入已转交', async (t) => {
  const f = setup(t)
  let offers = 0
  await f.send(() => {
    offers++
    return false
  })
  assert.equal(offers, 1)
  assert.equal(f.saved().messages[1].text, full)
  assert.equal(f.saved().messages[0].caseInfo?.voicePhrase, undefined)
  assert.equal(f.count('response.generated'), 1)
})

test('首短语 · 非 SIM、缓冲提供方、受限会话、混合回复与工具结果均不提前转交', async (t) => {
  for (const reason of ['chat', 'buffered', 'brief', 'template', 'tool', 'review']) {
    const f = setup(
      t,
      reason === 'buffered'
        ? async ({ onToken }) => {
            onToken(full, 'buffered')
            return output()
          }
        : stream,
    )
    if (reason === 'chat') f.session.channel = 'chat'
    if (reason === 'brief') f.session.brief = { note: '按指定范围' }
    if (reason === 'review') f.state.policy.approval = 'all'
    if (reason === 'template') {
      const flow = f.state.flows[0]
      f.state.agents[0].flowId = flow.id
      flow.nodes = [
        { id: 'a', type: 'trigger', value: '*', x: 1, y: 1, label: '起始' },
        { id: 'b', type: 'reply', value: '转交失败', x: 2, y: 2, label: '本地回复' },
        { id: 'c', type: 'model', value: '模型', x: 3, y: 3, label: '生成' },
      ]
      flow.edges = [
        { id: '1', source: 'a', target: 'b' },
        { id: '2', source: 'b', target: 'c' },
      ]
    }
    await f.send(undefined, reason === 'tool' ? '查询订单 SC20260518' : '您好')
    assert.deepEqual(f.offered, [], reason)
    assert.equal(f.count('voice.phrase_ready'), 0)
    if (reason !== 'tool') assert.equal(f.saved().messages[1].text, full)
  }
})

test('首短语 · 暂停知识跨短语边界仅能整段检查，生成中新增限制也会阻止后文', async (t) => {
  for (const initiallySafe of [false, true]) {
    let safe = initiallySafe
    const f = setup(
      t,
      async (args) => {
        const result = await stream(args)
        safe = false
        return result
      },
      () => ({
        canStream: safe,
        isCurrent: () => true,
        filterCopies: (text) => (!safe && text === full ? '' : text),
      }),
    )
    await f.send()
    assert.deepEqual(f.offered, initiallySafe ? [prefix] : [])
    assert.ok(!JSON.stringify(f.saved()).includes(tail))
    assert.equal(f.count('model.completed'), 0)
    assert.equal(f.count('model.failed'), 1)
    if (initiallySafe) assert.equal(f.saved().messages[0].caseInfo?.interrupted, true)
  }
})

test('首短语 · 断流或终稿改写后仅保留已转交前缀，不生成替代回复', async (t) => {
  for (const reason of ['disconnect', 'rewrite']) {
    const f = setup(t, async (args) => {
      await stream(args)
      if (reason === 'disconnect') throw Error('断流')
      return output('不同的终稿。')
    })
    await f.send()
    const session = f.saved()
    assert.deepEqual(f.offered, [prefix])
    assert.deepEqual(
      session.messages.map((m) => m.text),
      ['您好', prefix],
    )
    assert.equal(session.messages[1].streaming, false)
    assert.equal(session.messages[0].caseInfo?.interrupted, true)
    assert.equal(session.messages[0].caseInfo?.model?.failed, true)
    assert.equal(session.pendingReply, undefined)
    assert.equal(f.count('response.generated'), 0)
    assert.equal(f.count('runtime.interrupted'), 1)
  }
})

test('首短语 · 打断后丢弃未确认的尾部，不接受模型晚到的内容', async (t) => {
  const f = setup(t, async (args) => {
    await stream(args)
    f.runtime.interrupt(f.session.id)
    args.onToken('晚到的句子。', 'stream')
    return output(full + '晚到的句子。')
  })
  await f.send()
  assert.deepEqual(f.offered, [prefix])
  assert.deepEqual(
    f.saved().messages.map((m) => m.text),
    ['您好', prefix],
  )
  assert.equal(f.saved().messages[0].caseInfo?.interrupted, true)
  assert.equal(f.count('runtime.interrupted'), 1)
  assert.equal(f.count('model.failed'), 0)
})

test('首短语 · 事务拒写时不提前交付，末次提交失败保持已转交前缀及计费', async (t) => {
  for (const event of ['voice.phrase_ready', 'response.generated']) {
    const f = setup(t)
    const final = event === 'response.generated'
    f.db.exec(`CREATE TRIGGER fail_voice BEFORE INSERT ON events
        WHEN json_extract(NEW.body,'$.type')='${event}'
        BEGIN SELECT RAISE(ABORT,'fixture_rejected'); END`)
    await assert.rejects(f.send(), /fixture_rejected/)
    const saved = f.saved()
    assert.equal(saved.pendingReply, undefined)
    assert.deepEqual(f.offered, final ? [prefix] : [])
    assert.deepEqual(
      saved.messages.filter((m) => m.role === 'assistant').map((m) => m.text),
      final ? [prefix] : [],
    )
    assert.ok(!saved.messages.some((m) => m.streaming))
    if (final) {
      assert.equal(saved.messages[0].caseInfo?.interrupted, true)
      assert.equal(saved.messages[0].caseInfo?.voicePhrase?.characters, prefix.length)
    }
    assert.deepEqual(JSON.parse(JSON.stringify(f.session)), saved)
    assert.equal(f.count('response.failed'), 1)
    assert.equal(f.count('model.completed'), final ? 1 : 0)
    assert.equal(f.count('response.generated'), 0)
  }
})

const parts = [
  prefix,
  '可以先说明您的需求，',
  '我会逐项回答您的问题。',
  '如果需要更多信息，',
  '您也可以继续提问。',
  '这一句等待最终确认。',
  tail,
]
const multi: Generate = async ({ onToken }) => {
  onToken(parts.join(''), 'stream')
  return output(parts.join(''))
}

test('连续短语 · 同一帧内按顺序交付增量，仅五次，逐次保存累计前缀', async (t) => {
  const f = setup(t, multi)
  const queued: string[] = []
  const checkpoints: Session[] = []
  await f.send((_id, _turn, phrase) => {
    queued.push(phrase)
    checkpoints.push(f.saved())
    return true
  })
  assert.deepEqual(queued, parts.slice(0, 5))
  const [input, answer] = f.saved().messages
  for (const [i, checkpoint] of checkpoints.entries()) {
    assert.equal(checkpoint.messages[1].id, answer.id)
    assert.equal(checkpoint.messages[1].streaming, true)
    assert.equal(checkpoint.messages[1].text, parts.slice(0, i + 1).join(''))
    const stats = checkpoint.messages[0].caseInfo?.voicePhrase
    assert.equal(stats?.count, i || undefined)
    if (i) assert.equal(stats?.durationMs, input.caseInfo?.voicePhrase?.durationMs)
  }
  assert.equal(input.caseInfo?.voicePhrase?.characters, queued.join('').length)
  assert.equal(input.caseInfo?.voicePhrase?.count, 5)
  assert.equal(answer.text, parts.join(''))
  assert.equal(f.count('voice.phrase_ready'), 5)
  assert.equal(f.count('voice.phrase_accepted'), 5)
  assert.equal(f.count('response.generated'), 1)
})

test('连续短语 · 队列拒收或抛错只尝试一次，余文留待终稿，断流时移除未接收部分', async (t) => {
  for (const outcome of ['declined', 'throw', 'disconnect']) {
    const f = setup(t, async (args) => {
      const result = await multi(args)
      if (outcome === 'disconnect') throw Error('上游已断开')
      return result
    })
    const seen: string[] = []
    await f.send((_id, _turn, phrase) => {
      seen.push(phrase)
      if (seen.length === 1) return true
      if (outcome === 'throw') throw Error('语音队列不可用')
      return false
    })
    const [input, answer] = f.saved().messages
    assert.deepEqual(seen, parts.slice(0, 2))
    assert.equal(input.caseInfo?.voicePhrase?.count, 1)
    assert.equal(input.caseInfo?.voicePhrase?.characters, prefix.length)
    assert.equal(answer.text, outcome === 'disconnect' ? prefix : parts.join(''))
    assert.equal(answer.streaming, false)
    assert.equal(f.count('voice.phrase_accepted'), 1)
    assert.equal(f.count('voice.phrase_declined'), 1)
    assert.equal(f.count('response.generated'), outcome === 'disconnect' ? 0 : 1)
  }
})

test('连续短语 · 第二个检查点拒写时不转交新文本，恢复最早的已接收回复', async (t) => {
  const f = setup(t, multi)
  f.db.exec(`CREATE TRIGGER fail_middle BEFORE INSERT ON events
        WHEN json_extract(NEW.body,'$.type')='voice.phrase_ready'
        AND json_extract(NEW.body,'$.data.characters')>${prefix.length}
        BEGIN SELECT RAISE(ABORT,'fixture_rejected'); END`)
  await assert.rejects(f.send(), /fixture_rejected/)
  assert.deepEqual(f.offered, [prefix])
  const [input, answer] = f.saved().messages
  assert.equal(input.caseInfo?.interrupted, true)
  assert.equal(input.caseInfo?.voicePhrase?.count, 1)
  assert.equal(answer.text, prefix)
  assert.equal(answer.streaming, false)
  assert.equal(f.count('response.generated'), 0)
  assert.equal(f.count('response.failed'), 1)
})

test('连续短语 · 模型改发整段快照或终稿之后继续发帧时不会重复转交', async (t) => {
  const f = setup(t, async ({ onToken }) => {
    onToken(prefix, 'stream')
    onToken(full, 'buffered')
    return output(prefix + full)
  })
  await f.send()
  assert.deepEqual(f.offered, [prefix])
  assert.equal(f.saved().messages[1].text, prefix)
  assert.equal(f.saved().messages[0].caseInfo?.interrupted, true)

  let late!: Parameters<Generate>[0]['onToken']
  const normal = setup(t, async (args) => {
    late = args.onToken
    return stream(args)
  })
  await normal.send()
  late(parts[1], 'stream')
  assert.deepEqual(normal.offered, [prefix])
  assert.equal(normal.saved().messages[1].text, full)
})
