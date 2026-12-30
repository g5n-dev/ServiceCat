import { once } from 'node:events'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import express from 'express'
import { expect, test, type Page } from '@playwright/test'
import type { State } from '../shared'
import { buildTurns, turnStatus } from '../turns'
import { newWorkspace } from './commitFixture'
import { defaultOrchestration } from '../voiceOrchestration'
import { defaultPlanner } from '../planning'

// Repeated real-audio runs launch a fresh browser for each worker. Include
// context creation in the same time budget as the rest of the voice fixture.
test.describe.configure({ timeout: 90000 })

async function setupVoice(page: Page) {
  test.skip(process.env.SERVICECAT_TEST_VOICE !== '1', '需要本机 Rust、Whisper 和系统音色')
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const post = async (route: string, data: object) => {
    const response = await page.request.post(api + route, { data })
    expect(response.ok()).toBeTruthy()
    return response
  }
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  const baseUrl = 'http://127.0.0.1:' + (process.env.SERVICECAT_VOICE_PORT || 4321) + '/v1'
  for (const [kind, model] of [
    ['asr', 'whisper-base'],
    ['tts', 'macos-say'],
  ]) {
    await post('/models', {
      kind,
      model,
      name: model,
      baseUrl,
      provider: 'openai',
      active: true,
      voice: 'Tingting',
    })
  }
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      const ctx = new AudioContext()
      await ctx.resume()
      const mic = ctx.createMediaStreamDestination()
      window.addEventListener('play-sample', async (e) => {
        const { clips, gap } = (e as CustomEvent<{ clips: string[]; gap: number }>).detail
        const sounds = await Promise.all(
          clips.map((clip) => {
            const data = Uint8Array.from(atob(clip), (c) => c.charCodeAt(0))
            return ctx.decodeAudioData(data.buffer)
          }),
        )
        // Schedule against one audio clock. HTTP response time must not
        // determine whether the gate splits a negation from its verb.
        let start = ctx.currentTime + 0.05
        for (const sound of sounds) {
          const sample = ctx.createBufferSource()
          sample.buffer = sound
          sample.connect(mic)
          if (sounds.length === 1) return sample.start(start)
          const pcm = sound.getChannelData(0)
          const first = pcm.findIndex((x) => Math.abs(x) > 0.012)
          const last = pcm.findLastIndex((x) => Math.abs(x) > 0.012)
          if (first < 0) throw Error('本地合成音频为空')
          const offset = Math.max(0, first / sound.sampleRate - 0.02)
          const duration = Math.min(sound.duration, last / sound.sampleRate + 0.02) - offset
          sample.start(start, offset, duration)
          start += duration + gap / 1000
        }
      })
      return mic.stream
    }
  })

  async function play(text: string | string[], gap = 0) {
    const clips: string[] = []
    for (const part of Array.isArray(text) ? text : [text]) {
      const audio = await post('/models/speech', { text: part })
      clips.push((await audio.body()).toString('base64'))
    }
    await page.evaluate((detail) => window.dispatchEvent(new CustomEvent('play-sample', { detail })), {
      clips,
      gap,
    })
  }
  return { prefix, post, state, play }
}
test('连续语音里的否定和动作被分成两段时，保留两份终稿并先澄清', async ({ page }) => {
  const { prefix, state, play } = await setupVoice(page)
  await page.goto(prefix + '/studio#voice')
  await page.getByRole('button', { name: '关闭自动朗读' }).click()
  await page.getByRole('button', { name: '开始对话' }).click()
  await expect(page.getByRole('button', { name: '关闭麦克风' })).toBeVisible()
  await play(['不要。', '取消昨天的订单。'], 840)
  const users = page.locator('.caption.user')
  await expect(users.nth(0)).toContainText('不要', { timeout: 35000 })
  await expect(users.nth(1)).toContainText(/取消.*昨天.*订单/, { timeout: 35000 })
  await expect(page.locator('.caption.assistant').last()).toContainText('完整订单号')
  const snapshot = await state()
  const messages = snapshot.sessions[0].messages.filter((m) => m.role === 'user')
  const finals = snapshot.events.filter((e) => e.type === 'asr.completed' && e.data.model === 'whisper-base')
  expect(finals).toHaveLength(2)
  expect(messages.map((m) => m.clientMessageId)).toEqual(finals.map((e) => e.data.speechId))
  expect(snapshot.tasks).toEqual([])
  expect(snapshot.sessions[0].intents.some((i) => i.status === 'provisional')).toBe(false)
})
test('流式回复中说话，Rust 分段和 Whisper 识别后原轮仍保留，插话只查单一次', async ({ page }) => {
  const { prefix, post, state, play } = await setupVoice(page)
  // Hold a local model stream open while the audio travels through
  // AudioWorklet, the voice WebSocket, Rust VAD and local Whisper.
  const fragment = '请先打开灯泡的'
  const server = express()
    .post('/v1/chat/completions', (_req, res) => {
      res.type('text/event-stream')
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: fragment } }] }) + '\n\n')
    })
    .listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw Error('未启动本地模型服务')
    await post('/models', {
      kind: 'chat',
      model: 'fixture',
      name: '打断测试',
      provider: 'openai',
      active: true,
      stream: true,
      timeoutMs: 45000,
      baseUrl: 'http://127.0.0.1:' + addr.port + '/v1',
    })
    await page.goto(prefix + '/studio#voice')
    await page.getByRole('button', { name: '关闭自动朗读' }).click()
    await page.getByRole('button', { name: '开始对话' }).click()
    await expect(page.getByRole('button', { name: '关闭麦克风' })).toBeVisible()
    const input = page.getByPlaceholder('也可以输入文字与智能体对话')
    await input.fill('如何激活灯泡')
    await input.press('Enter')
    const replies = page.locator('.caption.assistant')
    await expect(replies.first()).toContainText(fragment)
    const [initial] = buildTurns(await state())
    expect(initial.responses[0].streaming).toBe(true)
    await play('你好，请你帮我查询一下昨天的订单，看看有没有发货。')
    await expect(page.locator('.caption.user').nth(1)).toContainText(/昨天.*订单/, { timeout: 35000 })
    await expect(replies.nth(1)).toContainText('SC20260518')
    await expect(replies.first()).toContainText('回复片段')
    const snapshot = await state()
    const turns = buildTurns(snapshot)
    expect(turns).toHaveLength(2)
    const [query, original] = turns
    expect(original.input.id).toBe(initial.input.id)
    expect(original.responses[0]).toMatchObject({
      id: initial.responses[0].id,
      text: fragment,
      streaming: false,
      interrupted: true,
    })
    expect(turnStatus(original)).toBe('已打断')
    expect(original.events.filter((e) => e.type === 'runtime.interrupted' && e.data.generation)).toHaveLength(
      1,
    )
    expect(query.events.some((e) => e.type === 'audio.speech.started' && e.data.engine === 'rust')).toBe(true)
    expect(
      query.events.filter((e) => e.type === 'asr.completed' && e.data.model === 'whisper-base'),
    ).toHaveLength(1)
    expect(snapshot.tasks).toHaveLength(1)
    expect(query.jobs[0]).toMatchObject({ attempts: 1, status: 'completed', capabilityId: 'order.query' })
  } finally {
    server.closeAllConnections()
    server.close()
  }
})

test('同一条 Rust 语音连接里，Whisper 确认回访后切换底噪参数并在关闭打断时识别退订', async ({ page }) => {
  const { prefix, post, state, play } = await setupVoice(page)
  const base = (await state()).interruption
  await post('/interruption', {
    ...base,
    phone: {
      opening: { ...base, noiseMultiplier: 3.3 },
      outbound: { ...base, mode: 'off', noiseMultiplier: 2.2 },
    },
  })
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const connections: string[] = []
  page.on('websocket', (socket) => connections.push(socket.url()))
  await page.goto(prefix + '/studio#voice?tab=phone')
  await button('关闭自动朗读').click()
  await button('呼出').click()
  await button('模拟呼出').click()
  await button('客户接听').click()
  await button('打开麦克风').click()
  await expect(button('关闭麦克风')).toBeVisible()
  await play('好的，请讲。')
  await expect(page.locator('.phone-phase')).toContainText('通话中', { timeout: 35000 })
  await expect(page.locator('.phone-policy')).toContainText('关闭打断')
  await expect(button('关闭麦克风')).toBeVisible()
  await play('现在不方便，请不要再给我打电话。')
  await expect(page.locator('.voice-stage h1')).toHaveText('已退订', { timeout: 35000 })
  const { sessions, tasks, events } = await state()
  expect(connections.filter((url) => url.includes('/voice'))).toHaveLength(1)
  expect(sessions[0].phone?.outcome).toBe('opted_out')
  expect(sessions[0].messages.filter((m) => m.role === 'user')).toHaveLength(2)
  expect(tasks).toHaveLength(0)
  expect(events.filter((e) => e.type === 'asr.completed' && e.data.model === 'whisper-base')).toHaveLength(2)
  const profiles = events.filter((e) => e.type === 'audio.configured').map((e) => e.data)
  expect(profiles).toHaveLength(2)
  expect(profiles).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ engine: 'rust', phoneStage: 'opening', noiseMultiplier: 3.3 }),
      expect.objectContaining({ engine: 'rust', phoneStage: 'outbound', noiseMultiplier: 2.2, mode: 'off' }),
    ]),
  )
})

test('本机语音编排从合成输入到转写、Ollama 与两段真实播放，运行图和回执一致', async ({ page }) => {
  test.skip(process.env.SERVICECAT_TEST_OLLAMA !== '1', '需要本机 Ollama 服务')
  test.setTimeout(135000)
  const { prefix, state, post, play } = await setupVoice(page)
  const agent = (await state()).agents[0]
  const { id: modelId } = await (
    await post('/models', {
      provider: 'ollama',
      baseUrl: 'http://127.0.0.1:11434',
      kind: 'chat',
      name: '语音验证',
      model: process.env.SERVICECAT_TEST_MODEL || 'qwen2.5:0.5b',
      maxTokens: 48,
      temperature: 0,
      stream: true,
    })
  ).json()
  await post('/agents', {
    ...agent,
    modelId,
    voiceOrchestration: { ...defaultOrchestration, trigger: 'all', delayMs: 0 },
  })
  await page.goto(prefix + '/chat')
  await page.getByRole('button', { name: '以访客身份咨询' }).click()
  await page.getByRole('button', { name: '语音咨询' }).click()
  await expect(page.getByRole('button', { name: '静音', exact: true })).toBeVisible()
  await play('我现在很着急，请问应该怎么办？')
  const receipts = async () =>
    (await state()).events
      .filter((event) => event.type === 'voice.playback' && event.data.manual === false)
      .map((event) => [event.data.part ?? 'reply', event.data.phase])
  await expect.poll(receipts, { timeout: 95000, intervals: [400, 800, 1200] }).toEqual([
    ['lead', 'playing'],
    ['lead', 'ended'],
    ['reply', 'playing'],
    ['reply', 'ended'],
  ])
  const snapshot = await state()
  const turns = buildTurns(snapshot)
  expect(turns).toHaveLength(1)
  const [{ input, session, responses, events }] = turns
  expect(input.caseInfo?.voicePair).toMatchObject({ merge: 'bridged', outcome: 'local', delivery: 'early' })
  expect(input.caseInfo?.model).toMatchObject({ id: modelId, failed: false })
  expect(responses.filter((m) => m.role === 'assistant')).toHaveLength(1)
  expect(events.some((e) => e.type === 'asr.completed')).toBe(true)
  expect(events.filter((e) => e.type === 'tts.completed').map((e) => e.data.part ?? 'reply')).toEqual([
    'lead',
    'reply',
  ])
  expect(snapshot.tasks).toHaveLength(0)
  await page.goto(prefix + '/studio#trace/' + session.id + '?view=path&turn=' + input.id + '&step=output')
  await expect(page.locator('.vg-node[data-node=output]')).toContainText('浏览器报告播完')
  await expect(page.locator('.vt-timing')).toContainText('接话开始回执')
  const pending = page.waitForEvent('download')
  await page.getByRole('button', { name: '导出诊断摘要' }).click()
  const report = await readFile(await (await pending).path(), 'utf8')
  const data = JSON.parse(report)
  expect(data.reports.lead.phase).toBe('ended')
  expect(data.reports.reply.phase).toBe('ended')
  expect(data.timings).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ label: '接话合成耗时', ms: expect.any(Number) }),
      expect.objectContaining({ label: '回答合成耗时', ms: expect.any(Number) }),
    ]),
  )
  expect(data.reports.gapMs).toBe(data.reports.reply.startMs - data.reports.lead.endMs)
  await expect(page.locator('.vt-timing')).toContainText('两段回执间隔')
  expect(report).not.toContain(input.text)
  expect(report).not.toContain(session.id)
  if (process.env.SERVICECAT_VOICE_SHOTS) {
    const dir = 'artifacts/voice-orchestration/'
    const run = test.info().repeatEachIndex
    const suffix = run ? '-' + (run + 1) : ''
    await mkdir(dir, { recursive: true })
    await writeFile(dir + 'live-voice-path' + suffix + '.json', report)
    const height = await page
      .locator('.vt-page')
      .evaluate((el) => el.scrollHeight + el.getBoundingClientRect().top)
    await page.setViewportSize({ width: 1440, height: Math.ceil(height) })
    await page.locator('.vt-page').evaluate((el) => el.scrollTo({ top: 0, behavior: 'instant' }))
    await page.screenshot({ path: dir + 'live-voice' + suffix + '.png', animations: 'disabled' })
  }
})

test('本机语音从 Whisper 进入独立规划 Agent，工具核实后播报一次，两张图能定位同一轮', async ({ page }) => {
  test.skip(process.env.SERVICECAT_TEST_OLLAMA !== '1', '需要本机 Ollama 服务')
  test.setTimeout(120000)
  const { prefix, state, post, play } = await setupVoice(page)
  const agent = (await state()).agents[0]
  const { id: modelId } = await (
    await post('/models', {
      kind: 'chat',
      provider: 'ollama',
      baseUrl: 'http://127.0.0.1:11434',
      model: process.env.SERVICECAT_TEST_MODEL || 'qwen2.5:0.5b',
      name: '本机独立规划',
      temperature: 0,
      stream: true,
      maxTokens: 128,
    })
  ).json()
  await post('/agents', {
    ...agent,
    modelId,
    voiceOrchestration: { ...defaultOrchestration, trigger: 'all', delayMs: 0 },
  })
  const p = await (
    await post('/planners', { ...defaultPlanner(agent.id), modelId, channel: 'voice', format: 'concise' })
  ).json()
  await page.goto(prefix + '/chat')
  await page.getByRole('button', { name: '以访客身份咨询' }).click()
  await page.getByRole('button', { name: '语音咨询' }).click()
  await expect(page.getByRole('button', { name: '静音', exact: true })).toBeVisible()
  await play('请问你们的营业时间？')
  await expect
    .poll(
      async () =>
        (await state()).events.filter((e) => e.type === 'voice.playback' && e.data.phase === 'ended').length,
      { timeout: 70000, intervals: [400, 800, 1200] },
    )
    .toBe(1)
  const snapshot = await state()
  const [turn] = buildTurns(snapshot)
  expect(turn.input.text).toMatch(/营业时间|工作时间/)
  expect(turn.input.caseInfo?.planning).toMatchObject({
    source: 'conversation',
    status: 'completed',
    profile: { id: p.id },
  })
  expect(turn.input.caseInfo?.voiceBypass).toBe('business')
  expect(turn.input.caseInfo?.voicePair).toBeUndefined()
  expect(turn.responses.filter((m) => m.role === 'assistant')).toHaveLength(1)
  expect(turn.responses.find((m) => m.role === 'assistant')?.text).toContain('9:00')
  expect(turn.jobs.map((j) => j.capabilityId)).toEqual(['knowledge.query'])
  expect(turn.events.some((e) => e.type === 'asr.completed')).toBe(true)
  expect(turn.events.filter((e) => e.type === 'model.completed').map((e) => e.data.stage)).toEqual([
    'planner_decomposition',
  ])
  expect(turn.events.filter((e) => e.type === 'tts.completed')).toHaveLength(1)
  await page.goto(prefix + '/studio#trace/' + turn.session.id + '?view=path&turn=' + turn.input.id)
  await expect(page.locator('.vg-node[data-node=planner]')).toContainText('规划 Agent')
  await page.locator('.vt-page').getByRole('button', { name: '规划执行链路' }).click()
  await expect(page.locator('.pl-result')).toContainText('真实对话')
  await expect(page.locator('.pl-result')).toContainText('9:00')
  await expect(page.locator('.pl-node[data-node=execute]')).toHaveAttribute('data-status', 'done')
  if (process.env.SERVICECAT_PLANNER_SHOTS)
    await page.screenshot({ path: 'artifacts/planner/voice.png', animations: 'disabled' })
})
