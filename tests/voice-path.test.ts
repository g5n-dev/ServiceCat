import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { TurnCaseInfo } from '../conversation.ts'
import type { EventRecord, Session } from '../shared.ts'
import { sessionTraces } from '../sessionApm.ts'
import type { VoicePairTrace } from '../voiceOrchestration.ts'
import { voicePath, voiceReport, voiceReportSet } from '../web/voicePath.ts'
import { prepareSpeech } from '../web/voicePlayback.ts'

const pair: VoicePairTrace = {
  historyLimit: 8,
  historyMessages: 2,
  signals: ['urgent'],
  enabledCount: 28,
  plannerModel: 'private-planner',
  reflexModel: 'private-fast',
  style: 'warm',
  trigger: 'matched',
  delayMs: 150,
  timeoutMs: 320,
  fallback: 'local',
  delivery: 'early',
  merge: 'bridged',
  mergeMs: 150,
  reflexMs: 95,
  plannerReadyMs: 580,
  plannerMs: 820,
  outcome: 'classified',
  tone: 'urgent',
}
const event = (type: string, data: Record<string, unknown> = {}, time = 1000): EventRecord => ({
  type,
  data: { turnId: 'input-id', ...data },
  time,
  traceId: 'trace-private',
  tenantId: 'tenant-private',
  sessionId: 'session-private',
  id: type + '-' + time,
  version: 1,
})
const playback = (phase: string, time: number, patch: Record<string, unknown> = {}) =>
  event(
    'voice.playback',
    {
      messageId: 'answer-id',
      phase,
      attemptId: 'attempt',
      manual: false,
      ...patch,
    },
    time,
  )
function evidence(caseInfo?: TurnCaseInfo, logs: EventRecord[] = [], answered = true) {
  const session: Session = {
    id: 'session-private',
    name: 'Private customer',
    channel: 'voice',
    agentId: 'agent-private',
    status: 'active',
    messages: [
      {
        id: 'input-id',
        text: '我很着急',
        role: 'user',
        createdAt: 1000,
        clientMessageId: 'speech-id',
        caseInfo,
      },
    ],
    createdAt: 1000,
    updatedAt: 2000,
    intents: [],
  }
  if (answered)
    session.messages.push({
      role: 'assistant',
      text: '请说明具体问题。',
      id: 'answer-id',
      turnId: 'input-id',
      createdAt: 1100,
    })
  const [group] = sessionTraces(
    { events: [event('message.received', { messageId: 'input-id' }), ...logs], tasks: [] },
    session,
  )
  return voicePath(group)
}

test('按原轮还原双路时序，接话和回答回执分开，排除手动重听、错轮、错误转写和迟到的开始', () => {
  const path = evidence(
    { voicePair: pair, latency: 910, model: { id: 'm', name: 'private-planner', failed: false } },
    [
      event('asr.completed', { turnId: undefined, speechId: 'speech-id', latencyMs: 30 }, 970),
      event('asr.failed', { turnId: undefined, speechId: 'wrong' }, 980),
      event('model.started', { model: 'private-planner' }),
      event('model.completed', { stage: 'voice_reflex', durationMs: 95 }, 1095),
      event('voice.merged', { reason: 'bridged' }, 1150),
      playback('playing', 1200, { part: 'lead' }),
      playback('ended', 1500, { part: 'lead' }),
      event('model.completed', { model: 'private-planner', durationMs: 820 }, 1820),
      event('tts.completed', { manual: false, latencyMs: 120 }, 2050),
      playback('playing', 2100),
      playback('ended', 2600),
      playback('playing', 2700),
      playback('failed', 2800, { messageId: 'wrong', attemptId: '2' }),
      event('tts.failed', { manual: true }, 2850),
      event('model.failed', { turnId: 'wrong' }, 2900),
      event('runtime.interrupted', { turnId: 'wrong', generation: true }, 3000),
      playback('interrupted', 3100, { manual: true, attemptId: '3' }),
    ],
  )
  assert.equal(path.nodes.input.text, '转写完成')
  assert.equal(path.nodes.reflex.text, '模型已分类')
  assert.equal(path.nodes.planner.text, 'private-planner')
  assert.equal(path.nodes.planner.state, 'active')
  assert.equal(path.nodes.merge.state, 'active')
  assert.equal(path.nodes.output.text, '浏览器报告播完')
  assert.deepEqual(path.reports.lead, { phase: 'ended', startMs: 200, endMs: 500 })
  assert.deepEqual(path.reports.reply, { phase: 'ended', startMs: 1100, endMs: 1600 })
  assert.equal(path.reports.gapMs, 600)
  assert.deepEqual(
    path.timings.map((t) => t.ms),
    [30, 820, 910, 120],
  )
  assert.equal(path.byNode.reflex.length, 1)
  assert.equal(path.nodes.reflex.forwarded, true)
  assert.equal(path.byNode.planner.length, 2)
  assert.equal(path.decision?.kind, 'yield')
  const serialized = JSON.stringify(voiceReport(path))
  assert.doesNotMatch(serialized, /private|着急|具体问题|urgent|attempt|answer-id|input-id|speech-id/)
})

test('接话与回答独立计量，回执乱序、手动重听、打断和多次尝试均不能推算两段间隔', () => {
  const lead = event('tts.completed', { part: 'lead', latencyMs: 91 }, 1100)
  const end = playback('ended', 1700, { part: 'lead' })
  const answer = playback('playing', 1800)
  const view = (...events: EventRecord[]) => evidence({ voicePair: pair }, [lead, ...events])
  assert.equal(view().nodes.output.text, '仅合成接话短句')
  assert.equal(view(end).reports.gapMs, undefined)
  assert.equal(view(end, playback('playing', 1500)).reports.gapMs, undefined)
  assert.equal(view(end, playback('playing', 1800, { manual: true })).reports.gapMs, undefined)
  assert.equal(view(playback('interrupted', 1700, { part: 'lead' }), answer).reports.gapMs, undefined)
  assert.equal(view(end, answer, playback('playing', 2000, { attemptId: 'other' })).reports.gapMs, undefined)
  assert.equal(view(end, playback('playing', 1700)).reports.gapMs, 0)
  const complete = view(
    event('tts.completed', { latencyMs: 55 }, 1600),
    end,
    answer,
    event('tts.completed', { latencyMs: 70, manual: true }, 2000),
  )
  assert.equal(complete.reports.gapMs, 100)
  assert.deepEqual(
    complete.timings.filter((t) => t.node === 'output').map((t) => [t.label, t.ms]),
    [
      ['接话合成耗时', 91],
      ['回答合成耗时', 55],
    ],
  )
  assert.ok(complete.facts.output.some(([k, v]) => k === '两段回执间隔' && v === '100 ms'))
  const long = view(event('tts.completed', { latencyMs: 70 }), event('tts.completed', { latencyMs: 50 }))
  assert.deepEqual(long.timings.at(-1), { node: 'output', label: '回答首段合成耗时', ms: 70 })
})

test('提前合成沿用同一次请求，提前失败不重试，丢弃和交接后停止均取消未完成的音频', async () => {
  let attempts = 0
  const first = prepareSpeech(async (id) => {
    attempts++
    return new Blob([id])
  })
  assert.equal(attempts, 1)
  assert.equal(await (await first.take(new AbortController().signal)).text(), first.attemptId)
  const failure = prepareSpeech(async () => {
    attempts++
    throw Error('合成未完成')
  })
  await new Promise((resolve) => setImmediate(resolve))
  await assert.rejects(failure.take(new AbortController().signal), /合成未完成/)
  assert.equal(attempts, 2)
  for (const early of [true, false]) {
    let cancelled = false
    const pending = prepareSpeech(async (_, signal) => {
      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => {
          cancelled = true
          resolve()
        }),
      )
      return new Blob(['已取消'])
    })
    const player = new AbortController()
    if (early) pending.cancel()
    const result = pending.take(player.signal)
    if (!early) player.abort()
    await assert.rejects(result, { name: 'AbortError' })
    assert.equal(cancelled, true)
  }
})

test('分类超时可降级，播放和生成异常互相独立，片段回执不代表整轮播放', () => {
  const { nodes, decision, reports } = evidence(
    { voicePair: { ...pair, outcome: 'timeout' }, latency: 700 },
    [playback('ended', 1450, { part: 'lead' }), event('tts.completed', { part: 'lead', latencyMs: 42 })],
  )
  assert.equal(nodes.reflex.state, 'warn')
  assert.equal(nodes.output.text, '仅有接话播放回执')
  assert.equal(reports.reply, undefined)
  assert.equal(decision?.kind, 'yield')
  const broken = evidence({ voicePair: pair, latency: 800 }, [
    playback('failed', 1500),
    playback('ended', 1800, { manual: true }),
  ])
  assert.equal(broken.nodes.output.state, 'failed')
  assert.equal(broken.nodes.merge.state, 'active')
  const sim = evidence({ voicePair: pair, latency: 800 }, [event('sim.delivery', { clipId: 'clip' })])
  assert.equal(sim.nodes.output.text, '收到片段播放回执')
  assert.equal(sim.reports.fragments, 1)
  const stopped = evidence({ voicePair: pair, latency: 800 }, [event('sim.interrupted')])
  assert.equal(stopped.nodes.output.state, 'stopped')
  assert.equal(stopped.nodes.merge.state, 'active')
})

test('打断与竞速按快照展示，模型用量回执不冒充回答，端到端原声绕过合成', () => {
  const interrupted = evidence(
    {
      interrupted: true,
      orchestration: { reason: 'new_input', at: 1170 },
      voicePair: {
        ...pair,
        merge: 'interrupted',
        outcome: 'cancelled',
        mergeMs: 170,
        plannerReadyMs: undefined,
        plannerMs: 170,
      },
    },
    [event('model.started', { model: 'main' })],
    false,
  )
  assert.equal(interrupted.nodes.merge.state, 'stopped')
  assert.equal(interrupted.nodes.reflex.state, 'stopped')
  assert.equal(interrupted.nodes.planner.state, 'stopped')
  assert.equal(interrupted.decision?.reason, '新一轮输入取代生成')
  const race = evidence(
    {
      voicePair: { ...pair, merge: 'planner_first' },
      modelDecision: {
        durationMs: 100,
        preferMs: 10,
        reason: 'fallback',
        candidates: [
          { id: 'a', name: 'preferred', provider: 'test', status: 'failed', durationMs: 56 },
          { id: 'b', name: 'winner', provider: 'test', status: 'selected', durationMs: 100 },
        ],
      },
    },
    [
      event('model.completed', { model: 'winner', durationMs: 100 }),
      event('model.completed', { routeDisposition: 'discarded', model: 'preferred', durationMs: 30 }),
    ],
  )
  assert.equal(race.nodes.planner.text, 'winner')
  assert.equal(race.nodes.planner.state, 'active')
  assert.equal(race.nodes.reflex.state, 'active')
  assert.equal(race.nodes.reflex.forwarded, false)
  assert.ok(race.facts.reflex.some(([key, value]) => key === '接话是否采用' && value === '未采用'))
  const native = evidence({
    voiceRouting: {
      output: 'native',
      input: 'realtime',
      playback: 'audio',
      mode: 'parallel',
      engine: 'realtime',
      provider: 'test',
      durationMs: 130,
      historyMessages: 0,
      candidates: [],
      reason: 'native',
    },
  })
  assert.ok(native.direct)
  assert.equal(native.nodes.planner.state, 'skipped')
  assert.equal(native.nodes.output.state, 'missing')
  assert.equal(native.nodes.output.text, '端到端语音')
})

test('没有记录时不反推配置，转写失败仍可作为独立链路查看，控制轮次与业务绕过均可解释', () => {
  const { nodes, timings } = evidence()
  for (const id of ['planner', 'reflex', 'context', 'business', 'output'] as const)
    assert.equal(nodes[id].state, 'missing')
  assert.deepEqual(timings, [])
  const failed = voicePath({ id: 'independent', at: 1000, events: [event('asr.failed', { latencyMs: 44 })] })
  assert.equal(failed.nodes.input.state, 'failed')
  assert.equal(failed.nodes.merge.state, 'missing')
  const control = evidence({ backchannel: true, voiceBypass: 'control' }, [], false)
  assert.equal(control.nodes.reflex.state, 'skipped')
  assert.equal(control.nodes.output.state, 'skipped')
  assert.equal(control.nodes.merge.state, 'skipped')
  assert.equal(evidence({ voiceBypass: 'business' }).nodes.reflex.text, '业务任务或混合回复')
})

test('Skill 离线读取导出的摘要，按有效计时样本统计，不回显原始内容和非法字段', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'voice-skill-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'private-report.json')
  const script = fileURLToPath(
    new URL('../.agents/skills/servicecat-voice-orchestration/scripts/diagnose.mjs', import.meta.url),
  )
  const run = (...files: string[]) => spawnSync(process.execPath, [script, ...files], { encoding: 'utf8' })
  const report = voiceReport(
    evidence({ voicePair: pair }, [
      event('tts.completed', { part: 'lead', latencyMs: 64 }, 1250),
      playback('ended', 1720, { part: 'lead' }),
      event('tts.completed', { latencyMs: 86 }, 1750),
      playback('playing', 2000),
      playback('ended', 2200),
    ]),
  )
  writeFileSync(
    file,
    JSON.stringify({
      ...report,
      extra: 'private user text',
      timings: [...report.timings, { node: 'output', label: '<script>private</script>', ms: 15 }],
    }),
  )
  const second = join(dir, 'second.json')
  writeFileSync(
    second,
    JSON.stringify(
      voiceReport(evidence({ voicePair: { ...pair, outcome: 'timeout', plannerReadyMs: 900 } })),
    ),
  )
  const good = run(file, second)
  assert.equal(good.status, 0, good.stderr)
  assert.match(good.stdout, /分类超时/)
  assert.match(good.stdout, /正式回答可用（n=2）P50 580 ms，P95 900 ms/)
  assert.match(good.stdout, /回答播完回执（n=1）P50 1200 ms/)
  assert.match(good.stdout, /两段回执间隔（n=1）P50 280 ms/)
  assert.match(good.stdout, /接话合成耗时（n=1）P50 64 ms/)
  assert.match(good.stdout, /回答合成耗时（n=1）P50 86 ms/)
  assert.doesNotMatch(good.stdout, /private/)
  const html = join(dir, 'offline.html')
  const visual = run('--html', html, file, second)
  assert.equal(visual.status, 0, visual.stderr)
  const rendered = readFileSync(html, 'utf8')
  assert.equal(rendered.match(/<details /g)?.length, 2)
  assert.match(rendered, /default-src 'none'/)
  assert.match(rendered, /两段回执间隔/)
  assert.match(rendered, /P95/)
  assert.doesNotMatch(rendered, /<script|private|user text|具体问题|speech-id|attempt|<img|https?:/i)
  assert.equal(run('--html', html, second).status, 1)
  assert.equal(readFileSync(html, 'utf8'), rendered)
  writeFileSync(file, JSON.stringify({ ...report, reports: { ...report.reports, gapMs: 12 } }))
  assert.equal(run(file).status, 1)
  const rejected = join(dir, 'bad.html')
  assert.equal(run('--html', rejected, second, file).status, 1)
  assert.equal(existsSync(rejected), false)
  const set = voiceReportSet([
    evidence({ voiceBypass: 'business' }),
    evidence({
      voicePair: { ...pair, merge: 'save_failed' },
      orchestration: { reason: 'save_failed', at: 1001 },
    }),
    ...Array.from({ length: 10 }, () => evidence({ voicePair: pair })),
  ])
  const encoded = JSON.stringify(set, null, 2)
  assert.ok(Buffer.byteLength(encoded) <= 65536)
  assert.doesNotMatch(encoded, /private|具体问题|急|urgent|input-id|attempt/)
  writeFileSync(file, encoded)
  const page = run(file)
  assert.equal(page.status, 0, page.stderr)
  assert.match(page.stdout, /绕过双路，业务任务或混合回复/)
  assert.match(page.stdout, /第 2 份　回复保存失败/)
  assert.match(page.stdout, /共 12 份，双路 11 份/)
  assert.match(page.stdout, /包含不同路径或配置/)
  const badSet = { ...set, reports: [report, { ...report, bypass: 'private' }] }
  writeFileSync(file, JSON.stringify(badSet))
  const invalid = run(file)
  assert.equal(invalid.status, 1)
  assert.equal(invalid.stdout, '')
  assert.doesNotMatch(invalid.stderr, /private/)
  writeFileSync(file, JSON.stringify({ ...report, pair: { ...report.pair, merge: 'private invalid value' } }))
  const bad = run(file)
  assert.equal(bad.status, 1)
  assert.doesNotMatch(bad.stderr + bad.stdout, /private/)
})
