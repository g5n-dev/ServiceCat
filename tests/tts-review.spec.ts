import { createHash } from 'node:crypto'
import { expect, test, type Page, type Request } from '@playwright/test'
import { newWorkspace } from './commitFixture'
import { stereoRecording } from './stereoRecording'

const prompt = '订单发货了吗？'
const answer = '请提供订单号，我帮您查询。'
const voice = 'studio-voice'

async function openReview(page: Page) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const config = await page.request.post(api + '/models', {
    data: {
      name: '听评测试音色',
      kind: 'tts',
      active: true,
      voice,
      provider: 'openai',
      model: 'fixture',
      baseUrl: 'http://127.0.0.1:1/v1',
    },
  })
  expect(config.status()).toBe(201)
  const preset = { modelId: (await config.json()).id, provider: 'openai', model: 'fixture', voice }
  await page.goto(prefix + '/studio#quality?tab=training')
  const desk = page.locator('.ta-page')
  const review = desk.locator('.tts-review')
  const button = (name: string) => desk.getByRole('button', { name, exact: true })
  await desk.locator('#ta-prompt').fill(prompt)
  await desk.getByLabel('标准答案', { exact: true }).fill(answer)
  await button('添加 TTS 拟人度听评').click()
  const radio = (name: string) => review.getByRole('radio', { name, exact: true })
  const clip = review.getByLabel('录音编号或指纹')
  const transcript = review.getByLabel('实际合成文本')
  const file = review.locator('input[type=file]')
  const writes: Request[] = []
  page.on('request', (req) => {
    if (req.method() !== 'GET' && req.method() !== 'HEAD') writes.push(req)
  })
  return { api, desk, review, button, radio, clip, transcript, file, writes, preset }
}

test('本地音频只写入指纹，保留合成文本、音色和五维评分，可导出和继续修订', async ({ page }) => {
  const { api, desk, review, button, radio, clip, transcript, file, writes, preset } = await openReview(page)
  const buffer = stereoRecording()
  const clipId = 'sha256:' + createHash('sha256').update(buffer).digest('hex')
  const privateName = 'private-recording.wav'
  await file.setInputFiles({ name: privateName, mimeType: 'audio/wav', buffer })
  await expect(clip).toHaveValue(clipId)
  await expect(review.locator('audio.tts-source')).toHaveJSProperty('duration', 2)
  const ambience = page.waitForResponse((response) => response.url().endsWith('/ambience/cafe.mp3'))
  await button('咖啡厅').click()
  expect((await ambience).ok()).toBeTruthy()
  await expect(review.locator('.tts-player')).toHaveAttribute('data-status', 'ready')
  const gain = review.getByRole('slider', { name: '背景增益' })
  await gain.press('ArrowLeft')
  await expect(gain).toHaveValue('-13')
  await expect(transcript).toHaveValue(answer)
  const text = '请提供订单编号，我来查询。'
  await transcript.fill(text)
  await button(voice).click()
  await expect(review.getByLabel('音色名称')).toHaveValue(voice)
  await button('保存标注').click()
  await expect(desk.getByRole('alert')).toContainText('五项评分')
  const first = radio('拟人度 1 分')
  await first.focus()
  await first.dispatchEvent('keydown', { key: '5', isComposing: true })
  await first.dispatchEvent('keydown', { key: '3', repeat: true })
  await expect(review.locator('input:checked')).toHaveCount(0)
  await page.keyboard.type('52413')
  await expect(radio('发音 3 分')).toBeFocused()
  await expect(review.locator('input:checked')).toHaveCount(5)
  await button('语速异常').click()
  await button('杂音').click()
  await button('杂音').click()
  expect(writes).toHaveLength(0)
  const tts = {
    clipId,
    transcript: text,
    voice,
    preset,
    naturalness: 5,
    emotion: 2,
    pauses: 4,
    pace: 1,
    pronunciation: 3,
    issues: ['语速异常'],
    mix: { scene: 'cafe', gainDb: -13 },
  }
  const saved = page.waitForResponse(
    (r) => r.url().endsWith(api + '/training') && r.request().method() === 'POST',
  )
  await button('保存标注').click()
  const { id, revision } = await (await saved).json()
  await expect(desk.locator('.ta-status')).toHaveAttribute('data-state', 'saved')
  expect(writes).toHaveLength(1)
  expect(writes[0].postDataJSON().input.tts).toEqual(tts)
  expect(writes[0].postData()).not.toContain(privateName)
  expect(writes[0].postData()).not.toContain('127.0.0.1')
  const exported = await page.request.post(api + '/training/export', {
    data: { records: [{ id, revision }], format: 'tts' },
  })
  expect(exported.ok()).toBeTruthy()
  expect(JSON.parse((await exported.json()).jsonl)).toEqual({ tts })

  // Reconfiguring the same model ID must never change historical provenance.
  const changed = await page.request.put(api + '/models/' + preset.modelId, { data: { model: 'fixture-v2' } })
  expect(changed.ok()).toBeTruthy()
  await page.reload()
  await button('记录与导出 · 1').click()
  await desk.locator('.ta-summary').filter({ hasText: prompt }).click()
  const details = page.getByRole('dialog', { name: '标注详情' })
  await expect(details.getByText('标注人所选模型 · openai · fixture', { exact: true })).toBeVisible()
  await details.getByRole('button', { name: '修订标注' }).click()
  await expect(clip).toHaveValue(clipId)
  await expect(review.getByText('标注人所选模型 · openai · fixture', { exact: true })).toBeVisible()
  await button(voice + ' · openai · fixture-v2').click()
  await expect(button('另存为新听评')).toBeVisible()
  await button('原听评预设 · ' + voice + ' · fixture').click()
  await expect(button('保存修订')).toBeVisible()
  await expect(review.locator('audio')).toHaveCount(0)
  await expect(transcript).toHaveValue(text)
  await expect(button('咖啡厅')).toHaveAttribute('aria-pressed', 'true')
  await expect(gain).toHaveValue('-13')
  await expect(radio('语速 1 分')).toBeChecked()
  await expect(button('语速异常')).toHaveAttribute('aria-pressed', 'true')
  await radio('语速 4 分').click()
  await button('保存修订').click()
  await expect(desk.locator('form h2')).toContainText('v2')
  expect(writes.at(-1)?.postDataJSON().input.tts).toEqual({ ...tts, pace: 4 })
})

test('窄屏滑动和点击评分不抢文本键盘，移除听评需确认，不影响标准答案', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 })
  const { desk, review, button, radio, clip, transcript, writes } = await openReview(page)
  await clip.fill('clip-42')
  await review.getByLabel('音色名称').fill('手动录入')
  await transcript.fill('')
  await button('带入当前答复').click()
  await expect(transcript).toHaveValue(answer)
  await transcript.press('End')
  await transcript.press('2')
  await expect(transcript).toHaveValue(answer + '2')
  await expect(review.locator('input:checked')).toHaveCount(0)
  const low = radio('拟人度 1 分')
  const high = radio('拟人度 5 分')
  await low.dragTo(high)
  await expect(high).toBeChecked()
  await radio('情绪 3 分').click()
  await page.keyboard.press('ArrowRight')
  await expect(radio('情绪 4 分')).toBeChecked()
  expect(await desk.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await button('移除听评').click()
  await review.getByRole('button', { name: '取消', exact: true }).click()
  await expect(high).toBeChecked()
  await button('移除听评').click()
  await button('确认移除听评').click()
  await expect(review).toHaveCount(0)
  await expect(desk.getByLabel('标准答案', { exact: true })).toHaveValue(answer)
  await button('保存标注').click()
  await expect(desk.locator('.ta-status')).toHaveAttribute('data-state', 'saved')
  expect(writes).toHaveLength(1)
  expect(writes[0].postDataJSON().input).not.toHaveProperty('tts')
})

test('坏录音和指纹不一致时不关联文件，关闭本机试听释放地址并保留指纹', async ({ page }) => {
  const { review, button, file, clip, writes } = await openReview(page)
  const choose = (buffer: Buffer) => file.setInputFiles({ name: 'clip.wav', mimeType: 'audio/wav', buffer })
  await choose(Buffer.from('malformed'))
  await expect(review.getByRole('alert')).toContainText('无法读取录音')
  const mismatch = 'sha256:' + '0'.repeat(64)
  await clip.fill(mismatch)
  await choose(stereoRecording())
  await expect(review.getByRole('alert')).toContainText('指纹不符')
  await expect(clip).toHaveValue(mismatch)
  await expect(review.locator('audio')).toHaveCount(0)
  await clip.fill('')
  await choose(stereoRecording())
  const audio = review.locator('audio.tts-source')
  await expect(audio).toHaveJSProperty('duration', 2)
  const src = await audio.evaluate((element: HTMLAudioElement) => element.src)
  expect(src).toMatch(/^blob:/)
  await button('关闭本机试听').click()
  await expect(audio).toHaveCount(0)
  await expect(clip).toHaveValue(/^sha256:[a-f0-9]{64}$/)
  await expect
    .poll(() =>
      page.evaluate(
        (url) =>
          fetch(url).then(
            () => true,
            () => false,
          ),
        src,
      ),
    )
    .toBe(false)
  expect(writes).toHaveLength(0)
})

test('读取期间可取消并改写，迟到的音频读取不回填旧草稿', async ({ page }) => {
  await page.addInitScript(() => {
    const read = File.prototype.arrayBuffer
    File.prototype.arrayBuffer = async function () {
      const bytes = await read.call(this)
      if (this.name === 'delayed.wav') {
        document.body.dataset.reading = 'true'
        await new Promise<void>((resolve) => {
          window.addEventListener('release-audio', () => resolve(), { once: true })
        })
        delete document.body.dataset.reading
      }
      return bytes
    }
  })
  const { file, button, clip, transcript, review, writes } = await openReview(page)
  const select = async () => {
    await file.setInputFiles({ name: 'delayed.wav', mimeType: 'audio/wav', buffer: stereoRecording() })
    await expect(page.locator('body')).toHaveAttribute('data-reading', 'true')
  }
  const release = async () => {
    await page.evaluate(() => window.dispatchEvent(new Event('release-audio')))
    await expect(page.locator('body')).not.toHaveAttribute('data-reading', 'true')
  }
  await select()
  await button('取消读取').click()
  await clip.fill('manual-clip')
  await release()
  await expect(clip).toHaveValue('manual-clip')
  await expect(review.locator('audio')).toHaveCount(0)
  await clip.fill('')
  await select()
  await transcript.fill('新的合成文本')
  await button(voice).click()
  await release()
  await expect(clip).toHaveValue(/^sha256:[a-f0-9]{64}$/)
  await expect(transcript).toHaveValue('新的合成文本')
  await expect(review.getByLabel('音色名称')).toHaveValue(voice)
  expect(writes).toHaveLength(0)
})

test('已保存听评变更录音、音色或混音条件时另存，恢复原条件后仍可修订', async ({ page }) => {
  const { api, desk, review, button, radio, file, clip, writes } = await openReview(page)
  const sample = 'public/ambience/street.mp3'
  await file.setInputFiles(sample)
  await expect(clip).toHaveValue(/^sha256:/)
  await button(voice).click()
  await radio('拟人度 1 分').focus()
  await page.keyboard.type('52413')
  const saved = () =>
    page
      .waitForResponse((r) => r.url().endsWith(api + '/training') && r.request().method() === 'POST')
      .then((r) => r.json())
  const first = saved()
  await button('保存标注').click()
  const dry = await first
  await expect(button('保存修订')).toBeVisible()
  await file.setInputFiles(sample)
  await button('咖啡厅').click()
  await expect(button('另存为新听评')).toBeVisible()
  await button('原声').click()
  await expect(button('保存修订')).toBeVisible()
  await button('咖啡厅').click()
  await radio('拟人度 3 分').click()
  const second = saved()
  await button('另存为新听评').click()
  const cafe = await second
  expect(cafe.id).not.toBe(dry.id)
  expect(cafe.tts.mix).toEqual({ scene: 'cafe', gainDb: -12 })
  expect(writes.at(-1)?.postDataJSON().previous).toBeNull()
  const gain = review.getByRole('slider', { name: '背景增益' })
  await gain.press('ArrowLeft')
  await expect(button('另存为新听评')).toBeVisible()
  // The shortcut must use the same create-versus-revise decision after navigation.
  await page.locator('.quick-space').getByRole('button', { name: '快速前往测试评估' }).click()
  await expect(page.locator('.op-tests')).toBeVisible()
  await page.goBack()
  await expect(gain).toHaveValue('-13')
  const third = saved()
  await gain.press('Control+Enter')
  const quieter = await third
  expect(new Set([dry.id, cafe.id, quieter.id]).size).toBe(3)
  expect(writes.at(-1)?.postDataJSON().previous).toBeNull()
  await expect(button('保存修订')).toBeVisible()
  const voiceName = review.getByLabel('音色名称')
  await voiceName.fill('另一个音色')
  await expect(button('另存为新听评')).toBeVisible()
  await voiceName.fill(voice + ' ')
  await expect(review).toContainText('手动音色，未关联模型')
  await expect(button(voice)).toHaveAttribute('aria-pressed', 'false')
  await expect(button('另存为新听评')).toBeVisible()
  await button(voice).click()
  await expect(button('保存修订')).toBeVisible()
  await clip.fill('another-clip')
  await expect(button('另存为新听评')).toBeVisible()
  await clip.fill(dry.tts.clipId)
  await radio('语速 4 分').click()
  const revision = saved()
  await button('保存修订').click()
  expect(await revision).toMatchObject({ id: quieter.id, revision: 2 })
  await expect(desk.locator('form h2')).toContainText('v2')
  for (const row of [dry, cafe]) {
    const persisted = await page.request.get(api + '/training/' + row.id)
    expect(await persisted.json()).toEqual(row)
  }
})

test('手工编号试听中粘贴另一录音指纹即断开，只有当前文件的指纹能通过核验', async ({ page }) => {
  const { review, file, clip, writes } = await openReview(page)
  const buffer = stereoRecording()
  const choose = () => file.setInputFiles({ name: 'clip.wav', mimeType: 'audio/wav', buffer })
  const current = 'sha256:' + createHash('sha256').update(buffer).digest('hex')
  const other = 'sha256:' + createHash('sha256').update('different clip').digest('hex')
  const audio = review.locator('audio.tts-source')
  await clip.fill('manual-clip')
  await choose()
  await expect(audio).toHaveJSProperty('duration', 2)
  await expect(review).not.toContainText('录音指纹已核对')
  await clip.fill(other)
  await expect(review.getByRole('alert')).toContainText('指纹不符')
  await expect(review).not.toContainText('录音指纹已核对')
  await expect(audio).toHaveCount(0)
  await expect(clip).toHaveValue('manual-clip')
  await choose()
  await expect(audio).toHaveJSProperty('duration', 2)
  await clip.fill(current)
  await expect(review).toContainText('录音指纹已核对')
  await expect(clip).toHaveValue(current)
  await expect(clip).not.toBeEditable()
  await expect(audio).toHaveCount(1)
  expect(writes).toHaveLength(0)
})
