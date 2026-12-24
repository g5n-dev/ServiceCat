import { expect, test } from '@playwright/test'
import { newWorkspace } from './commitFixture'
import type { VoiceDecision } from '../sim'
import type { State } from '../shared'

test('轮次保留并行仲裁明细，兼容旧事件且中英窄屏可读', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const longModel = 'gpt-realtime-' + 'a'.repeat(80)
  const choice: VoiceDecision = {
    mode: 'parallel',
    engine: 'cascade',
    provider: 'workspace',
    reason: 'changed',
    durationMs: 94,
    historyMessages: 6,
    candidates: [
      {
        engine: 'cascade',
        provider: 'workspace',
        model: 'whisper-fixture',
        status: 'selected',
        durationMs: 20,
      },
      { engine: 'realtime', provider: 'openai', model: longModel, status: 'discarded', durationMs: 91 },
    ],
  }
  // Enrich the real workspace snapshot without dialing or invoking providers.
  await page.addInitScript((choice: VoiceDecision) => {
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
                  simDownlinkMs: 186,
                  voicePhrase: { durationMs: 72, count: 2, characters: 19 },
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
            ],
          })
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
  }, choice)
  await page.goto(prefix + '/studio#quality?tab=metrics')
  const open = (text: string) => page.locator('.tm-item').filter({ hasText: text }).click()
  const route = page.getByRole('dialog').locator('.tt-route')
  const noOverflow = async () => {
    expect(
      await route.evaluate((el) =>
        [el, ...el.querySelectorAll('li')].every((node) => node.scrollWidth <= node.clientWidth + 1),
      ),
    ).toBeTruthy()
  }
  await open('状态变化')
  await expect(route).toContainText('双路并行')
  await expect(route.locator('.tt-delivery')).toContainText('首段入队72 ms')
  await expect(route.locator('.tt-delivery')).toContainText('增量入队段数2')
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
  await expect(route).toContainText('端到端 · openai · 按设备配置')
  await expect(route.getByRole('listitem')).toHaveCount(0)
  await expect(route).not.toContainText('历史消息')
  await expect(route.locator('.tt-delivery')).toContainText('模型音频队列峰值3.0 KiB')
  await expect(route.locator('.tt-delivery')).toContainText('Tvoice0 ms')
  await noOverflow()
  await page.keyboard.press('Escape')
  await open('事件已轮转')
  await expect(route.locator('[data-status=skipped]')).toContainText('已跳过')
  await expect(route.locator('[data-status=skipped] small')).toHaveText('—')
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '外观与语言' }).click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await page.keyboard.press('Escape')
  await open('状态变化')
  await expect(route).toContainText('Conversation or policy changed while waiting')
  await expect(route).toContainText('Prior messages sent to the real-time model · 6')
  await expect(route.locator('.tt-delivery')).toContainText('First phrase queued72 ms')
  await expect(route.locator('code').last()).toHaveText(longModel)
  await noOverflow()
})
