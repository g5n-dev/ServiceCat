import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import ffmpegPath from 'ffmpeg-static'

const run = promisify(execFile)
const root = new URL('../', import.meta.url).pathname
const manifestPath = root + 'docs/harness-media-manifest.json'
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
const clip = manifest.records.find((record) => record.path === 'docs/showcase/.work/dialogue.webm')?.closeUp
if (!clip?.region || !(clip.end > clip.start))
  throw new Error('Missing dialogue shot. Run npm run capture:media.')
const schedule = manifest.records.find(
  (record) => record.path === 'docs/showcase/.work/intent-schedule.webm',
)?.start
if (!Number.isFinite(schedule) || schedule < 0)
  throw new Error('Missing schedule recording. Run npm run capture:media.')
const jobs = [
  { source: 'intent-schedule.webm', output: 'intent-schedule.mp4', trim: schedule },
  { source: 'approval-round10.webm', output: 'approval.gif', trim: 0.5 },
  { source: 'voice-round10.webm', output: 'voice.gif', trim: 0.4 },
  { source: 'dialogue.webm', output: 'dialogue.mp4', trim: clip.start },
  {
    source: 'dialogue.webm',
    output: 'intent-dials.mp4',
    trim: clip.start,
    region: clip.region,
    duration: +(clip.end - clip.start).toFixed(2),
  },
]
if (!ffmpegPath) throw new Error('ffmpeg-static did not provide a binary for this platform')
for (const job of jobs) {
  const input = root + 'docs/showcase/.work/' + job.source
  const output = root + 'docs/showcase/' + job.output
  const r = job.region
  const crop = r ? ['-t', String(job.duration), '-vf', `crop=${r.width}:${r.height}:${r.x}:${r.y}`] : []
  const format = job.output.endsWith('.mp4')
    ? [
        '-an',
        '-c:v',
        'libx264',
        '-preset',
        'medium',
        '-threads',
        '4',
        '-crf',
        '17',
        '-pix_fmt',
        'yuv420p',
        '-movflags',
        '+faststart',
      ]
    : [
        '-filter_complex',
        '[0:v]fps=10,scale=720:-1:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=256[p];[s1][p]paletteuse=dither=sierra2_4a',
        '-loop',
        '0',
      ]
  await run(ffmpegPath, [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-ss',
    String(job.trim),
    '-i',
    input,
    ...crop,
    ...format,
    output,
  ])
  if ((await stat(output)).size === 0) throw new Error('Empty recording: ' + output)
}
const mediaPaths = new Set(jobs.map((job) => 'docs/showcase/' + job.output))
manifest.records = manifest.records.filter((record) => !mediaPaths.has(record.path))
for (const job of jobs) {
  manifest.records.push({
    path: 'docs/showcase/' + job.output,
    scenario:
      job.output === 'intent-schedule.mp4'
        ? 'nested intents, dependency and first dispatch in live chat and replay'
        : job.region
          ? 'intent lock, flow conditions and slot revisions in the live inspector'
          : job.output.endsWith('.mp4')
            ? 'silent conversation, replay and knowledge map walkthrough'
            : 'optimized GIF from current-build video source',
    buildHash: manifest.buildHash,
    sha256: createHash('sha256')
      .update(await readFile(root + 'docs/showcase/' + job.output))
      .digest('hex'),
    videoSource: 'docs/showcase/.work/' + job.source,
    trimSeconds: job.trim,
    durationSeconds: job.duration,
    region: job.region,
  })
}
await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
console.log('Rendered and registered ' + jobs.length + ' recordings at build ' + manifest.buildHash)
