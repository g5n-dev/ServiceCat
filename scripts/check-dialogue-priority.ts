import { expect, type Page } from '@playwright/test'
import type { State } from '../shared.ts'
import { speechFirst } from './dialogue-sample.ts'

// Run only in the disposable --nested --check demo, after the original
// request has finished. An older turn must not inherit a later rule edit.
export async function checkDialoguePriority(page: Page, state: () => Promise<State>) {
  const initial = await state()
  expect(initial.sessions).toHaveLength(1)
  const first = initial.sessions[0]
  const rules = first.intents
    .filter((i) => i.messageId)
    .toSorted((a, b) => a.rank! - b.rank!)
    .map((i) => initial.rules.find((r) => r.id === i.ruleId)!)
  expect(rules.map((r) => r.priority)).toEqual([50, 70, 60, 30])
  const names = rules.map((r) => r.name)
  const order = [names[3], ...names.slice(0, 3)]
  await page.keyboard.press('Escape')
  await page.goto('/studio#intents')
  await page.getByRole('button', { name: '优先级管理', exact: true }).click()
  const modal = page.getByRole('dialog')
  await modal.getByRole('group', { name: names[3], exact: true }).getByRole('spinbutton').fill('90')
  await modal.getByLabel('测试语句').fill(speechFirst)
  await modal.getByRole('button', { name: '预览排序', exact: true }).click()
  await expect(modal.locator('.ip-results li strong')).toHaveText(order)
  const preview = await state()
  expect(preview.tasks).toEqual(initial.tasks)
  expect(preview.rules).toEqual(initial.rules)
  await modal.getByRole('button', { name: '保存全部' }).click()
  await expect(modal).toHaveCount(0)

  const created = await page.request.post('/api/sessions', {
    data: { name: '调序复测', agentId: 'mia', channel: 'chat' },
  })
  expect(created.ok()).toBeTruthy()
  const { id } = await created.json()
  await page.goto('/studio#sessions/' + id)
  const draft = page.locator('.composer textarea')
  await draft.fill(speechFirst)
  const candidates = page.locator('.is-forecast .is-candidate')
  await expect(candidates).toHaveCount(4)
  await expect(candidates.first()).toContainText(names[3])
  await expect(candidates.first()).toContainText('优先级 90')
  await draft.press('Enter')

  async function inspect(labels: string[], levels: number[], starts: (string | null)[]) {
    for (const scope of ['.transcript', '.dr-dialog .dr-detail']) {
      const plan = page.locator(scope + ' .iq-plan')
      await expect(plan.locator('.iq-name bdi')).toHaveText(labels)
      await expect(plan.locator('.iq-weight')).toHaveText(levels.map((level) => '优先级 ' + level))
      const dispatch = () =>
        plan.locator('.iq-row').evaluateAll((rows) => rows.map((r) => r.getAttribute('data-dispatched')))
      await expect.poll(dispatch).toEqual(starts)
      if (scope === '.transcript') await plan.locator('.iq-replay').click()
    }
    await page.keyboard.press('Escape')
  }
  await expect(page.locator('.transcript .iq-row[data-rank="3"]')).toHaveAttribute(
    'data-status',
    'waiting_approval',
  )
  await expect(page.locator('.transcript .iq-row[data-rank="4"]')).toHaveAttribute('data-status', 'dependent')
  await inspect(order, [90, 50, 70, 60], ['1', '2', null, null])
  await page.goto('/studio#sessions/' + first.id)
  await page.reload()
  await inspect(names, [50, 70, 60, 30], ['1', '3', '4', '2'])

  const final = await state()
  function receipts(sessionId: string) {
    const intents = final.sessions.find((s) => s.id === sessionId)!.intents
    return final.events
      .filter((e) => e.sessionId === sessionId && e.type === 'execution.dispatched')
      .map((e) => intents.find((i) => i.id === e.intentId)?.type)
  }
  expect(receipts(first.id)).toEqual(['order.query', 'knowledge.query', 'order.address', 'logistics.query'])
  expect(receipts(id)).toEqual(['knowledge.query', 'order.query'])
  expect(final.tasks.filter((t) => t.sessionId === first.id)).toEqual(initial.tasks)
}
