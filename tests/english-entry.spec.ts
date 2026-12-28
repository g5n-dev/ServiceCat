import { test, expect } from '@playwright/test'
import { newWorkspace } from './commitFixture'

const dictionary = /\/assets\/english-[^/]+\.js$/
test('窄屏英语包延迟时保留中文界面与客户草稿，撤回切换不会被迟到的英语包改回', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 })
  const { prefix } = await newWorkspace(page)
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  const requests: string[] = []
  await page.route(dictionary, async (route) => {
    requests.push(route.request().url())
    await held
    await route.continue()
  })
  await page.goto(prefix + '/chat')
  await page.getByRole('button', { name: '以访客身份咨询' }).click()
  await page.getByLabel('输入消息').fill('请保留这份草稿')
  await page.getByRole('button', { name: '外观与语言' }).click()
  expect(requests).toHaveLength(0)
  const choose = (name: string) => page.getByRole('radio', { name, exact: true }).check()
  const modal = page.getByRole('dialog')
  const loaded = page.waitForResponse(dictionary)
  try {
    await choose('English')
    await expect(modal).toHaveAccessibleName('外观与语言')
    await expect(modal).toContainText('正在加载英语')
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN')
    await choose('简体中文')
  } finally {
    release()
  }
  await loaded
  await expect(modal).toContainText('已保存在此浏览器中')
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN')
  await choose('English')
  await expect(modal).toHaveAccessibleName('Appearance & language')
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  await modal.getByRole('button', { name: 'Done' }).click()
  await expect(page.getByLabel('Type a message')).toHaveValue('请保留这份草稿')
  expect(requests).toHaveLength(1)
})

test('首次加载英语包断网可恢复中文，已有中文页面切换失败会保留草稿', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 })
  const { prefix } = await newWorkspace(page)
  await page.goto(prefix + '/chat')
  await page.getByRole('button', { name: '以访客身份咨询' }).click()
  await page.getByLabel('输入消息').fill('请保留这份草稿')
  await page.route(dictionary, (route) => route.abort())
  await page.getByRole('button', { name: '外观与语言' }).click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await expect(page.getByRole('status')).toContainText('英语加载失败')
  await page.keyboard.press('Escape')
  await expect(page.getByLabel('输入消息')).toHaveValue('请保留这份草稿')
  await page.reload()
  await expect(page.getByRole('alert')).toContainText('English could not load')
  await page.getByRole('button', { name: '简体中文' }).click()
  await expect(page.getByLabel('输入消息')).toBeVisible()
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN')
})

test('客户偏好英语时刷新不显示中文登录、加载提示或咨询编辑器', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 })
  const { prefix } = await newWorkspace(page)
  await page.goto(prefix + '/chat')
  await page.getByRole('button', { name: '以访客身份咨询' }).click()
  await page.getByLabel('输入消息').waitFor()
  await page.getByRole('button', { name: '外观与语言' }).click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await page.getByRole('button', { name: 'Done' }).click()
  await page.addInitScript(() => {
    const detect = new MutationObserver(() => {
      const text = document.body?.innerText || ''
      const mismatch = text.match(/正在连接工作空间|以访客身份咨询|您好，想咨询什么/)
      if (mismatch) document.documentElement.dataset.flashes = mismatch[0]
    })
    detect.observe(document, { childList: true, subtree: true, characterData: true })
  })
  await page.reload()
  await expect(page.getByLabel('Type a message')).toBeVisible()
  expect(await page.locator('html').getAttribute('data-flashes')).toBeNull()
})
