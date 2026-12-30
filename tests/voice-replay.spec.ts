import { once } from 'node:events'
import express from 'express'
import { expect, test } from '@playwright/test'
import type { State } from '../shared'
import { buildTurns } from '../turns'
import { newWorkspace } from './commitFixture'

test('打断的回复不会自动播报，下一轮手动朗读该片段仍归原轮次', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const provider = express().use(express.json())
  let first = true
  const spoken: string[] = []
  provider.post('/v1/chat/completions', (_req, res) => {
    res.type('text/event-stream')
    const content = first ? '未生成完的片段' : '新一轮的回复'
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n')
    // Keep the first invocation open until the user interrupts it.
    if (!first) res.end('data: [DONE]\n\n')
    first = false
  })
  provider.post('/v1/audio/speech', (req, res) => {
    spoken.push(req.body.input)
    // 10 ms of mono silence. Browser decoding uses no system speech service.
    const header = Buffer.from(
      '524946467400000057415645666d74201000000001000100401f0000401f0000010008006461746150000000',
      'hex',
    )
    res.type('audio/wav').send(Buffer.concat([header, Buffer.alloc(80, 128)]))
  })
  const server = provider.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw Error('本地模拟服务未启动')
    for (const kind of ['chat', 'tts']) {
      const result = await page.request.post(api + '/models', {
        data: {
          kind,
          provider: 'openai',
          name: kind,
          model: kind,
          baseUrl: 'http://127.0.0.1:' + addr.port + '/v1',
          active: true,
          stream: true,
        },
      })
      expect(result.status()).toBe(201)
    }
    const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
    await page.goto(prefix + '/studio#voice')
    const input = page.getByPlaceholder('也可以输入文字与智能体对话')
    const ask = async (text: string) => {
      await input.fill(text)
      await input.press('Enter')
    }
    await ask('你好')
    const replies = page.locator('.caption.assistant')
    await expect(replies.first()).toContainText('未生成完的片段')
    const replay = replies.first().getByRole('button', { name: '朗读' })
    await expect(replay).toHaveCount(0)
    await page.getByRole('button', { name: '打断', exact: true }).click()
    await expect(replay).toBeVisible()
    await expect(page.locator('.caption.user').first()).toContainText('回复已打断')
    await expect(replies.first()).toContainText('已打断 · 回复片段')
    await page.getByRole('button', { name: '关闭自动朗读' }).click()
    await ask('今天天气如何')
    await expect(replies.last()).toContainText('新一轮的回复')
    await expect(replies.last().getByRole('button', { name: '朗读' })).toBeVisible()
    expect(spoken).toEqual([])
    const [firstTurn, secondTurn] = buildTurns(await state()).reverse()
    const response = page.waitForResponse(
      (r) => r.url().endsWith(api + '/models/speech') && r.request().method() === 'POST',
      { timeout: 5000 },
    )
    await replay.click()
    const audio = await response
    expect(audio.ok()).toBeTruthy()
    expect(audio.request().postDataJSON().messageId).toBe(firstTurn.responses[0].id)
    expect(spoken).toEqual(['未生成完的片段'])
    const [latest, old] = buildTurns(await state())
    expect(latest.input.id).toBe(secondTurn.input.id)
    expect(latest.events.some((e) => e.type === 'tts.completed')).toBe(false)
    const speech = old.events.filter((e) => e.type === 'tts.completed')
    expect(speech).toHaveLength(1)
    expect(speech[0].traceId).toBe(firstTurn.traceId)
    expect(speech[0].data.turnId).toBe(firstTurn.input.id)
    expect(speech[0].data).toMatchObject({
      model: 'tts',
      provider: 'openai',
      voice: 'alloy',
      manual: true,
      attemptId: audio.request().postDataJSON().attemptId,
    })

    // The portal uses a different session and API prefix. Both responses
    // deliberately have identical text, so only the message ID is reliable.
    const guest = await page.context().newPage()
    await guest.goto(prefix + '/chat')
    await guest.getByRole('button', { name: '以访客身份咨询' }).click()
    const created = guest.waitForResponse('**/api/client/sessions')
    for (const text of ['您好', '再聊一句']) {
      const sent = guest.waitForResponse('**/api/client/sessions/*/messages')
      await guest.getByLabel('输入消息').fill(text)
      await guest.getByRole('button', { name: '发送', exact: true }).click()
      expect((await sent).ok()).toBeTruthy()
    }
    const { id } = await (await created).json()
    const portalReplies = guest.locator('.portal-turn.assistant')
    await expect(portalReplies).toHaveCount(2)
    const sound = guest.waitForResponse('**/api/client/models/speech')
    await portalReplies.first().getByTitle('朗读').click()
    const played = await sound
    expect(played.ok()).toBeTruthy()
    const [last, original] = buildTurns(await state()).filter((turn) => turn.session.id === id)
    expect(played.request().postDataJSON().messageId).toBe(original.responses[0].id)
    expect(original.events.find((e) => e.type === 'tts.completed')?.data).toMatchObject({
      turnId: original.input.id,
      manual: true,
      attemptId: played.request().postDataJSON().attemptId,
    })
    expect(last.events.some((e) => e.type === 'tts.completed')).toBe(false)

    // A cut made in another window still reaches the customer projection,
    // without exposing the private quality or prompt metadata.
    first = true
    await guest.getByLabel('输入消息').fill('你好，请接着讲之前的话题')
    await guest.getByRole('button', { name: '发送', exact: true }).click()
    await expect(portalReplies.last()).toContainText('未生成完的片段')
    await expect(portalReplies.last().getByTitle('朗读')).toHaveCount(0)
    const pending = (await state()).sessions.find((s) => s.id === id)!.pendingReply!
    const stop = await page.request.post(api + '/sessions/' + id + '/interrupt', {
      data: { turnId: pending.turnId },
    })
    expect(stop.ok()).toBeTruthy()
    await expect(portalReplies.last()).toContainText('已打断 · 回复片段')
    await guest.reload()
    await expect(guest.locator('.portal-turn.user').last()).toContainText('回复已打断')
    await expect(portalReplies.last()).toContainText('未生成完的片段')
    await expect(portalReplies.last().getByTitle('朗读')).toBeVisible()
    const projection = await (await guest.request.get(api + '/client/state')).json()
    const pair = projection.sessions[0].messages.slice(-2)
    expect(pair).toMatchObject([
      { role: 'user', interrupted: true },
      { role: 'assistant', interrupted: true },
    ])
    expect(pair[0]).not.toHaveProperty('caseInfo')
    expect(pair[1]).not.toHaveProperty('caseInfo')

    // The fragment is evidence for a reviewer, never a complete target answer.
    await page.goto(prefix + '/studio#quality?tab=metrics')
    await page.locator('.tm-item').filter({ hasText: pair[0].text }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.locator('.tm-copy')).toHaveText(pair[0].text)
    await expect(dialog.locator('.tm-answer')).toContainText('已打断 · 回复片段')
    await expect(dialog.locator('.tm-answer')).toContainText(pair[1].text)
    await dialog.getByRole('button', { name: '训练标注' }).click()
    const desk = page.locator('.ta-page')
    await expect(desk.locator('#ta-prompt')).toHaveValue(pair[0].text)
    await expect(desk.getByLabel('标准答案', { exact: true })).toHaveValue('')
    await expect(desk.getByRole('button', { name: '采用原回复' })).toHaveCount(0)
    await page.goBack()
    await expect(dialog.locator('.tm-answer')).toContainText(pair[1].text)
  } finally {
    server.closeAllConnections()
    server.close()
  }
})

test('消息尚未送达时点打断，收到会话回执后只打断同一输入，再次提问不重复处理', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  let count = 0
  const provider = express().post('/v1/chat/completions', (_req, res) => {
    const content = ++count === 1 ? '第一段' : '继续回答'
    res.type('text/event-stream')
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n')
    if (count > 1) res.end('data: [DONE]\n\n')
  })
  const server = provider.listen(0, '127.0.0.1')
  await once(server, 'listening')
  let release!: () => void
  const hold = new Promise<void>((resolve) => {
    release = resolve
  })
  try {
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw Error('本地模拟服务未启动')
    const configured = await page.request.post(api + '/models', {
      data: {
        kind: 'chat',
        provider: 'openai',
        name: 'local',
        model: 'loopback',
        baseUrl: 'http://127.0.0.1:' + addr.port + '/v1',
        active: true,
        stream: true,
      },
    })
    expect(configured.ok()).toBeTruthy()
    await page.goto(prefix + '/studio#voice')
    await page.getByRole('button', { name: '关闭自动朗读' }).click()
    const sent: string[] = []
    const cuts: unknown[] = []
    await page.route('**/sessions/*/messages', async (route) => {
      sent.push(route.request().postDataJSON().clientMessageId)
      if (sent.length === 1) await hold
      await route.continue()
    })
    page.on('request', (r) => {
      if (r.url().endsWith('/interrupt')) cuts.push(r.postDataJSON())
    })
    const input = page.getByPlaceholder('也可以输入文字与智能体对话')
    await input.fill('你好')
    await input.press('Enter')
    await expect.poll(() => sent.length).toBe(1)
    await page.getByRole('button', { name: '打断', exact: true }).click()
    expect(cuts).toHaveLength(0)
    release()
    await expect(page.locator('.caption.user')).toContainText('回复已打断')
    await expect(input).toHaveValue('')
    await input.fill('接着说')
    await input.press('Enter')
    await expect(page.locator('.caption.assistant').last()).toContainText('继续回答')
    const { sessions }: State = await (await page.request.get(api + '/state')).json()
    expect(sessions).toHaveLength(1)
    const inputs = sessions[0].messages.filter((m) => m.role === 'user')
    expect(inputs.map((m) => m.clientMessageId)).toEqual(sent)
    expect(inputs.map((m) => m.text)).toEqual(['你好', '接着说'])
    expect(cuts).toEqual([{ turnId: inputs[0].id }])
    expect(inputs[1].caseInfo?.interrupted).toBeUndefined()
    expect(count).toBe(2)
  } finally {
    release()
    server.closeAllConnections()
    server.close()
  }
})
