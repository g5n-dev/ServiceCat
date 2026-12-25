// Host side of bench-pipecat-gate.py. Exercise the real Rust/Wasm stage
// processor and wire gate, with no ASR, model, sockets, PCM or task executor.
import assert from 'node:assert/strict'
import type { Session } from '../shared.ts'
import type { SimDevice } from '../sim.ts'
import { realtimeGate } from '../server/realtimeGate.ts'
import { seed } from '../server/seed.ts'
import { voicePipeline, type Processors } from '../server/voicePipeline.ts'

const state = seed(false)
const session: Session = {
  id: 's',
  name: 'bench',
  agentId: state.agents[0].id,
  status: 'active',
  channel: 'sim',
  messages: [],
  intents: [],
  createdAt: 1,
  updatedAt: 1,
}
state.sessions = [session]
const device: SimDevice = {
  id: 'd',
  agentId: session.agentId,
  engine: 'realtime',
  realtimeRouting: 'guided',
  provider: 'openai',
  status: 'connected',
  canDial: false,
  ready: true,
  rxBytes: 0,
  txBytes: 0,
}
const query = '查订单 SC20260519'
const changed = '查订单 SC20260518'
const processors: Processors = {
  guide: () => ({ instructions: 'sample', current: () => true, steps: ['intent', 'order'] }),
}
const cases = ['finalFirst', 'responseFirst', 'withdraw', 'interrupt'] as const

function replay(scenario: (typeof cases)[number]) {
  const controller = new AbortController()
  const turn = voicePipeline(device, state, session, controller.signal, processors)
  let instructions = '',
    starts = 0,
    discards = 0
  const gate = realtimeGate(turn.gate!, 'system', {
    update: (text) => {
      instructions = text
    },
    create: () => {
      starts++
    },
    discard: () => {
      discards++
    },
  })
  gate.delta(query)
  gate.commit()
  if (scenario === 'finalFirst') gate.final(query)
  // A simulated immediate response becomes available at provider ACK.
  gate.updated(instructions)
  if (starts !== 1 || !instructions) throw Error('No unique candidate')
  if (scenario !== 'finalFirst' && turn.admit(query)) throw Error('Early release')
  if (scenario === 'interrupt') {
    controller.abort()
    gate.close()
    gate.updated(instructions)
    if (gate.admit() || starts !== 1) throw Error('Late ACK after interrupt')
    return 0
  }
  if (scenario === 'responseFirst') gate.final(query)
  if (scenario === 'withdraw') {
    gate.final(changed)
    if (discards !== 1 || gate.admit()) throw Error('Withdrawal ignored')
    turn.redirect(changed)
  } else if (!gate.admit() || !turn.admit(query)) throw Error('Confirmed candidate lost')
  const trace = turn.take()
  gate.close()
  return Number(trace?.status === 'applied')
}

const turns = 1000
const batches = 12
const warmup = 4
const results = cases.map((scenario) => ({
  scenario,
  released: scenario === 'finalFirst' || scenario === 'responseFirst' ? turns : 0,
  samplesUs: [] as number[],
}))
for (let i = 0; i < warmup + batches; i++) {
  for (let offset = 0; offset < cases.length; offset++) {
    const row = results[(i + offset) % cases.length]
    let count = 0
    const start = performance.now()
    for (let j = 0; j < turns; ++j) count += replay(row.scenario)
    const elapsed = performance.now() - start
    assert.equal(count, row.released)
    if (i >= warmup) row.samplesUs.push(Number(((elapsed * 1000) / turns).toFixed(3)))
  }
}
console.log(JSON.stringify({ node: process.version, turns, batches, warmup, results }))
