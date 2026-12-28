import { expect, test } from '@playwright/test'

test('猫标朝指针探头并复位，子图层与点击热区分离，系统减弱动效立即生效', async ({ page }, info) => {
  await page.goto('/studio#sessions')
  const brand = page.getByRole('button', { name: 'ServiceCat', exact: true })
  const mark = brand.locator('.cat-peek')
  const eyes = mark.locator('.cat-gaze')
  const gaze = () => eyes.evaluate((el) => new DOMMatrix(getComputedStyle(el).transform).m41)
  const box = await mark.boundingBox()
  await page.mouse.move(box!.x + 2, box!.y + box!.height / 2)
  await expect(mark).toHaveAttribute('data-peek', 'true')
  await expect.poll(gaze).toBeLessThan(-0.5)
  await expect(mark.locator('svg')).toBeVisible()
  await expect
    .poll(() => mark.locator('.cat-lift').evaluate((el) => el.getBoundingClientRect().width))
    .toBeGreaterThan(box!.width)
  await page.mouse.move(box!.x + box!.width - 1, box!.y + box!.height / 2)
  await expect.poll(gaze).toBeGreaterThan(0.5)
  expect(await mark.boundingBox()).toEqual(box)
  await page.mouse.move(280, 200)
  await expect(mark.locator('img')).toBeVisible()
  await expect(mark.locator('svg')).toBeHidden()
  await page.keyboard.press('Tab')
  await brand.focus()
  await expect(mark).toHaveAttribute('data-peek', 'true')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await brand.hover()
  await expect(mark.locator('img')).toBeVisible()
  await expect(mark.locator('svg')).toBeHidden()
  await expect(mark).not.toHaveAttribute('data-peek', 'true')
  await page.screenshot({ path: info.outputPath('cat-rest.png') })
})

test('访客欢迎猫支持触摸探头，回到静态图后不占用动画', async ({ browser, baseURL }) => {
  const page = await browser.newPage({ baseURL, hasTouch: true, viewport: { width: 375, height: 800 } })
  try {
    await page.goto('/chat')
    await page.getByRole('button', { name: '以访客身份咨询' }).click()
    const hero = page.locator('.portal-greeting .cat-peek')
    await hero.tap()
    await expect(hero).toHaveAttribute('data-peek', 'true')
    await expect(hero.locator('svg')).toBeVisible()
    await expect(hero.locator('img')).toBeVisible()
    await expect(hero).not.toHaveAttribute('data-peek', 'true')
    await expect.poll(() => hero.evaluate((el) => el.getAnimations({ subtree: true }).length)).toBe(0)
    expect(
      await page.locator('.portal').evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBeLessThanOrEqual(1)
  } finally {
    await page.close()
  }
})

test('账户上的猫耳耳麦随主题换色，耳罩跨在相框外沿，手机视口内能打开账户', async ({ page }) => {
  await page.goto('/studio#sessions')
  const account = page.getByRole('button', { name: '账户', exact: true })
  const accessory = account.locator('.profile-ears')
  const photo = account.locator('img')
  await expect(photo).toHaveAttribute('src', '/avatars/26.jpg')
  await expect(accessory).toHaveCSS('pointer-events', 'none')
  await expect(accessory).toHaveAttribute('aria-hidden', 'true')
  const initial = await account.boundingBox()
  await account.hover()
  await expect(accessory.locator('.profile-headset')).toHaveCSS('animation-name', 'headset-sway')
  await expect(accessory.locator('.profile-ear').first()).toHaveCSS('animation-name', 'ear-flick')
  await expect(accessory.locator('.profile-ear').last()).toHaveCSS('animation-delay', '0.09s')
  expect(await account.boundingBox()).toEqual(initial)
  await page.getByRole('button', { name: '外观与语言' }).click()
  await page.getByRole('button', { name: '客服喵 · 紫罗兰' }).click()
  await expect(accessory).toHaveAttribute('data-color', 'violet')
  await expect(page.locator('.ops-launch .cat-peek')).toHaveAttribute('data-color', 'violet')
  await page.keyboard.press('Escape')
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'dark' })
  for (const width of [1440, 320]) {
    await page.setViewportSize({ width, height: 760 })
    await account.hover()
    await expect(accessory.locator('.profile-headset')).toHaveCSS('animation-name', 'none')
    const image = (await photo.boundingBox())!
    const ear = (await accessory.locator('.profile-ear').first().boundingBox())!
    const pad = (await accessory.locator('.profile-headset rect').boundingBox())!
    expect(ear.y).toBeGreaterThan(0)
    expect(ear.y).toBeLessThan(image.y)
    expect(pad.x).toBeLessThan(image.x + image.width)
    expect(pad.x + pad.width).toBeGreaterThan(image.x + image.width)
    expect(pad.x + pad.width).toBeLessThan(width)
  }
  await account.click()
  await expect(page.getByRole('button', { name: '退出登录', exact: true })).toBeVisible()
})
