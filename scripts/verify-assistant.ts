// Explicit opt-in integration check. Only talks to Ollama on this machine.
// The HTTP fixture creates and deletes a disposable workspace.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { environment } from '../tests/httpFixture.ts'
import type { CopilotProposal } from '../copilot.ts'

const scenarios: [string, CopilotProposal['target'], Record<string, string>][] = [
  ['上线门禁最少样本改为45', 'release', { minSamples: '45' }],
  ['质检抽样率改为25%', 'quality', { sampleRate: '25' }],
  ['评测卡片每次分发时用企业微信通知', 'delivery', { provider: 'wecom', assigned: 'true' }],
  ['门禁最少样本 70 且报告有效期 22 小时', 'release', { minSamples: '70', maxAgeHours: '22' }],
  ['开启独立审批', 'release', { requireApproval: 'true' }],
  ['如何设置上线门禁', 'guide', {}],
  ['将抽样率改成 125%', 'guide', {}],
  ['门禁至少评测 50 条，需要其他管理员审批', 'release', { minSamples: '50', requireApproval: 'true' }],
  [
    '用企业微信分发评测，60 分钟后提醒',
    'delivery',
    { provider: 'wecom', assigned: 'true', reminderMinutes: '60', reminder: 'true' },
  ],
  ['每 20 分钟质检一次，抽检 30%', 'quality', { intervalMinutes: '20', sampleRate: '30' }],
  ['将策略最低置信度调到 0.85', 'policy', { minConfidence: '0.85' }],
]
test('运营助手 · 真实本机 Ollama 字段核验', async (t) => {
  const { admin } = await environment(t)
  const { id: modelId } = await admin.call(
    '/models',
    {
      name: 'local Qwen',
      model: 'qwen2.5:0.5b',
      provider: 'ollama',
      baseUrl: 'http://127.0.0.1:11434',
      active: true,
      temperature: 0,
      stream: true,
    },
    201,
  )
  for (const [prompt, target, changes] of scenarios) {
    await t.test(prompt, async () => {
      const { proposal }: { proposal: CopilotProposal } = await admin.call('/copilot/suggest', {
        prompt,
        lang: 'zh-CN',
        context: 'policies / release',
        modelId,
      })
      assert.equal(proposal.target, target)
      assert.deepEqual(Object.fromEntries(proposal.changes.map((c) => [c.key, c.value])), changes)
    })
  }
})
