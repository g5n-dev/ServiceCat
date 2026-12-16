import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import {
  cardPayload,
  MissionCardError,
  sendMissionCard,
  validateTarget,
  type CardTarget,
  type MissionCard,
} from '../server/missionCards.ts'

const feishu: CardTarget = {
  provider: 'feishu',
  webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/fixture-feishu-123',
  secret: 'fixture-signing-key',
}
const wecom: CardTarget = {
  provider: 'wecom',
  webhook: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=fixture-wecom-123',
}
const card: MissionCard = {
  event: 'assigned',
  title: '售后 · 本周抽样',
  count: 12,
  note: '请于周五前完成',
  url: 'https://workspace.example/t/retail/studio#quality/review-42?tab=challenges',
}
const send = (target: CardTarget, transport: typeof fetch) =>
  sendMissionCard(target, card, new AbortController().signal, transport)

function safeError(error: unknown) {
  assert.ok(error instanceof MissionCardError)
  assert.doesNotMatch(error.message, /fixture-|private-detail/)
  return true
}

test('只接受对应平台完整官方地址，非法地址或企微签名均不会发送', async () => {
  validateTarget(feishu)
  validateTarget(wecom)
  const invalid: CardTarget[] = [
    { ...feishu, webhook: wecom.webhook },
    { ...wecom, webhook: feishu.webhook },
    { ...wecom, secret: feishu.secret },
    { ...feishu, secret: 'a\nb' },
    { ...feishu, secret: 'x'.repeat(257) },
    ...[
      feishu.webhook.replace('https:', 'http:'),
      feishu.webhook.replace('open.feishu.cn', 'open.feishu.cn.example'),
      feishu.webhook.replace('open.feishu.cn', 'open.feishu.cn@127.0.0.1'),
      feishu.webhook.replace('open.feishu.cn', 'open.feishu.cn:8443'),
      'https://open.feishu.cn/open-apis/bot/v2/hook/',
      feishu.webhook + '/extra',
      feishu.webhook + '#frag',
      feishu.webhook + '?x=1',
    ].map((webhook) => ({ ...feishu, webhook })),
    ...[
      wecom.webhook + '&key=duplicate',
      wecom.webhook + '&debug=1',
      wecom.webhook.replace('key=', 'other='),
      wecom.webhook + '%2Fmore',
      wecom.webhook.replace('fixture-wecom-123', ''),
    ].map((webhook) => ({ ...wecom, webhook })),
  ]
  let attempts = 0
  for (const target of invalid) {
    assert.throws(() => validateTarget(target), safeError)
    await assert.rejects(
      send(target, async () => {
        attempts++
        return Response.json({ code: 0 })
      }),
      safeError,
    )
  }
  assert.equal(attempts, 0)
})

test('飞书 2.0 纯文本与跳转按钮，按秒签名，未配置密钥时省略签名', (t) => {
  t.mock.method(Date, 'now', () => 1599360473999)
  const payload = cardPayload(
    { ...feishu, secret: 'demo' },
    { ...card, note: '<at id=all></at> [文本](https://example.org)' },
  )
  assert.ok('card' in payload)
  assert.equal(payload.msg_type, 'interactive')
  assert.equal(payload.card.schema, '2.0')
  assert.equal(payload.timestamp, '1599360473')
  // Independent OpenSSL HMAC vector for timestamp + LF + demo and empty input.
  assert.equal(payload.sign, 'l1N0gAcBjdwBvGm1xMjOF0XSyaLRpR7tuO5dHfhAYc8=')
  assert.match(payload.card.header.title.content, /12 题/)
  const elements = payload.card.body.elements
  assert.equal(elements[0].text.content, card.title)
  assert.ok(elements.every((e) => e.text.tag === 'plain_text'))
  assert.deepEqual(elements.find((e) => e.tag === 'button')?.behaviors, [
    { type: 'open_url', default_url: card.url },
  ])
  assert.doesNotMatch(JSON.stringify(payload), /fixture-|demo/)
  const unsigned = cardPayload({ ...feishu, secret: undefined }, card)
  assert.ok(!('sign' in unsigned) && !('timestamp' in unsigned))
})

test('企微文本通知的操作项与整张卡都指向租户深链，区分六种事件并限制标题长度', () => {
  const titles = new Set<string>()
  for (const event of ['assigned', 'reassigned', 'reminder', 'disputed', 'completed', 'test'] as const) {
    const payload = cardPayload(wecom, { ...card, event })
    assert.equal(payload.msgtype, 'template_card')
    const c = payload.template_card
    assert.equal(c.card_type, 'text_notice')
    assert.equal(c.main_title.title, card.title)
    assert.equal(c.sub_title_text, card.note)
    assert.deepEqual(c.card_action, { type: 1, url: card.url })
    assert.equal(c.jump_list[0].type, 1)
    assert.equal(c.jump_list[0].url, card.url)
    titles.add(c.main_title.desc)
    assert.doesNotMatch(JSON.stringify(payload), /fixture-/)
  }
  assert.equal(titles.size, 6)
  const long = cardPayload(wecom, { ...card, title: '🍊'.repeat(100) })
  assert.equal(Array.from(long.template_card!.main_title.title).length, 26)
})

test('拒绝无效跳转、负题数以及误粘贴到卡片中的密钥', () => {
  for (const change of [
    { url: 'javascript:alert(1)' },
    { url: 'https://a:b@workspace.example/' },
    { url: '/studio' },
    { url: feishu.webhook },
    { note: feishu.secret! },
    { count: -1 },
  ]) {
    assert.throws(() => cardPayload(feishu, { ...card, ...change }), safeError)
  }
})

test('仅发送一次 JSON POST，禁止重定向，核验对应平台的业务成功码', async () => {
  for (const [target, ack] of [
    [feishu, { code: 0, StatusCode: 0 }],
    [feishu, { StatusCode: 0 }],
    [wecom, { errcode: 0 }],
  ] as const) {
    let calls = 0
    await send(target, async (url, init) => {
      calls++
      assert.equal(url, target.webhook)
      assert.equal(init?.method, 'POST')
      assert.equal(init?.redirect, 'error')
      assert.equal(init?.credentials, 'omit')
      assert.equal(new Headers(init?.headers).get('content-type'), 'application/json')
      assert.ok(init?.signal)
      assert.doesNotMatch(String(init.body), /fixture-/)
      assert.match(String(init.body), /review-42/)
      return Response.json(ack)
    })
    assert.equal(calls, 1)
  }
})

test('不信任 HTTP 200、错误平台回执、矛盾成功码、畸形编码或上游错误文本', async () => {
  const detail = feishu.webhook + ' private-detail ' + feishu.secret
  for (const failure of [
    new Response(null, { status: 204 }),
    new Response(detail, { status: 302 }),
    new Response(detail, { status: 429 }),
    new Response(detail, { status: 500 }),
    new Response(detail),
    new Response(Uint8Array.of(0xff)),
    Response.json({ code: 0, StatusCode: 1 }),
    Response.json({ errcode: 0 }),
    Response.json({ code: '0' }),
    Response.json({ code: 19021, msg: detail }),
    Response.json({ code: 19022, msg: detail }),
    Response.json({ code: 19001, msg: detail }),
  ])
    await assert.rejects(
      send(feishu, async () => failure),
      safeError,
    )
  await assert.rejects(
    send(wecom, async () => Response.json({ code: 0 })),
    safeError,
  )
  await assert.rejects(
    send(wecom, async () => Response.json({ errcode: 93000, errmsg: detail })),
    safeError,
  )
  await assert.rejects(
    send(feishu, async () => {
      throw new TypeError(detail)
    }),
    safeError,
  )
})

test('声明长度和分块实际长度分别受限，超限即释放响应流', async () => {
  for (const declared of [true, false]) {
    let cancelled = false
    const stream = new ReadableStream({
      start(c) {
        if (!declared) {
          c.enqueue(new Uint8Array(16384))
          c.enqueue(new Uint8Array(1))
        }
      },
      cancel() {
        cancelled = true
      },
    })
    await assert.rejects(
      send(
        wecom,
        async () => new Response(stream, { headers: { 'content-length': declared ? '20000' : '1' } }),
      ),
      /响应过大/,
    )
    assert.ok(cancelled)
    assert.equal(stream.locked, false)
  }
})

test('取消不会泄露原因，等待响应体或建连时均有超时上限', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await assert.rejects(
    sendMissionCard(feishu, card, AbortSignal.abort(feishu.webhook), async () => {
      throw new Error('不得发送')
    }),
    /发送已取消/,
  )
  for (const cancel of [true, false]) {
    const controller = new AbortController()
    let released = false
    const pending = sendMissionCard(
      feishu,
      card,
      controller.signal,
      async () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode('{"code":0}'))
            },
            cancel() {
              released = true
            },
          }),
        ),
    )
    await setImmediate()
    if (cancel) controller.abort(new Error(feishu.webhook))
    else t.mock.timers.tick(8000)
    await assert.rejects(pending, cancel ? /发送已取消/ : /发送超时/)
    assert.ok(released)
  }
  const stalled = send(wecom, () => new Promise<Response>(() => {}))
  t.mock.timers.tick(8000)
  await assert.rejects(stalled, /发送超时/)
})
