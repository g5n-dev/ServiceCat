import { expect, test } from '@playwright/test'
import { newWorkspace } from './commitFixture'
import type { ModelDecision } from '../conversation'
import type { VoiceDecision } from '../sim'
import type { State } from '../shared'

test('轮次区分主引擎、回复方、问候候选及文本模型，兼容旧事件且中英窄屏可读', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const longModel = 'gpt-realtime-' + 'a'.repeat(80)
  const model: ModelDecision = {
    preferMs: 24,
    durationMs: 55,
    reason: 'timeout',
    candidates: [
      { id: 'main', name: 'deepseek-chat', provider: 'deepseek', status: 'cancelled', durationMs: 55 },
      {
        id: 'fast',
        name: 'qwen-flash-' + 'b'.repeat(80),
        provider: 'dashscope',
        status: 'selected',
        durationMs: 45,
        readyMs: 31,
      },
      { id: 'third', name: 'gpt-mini', provider: 'openai', status: 'failed', durationMs: 10 },
    ],
  }
  const choice: VoiceDecision = {
    mode: 'parallel',
    primary: 'cascade',
    output: 'workspace',
    engine: 'cascade',
    provider: 'workspace',
    reason: 'changed',
    trigger: 'workspace',
    input: 'asr',
    playback: 'tts',
    durationMs: 94,
    historyMessages: 6,
    candidates: [
      {
        engine: 'cascade',
        provider: 'workspace',
        model: 'whisper-fixture',
        requested: true,
        status: 'selected',
        durationMs: 20,
      },
      {
        engine: 'realtime',
        provider: 'openai',
        model: longModel,
        requested: true,
        status: 'discarded',
        durationMs: 91,
      },
    ],
  }
  // Enrich the real workspace snapshot without dialing or invoking providers.
  const snapshot = { choice, model }
  await page.addInitScript(({ choice, model }) => {
    const Source = window.EventSource
    window.EventSource = class extends Source {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init)
        this.addEventListener('snapshot', (e) => {
          const state: State = JSON.parse(e.data)
          const time = Date.now()
          const sessionId = 'route-test'
          state.sessions.push({
            id: sessionId,
            name: '路由验收',
            channel: 'sim',
            status: 'ended',
            agentId: 'mia',
            createdAt: time,
            updatedAt: time,
            intents: [],
            messages: [
              {
                role: 'user',
                id: 'saved',
                text: '状态变化',
                createdAt: time,
                caseInfo: {
                  voiceRouting: choice,
                  modelDecision: model,
                  simDownlinkMs: 186,
                  interruptedSpeech: '系统刚刚检索到…',
                  voicePhrase: {
                    durationMs: 72,
                    count: 3,
                    characters: 19,
                    windows: [
                      { target: 4, characters: 5, reason: 'target' },
                      { target: 8, characters: 4, reason: 'drain' },
                      { target: 16, characters: 10, reason: 'limit' },
                    ],
                  },
                },
              },
              { role: 'user', id: 'event', text: '超时回退', createdAt: time - 1 },
              {
                role: 'user',
                id: 'legacy',
                text: '历史记录',
                createdAt: time - 2,
                caseInfo: { modelQueuePeakBytes: 3072, simDownlinkMs: 0 },
              },
              {
                role: 'user',
                id: 'retained',
                text: '事件已轮转',
                createdAt: time - 3,
                caseInfo: {
                  voiceRouting: {
                    ...choice,
                    reason: 'policy',
                    historyMessages: 0,
                    candidates: [
                      choice.candidates[0],
                      { engine: 'realtime', provider: 'dashscope', status: 'skipped' },
                    ],
                  },
                },
              },
              {
                role: 'user',
                id: 'redirect',
                text: '终稿交由工作区',
                createdAt: time - 5,
                caseInfo: {
                  voiceRouting: {
                    mode: 'realtime',
                    primary: 'realtime',
                    output: 'workspace',
                    engine: 'cascade',
                    provider: 'workspace',
                    reason: 'intent',
                    guidance: { status: 'fallback', durationMs: 3, steps: ['intent'] },
                    trigger: 'transcript',
                    input: 'realtime',
                    playback: 'tts',
                    durationMs: 67,
                    historyMessages: 2,
                    candidates: [
                      { engine: 'cascade', provider: 'workspace', status: 'skipped', requested: false },
                      {
                        engine: 'realtime',
                        provider: 'dashscope',
                        status: 'transcribed',
                        requested: true,
                        model: 'qwen-omni-realtime',
                        voice: 'unplayed',
                        durationMs: 67,
                      },
                    ],
                  },
                },
              },
              {
                role: 'user',
                id: 'greeting',
                text: '采用问候候选',
                createdAt: time - 8,
                caseInfo: {
                  voiceRouting: {
                    ...choice,
                    output: 'native',
                    engine: 'realtime',
                    provider: 'openai',
                    reason: 'greeting',
                    trigger: 'greeting',
                    input: 'asr',
                    playback: 'audio',
                    candidates: [
                      { ...choice.candidates[0], status: 'transcribed' },
                      { ...choice.candidates[1], status: 'selected' },
                    ],
                  },
                },
              },
              {
                role: 'user',
                id: 'old-redirect',
                text: '旧版终稿转交',
                createdAt: time - 9,
                caseInfo: {
                  voiceRouting: {
                    mode: 'realtime',
                    engine: 'cascade',
                    provider: 'workspace',
                    reason: 'intent',
                    trigger: 'transcript',
                    input: 'realtime',
                    playback: 'tts',
                    durationMs: 61,
                    historyMessages: 0,
                    candidates: [
                      { engine: 'cascade', provider: 'workspace', status: 'selected' },
                      { engine: 'realtime', provider: 'openai', status: 'transcribed' },
                    ],
                  },
                },
              },
              {
                role: 'user',
                id: 'native',
                text: '直接回复问候',
                createdAt: time - 6,
                caseInfo: {
                  voiceRouting: {
                    mode: 'realtime',
                    engine: 'realtime',
                    provider: 'openai',
                    reason: 'greeting',
                    trigger: 'realtime',
                    input: 'realtime',
                    playback: 'audio',
                    durationMs: 52,
                    historyMessages: 0,
                    candidates: [
                      { engine: 'cascade', provider: 'workspace', status: 'skipped' },
                      {
                        engine: 'realtime',
                        provider: 'openai',
                        status: 'selected',
                        model: 'realtime-native',
                        voice: 'marin',
                        durationMs: 52,
                      },
                    ],
                  },
                },
              },
              {
                role: 'user',
                id: 'guided',
                text: '订单子流程',
                createdAt: time - 7,
                caseInfo: {
                  voiceRouting: {
                    mode: 'realtime',
                    engine: 'realtime',
                    provider: 'openai',
                    reason: 'guided',
                    trigger: 'realtime',
                    input: 'realtime',
                    playback: 'audio',
                    durationMs: 75,
                    historyMessages: 0,
                    guidance: {
                      status: 'applied',
                      early: true,
                      durationMs: 4,
                      steps: ['intent', 'order', 'logistics'],
                    },
                    candidates: [
                      { engine: 'cascade', provider: 'workspace', status: 'skipped' },
                      {
                        engine: 'realtime',
                        provider: 'openai',
                        status: 'selected',
                        model: 'realtime-native',
                        durationMs: 75,
                      },
                    ],
                  },
                },
              },
            ],
          })
          state.sessions.push({
            id: 'text-route',
            name: '文本仲裁',
            channel: 'chat',
            status: 'ended',
            agentId: 'mia',
            createdAt: time,
            updatedAt: time,
            intents: [],
            messages: [{ role: 'user', id: 'text', text: '文字模型回退', createdAt: time - 4 }],
          })
          state.events.push(
            {
              id: 'text-event',
              type: 'message.received',
              version: 1,
              sessionId: 'text-route',
              tenantId: 'fixture',
              traceId: 'text',
              time,
              data: { messageId: 'text' },
            },
            {
              id: 'model-event',
              type: 'model.arbitrated',
              version: 1,
              sessionId: 'text-route',
              tenantId: 'fixture',
              traceId: 'text',
              time,
              data: {
                turnId: 'text',
                preferMs: 0,
                durationMs: 0,
                reason: 'fallback',
                candidates: [
                  { ...model.candidates[0], status: 'failed', durationMs: 0 },
                  { ...model.candidates[1], readyMs: 0, durationMs: 0 },
                ],
              },
            },
          )
          for (const [id, type, evidence] of [
            ['onset', 'audio.speech.started', { source: 'vad', action: 'hold', kind: 'onset' }],
            ['confirm', 'voice.signal', { source: 'asr', action: 'interrupt', kind: 'correct' }],
            ['observer', 'voice.observed', { provider: 'dashscope', durationMs: 126, status: 'disagreed' }],
            ['receipt', 'sim.interrupted', { consumedBytes: 2560 }],
            ['restored', 'asr.restored', { realtime: false }],
            ['invalid', 'sim.interrupted', { consumedBytes: -1 }],
            ['unknown', 'voice.signal', { source: 'asr', action: 'constructor' }],
          ] as const) {
            state.events.push({
              id,
              type,
              version: 1,
              sessionId,
              tenantId: 'fixture',
              traceId: 'saved',
              time,
              data: { turnId: 'saved', ...evidence },
            })
          }
          for (const turnId of ['saved', 'event', 'legacy'])
            state.events.push({
              id: 'route-' + turnId,
              type: 'voice.arbitrated',
              version: 1,
              sessionId,
              tenantId: 'fixture',
              traceId: turnId,
              time,
              data:
                turnId === 'event'
                  ? {
                      turnId,
                      mode: 'parallel',
                      engine: 'cascade',
                      provider: 'workspace',
                      reason: 'timeout',
                      routing: {
                        durationMs: 350,
                        historyMessages: 0,
                        candidates: [
                          choice.candidates[0],
                          {
                            ...choice.candidates[1],
                            provider: 'dashscope',
                            model: 'qwen-omni-realtime',
                            status: 'timeout',
                            durationMs: 350,
                          },
                        ],
                      },
                    }
                  : {
                      turnId,
                      mode: 'realtime',
                      engine: 'realtime',
                      provider: 'openai',
                      reason: 'configured',
                    },
            })
          Object.defineProperty(e, 'data', { value: JSON.stringify(state) })
        })
      }
    }
  }, snapshot)
  await page.goto(prefix + '/studio#quality?tab=metrics')
  const open = (text: string) => page.locator('.tm-item').filter({ hasText: text }).click()
  const dialog = page.getByRole('dialog')
  const route = dialog.getByRole('region', { name: /语音仲裁|Voice routing decision/ })
  const models = dialog.getByRole('region', { name: /文本模型仲裁|Text model routing decision/ })
  const windows = route.locator('.tt-windows')
  const path = route.locator('.tt-trigger > div:not(.tt-guidance) dd')
  const guide = route.locator('.tt-guidance')
  const noOverflow = async () => {
    expect(
      await dialog
        .locator('.tt-route, .tt-route li, .tt-windows, .tt-windows dl > div')
        .evaluateAll(
          (nodes) => nodes.length > 0 && nodes.every((node) => node.scrollWidth <= node.clientWidth + 1),
        ),
    ).toBeTruthy()
  }
  await open('状态变化')
  await expect(route).toContainText('主引擎 · 级联 · 回复方 · 工作区对话')
  await expect(route).toContainText('请求记录不代表服务商已计费')
  await expect(route.locator('[data-status=discarded]')).toContainText('实时问候候选 · openai · 已发起请求')
  const controls = dialog.getByRole('region', { name: /语音控制记录|Voice control log/ })
  await expect(controls.getByRole('listitem')).toHaveCount(4)
  const timeline = dialog.locator('.tm-timeline')
  const allEvents = dialog.getByRole('button', { name: /全部事件|All events/ })
  if (await allEvents.isVisible()) await allEvents.click()
  await expect(timeline).toContainText('语音控制决策')
  await expect(timeline).toContainText('转写复核')
  await expect(timeline).toContainText('已补录打断轮次的转写')
  await expect(controls).toContainText(/VAD · 语音起点.*暂缓播放/)
  await expect(controls).toContainText(/本地语义判定 · 工作区 ASR · 用户纠正.*打断/)
  await expect(controls).toContainText(/独立转写复核 · DashScope.*识别不一致.*126 ms/)
  await expect(controls).toContainText(/打断时终端确认消耗.*2560 B/)
  await expect(controls.getByText('系统刚刚检索到…')).toBeHidden()
  await controls.getByText('打断时的生成片段（实际播出内容未知）').click()
  await expect(controls.getByText('系统刚刚检索到…')).toBeVisible()
  await expect(path).toHaveText(['工作区 ASR', '工作区对话', '工作区 TTS', '按工作区策略'])
  await expect(route.locator('.tt-delivery')).toContainText('首段入队72 ms')
  await expect(route.locator('.tt-delivery')).toContainText('增量入队段数3')
  await expect(windows).toContainText('目标 / 实际字符数')
  await expect(windows.locator('dt')).toHaveText(['4 / 5', '8 / 4', '16 / 10'])
  await expect(windows.locator('dd')).toHaveText(['达到目标', '播放队列已空', '扫描达到上限'])
  await expect(models).toContainText('仲裁耗时 · 55 ms')
  await expect(models).toContainText('优先窗口结束，采用最早可用的备选回复')
  await expect(models).toContainText('主模型优先窗口 24 ms')
  await expect(models.locator('strong')).toHaveText(model.candidates[1].name)
  await expect(models.locator('[data-status=cancelled]')).toContainText(
    /主模型.*deepseek-chat.*已取消.*55 ms/,
  )
  await expect(models.locator('[data-status=selected]')).toContainText(
    /备选模型 1.*qwen-flash.*已采用.*耗时 45 ms.*回复可用 31 ms/s,
  )
  await expect(models.locator('[data-status=failed]')).toContainText(/备选模型 2.*gpt-mini.*失败.*10 ms/)
  await expect(route.locator('.tt-delivery')).toContainText('Tvoice186 ms')
  await expect(route).toContainText('仲裁耗时 · 94 ms')
  await expect(route).toContainText('等待期间会话或策略发生变化')
  await expect(route).toContainText('提供给实时模型的历史消息 · 6')
  await expect(route.locator('[data-status=selected]')).toContainText(/whisper-fixture.*已采用.*20 ms/)
  await expect(route.locator('[data-status=discarded]')).toContainText(/openai.*gpt-realtime.*未采用.*91 ms/)
  await expect(route).not.toContainText('按设备配置')
  await page.setViewportSize({ width: 320, height: 720 })
  await noOverflow()
  await page.keyboard.press('Escape')
  await open('超时回退')
  await expect(route).toContainText('仲裁超时')
  await expect(route.locator('[data-status=timeout]')).toContainText(/dashscope.*qwen-omni.*350 ms/)
  await expect(route).toContainText('提供给实时模型的历史消息 · 0')
  await page.keyboard.press('Escape')
  await open('历史记录')
  await expect(models).toHaveCount(0)
  await expect(windows).toHaveCount(0)
  await expect(route).toContainText('端到端 · openai · 按设备配置')
  await expect(path).toHaveCount(0)
  await expect(route.getByRole('listitem')).toHaveCount(0)
  await expect(route).not.toContainText('历史消息')
  await expect(route.locator('.tt-delivery')).toContainText('模型音频队列峰值3.0 KiB')
  await expect(route.locator('.tt-delivery')).toContainText('Tvoice0 ms')
  await noOverflow()
  await page.keyboard.press('Escape')
  await open('采用问候候选')
  await expect(route).toContainText('主引擎 · 级联 · 回复方 · 实时模型')
  await expect(route.locator('[data-status=selected]')).toContainText('实时问候候选 · openai · 已发起请求')
  await expect(route.locator('[data-status=transcribed]')).toContainText('工作区 ASR')
  await expect(path).toHaveText(['工作区 ASR', '实时问候候选', '原生语音', '此路径不触发'])
  await noOverflow()
  await page.keyboard.press('Escape')
  await open('旧版终稿转交')
  await expect(route).toContainText('主引擎 · 端到端')
  await expect(route).not.toContainText('级联')
  await expect(route).not.toContainText('已发起请求')
  await expect(route).not.toContainText('请求记录不代表服务商已计费')
  await expect(dialog).not.toContainText('ASR')
  await expect(route.locator('[data-status=selected]')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await open('终稿交由工作区')
  await expect(route).toContainText('主引擎 · 端到端 · 回复方 · 工作区对话')
  await expect(route.locator('[data-status=skipped]')).toContainText('工作区 ASR · 未发起请求')
  await expect(dialog).not.toContainText('未提供识别分数')
  await expect(path).toHaveText(['实时模型转写', '实时转写分流', '工作区 TTS', '按工作区策略'])
  await expect(route.locator('[data-status=transcribed]')).toContainText('仅使用转写')
  await expect(route).not.toContainText('unplayed')
  await expect(route).toContainText('转写终稿交给工作区')
  await expect(guide).toContainText('已转工作区 · 3 ms')
  await expect(guide).not.toContainText('终稿前已生成候选')
  await noOverflow()
  await page.keyboard.press('Escape')
  await open('直接回复问候')
  await expect(path).toHaveText(['实时模型转写', '实时模型回复', '原生语音', '此路径不触发'])
  await expect(route).toContainText('marin')
  await expect(guide).toHaveCount(0)
  await noOverflow()
  await page.keyboard.press('Escape')
  await open('订单子流程')
  await expect(path).toHaveText(['实时模型转写', '实时模型回复', '原生语音', '只读子流程'])
  await expect(guide).toContainText('已注入 · 4 ms')
  await expect(guide).toContainText('终稿前已生成候选')
  await expect(guide).toContainText('意图判断 → 订单状态 → 物流状态')
  await noOverflow()
  await page.keyboard.press('Escape')
  await open('事件已轮转')
  await expect(route.locator('[data-status=skipped]')).toContainText('已跳过')
  await expect(route.locator('[data-status=skipped] small')).toHaveText('—')
  await page.keyboard.press('Escape')
  await open('文字模型回退')
  await expect(route).toHaveCount(0)
  await expect(models).toContainText('主模型失败，采用备选回复')
  await expect(models).toContainText('主模型优先窗口 0 ms')
  await expect(models.locator('[data-status=selected]')).toContainText('回复可用 0 ms')
  await expect(dialog.locator('.tm-step').filter({ hasText: '模型仲裁' })).toHaveCount(1)
  await noOverflow()
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '外观与语言' }).click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await page.keyboard.press('Escape')
  await open('状态变化')
  await expect(route).toContainText('Conversation or policy changed while waiting')
  await expect(route).toContainText('Primary engine · Cascade · Reply by · Workspace dialog')
  await expect(route).toContainText('Real-time greeting candidate · openai · Request started')
  await expect(controls).toContainText('Independent transcript cross-check · DashScope')
  if (await allEvents.isVisible()) await allEvents.click()
  await expect(timeline).toContainText('Voice control decision')
  await expect(timeline).toContainText('Independent transcript cross-check')
  await expect(timeline).toContainText('Transcript restored for interrupted turn')
  await expect(controls).toContainText('Transcripts differ')
  await expect(controls).toContainText('Hold playback')
  await expect(controls).toContainText('Device consumption at interruption')
  await expect(controls).toContainText('Generated fragment at interruption (playback unconfirmed)')
  await expect(route).toContainText('Prior messages sent to the real-time model · 6')
  await expect(route.locator('.tt-delivery')).toContainText('First phrase queued72 ms')
  await expect(route.locator('code').last()).toHaveText(longModel)
  await expect(windows.locator('dd')).toHaveText(['Target reached', 'Queue empty', 'Scan limit'])
  await expect(models).toContainText('Window expired. First available alternative selected')
  await expect(models).toContainText('Primary preference window 24 ms')
  await expect(models.locator('[data-status=selected]')).toContainText(
    /Alternative 1.*Selected.*Ready at 31 ms/s,
  )
  await noOverflow()
  await page.keyboard.press('Escape')
  await open('终稿交由工作区')
  await expect(path).toHaveText([
    'Real-time transcript',
    'Transcript routing',
    'Workspace TTS',
    'Workspace policy',
  ])
  await expect(route.locator('[data-status=transcribed]')).toContainText('Transcript only')
  await expect(route.locator('[data-status=skipped]')).toContainText('Workspace ASR · No request')
  await expect(guide).toContainText('Sent to workspace · 3 ms')
  await noOverflow()
  await page.keyboard.press('Escape')
  await open('订单子流程')
  await expect(guide).toContainText('Context applied · 4 ms')
  await expect(guide).toContainText('Draft ready before final transcript')
  await expect(guide).toContainText('Intent check → Order status → Shipment status')
  await noOverflow()
})
