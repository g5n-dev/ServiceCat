import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { newWorkspace } from './commitFixture'
import { expect, test, type Page } from '@playwright/test'

test('审批写入失败后，管理员重载页面仍应看到与 SQLite 一致的待审批状态', async ({ page }) => {
  const { file, prefix } = await newWorkspace(page)
  await page.goto(prefix + '/studio#executions')
  const guest = await page.context().newPage()
  await guest.goto(prefix + '/chat')
  await guest.getByRole('button', { name: '以访客身份咨询' }).click()
  await guest.getByLabel('输入消息').fill('取消订单 SC20260518')
  await guest.getByRole('button', { name: '发送', exact: true }).click()
  await expect(guest.locator('.portal-turn.assistant')).toContainText('需人工审批')
  const row = page.locator('button.op-jobs')
  await expect(row).toHaveCount(1)
  await expect(row.locator('.tag')).toHaveText('待审批')
  const taskId = await row.locator('code').innerText()
  expect(taskId).toMatch(/^[a-f0-9-]{36}$/)
  await row.click()
  await page.getByRole('button', { name: '批准执行', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('SC20260518')

  const db = new DatabaseSync(file)
  try {
    const persisted = db.prepare("SELECT json_extract(body, '$.status') AS status FROM jobs WHERE id=?")
    expect(persisted.get(taskId)?.status).toBe('waiting_approval')
    // The app writes via another connection, so a SQLite TEMP trigger would never fire.
    // Scope this one to the new tenant's single task and remove it before refreshing.
    db.exec(`CREATE TRIGGER test_abort_approval BEFORE INSERT ON events
      WHEN json_extract(NEW.body, '$.type')='execution.approved'
       AND json_extract(NEW.body, '$.taskId')='${taskId}'
      BEGIN SELECT RAISE(ABORT,'test_approval_write_failed'); END`)
    try {
      const failed = page.waitForResponse(
        (r) =>
          r.url().endsWith(prefix + '/api/tasks/' + taskId + '/approve') && r.request().method() === 'POST',
      )
      await dialog.getByRole('button', { name: '确认批准执行' }).click()
      expect((await failed).status()).toBe(400)
      await expect(dialog.getByRole('alert')).toContainText('test_approval_write_failed')
    } finally {
      db.exec('DROP TRIGGER test_abort_approval')
    }

    await page.reload()
    await expect(row.locator('code')).toHaveText(taskId)
    await expect(row.locator('.tag')).toHaveText(/^(待审批|排队中)$/)
    expect(persisted.get(taskId)?.status).toBe('waiting_approval')
    const approvalCount = db.prepare(
      "SELECT count(*) AS n FROM events WHERE json_extract(body, '$.type')='execution.approved'",
    )
    expect(approvalCount.get()?.n).toBe(0)
    const visible = await row.locator('.tag').innerText()
    expect(visible, 'SQLite 仍为 waiting_approval，工作台应保持待审批').toBe('待审批')
  } finally {
    db.close()
  }
})

test('人工接待写入失败后，访客原样重试，确认回执须对应一条已落库消息', async ({ page }) => {
  const { file, prefix } = await newWorkspace(page)
  await page.goto(prefix + '/chat')
  await page.getByRole('button', { name: '以访客身份咨询' }).click()
  await page.getByRole('button', { name: '转人工', exact: true }).click()
  await expect(page.getByRole('button', { name: '已转人工' })).toBeDisabled()
  const draft = page.getByLabel('输入消息')
  const marker = '访客重试-' + randomUUID().slice(0, 8)
  await draft.fill(marker)
  const send = async () => {
    const response = page.waitForResponse(
      (r) =>
        r.url().includes(prefix + '/api/client/sessions/') &&
        r.url().endsWith('/messages') &&
        r.request().method() === 'POST',
    )
    await page.getByRole('button', { name: '发送', exact: true }).click()
    return response
  }
  const db = new DatabaseSync(file)
  try {
    const count = db.prepare(
      "SELECT count(*) AS n FROM sessions, json_each(sessions.body,'$.messages') AS m WHERE json_extract(m.value,'$.text')=?",
    )
    db.exec(`CREATE TRIGGER fail_visitor_message BEFORE INSERT ON events
       WHEN json_extract(NEW.body,'$.type')='message.user'
       BEGIN SELECT RAISE(ABORT, 'test_visitor_write_failed'); END`)
    try {
      const failed = await send()
      expect(failed.status()).toBe(400)
      await expect(page.getByText('test_visitor_write_failed', { exact: true })).toBeVisible()
      await expect(draft).toHaveValue(marker)
      expect(count.get(marker)?.n).toBe(0)
    } finally {
      db.exec('DROP TRIGGER fail_visitor_message')
    }
    const retried = await send()
    expect(retried.ok()).toBe(true)
    await expect(draft).toHaveValue('')
    const persisted = count.get(marker)?.n
    await page.reload()
    await expect(page.locator('.portal-turn.user').filter({ hasText: marker })).toHaveCount(1)
    expect(persisted, '回复成功时消息就必须已经写入 SQLite').toBe(1)
  } finally {
    db.close()
  }
})

test('新建会话回滚后重试，工作台、数据库和创建事件都只有一条', async ({ page }) => {
  const { file, prefix } = await newWorkspace(page)
  const db = new DatabaseSync(file)
  const name = '重试建会话' + randomUUID().slice(0, 8)
  const submit = async () => {
    const response = page.waitForResponse(
      (r) => r.url().endsWith(prefix + '/api/sessions') && r.request().method() === 'POST',
    )
    await page.getByRole('button', { name: '开始会话' }).click()
    return response
  }
  try {
    await page.goto(prefix + '/studio#sessions')
    await page.getByRole('button', { name: '新建会话', exact: true }).click()
    const input = page.getByLabel('访客名称')
    await input.fill(name)
    db.exec(`CREATE TRIGGER fail_start BEFORE INSERT ON events
    WHEN json_extract(NEW.body,'$.type')='session.started'
    BEGIN SELECT RAISE(ABORT,'test_start_failed'); END`)
    const failed = await submit()
    db.exec('DROP TRIGGER fail_start')
    expect(failed.status()).toBe(400)
    await expect(page.getByRole('dialog')).toContainText('test_start_failed')
    await expect(input).toHaveValue(name)
    expect(db.prepare('SELECT count(*) n FROM sessions').get()?.n).toBe(0)
    const current = await page.request.get(prefix + '/api/state')
    expect.soft((await current.json()).sessions).toHaveLength(0)
    const retried = await submit()
    expect(retried.status()).toBe(201)
    expect(retried.request().postDataJSON().clientSessionId).toBe(
      failed.request().postDataJSON().clientSessionId,
    )
    const { id } = await retried.json()
    expect(db.prepare('SELECT id FROM sessions').all()).toEqual([{ id }])
    expect(
      db.prepare("SELECT count(*) n FROM events WHERE json_extract(body,'$.type')='session.started'").get()
        ?.n,
    ).toBe(1)
    await expect(page.locator('.conversation-head h2')).toHaveText(name)
    await page.reload()
    await expect(page.locator('.conversation-head h2')).toHaveText(name)
  } finally {
    db.close()
  }
})

for (const [event, text] of [
  ['message.received', '查订单 SC20260519'],
  ['interaction.backchannel', '嗯'],
] as const) {
  test('智能接待写入失败保留草稿，原样重发后仅落库一次 · ' + event, async ({ page }) => {
    const { file, prefix } = await newWorkspace(page)
    const db = new DatabaseSync(file)
    const send = async () => {
      const response = page.waitForResponse(
        (r) => r.url().endsWith('/messages') && r.request().method() === 'POST',
      )
      await page.getByRole('button', { name: '发送', exact: true }).click()
      return response
    }
    try {
      await page.goto(prefix + '/chat')
      await page.getByRole('button', { name: '以访客身份咨询' }).click()
      const input = page.getByLabel('输入消息')
      await input.fill(text)
      db.exec(`CREATE TRIGGER fail_input BEFORE INSERT ON events
     WHEN json_extract(NEW.body,'$.type')='${event}'
     BEGIN SELECT RAISE(ABORT,'test_input_failed'); END`)
      const failed = await send()
      db.exec('DROP TRIGGER fail_input')
      expect(failed.status()).toBe(400)
      await expect(page.getByText('test_input_failed', { exact: true })).toBeVisible()
      await expect(input).toHaveValue(text)
      const clientId = failed.request().postDataJSON().clientMessageId
      const count = db.prepare(
        "SELECT count(*) n FROM sessions,json_each(sessions.body,'$.messages') m WHERE json_extract(m.value,'$.clientMessageId')=?",
      )
      expect(clientId).toBeTruthy()
      expect(count.get(clientId)?.n).toBe(0)
      const state = await (await page.request.get(prefix + '/api/state')).json()
      expect.soft(state.sessions[0].messages).toHaveLength(0)
      expect.soft(state.tasks).toHaveLength(0)
      const retried = await send()
      expect(retried.ok()).toBeTruthy()
      expect(retried.request().postDataJSON().clientMessageId).toBe(clientId)
      expect(count.get(clientId)?.n).toBe(1)
      expect(
        db.prepare("SELECT count(*) n FROM events WHERE json_extract(body,'$.type')=?").get(event)?.n,
      ).toBe(1)
      await expect(input).toHaveValue('')
      await page.reload()
      await expect(page.locator('.portal-turn.user p')).toHaveText([text])
      const hasOrder = event === 'message.received'
      if (hasOrder) await expect(page.locator('.portal-turn.assistant')).toContainText('已发货')
      expect(db.prepare('SELECT count(*) n FROM jobs').get()?.n).toBe(hasOrder ? 1 : 0)
    } finally {
      db.close()
    }
  })
}

test('撤单完成写入失败时双端只报回滚，重试重新审批后只产生一次成功回执', async ({ page, context }) => {
  const { file, prefix } = await newWorkspace(page)
  const guest = await context.newPage()
  await page.goto(prefix + '/studio#executions')
  await guest.goto(prefix + '/chat')
  const press = (p: Page, name: string) => p.getByRole('button', { name, exact: true }).click()
  await press(guest, '以访客身份咨询')
  await guest.getByLabel('输入消息').fill('取消订单 SC20260518')
  await press(guest, '发送')
  await expect(guest.locator('.portal-turn.assistant')).toContainText('需人工审批')
  await page.locator('button.op-jobs').click()
  const act = async (name: string) => {
    await press(page, name)
    const modal = page.getByRole('dialog')
    await expect(modal).toContainText('SC20260518')
    await modal.getByRole('button', { name: '确认' + name, exact: true }).click()
    await expect(modal).toHaveCount(0)
  }
  const db = new DatabaseSync(file)
  const completed = db.prepare(
    "SELECT count(*) n FROM events WHERE json_extract(body,'$.type')='execution.completed'",
  )
  const receipts = guest.locator('.portal-turn.system')
  try {
    db.exec(`CREATE TRIGGER fail_finish BEFORE INSERT ON events
     WHEN json_extract(NEW.body,'$.type')='execution.completed'
     BEGIN SELECT RAISE(ABORT,'test_complete_failed'); END`)
    await act('批准执行')
    await expect(page.locator('.op-detail')).toContainText('本地操作已回滚')
    await expect(receipts).toHaveCount(1)
    await expect(receipts).toContainText('本地操作已回滚')
    expect(completed.get()?.n).toBe(0)
    const state = await (await page.request.get(prefix + '/api/state')).json()
    expect(state.orders).toContainEqual(expect.objectContaining({ id: 'SC20260518', status: '未发货' }))
    db.exec('DROP TRIGGER fail_finish')
    await act('重试')
    await expect(page.getByRole('button', { name: '批准执行', exact: true })).toBeVisible()
    expect(completed.get()?.n).toBe(0)
    await act('批准执行')
    await expect(receipts.last()).toContainText('SC20260518 已取消')
    await guest.reload()
    await expect(receipts).toHaveCount(2)
    await expect(receipts.filter({ hasText: '已取消' })).toHaveCount(1)
    expect(completed.get()?.n).toBe(1)
  } finally {
    db.close()
  }
})

test('预算保存失败不改变生效值，保留输入并可原样重试', async ({ page }) => {
  const { file, prefix } = await newWorkspace(page)
  const db = new DatabaseSync(file)
  const budget = async () => (await (await page.request.get(prefix + '/api/state')).json()).settings.budget
  try {
    const original = await budget()
    const next = String(original + 123)
    await page.goto(prefix + '/studio#billing')
    await page.getByRole('button', { name: '设置单价与预算' }).click()
    const dialog = page.getByRole('dialog')
    const field = dialog.getByLabel(/工作空间预算/)
    await field.fill(next)
    const save = () => dialog.getByRole('button', { name: '保存设置' }).click()
    db.exec(`CREATE TRIGGER fail_setting BEFORE INSERT ON events
     WHEN json_extract(NEW.body,'$.type')='config.settings.saved'
     BEGIN SELECT RAISE(ABORT,'test_budget_failed'); END`)
    await save()
    await expect(dialog).toContainText('test_budget_failed')
    await expect(field).toHaveValue(next)
    expect(await budget()).toBe(original)
    db.exec('DROP TRIGGER fail_setting')
    await save()
    await expect(dialog).toHaveCount(0)
    await page.reload()
    await page.getByRole('button', { name: '设置单价与预算' }).click()
    await expect(field).toHaveValue(next)
    expect(
      db
        .prepare("SELECT count(*) n FROM events WHERE json_extract(body,'$.type')='config.settings.saved'")
        .get()?.n,
    ).toBe(1)
  } finally {
    db.close()
  }
})

test('任务入队回滚后不残留待执行任务，访客看到未执行提示并可重新发起', async ({ page }) => {
  const { file, prefix } = await newWorkspace(page)
  const db = new DatabaseSync(file)
  const ask = async () => {
    await page.getByLabel('输入消息').fill('查询订单 SC20260519')
    await page.getByRole('button', { name: '发送', exact: true }).click()
  }
  try {
    await page.goto(prefix + '/chat')
    await page.getByRole('button', { name: '以访客身份咨询' }).click()
    const reply = page.locator('.portal-turn.assistant')
    db.exec(`CREATE TRIGGER fail_queue BEFORE INSERT ON events WHEN json_extract(NEW.body,'$.type')='execution.queued'
          BEGIN SELECT RAISE(ABORT,'test_queue_failed'); END`)
    const sent = page.waitForResponse((r) => r.url().endsWith('/messages') && r.request().method() === 'POST')
    await ask()
    await sent
    db.exec('DROP TRIGGER fail_queue')
    const count = db.prepare('SELECT count(*) n FROM jobs')
    expect(count.get()?.n).toBe(0)
    expect((await (await page.request.get(prefix + '/api/state')).json()).tasks).toHaveLength(0)
    await expect(reply).toContainText('任务未执行')
    await expect(page.getByLabel('输入消息')).toHaveValue('')
    await page.reload()
    await expect(reply).toContainText('任务未执行')
    await ask()
    await expect(reply.last()).toContainText('已发货')
    expect(count.get()?.n).toBe(1)
    expect(
      db.prepare("SELECT count(*) n FROM events WHERE json_extract(body,'$.type')='execution.created'").get()
        ?.n,
    ).toBe(1)
  } finally {
    db.close()
  }
})
