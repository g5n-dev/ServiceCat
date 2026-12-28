import { test, expect, type Page } from '@playwright/test'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'
import { stats, attributeGaps } from '../web/particlePerf'

async function browserSpeechFixture(page: Page) {
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      const context = new AudioContext()
      return context.createMediaStreamDestination().stream
    }
    Object.defineProperty(window, 'SpeechRecognition', {
      value: class {
        onresult!: (result: unknown) => void
        receive = (event: Event) => {
          const { transcript, isFinal } = (event as CustomEvent).detail
          this.onresult({ resultIndex: 0, results: [{ 0: { transcript }, isFinal }] })
        }
        start() {
          window.addEventListener('transcript', this.receive)
        }
        abort() {
          window.removeEventListener('transcript', this.receive)
        }
      },
    })
    const record = () => undefined
    Object.defineProperty(window, 'speechSynthesis', {
      value: { speak: record, pause: record, resume: record, cancel: record },
    })
  })
}

interface FrameGap {
  t: number
  delta: number
}
interface Longtask {
  start: number
  dur: number
  name: string
}

test('浏览器 RAF：前段与 1200+ 帧后段帧耗时、长任务归因、堆占用与清理', async ({ page, request }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(String(e)))
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  let sessionId = ''
  let cdp: Awaited<ReturnType<ReturnType<typeof page.context>['newCDPSession']>> | undefined
  try {
    await browserSpeechFixture(page)
    await page.goto('/studio#voice')
    await page.getByRole('button', { name: /^(外观与语言|Appearance & language)$/ }).click()
    await page.getByRole('radio', { name: '粒子', exact: true }).check()
    await page.keyboard.press('Escape')

    const created = page.waitForResponse(
      (r) => r.url().endsWith('/api/sessions') && r.request().method() === 'POST',
    )
    await button('开始对话').click()
    sessionId = (await (await created).json()).id
    await expect(button('关闭麦克风')).toBeVisible()
    await page.evaluate(() =>
      window.dispatchEvent(new CustomEvent('transcript', { detail: { transcript: '帮我查一下昨天的订单', isFinal: true } })),
    )

    // HeapProfiler GC is a CDP-side action, kept outside the RAF sampling window.
    cdp = await page.context().newCDPSession(page)
    const gc = async () => {
      await cdp!.send('HeapProfiler.collectGarbage')
      await cdp!.send('HeapProfiler.collectGarbage')
    }

    // In-page RAF probe + longtask observer; no screenshot / CDP teardown /
    // Playwright wait happens inside this window.
    const data = await page.evaluate(async () => {
      const longtasks: Longtask[] = []
      const observer = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          longtasks.push({ start: e.startTime, dur: e.duration, name: e.name })
        }
      })
      observer.observe({ entryTypes: ['longtask'] })

      const rafTimes: number[] = []
      const raf = () =>
        new Promise<number>((res) =>
          requestAnimationFrame((t) => {
            rafTimes.push(t)
            res(t)
          }),
        )
      const snap = () => ({
        elements: document.getElementsByTagName('*').length,
        canvases: document.querySelectorAll('canvas').length,
        soundField: document.querySelectorAll('canvas.sound-field').length,
        engineCanvases: document.querySelectorAll('.meteors canvas').length,
        anchors: document.querySelectorAll('.meteor').length,
        hidden: document.hidden,
      })
      const capture = async (n: number) => {
        const gaps: FrameGap[] = []
        let last = await raf()
        for (let i = 0; i < n; i++) {
          const now = await raf()
          gaps.push({ t: now, delta: now - last })
          last = now
        }
        return gaps
      }

      const early = await capture(120)
      const earlySnap = snap()
      // Drain 1080 frames while keeping the last timestamp current so drain
      // gaps never bleed into the first late-window frame (probe fix).
      for (let i = 0; i < 1080; i++) await raf()
      const late = await capture(120)
      const lateSnap = snap()
      observer.disconnect()
      return {
        early,
        late,
        earlySnap,
        lateSnap,
        longtasks,
        rafCount: rafTimes.length,
        earlyLen: early.length,
        lateLen: late.length,
        hidden: document.hidden,
      }
    })

    // GC before each retained-heap sample so early/late are comparable post-GC.
    await gc()
    const earlyHeap = await page.evaluate(() => {
      const m = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory
      return m ? m.usedJSHeapSize : null
    })
    await gc()
    const lateHeap = await page.evaluate(() => {
      const m = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory
      return m ? m.usedJSHeapSize : null
    })

    console.log('PROBE', JSON.stringify({ earlyLen: data.earlyLen, lateLen: data.lateLen, rafCount: data.rafCount, hidden: data.hidden }))
    const result = {
      early: stats(data.early.map((g) => g.delta)),
      late: stats(data.late.map((g) => g.delta)),
      earlySnap: data.earlySnap,
      lateSnap: data.lateSnap,
      longtasks: data.longtasks.map((lt) => ({
        start: +lt.start.toFixed(2),
        dur: +lt.dur.toFixed(2),
        name: lt.name,
      })),
      earlyGaps: attributeGaps(data.early, data.longtasks),
      lateGaps: attributeGaps(data.late, data.longtasks),
      rafCount: data.rafCount,
      earlyLen: data.earlyLen,
      lateLen: data.lateLen,
      hidden: data.hidden,
      heapGrowth: earlyHeap != null && lateHeap != null ? lateHeap - earlyHeap : null,
      heap: { earlyUsed: earlyHeap, lateUsed: lateHeap },
    }

    // End the session; engine cleanup must drop orphan canvases / anchors.
    await request.post('/api/sessions/' + sessionId + '/end', { data: {} })
    await expect.poll(async () => page.locator('.meteors canvas').count(), { timeout: 5000 }).toBe(0)
    const postCleanup = await page.evaluate(() => ({
      canvases: document.querySelectorAll('canvas').length,
      engineCanvases: document.querySelectorAll('.meteors canvas').length,
      anchors: document.querySelectorAll('.meteor').length,
    }))

    const out = { ...result, postCleanup, errors }
    fs.mkdirSync(path.join(process.cwd(), 'test-results'), { recursive: true })
    fs.writeFileSync(path.join(process.cwd(), 'test-results', 'particle-perf.json'), JSON.stringify(out, null, 2))
    console.log('PERF', JSON.stringify(out))

    // Optional archive merge: set PARTICLE_PERF_ARCHIVE to a JSON path to keep
    // the browser run in docs/benchmarks/particle-perf.json; PARTICLE_PERF_REWRITE=1
    // clears prior browserRuns before appending. The test-results copy is kept
    // regardless.
    const archivePath = process.env.PARTICLE_PERF_ARCHIVE
    if (archivePath) {
      const full = path.resolve(archivePath)
      const host = {
        cpu: os.cpus()[0]?.model,
        os: os.platform(),
        arch: process.arch,
        node: process.version,
      }
      const methodology = {
        browserProbe: 'tests/particle-perf.spec.ts',
        nodeBench: 'scripts/bench-particles.ts',
        earlyFrames: 120,
        drainFrames: 1080,
        lateFrames: 120,
        longtaskRule: 'gap >50ms overlapping a longtask interval => blocked; otherwise suspended',
        heap: 'HeapProfiler.collectGarbage twice before each post-GC sample; growth = late - early',
      }
      let archive: {
        measuredAt: string
        host: typeof host
        methodology: Record<string, unknown>
        nodeBench: unknown
        browserRuns: unknown[]
      }
      if (fs.existsSync(full)) {
        archive = JSON.parse(fs.readFileSync(full, 'utf8'))
      } else {
        archive = {
          measuredAt: new Date().toISOString(),
          host,
          methodology,
          nodeBench: null,
          browserRuns: [],
        }
      }
      archive.host = archive.host ?? host
      archive.methodology = archive.methodology ?? methodology
      if (process.env.PARTICLE_PERF_REWRITE === '1') archive.browserRuns = []
      archive.browserRuns.push({ measuredAt: new Date().toISOString(), ...out })
      fs.mkdirSync(path.dirname(full), { recursive: true })
      fs.writeFileSync(full, JSON.stringify(archive, null, 2))
    }

    expect(errors).toEqual([])
    expect(postCleanup.engineCanvases).toBe(0)
    expect(postCleanup.anchors).toBe(0)
  } finally {
    if (sessionId) await request.post('/api/sessions/' + sessionId + '/end', { data: {} })
    await cdp?.detach()
  }
})
