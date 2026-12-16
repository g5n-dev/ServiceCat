// node --experimental-transform-types scripts/bench-evidence-browser.ts [before] [after] [--rounds=4]
// Each path is a workspace or its dist. Both bundles share one disposable
// loopback API and the exact same report. No production backend is contacted.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { cpus } from 'node:os'
import { resolve } from 'node:path'
import express from 'express'
import {
  chromium,
  type Browser,
  type CDPSession,
  type Locator,
  type Page,
  type Request,
} from '@playwright/test'
import type { EvidenceReport } from '../evidence.ts'
import type { CompactQueue } from '../evidenceCompact.ts'
import type { ConfirmedTags, TagGroup, TagReport } from '../evidenceOntology.ts'
import { benchmark, count, type Fixture } from './bench-local.ts'

const args = process.argv.slice(2)
const paths = args.filter((x) => !x.startsWith('--rounds='))
const rounds = count(args.find((x) => x.startsWith('--rounds='))?.split('=')[1], 4, 'rounds')
assert.ok(
  rounds <= 8 && paths.length <= 2 && args.length <= paths.length + 1,
  'Expected [before] [after] [--rounds=1..8]',
)
const builds = (paths.length ? paths : ['.']).map((path, i) => {
  const root = existsSync(resolve(path, 'dist/index.html')) ? resolve(path, 'dist') : resolve(path)
  const html = readFileSync(resolve(root, 'index.html'), 'utf8')
  assert.ok(html.includes('assets/'), 'Expected a built Studio bundle')
  return {
    root,
    name: paths.length < 2 ? 'current' : i ? 'after' : 'before',
    indexHash: createHash('sha256').update(html).digest('hex').slice(0, 12),
  }
})
const size = 2000
const label = '配送服务'
const target = 'case-1743'
const ontology = '/evidence/ontology'
const sideA = '基准',
  sideB = '候选'
const viewport = { width: 1440, height: 900 }

async function seed({ post, get }: Fixture) {
  await post('/evidence/rules/publish', {
    base: null,
    note: '本机测试',
    gates: [],
    checks: [{ id: randomUUID(), name: '送达时间', type: 'includes', value: '今天' }],
  })
  await post('/knowledge/ontology/nodes', { type: 'product', name: label })
  async function upload(run: string) {
    let found = ''
    for (let start = 0; start < size; start += 1000) {
      const rows = Array.from({ length: 1000 }, (_, offset) => {
        const sampleId = 'case-' + String(start + offset).padStart(4, '0')
        return {
          sampleId,
          userText: run + '原话 ' + sampleId,
          reply: run === sideB && sampleId === target ? '明天' : '今天',
          ontologyTags: [label, ...Array.from({ length: 11 }, (_, i) => run + '标签-' + sampleId + '-' + i)],
        }
      })
      const data = await post<{ added: number; report: EvidenceReport }>('/evidence/import', { run, rows })
      assert.equal(data.added, 1000)
      found = data.report.a.find((s) => s.data.sampleId === target)?.id ?? ''
    }
    assert.ok(found)
    return found
  }
  const left = await upload(sideA),
    right = await upload(sideB)
  assert.notEqual(left, right)
  const query = new URLSearchParams({ run: sideA, other: sideB })
  const initial: TagReport = await (await get('/api' + ontology + '?' + query + '&view=reviewed')).json()
  const node = initial.nodes.find((n) => n.name === label)
  assert.ok(node?.revision)
  for (const run of [sideA, sideB]) {
    const group: TagGroup = await post(ontology, {
      run,
      runRevision: run === sideA ? initial.runRevision : initial.otherRevision,
      revision: null,
      label,
      action: 'confirm',
      nodeId: node.id,
      nodeRevision: node.revision,
    })
    assert.equal(group.sampleIds.length, size)
  }
  const patch = await post<{ updated: number; report: EvidenceReport }>('/evidence/import', {
    run: sideB,
    rows: [{ sampleId: target, responseMs: 0 }],
  })
  assert.equal(patch.updated, 1)
  const member = { run: sideB, runRevision: patch.report.run.revision, label, sampleId: right }
  return {
    left,
    leftRevision: initial.runRevision,
    member,
    async restore(revision: string) {
      const group = await post<TagGroup>(ontology + '?view=sample', { ...member, action: 'reset', revision })
      assert.equal(group.status, 'confirmed')
      assert.deepEqual(group.pendingSampleIds, [right])
      assert.equal(group.overrides, undefined)
    },
  }
}

type Scenario = Awaited<ReturnType<typeof seed>>
type Step = 'index' | 'search' | 'queue' | 'save' | 'close'
type Timing = { start: number; elapsed: number; gap: number; feedback?: number }
type Instrumented = Window & { benchResult?: Timing }

// Arm before interacting so time spent locating/scrolling to a button is
// excluded. Observe the first matching frame in Chrome's own time domain.
// A second matching frame guards against transient optimistic UI changes.
async function step(trigger: Locator, phase: Step): Promise<Timing> {
  const page = trigger.page()
  await trigger.evaluate(
    (el, { phase, target }) => {
      delete (window as Instrumented).benchResult
      el.addEventListener(
        phase === 'search' ? 'input' : 'click',
        () => {
          const start = performance.now()
          let feedback: number | undefined
          let last = start,
            gap = 0,
            first = 0
          const observer = {
            tick() {
              const now = performance.now()
              gap = Math.max(gap, now - last)
              last = now
              const hub = document.querySelector('.ec-hub')
              const q = hub?.querySelector('.ec-queue[aria-busy=false]')
              // Allow comparing builds on either side of the explicit queue
              // heading. Keep the actual counts and result checks strict.
              const counts = q
                ?.querySelector('small')
                ?.textContent?.replace(/\s+/g, '')
                .replace(/^复核队列·/, '')
              const rows = hub?.querySelectorAll('.ec-pair')
              let ready = false
              switch (phase) {
                case 'index':
                  ready = counts === '4000个样本·44001个待处理标签' && !!rows?.length
                  break
                case 'search':
                  ready =
                    counts === '2个样本·23个待处理标签' &&
                    rows?.length === 1 &&
                    !!rows[0].textContent?.includes(target)
                  break
                case 'queue':
                  ready =
                    !!document.querySelector('.eo-override .eo-b') &&
                    !!document.querySelector('.eo-override p')?.textContent?.includes(target)
                  break
                case 'save':
                  if (!document.querySelector('.eo-override') && hub?.querySelector('.ec-finished')) {
                    feedback ??= now - start
                    ready =
                      (counts === '0个样本·0个待处理标签' || counts === '当前范围无待处理标签') &&
                      !!q?.querySelector('button:disabled') &&
                      !rows?.length
                  }
                  break
                case 'close':
                  ready = !hub && !!document.querySelector('.er-bar')
                  break
              }
              if (ready && first) {
                ;(window as Instrumented).benchResult = { start, elapsed: first - start, gap, feedback }
              } else if (now - start < 8000) {
                first = ready ? now : 0
                requestAnimationFrame(observer.tick)
              }
            },
          }
          requestAnimationFrame(observer.tick)
        },
        { capture: true, once: true },
      )
    },
    { phase, target },
  )
  if (phase === 'search') await trigger.fill(target)
  else await trigger.click()
  try {
    const result = await page.waitForFunction(() => (window as Instrumented).benchResult, undefined, {
      timeout: 9000,
    })
    const value = await result.jsonValue()
    await result.dispose()
    assert.ok(value)
    return value
  } catch (err) {
    const text = await page
      .locator('.ec-queue,.ec-finished,.eo-override,.ec-failure,[role=alert]')
      .allTextContents()
    throw Error(phase + ' did not settle: ' + text.join(' ').slice(0, 360), { cause: err })
  }
}

async function heap(cdp: CDPSession) {
  await cdp.send('HeapProfiler.collectGarbage')
  return (await cdp.send('Runtime.getHeapUsage')).usedSize
}
const button = (where: Page | Locator, name: string) => where.getByRole('button', { name, exact: true })
const opener = (page: Page) => button(page.locator('.er-bar'), '规则样本对比')

async function workspace(browser: Browser, fixture: Fixture, build: (typeof builds)[number]) {
  const { origin, cookie } = fixture
  const context = await browser.newContext({
    baseURL: origin,
    locale: 'zh-CN',
    viewport,
    serviceWorkers: 'block',
  })
  context.setDefaultTimeout(10000)
  const eq = cookie.indexOf('=')
  await context.addCookies([
    { name: cookie.slice(0, eq), value: cookie.slice(eq + 1), url: origin, httpOnly: true },
    { name: 'bench_bundle', value: build.name, url: origin },
  ])
  await context.route('**/*', (r) =>
    new URL(r.request().url()).origin === origin ? r.continue() : r.abort(),
  )
  const page = await context.newPage()
  const faults: string[] = []
  page.on('pageerror', (e) => faults.push(e.message))
  page.on('response', (r) => {
    if (r.status() >= 400 && r.url().startsWith(origin + '/api/')) faults.push(r.status() + ' ' + r.url())
  })
  const doc = await page.goto('/studio#evaluations?tab=evidence')
  assert.equal(doc?.headers()['x-bench-bundle'], build.indexHash)
  const left = page.getByLabel('基准批次', { exact: true }),
    right = page.getByLabel('对比批次', { exact: true })
  await left.waitFor()
  if ((await left.inputValue()) !== sideA) await left.selectOption(sideA)
  if ((await right.inputValue()) !== sideB) await right.selectOption(sideB)
  await opener(page).waitFor()
  return { page, build, faults, cdp: await context.newCDPSession(page) }
}

// Swap both sides twice through the UI. Wait for two real report responses,
// so warmup cannot accidentally reuse a cached directory in a cold trial.
async function freshReport(page: Page) {
  for (const [run, other] of [
    [sideB, sideA],
    [sideA, sideB],
  ]) {
    const [response] = await Promise.all([
      page.waitForResponse((r) => {
        const url = new URL(r.url())
        return (
          url.pathname === '/api/evidence/report' &&
          url.searchParams.get('run') === run &&
          url.searchParams.get('other') === other
        )
      }),
      page.locator('.ev-runs').getByTitle('交换基准与对比').click(),
    ])
    assert.equal(response.status(), 200)
    await opener(page).waitFor()
    assert.equal(await page.getByLabel('基准批次', { exact: true }).inputValue(), run)
    assert.equal(await page.getByLabel('对比批次', { exact: true }).inputValue(), other)
  }
}

// Chrome timestamps click, resource lifetimes and frames on the same page
// clock. Playwright events are only used for request identity and assertions.
async function saveBreakdown(page: Page, save: Timing, post: Request, refresh: Request) {
  const entries = await page.evaluate(
    ({ start, path }) =>
      (performance.getEntriesByType('resource') as PerformanceResourceTiming[])
        .filter((e) => e.startTime >= start && new URL(e.name).pathname === path)
        .map((e) => ({ url: e.name, start: e.startTime, end: e.responseEnd })),
    { start: save.start, path: '/api' + ontology },
  )
  assert.equal(entries.length, 2, 'Expected timing data for exactly one POST and one index GET')
  const write = entries.find((e) => e.url === post.url())
  const read = entries.find((e) => e.url === refresh.url())
  assert.ok(write && read && write !== read)
  assert.ok(write.end >= write.start && read.end >= read.start)
  assert.ok(save.feedback !== undefined && save.feedback <= save.elapsed)
  const start = Math.min(write.start, read.start)
  const end = Math.max(write.end, read.end)
  const separation = Math.max(write.start, read.start) - Math.min(write.end, read.end)
  return {
    saveBeforeRequestsMs: start - save.start,
    savePostMs: write.end - write.start,
    saveRefreshMs: read.end - read.start,
    saveBetweenRequestsMs: Math.max(separation, 0),
    saveOverlapMs: Math.max(-separation, 0),
    saveAfterRequestsMs: save.start + save.elapsed - end,
    saveFeedbackMs: save.feedback,
  }
}

async function submit(trigger: Locator, scenario: Scenario) {
  const page = trigger.page()
  // Bound the timeline independently of the number of previous trials.
  await page.evaluate(() => performance.clearResourceTimings())
  const requests: Request[] = []
  const record = (r: Request) => {
    if (new URL(r.url()).pathname === '/api' + ontology) requests.push(r)
  }
  page.on('request', record)
  const save = await step(trigger, 'save').finally(() => page.off('request', record))
  assert.equal(requests.length, 2, 'Expected one review write and one index refresh')
  const post = requests.find((r) => r.method() === 'POST')
  const refresh = requests.find((r) => r.method() === 'GET')
  assert.ok(post && refresh)
  assert.equal(new URL(post.url()).searchParams.get('view'), 'sample')
  const body = post.postDataJSON()
  assert.deepEqual({ ...body, revision: null }, { ...scenario.member, revision: null, action: 'ignore' })
  const query = new URL(refresh.url()).searchParams
  assert.equal(query.get('run'), sideA)
  assert.equal(query.get('other'), sideB)
  assert.equal(query.get('view'), 'confirmed')
  assert.equal(query.get('queue'), '1')
  const [response, index] = await Promise.all([post.response(), refresh.response()])
  assert.ok(response && response.status() === 200 && index && index.status() === 200)
  const saved: TagGroup = await response.json()
  const right = scenario.member.sampleId
  assert.deepEqual(saved.sampleIds, [right])
  assert.equal(saved.overrides?.find((e) => e.sampleId === right)?.status, 'ignored')
  assert.ok(saved.revision)
  // Same external sample ID on both sides. Confirm the GET really represents
  // the write, even if an optimistic UI would also show an empty stale queue.
  const data: CompactQueue | ConfirmedTags = await index.json()
  assert.equal(data.runRevision, scenario.leftRevision)
  assert.equal(data.otherRevision, scenario.member.runRevision)
  if ('layout' in data) {
    assert.equal(data.size, size * 2)
    const counts = (id: string) => data.counts[id] ?? data.counts[id.slice(0, 8)]
    assert.deepEqual(counts(scenario.left), [0, 1, 0])
    assert.deepEqual(counts(right), [0, 0, 1])
  } else {
    assert.ok(data.queue && Object.keys(data.queue).length === size * 2)
    assert.deepEqual(data.queue[scenario.left], { stale: 0, confirmed: 1, ignored: 0, unreviewed: 11 })
    assert.deepEqual(data.queue[right], { stale: 0, confirmed: 0, ignored: 1, unreviewed: 11 })
  }
  return { save, revision: saved.revision, stages: await saveBreakdown(page, save, post, refresh) }
}

type Client = Awaited<ReturnType<typeof workspace>>
async function run({ page, cdp, faults }: Client, scenario: Scenario) {
  await page.bringToFront()
  await freshReport(page)
  const beforeCold = await heap(cdp)
  const hub = page.getByRole('dialog', { name: '规则样本对比', exact: true })
  const queue = hub.locator('.ec-queue')
  const dialog = page.getByRole('dialog', { name: '连续复核', exact: true })
  const coldIndex = await step(opener(page), 'index')
  await step(button(hub, '关闭'), 'close')
  const beforeWarm = await heap(cdp)
  const index = await step(opener(page), 'index')
  assert.match(await hub.locator('.ec-banner').innerText(), /A · 基准\s+B · 候选/)
  await button(hub, '全部样本 2000').waitFor()
  await button(hub, '通过转未通过 1').waitFor()
  const search = await step(hub.getByRole('searchbox'), 'search')
  const status = queue.getByLabel('本体标签状态'),
    scope = queue.getByLabel('复核范围')
  await scope.selectOption('b')
  await status.selectOption('stale')
  const start = button(queue, '连续复核')
  await start.filter({ hasText: '连续复核 · 1' }).waitFor()
  assert.equal(await hub.locator('.ec-pair').count(), 1)
  const review = await step(start, 'queue')
  assert.equal(await dialog.getByLabel('复核标签', { exact: true }).inputValue(), label)
  assert.equal(await dialog.locator('.eo-override .eo-row strong').first().textContent(), sideB)
  const { save, revision, stages } = await submit(button(dialog, '仅此样本忽略'), scenario)
  assert.equal(await scope.inputValue(), 'b')
  assert.equal(await status.inputValue(), 'stale')
  assert.equal(await hub.getByRole('searchbox').inputValue(), target)
  assert.ok(await start.isDisabled())
  assert.match(await hub.locator('.ec-finished').innerText(), /已保存操作 1 · 已跳过样本 0/)
  assert.equal(await dialog.count(), 0)
  const close = await step(button(hub, '关闭'), 'close')
  await opener(page).waitFor()
  assert.deepEqual(faults, [])
  const after = await heap(cdp)
  // Remove only this benchmark's override. The original default stays stale
  // for this B sample, so subsequent bundles see identical effective evidence.
  await scenario.restore(revision)
  return {
    coldIndexMs: coldIndex.elapsed,
    coldIndexGapMs: coldIndex.gap,
    indexMs: index.elapsed,
    indexGapMs: index.gap,
    searchMs: search.elapsed,
    openReviewMs: review.elapsed,
    saveAndReturnMs: save.elapsed,
    ...stages,
    closeMs: close.elapsed,
    maxFrameGapMs: Math.max(...[index, search, review, save, close].map((v) => v.gap)),
    heapAfterBytes: after,
    coldHeapDeltaBytes: beforeWarm - beforeCold,
    heapDeltaBytes: after - beforeWarm,
    totalHeapDeltaBytes: after - beforeCold,
  }
}
type Trial = Awaited<ReturnType<typeof run>>
function summarize(rows: Trial[]) {
  const median = Object.fromEntries(
    (Object.keys(rows[0]) as (keyof Trial)[]).map((k) => {
      const sorted = rows.map((r) => r[k]).sort((a, b) => a - b)
      return [k, Number(((sorted[(rows.length - 1) >> 1] + sorted[rows.length >> 1]) / 2).toFixed(2))]
    }),
  )
  const worstGapMs = {
    coldIndex: Math.max(...rows.map((r) => r.coldIndexGapMs)),
    index: Math.max(...rows.map((r) => r.indexGapMs)),
    warmFlow: Math.max(...rows.map((r) => r.maxFrameGapMs)),
  }
  return { median, worstGapMs, heapAfterEach: rows.map((r) => r.heapAfterBytes) }
}

const output = await benchmark(async (fixture) => {
  for (const build of builds) {
    const files = express.static(build.root)
    fixture.app.use((req, res, next) => {
      if (!req.headers.cookie?.split(/;\s*/).includes('bench_bundle=' + build.name)) return next()
      res.setHeader('X-Bench-Bundle', build.indexHash)
      if (req.path === '/studio') return res.sendFile('index.html', { root: build.root })
      files(req, res, next)
    })
  }
  const scenario = await seed(fixture)
  const browser = await chromium.launch({
    channel: process.env.PW_CHANNEL || 'chrome',
    args: ['--no-proxy-server', '--disable-background-networking'],
  })
  try {
    const clients: Client[] = []
    for (const build of builds) clients.push(await workspace(browser, fixture, build))
    const rows = clients.map(() => [] as Trial[])
    for (let i = 0; i <= rounds; i++) {
      for (const j of i % 2 === 1 ? clients.keys() : [...clients.keys()].reverse()) {
        const result = await run(clients[j], scenario)
        if (i) rows[j].push(result)
      }
    }
    return {
      node: process.version,
      cpu: cpus()[0]?.model,
      chrome: browser.version(),
      viewport,
      rounds,
      warmup: 1,
      timing:
        'Event to first matching frame. Gap is the largest interval through two matching frames. index is a reopen on the same report.',
      saveTiming:
        'Chrome Resource Timing startTime to responseEnd. Per trial: before + POST + refresh GET + between - overlap + after = saveAndReturn. After is signed from last response to ready frame. Feedback is click to first visible summary, possibly during refresh. Medians are independent.',
      heap: 'Forced GC at fresh report (A), after cold close (B), after warm review close (C). coldHeapDelta = B-A, heapDelta = C-B, totalHeapDelta = C-A.',
      samplesPerSide: size,
      tagsPerSample: 12,
      results: clients.map(({ build }, i) => ({
        name: build.name,
        indexHash: build.indexHash,
        ...summarize(rows[i]),
      })),
    }
  } finally {
    await browser.close()
  }
})
console.log(JSON.stringify(output))
