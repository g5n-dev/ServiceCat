// node --experimental-transform-types scripts/bench-evidence-refresh.ts [rounds]
// Run the same script in each source tree. The server stays on the main thread.
// A worker downloads and verifies each GET, so the server CPU clock excludes the client.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { cpus, release, tmpdir } from 'node:os'
import { join } from 'node:path'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'
import type { EvidenceReport } from '../evidence.ts'
import type { CompactQueue } from '../evidenceCompact.ts'
import type { TagGroup, TagReport } from '../evidenceOntology.ts'

const perSide = 2000
const warmups = 1
const repeats = 3
const label = '配送服务'
const runs = ['基准', '候选']
const endpoint = '/api/evidence/ontology'
const both = endpoint + '?' + new URLSearchParams({ run: runs[0], other: runs[1] })
const index = both + '&view=confirmed&queue=1&layout=compact'
const external = (i: number) => 'case-' + String(i).padStart(4, '0')
type Import = { added: number; updated: number; report: EvidenceReport }
type Call = <T>(path: string, body?: unknown) => Promise<T>

async function seed(call: Call) {
  await call('/api/knowledge/ontology/nodes', { name: label, type: 'product' })
  const ids: string[] = []
  for (const run of runs) {
    for (const start of [0, 1000]) {
      const rows = Array.from({ length: 1000 }, (_, offset) => {
        const sampleId = external(start + offset)
        return {
          sampleId,
          userText: run + '原话 ' + sampleId,
          reply: run === runs[1] && sampleId === external(1743) ? '明天' : '今天',
          ontologyTags: [label, ...Array.from({ length: 11 }, (_, i) => run + '标签-' + sampleId + '-' + i)],
        }
      })
      const { added, report } = await call<Import>('/api/evidence/import', { run, rows })
      assert.equal(added, rows.length)
      assert.equal(report.a.length, start + rows.length)
      for (const [i, sample] of report.a.slice(start).entries()) {
        assert.equal(sample.data.sampleId, rows[i].sampleId)
        assert.equal(sample.data.ontologyTags, rows[i].ontologyTags.join('|'))
        ids.push(sample.id)
      }
    }
  }
  assert.equal(new Set(ids).size, perSide * 2)
  const directory = await call<TagReport>(both + '&view=reviewed')
  const node = directory.nodes.find((n) => n.name === label)
  assert.ok(node?.revision && directory.otherRevision)
  const { id, name, type, source } = node
  let revision = ''
  for (const run of runs) {
    const group: TagGroup = await call<TagGroup>(endpoint, {
      run,
      runRevision: run === runs[0] ? directory.runRevision : directory.otherRevision,
      label,
      revision: null,
      action: 'confirm',
      nodeId: id,
      nodeRevision: node.revision,
    })
    assert.equal(group.sampleIds.length, perSide)
    assert.ok(group.revision)
    revision = group.revision
  }
  return {
    ids,
    node: { id, name, type, source },
    revision,
    runRevision: directory.runRevision,
    otherRevision: directory.otherRevision,
  }
}

type Scenario = Awaited<ReturnType<typeof seed>>
type Expected = { otherRevision: string; stale?: string; ignored?: string }
type Reading = { httpMs: number; bytes: number }

// Independent of packQueue/unpackQueue. Each sample has exactly one decided
// label and 11 unreviewed labels. UUID prefixes must be unique across both runs.
function client({ url, cookie, data }: { url: string; cookie: string; data: Scenario }) {
  const port = parentPort!
  const seen = new Set<string>(),
    collisions = new Set<string>()
  for (const id of data.ids) {
    const key = id.slice(0, 8)
    if (seen.has(key)) collisions.add(key)
    seen.add(key)
  }
  const ref = (id: string) => (collisions.has(id.slice(0, 8)) ? id : id.slice(0, 8))
  const all = data.ids.map(ref).sort()
  const confirmed = Object.fromEntries(all.map((id) => [id, [0, 1, 0]]))
  port.on('message', async ({ otherRevision, stale, ignored }: Expected) => {
    const start = performance.now()
    const response = await fetch(url, {
      headers: { cookie, 'accept-encoding': 'identity' },
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    })
    const raw = await response.arrayBuffer()
    const httpMs = performance.now() - start
    assert.equal(response.status, 200)
    const actual: CompactQueue = JSON.parse(Buffer.from(raw).toString())
    assert.equal(actual.nodes.length, 1)
    actual.nodes[0].refs.sort()
    const missing = stale || ignored
    const key = missing && ref(missing)
    const counts = key ? { ...confirmed, [key]: stale ? [1, 0, 0] : [0, 0, 1] } : confirmed
    assert.deepEqual(actual, {
      runRevision: data.runRevision,
      otherRevision,
      layout: 'compact',
      size: all.length,
      counts,
      nodes: [{ ...data.node, refs: key ? all.filter((s) => s !== key) : all }],
    })
    port.postMessage({ httpMs, bytes: raw.byteLength } satisfies Reading)
  })
}

type Measurement = Reading & { cpuMs: number }
function median(values: number[]) {
  values.sort((a, b) => a - b)
  return Number(((values[(values.length - 1) >> 1] + values[values.length >> 1]) / 2).toFixed(3))
}
function summary(rows: Measurement[]) {
  return {
    n: rows.length,
    httpMs: median(rows.map((x) => x.httpMs)),
    cpuMs: median(rows.map((x) => x.cpuMs)),
    bytes: median(rows.map((x) => x.bytes)),
  }
}

async function benchmark(dir: string, password: string, rounds: number) {
  const { createApp } = await import('../server/app.ts')
  const open = () => createApp({ dataDir: dir, detect: false, demos: false })
  let service: Awaited<ReturnType<typeof open>> | undefined = await open()
  const cpu: number[] = []
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === index) {
      const start = process.threadCpuUsage()
      res.once('finish', () => {
        const { user, system } = process.threadCpuUsage(start)
        cpu.push((user + system) / 1000)
      })
    }
    service!.app(req, res)
  })
  let reader: Worker | undefined
  try {
    assert.equal(service.store.state.models.length, 0)
    assert.ok(service.store.state.capabilities.every((c) => c.kind === 'builtin'))
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
    let cookie = ''
    const call: Call = async (path, body) => {
      assert.ok(path.startsWith('/api/'))
      const response = await fetch(origin + path, {
        headers: { cookie, 'content-type': 'application/json' },
        method: body === undefined ? 'GET' : 'POST',
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(20000),
        redirect: 'error',
      })
      assert.equal(response.status, 200, path)
      if (path === '/api/auth/login') cookie = response.headers.get('set-cookie')!.split(';')[0]
      return response.json()
    }
    await call('/api/auth/login', { name: 'admin', password })
    const data = await seed(call)
    const worker = (reader = new Worker(new URL(import.meta.url), {
      workerData: { url: origin + index, cookie, data },
    }))
    const stages = {
      cold: [],
      hot: [],
      afterRevision: [],
      afterIgnore: [],
      reuse: [],
      afterReset: [],
      afterAccept: [],
    } satisfies Record<string, Measurement[]>
    let { otherRevision, revision } = data
    for (let round = 0; round < warmups + rounds; round++) {
      // Reopen the actual SQLite workspace, preserving the session and HTTP
      // connection. No read of the runs between reopen and the cold GET.
      service.close()
      service = undefined
      service = await open()
      const i = 1743 - round
      const sampleId = data.ids[perSide + i]
      async function measure(rows: Measurement[], status?: 'stale' | 'ignored') {
        assert.equal(cpu.length, 0)
        const received = once(worker, 'message')
        worker.postMessage({ otherRevision, ...(status && { [status]: sampleId }) } satisfies Expected)
        const [timing] = (await received) as [Reading]
        assert.equal(cpu.length, 1)
        const cpuMs = cpu.pop()!
        if (round >= warmups) rows.push({ ...timing, cpuMs })
      }
      async function edit(action: 'ignore' | 'reset' | 'accept') {
        const next = await call<TagGroup>(endpoint + '?view=sample', {
          run: runs[1],
          runRevision: otherRevision,
          label,
          sampleId,
          revision,
          action,
        })
        assert.deepEqual(next.sampleIds, [sampleId])
        assert.equal(next.status, 'confirmed')
        assert.deepEqual(next.pendingSampleIds, action === 'accept' ? undefined : [sampleId])
        assert.equal(next.overrides?.[0]?.status, action === 'ignore' ? 'ignored' : undefined)
        assert.ok(next.revision && next.revision !== revision)
        revision = next.revision
      }
      await measure(stages.cold)
      await measure(stages.hot)
      const patch = await call<Import>('/api/evidence/import', {
        run: runs[1],
        rows: [{ sampleId: external(i), responseMs: 0 }],
      })
      assert.equal(patch.updated, 1)
      assert.notEqual(patch.report.run.revision, otherRevision)
      otherRevision = patch.report.run.revision
      await measure(stages.afterRevision, 'stale')
      await edit('ignore')
      await measure(stages.afterIgnore, 'ignored')
      for (let n = 0; n < repeats; n++) await measure(stages.reuse, 'ignored')
      await edit('reset')
      await measure(stages.afterReset, 'stale')
      await edit('accept')
      await measure(stages.afterAccept)
    }
    return Object.fromEntries(
      Object.entries(stages).map(([name, rows]) => {
        assert.equal(rows.length, rounds * (name === 'reuse' ? repeats : 1))
        return [name, summary(rows)]
      }),
    )
  } finally {
    await reader?.terminate()
    server.closeAllConnections()
    if (server.listening) await new Promise<void>((done) => server.close(() => done()))
    service?.close()
  }
}

if (!isMainThread) client(workerData)
else {
  const rounds = Number(process.argv[2] ?? 6)
  assert.ok(Number.isInteger(rounds) && rounds >= 1 && rounds <= 32, 'Expected [rounds] from 1 to 32')
  assert.ok(
    typeof process.threadCpuUsage === 'function' && process.platform !== 'win32',
    'Requires Node threadCpuUsage',
  )
  const dir = mkdtempSync(join(tmpdir(), 'sc-refresh-db-'))
  const password = randomBytes(24).toString('base64url')
  process.env.SERVICECAT_ADMIN_PASSWORD = password
  process.env.SERVICECAT_MASTER_KEY = randomBytes(32).toString('base64')
  try {
    const medianByStage = await benchmark(dir, password, rounds)
    console.log(
      JSON.stringify({
        environment: {
          node: process.version,
          v8: process.versions.v8,
          os: process.platform,
          release: release(),
          arch: process.arch,
          cpu: cpus()[0]?.model,
        },
        perSide,
        tagsPerSample: 12,
        warmups,
        rounds,
        repeats,
        clock:
          'Worker fetch through complete uncompressed body. Server threadCpuUsage from HTTP request to response finish. No writes or JSON validation timed.',
        cold: 'First GET after reopening the workspace, same VM, OS cache and loopback server.',
        medianByStage,
      }),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
