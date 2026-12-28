// Local scheduling only. Neither callback opens a socket or calls a model.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import type { Session } from '../conversation.ts'
import { seed } from '../server/seed.ts'
import { arbitrate } from '../server/simArbitration.ts'
import type { SimDevice, VoiceCandidate } from '../sim.ts'

const base = '075c842736b93d22b422032b5b501ba639874329'
const repetitions = 9
const turns = 600
const greeting = '您好'
const business = '查订单 SC20260518'
const cases = [
  ['cascade', 'cascade', business, 'cascade', 'configured', 'selected', 'skipped'],
  ['direct', 'realtime', greeting, 'realtime', 'configured', 'skipped', 'selected'],
  ['parallelGreeting', 'parallel', greeting, 'realtime', 'greeting', 'discarded', 'selected'],
  ['parallelBusiness', 'parallel', business, 'cascade', 'policy', 'selected', 'cancelled'],
  ['parallelExcluded', 'parallel', greeting, 'cascade', 'policy', 'selected', 'skipped'],
] as const
type Scenario = (typeof cases)[number]
type Request = Parameters<typeof arbitrate>[0]
const initial = seed(false)
const history: Session['messages'] = Array.from({ length: 8 }, (_, i) => ({
  id: 'history' + i,
  role: i % 2 ? 'assistant' : 'user',
  text: i % 2 ? '请问需要什么帮助？' : '你好',
  createdAt: i,
}))

function fixture(engine: SimDevice['engine']) {
  const state = structuredClone(initial)
  const session: Session = {
    id: 'session',
    name: 'test',
    agentId: 'mia',
    channel: 'sim',
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
    intents: [],
    messages: structuredClone(history),
  }
  state.sessions = [session]
  const device: SimDevice = {
    id: 'device',
    agentId: session.agentId,
    engine,
    provider: 'openai',
    status: 'connected',
    ready: true,
    canDial: false,
    rxBytes: 0,
    txBytes: 0,
  }
  return { state, session, device }
}

// The losing model cannot finish on its own. A missing abort would either
// leave this mock active or force the business turn to wait for a timeout.
function pending(signal: AbortSignal, released: () => void): Promise<never> {
  signal.throwIfAborted()
  return new Promise((_, reject) => {
    signal.addEventListener(
      'abort',
      () => {
        released()
        reject(signal.reason)
      },
      { once: true },
    )
  })
}

async function checkCancellation(run: typeof arbitrate) {
  const source = new AbortController()
  let released = 0
  const result = run({
    ...fixture('realtime'),
    signal: source.signal,
    recognize: async () => assert.fail('unexpected ASR'),
    realtime: (signal) => pending(signal, () => released++),
  })
  source.abort()
  await assert.rejects(result, { name: 'AbortError' })
  assert.equal(released, 1)
}

const us = (ms: number) => Number((ms * 1000).toFixed(3))
async function batch(run: typeof arbitrate, scenario: Scenario) {
  const [name, mode, text, winner, reason, asrStatus, rtStatus] = scenario
  const { device, session, state } = fixture(mode)
  if (name === 'parallelExcluded') device.greetings = []
  const historySize = mode === 'realtime' ? 6 : 0
  const counts = { asr: 0, realtime: 0, cancelled: 0, historyMessages: 0 }
  const reply = { transcript: text, text: '您好，请讲。', audio: Buffer.alloc(960), mime: 'audio/wav' }
  const recognize: Request['recognize'] = async (submitted) => {
    counts.asr++
    submitted('fixture-asr')
    return text
  }
  const realtime: Request['realtime'] = (signal, context, submitted) => {
    counts.realtime++
    counts.historyMessages += context.length
    submitted('fixture-realtime', context.length)
    return name === 'parallelBusiness' ? pending(signal, () => counts.cancelled++) : Promise.resolve(reply)
  }
  const samples: number[] = []
  // The historical recorder mislabeled the primary transcript as discarded.
  const expected: VoiceCandidate['status'][] = [
    run === arbitrate && name === 'parallelGreeting' ? 'transcribed' : asrStatus,
    rtStatus,
  ]
  for (let i = 0; i < turns; ++i) {
    const request = { device, state, session, signal: new AbortController().signal, recognize, realtime }
    const start = performance.now()
    const decision = await run(request)
    samples.push(performance.now() - start)
    assert.equal(decision.engine, winner)
    assert.equal(decision.reason, reason)
    assert.equal(decision.text, text)
    assert.equal('reply' in decision, winner === 'realtime')
    assert.deepEqual(
      decision.routing.candidates.map((c) => c.status),
      expected,
    )
    assert.equal(decision.routing.historyMessages, historySize)
    assert.equal(counts.asr, mode === 'realtime' ? 0 : i + 1)
    assert.equal(counts.realtime, rtStatus === 'skipped' ? 0 : i + 1)
    assert.equal(counts.cancelled, name === 'parallelBusiness' ? i + 1 : 0)
  }
  assert.equal(counts.historyMessages, turns * historySize)
  assert.deepEqual(session.messages, history)
  assert.deepEqual(session.intents, [])
  assert.deepEqual(state.tasks, initial.tasks)
  samples.sort((a, b) => a - b)
  const at = (p: number) => us(samples[Math.ceil(turns * p) - 1])
  return { p50Us: at(0.5), p95Us: at(0.95), counts }
}

type Batch = Awaited<ReturnType<typeof batch>>
function summary(rows: Batch[]) {
  const median = (key: 'p50Us' | 'p95Us') =>
    rows.map((r) => r[key]).sort((a, b) => a - b)[Math.floor(rows.length / 2)]
  return {
    p50Us: median('p50Us'),
    p95Us: median('p95Us'),
    callsPerBatch: rows[0].counts,
    batches: rows.map(({ p50Us, p95Us }) => ({ p50Us, p95Us })),
  }
}

async function compare(control: typeof arbitrate, scenario: Scenario) {
  const [name, , , winner, reason] = scenario
  const versions = [control, arbitrate]
  const batches: Batch[][] = [[], []]
  for (const run of versions) await batch(run, scenario)
  for (let i = 0; i < repetitions; i++) {
    for (const index of i % 2 ? [1, 0] : [0, 1]) {
      // Permit timers and weak signal references to drain outside the timed region.
      await setImmediate()
      batches[index].push(await batch(versions[index], scenario))
    }
  }
  const [before, after] = batches.map(summary)
  assert.deepEqual(before.callsPerBatch, after.callsPerBatch)
  return { name, winner, reason, before, after }
}

const dir = mkdtempSync(join(tmpdir(), 'servicecat-engines-'))
try {
  // Read the baseline only from the fixed repository object, never from an
  // arbitrary input directory or a moving branch. Reuse identical dependencies.
  const tar = join(dir, 'control.tar')
  execFileSync('git', [
    'archive',
    '--output',
    tar,
    base,
    'server',
    ':(top,glob)*.ts',
    'package.json',
    'package-lock.json',
  ])
  execFileSync('tar', ['-xf', tar, '-C', dir])
  if (readFileSync('package-lock.json').equals(readFileSync(join(dir, 'package-lock.json')))) {
    symlinkSync(join(process.cwd(), 'node_modules'), join(dir, 'node_modules'), 'dir')
  } else {
    execFileSync('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline'], {
      cwd: dir,
      stdio: ['ignore', 'ignore', 'inherit'],
    })
  }
  const old = await import(pathToFileURL(join(dir, 'server/simArbitration.ts')).href)
  await checkCancellation(old.arbitrate)
  await checkCancellation(arbitrate)
  const scenarios = []
  for (const scenario of cases) scenarios.push(await compare(old.arbitrate, scenario))
  console.log(
    JSON.stringify(
      {
        base,
        node: process.version,
        turnsPerBatch: turns,
        repetitions,
        scope:
          'arbitrate only, synthetic replies and eight prior messages, median of per-batch nearest ranks',
        cancellationChecked: true,
        scenarios,
      },
      null,
      2,
    ),
  )
} finally {
  rmSync(dir, { recursive: true, force: true })
}
