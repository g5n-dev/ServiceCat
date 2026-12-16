import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Acoustic, EvidenceReport } from '../evidence.ts'
import { stereoRecording } from './stereoRecording.ts'
import { environment } from './httpFixture.ts'

const enabled = process.env.SERVICECAT_TEST_VOICE === '1'
const route = '/evidence/import'
type Imported = { added: number; updated: number; unchanged: number; report: EvidenceReport }

function recording() {
  return stereoRecording().toString('base64')
}
function metric(report: EvidenceReport, key: string) {
  const row = report.metrics.find((m) => m.key === key)
  assert.ok(row, 'Missing metric definition ' + key)
  return row.a
}
function unavailable(report: EvidenceReport, ...keys: string[]) {
  for (const key of keys) {
    const sample = metric(report, key)
    assert.equal(sample.n, 0, key)
    assert.equal(sample.value, undefined, key)
  }
}

test(
  '隔离 Rust 录音测量仅产生可证实的声学数据，重传和补充同 ID 转写均不新增样本',
  { skip: !enabled, timeout: 20000 },
  async (t) => {
    const { admin, reopenWorkspace } = await environment(t)
    const run = '语音A'
    const audio = { data: recording(), channels: 'mixed', sampleId: 'sample-a' }
    const body = { run, audio }
    const initial: Imported = await admin.call(route, body)
    assert.deepEqual([initial.added, initial.updated, initial.unchanged], [1, 0, 0])
    const report = initial.report
    assert.equal(report.run.count, 1)
    assert.equal(report.a[0].data.sampleId, audio.sampleId)
    const voice = report.a[0].voice
    assert.ok(voice)
    assert.equal(voice.channels, 'mixed')
    assert.equal(voice.durationMs, 2000)
    assert.equal(voice.clippingPct, 0)
    assert.equal(voice.silencePct, 30)
    assert.equal(voice.segments, 2)
    assert.ok(voice.peakDbfs < 0 && voice.rmsDbfs < voice.peakDbfs)
    assert.equal(voice.gapsMs, undefined)
    assert.equal(voice.overlapMs, undefined)
    assert.equal(metric(report, 'voice.durationMs').value, 2000)
    assert.equal(metric(report, 'voice.silencePct').value, 30)
    unavailable(
      report,
      'voice.overlapMs',
      'gap',
      'playStartMs',
      'asrLatencyMs',
      'transcript',
      'cer',
      'intent',
      'primary',
    )
    assert.ok(!JSON.stringify(initial).includes(audio.data))
    const repeated: Imported = await admin.call(route, body)
    assert.deepEqual([repeated.added, repeated.updated, repeated.unchanged], [0, 0, 1])
    assert.equal(repeated.report.a[0].id, report.a[0].id)
    await reopenWorkspace()
    const merged: Imported = await admin.call(route, {
      run,
      content: 'sampleId,transcript,reference\nsample-a,您好,您好',
    })
    assert.deepEqual([merged.added, merged.updated, merged.unchanged], [0, 1, 0])
    assert.equal(merged.report.run.count, 1)
    assert.equal(merged.report.a[0].id, report.a[0].id)
    assert.deepEqual(merged.report.a[0].voice, voice)
    assert.equal(metric(merged.report, 'transcript').value, 100)
    assert.equal(metric(merged.report, 'cer').value, 0)
    unavailable(merged.report, 'gap', 'playStartMs', 'asrLatencyMs', 'intent', 'primary')
  },
)

test(
  '显式双轨角色对应不同交接方向，保留抢话负数及重叠，声学估算不充当真实起播耗时',
  { skip: !enabled, timeout: 20000 },
  async (t) => {
    const { admin } = await environment(t)
    const data = recording()
    async function inspect(channels: Acoustic['channels'], gaps: number[], mean: number) {
      const result: Imported = await admin.call(route, {
        run: '双轨 ' + channels,
        audio: { data, channels, sampleId: 'sample-a' },
      })
      const report = result.report
      assert.equal(report.a[0].voice?.channels, channels)
      assert.deepEqual(report.a[0].voice?.gapsMs, gaps)
      assert.equal(report.a[0].voice?.overlapMs, 100)
      assert.equal(metric(report, 'voice.overlapMs').value, 100)
      assert.equal(metric(report, 'gap').value, mean)
      unavailable(report, 'playStartMs', 'asrLatencyMs', 'transcript', 'cer', 'intent')
    }
    await inspect('user-left', [200, -100], 50)
    await inspect('user-right', [100], 100)
  },
)
