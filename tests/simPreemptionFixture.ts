import assert from 'node:assert/strict'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { WebSocketServer } from 'ws'
import type { Session } from '../shared.ts'
import { voicePlan, type SimDevice } from '../sim.ts'
import { seed } from '../server/seed.ts'
import type { VoiceObserverSummary } from '../server/voiceObserver.ts'
import type { simMedia } from '../server/simMedia.ts'

function milestone() {
  let mark!: () => void
  const ready = new Promise<void>((resolve) => {
    mark = resolve
  })
  return { mark, ready }
}

export const pacing = { speechMs: 1000, attackMs: 60, silenceMs: 480, frameMs: 20 }
const { speechMs, attackMs, silenceMs, frameMs } = pacing
function utterance(frames: number) {
  return Array.from({ length: frames + silenceMs / frameMs }, (_, i) =>
    Buffer.alloc(640, i < frames ? 17 + i : 0),
  )
}

// Race a second onset against an outstanding response. Both generations use
// real loopback WebSockets. Only the provider, storage and handset are fake.
export async function raceOnset(create: typeof simMedia, paced: boolean, observerProvider?: 'openai') {
  const state = seed(false)
  Object.assign(state.interruption, { mode: 'immediate', attackMs, endMs: silenceMs, adaptive: false })
  const session: Session = {
    id: 's',
    name: 's',
    channel: 'sim',
    agentId: 'mia',
    status: 'active',
    messages: [],
    intents: [],
    createdAt: 1,
    updatedAt: 1,
  }
  const history = '仅限主路的历史'
  if (observerProvider) session.messages.push({ id: 'history', role: 'user', text: history, createdAt: 0 })
  const turns = () => session.messages.slice(observerProvider ? 1 : 0)
  state.sessions = [session]
  const d: SimDevice = {
    id: 'test',
    agentId: 'mia',
    callId: 'call',
    status: 'connected',
    engine: 'realtime',
    provider: 'dashscope',
    observerProvider,
    realtimeRouting: 'direct',
    canDial: false,
    ready: true,
    rxBytes: 0,
    txBytes: 0,
  }
  const provider = new WebSocketServer({ port: 0, host: '127.0.0.1', perMessageDeflate: false })
  await once(provider, 'listening')
  const address = provider.address()
  assert.ok(address && typeof address !== 'string')
  const previous = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries({
    SERVICECAT_DASHSCOPE_REALTIME_URL: 'ws://127.0.0.1:' + address.port + '/?model=qwen3-omni-realtime',
    SERVICECAT_DASHSCOPE_REALTIME_KEY: 'local',
    SERVICECAT_REALTIME_INCREMENTAL: '1',
    SERVICECAT_REALTIME_URL: 'ws://127.0.0.1:' + address.port + '/observer?model=gpt-realtime',
    SERVICECAT_REALTIME_KEY: 'local',
  })) {
    previous.set(key, process.env[key])
    process.env[key] = value
  }
  const requested = milestone(),
    cancelled = milestone(),
    uploading = milestone(),
    played = milestone(),
    published = milestone(),
    recovered = milestone()
  let delayedTranscript!: () => void
  const firstObserved = milestone(),
    rejected = milestone()
  type Observed = VoiceObserverSummary & { turnId: string; speechId: string }
  const observations: Observed[] = []
  const probes: string[][] = []
  let leakedHistory = false
  const completed: string[] = []
  const uploads: Buffer[][] = []
  const output: Buffer[] = []
  const response = Buffer.alloc(960, 15)
  const commits: number[] = [],
    creates: number[] = [],
    cancels: number[] = []
  let audioAt = 0,
    committedAt = 0
  provider.on('connection', (ws, req) => {
    const send = (type: string, data: object = {}) => ws.send(JSON.stringify({ type, ...data }))
    if (req.url?.startsWith('/observer?')) {
      const types: string[] = []
      const index = probes.push(types)
      ws.on('message', (raw) => {
        const payload = String(raw)
        leakedHistory ||= payload.includes(history)
        const { type } = JSON.parse(payload)
        types.push(type)
        if (type === 'session.update') send('session.updated')
        if (type === 'input_audio_buffer.commit') {
          if (index === 1) firstObserved.mark()
          else send('error')
        }
      })
      return
    }
    const turn = uploads.push([])
    ws.on('message', (raw) => {
      const { type, audio } = JSON.parse(String(raw))
      if (type === 'session.update') send('session.updated')
      if (type === 'input_audio_buffer.append') {
        if (turn === 2 && !audioAt) {
          audioAt = performance.now()
          uploading.mark()
        }
        uploads[turn - 1].push(Buffer.from(audio, 'base64'))
      }
      if (type === 'input_audio_buffer.commit') {
        commits.push(turn)
        if (turn === 1) send('input_audio_buffer.committed', { item_id: 'first' })
        if (turn === 2) committedAt = performance.now()
      }
      if (type === 'response.create') {
        creates.push(turn)
        if (turn === 1) return requested.mark()
        function answer() {
          send('conversation.item.input_audio_transcription.completed', { transcript: '新问题' })
          send('response.audio.delta', { delta: response.toString('base64') })
          send('response.audio_transcript.done', { transcript: '新回答' })
          send('response.done', { response: { status: 'completed' } })
        }
        // The primary must remain usable even after a provider refuses observation.
        if (observerProvider) void rejected.ready.then(answer)
        else answer()
      }
      if (type === 'response.cancel') {
        cancels.push(turn)
        // Previously emitted frames can cross a client cancellation in flight.
        send('response.audio.delta', { delta: Buffer.alloc(960, 85).toString('base64') })
        send('response.audio_transcript.done', { transcript: '旧回答' })
        send('response.done', { response: { status: 'completed' } })
        delayedTranscript = () =>
          send('conversation.item.input_audio_transcription.completed', {
            item_id: 'first',
            transcript: '旧问题',
          })
        cancelled.mark()
      }
    })
  })
  const failures: string[] = []
  const store = {
    state,
    listeners: new Set(),
    speechListeners: new Set(),
    commitSession(_session: Session, stage: () => void) {
      stage()
    },
    appendEvents() {},
    appendEvent(type: string, _id: string, data: { stage?: string } & Observed) {
      if (type === 'voice.observed') {
        observations.push(data)
        if (data.status === 'unavailable') rejected.mark()
      }
      if (type === 'voice.failed') failures.push(data.stage ?? type)
    },
    emit(type: string, _id: string, data: { turnId: string }) {
      if (type === 'asr.completed') {
        completed.push(data.turnId)
        recovered.mark()
      }
      if (type === 'response.generated') published.mark()
    },
  }
  const socket = {
    send(data: string | Uint8Array, callback?: (error?: Error) => void) {
      if (typeof data !== 'string') output.push(Buffer.from(data))
      else if (JSON.parse(data).type === 'playEnd') played.mark()
      callback?.()
    },
  }
  let media: ReturnType<typeof create> | undefined
  const failed = milestone()
  async function wait(name: string, ...signals: ReturnType<typeof milestone>[]) {
    const timeout = setTimeout(failed.mark, 3000)
    try {
      await Promise.race([
        Promise.all(signals.map((s) => s.ready)),
        failed.ready.then(() => {
          throw Error('Failed waiting for ' + name + ' ' + failures.join(' '))
        }),
      ])
    } finally {
      clearTimeout(timeout)
    }
  }
  try {
    type Options = Parameters<typeof create>[0]
    media = create({
      d,
      plan: voicePlan(d),
      session,
      store: store as unknown as Options['store'],
      socket,
      gateway: {} as Options['gateway'],
      runtime: {} as Options['runtime'],
      schedule: async () => assert.fail('Direct realtime must not invoke workspace ASR'),
      canPause: true,
      pcm24: true,
      flow: true,
      counters: { rxBytes: 0, txBytes: 0, peakBytes: 0, droppedFrames: 0 },
      fail: failed.mark,
    })
    media.begin()
    const first = utterance(4),
      second = utterance(paced ? speechMs / frameMs : 4)
    first.forEach(media.frame)
    await wait('first response.create', requested)
    if (observerProvider) await wait('first observer upload', firstObserved)
    const start = performance.now()
    let onset = 0,
      endpoint = 0
    for (const [i, frame] of second.entries()) {
      if (paced && i) await sleep(Math.max(0, start + i * frameMs - performance.now()))
      if ((i + 1) * frameMs === attackMs) onset = performance.now()
      if (i === second.length - 1) endpoint = performance.now()
      media.frame(frame)
      // A causal check, independent of wall time. Do not allow an implementation
      // buffering until the quiet tail to satisfy the test.
      if (!paced && i === 3) {
        await wait('upload before silence', uploading, cancelled)
        assert.equal(turns().length, 1)
        const previous = turns()[0]
        assert.equal(previous.role, 'user')
        assert.equal(previous.caseInfo?.interrupted, true)
        assert.equal(previous.text, '')
        delayedTranscript()
        await wait('late input transcript', recovered)
        assert.equal(previous.text, '旧问题')
        assert.deepEqual(completed, [previous.id])
        assert.equal(output.length, 0)
      }
    }
    await wait('second reply', uploading, cancelled, played, published)
    assert.deepEqual(failures, [])
    assert.deepEqual(commits, [1, 2])
    assert.deepEqual(creates, [1, 2])
    assert.deepEqual(cancels, [1])
    assert.equal(uploads.length, 2)
    assert.ok(Buffer.concat(uploads[0]).equals(Buffer.concat(first)))
    const pcm = Buffer.concat(uploads[1])
    assert.ok(pcm.equals(Buffer.concat(second)))
    assert.ok(Buffer.concat(output).equals(response))
    assert.deepEqual(
      turns()
        .filter((m) => !m.caseInfo?.interrupted)
        .map((m) => [m.role, m.text]),
      [
        ['user', '新问题'],
        ['assistant', '新回答'],
      ],
    )
    assert.deepEqual(
      turns()
        .filter((m) => m.role === 'assistant')
        .map((m) => m.text),
      ['新回答'],
    )
    if (!paced)
      assert.deepEqual(
        turns().map((m) => m.text),
        ['旧问题', '新问题', '新回答'],
      )
    assert.equal(leakedHistory, false)
    const expected = observerProvider ? [first, second] : []
    assert.deepEqual(
      probes,
      expected.map((frames) => [
        'session.update',
        ...frames.map(() => 'input_audio_buffer.append'),
        'input_audio_buffer.commit',
      ]),
    )
    assert.deepEqual(
      observations,
      expected.map((_, index) => ({
        provider: observerProvider,
        turnId: turns()[index].id,
        speechId: turns()[index].id,
        status: index === 0 ? 'cancelled' : 'unavailable',
        durationMs: observations[index]?.durationMs,
      })),
    )
    assert.ok(committedAt >= endpoint)
    return {
      onsetToAudioMs: audioAt - onset,
      endpointToCommitMs: committedAt - endpoint,
      beforeEndpoint: audioAt < endpoint,
      cancels: cancels.length,
      pcmBytes: pcm.length,
    }
  } finally {
    media?.close()
    for (const ws of provider.clients) ws.terminate()
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await new Promise<void>((resolve) => provider.close(() => resolve()))
  }
}
